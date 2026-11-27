/**
 * Pi-format LLM summarization (compaction path).
 *
 * Faithful to Pi v1.6.1 `compaction.ts`:
 *   - structured prompt: Goal / Constraints & Preferences / Progress /
 *     Key Decisions / Next Steps / Critical Context, plus `<read-files>` and
 *     `<modified-files>`
 *   - thinking disabled, prompt-cache writes disabled (one-off call)
 *   - the previous summary is passed as iterative context
 *   - the model's output limit caps the summary call
 *   - split user-message spans produce two summaries (history + turn prefix)
 *     that are merged
 *
 * The provider call is injected (`SummaryGenerator`) so the module is pure and
 * testable with a fake model. `createPiSummaryGenerator` wires the same request
 * to pi-ai's `completeSimple` when running in the real app.
 */

import type { Usage } from "../contracts/usage.ts";
import type { CompactionSettings, ResolvedCompactionSettings } from "./settings.ts";
import { resolveCompactionSettings } from "./settings.ts";
import {
  COMPACTION_SUMMARY_PREFIX,
  type CompactionDetails,
  type CompactionPreparation,
  type TranscriptMessage,
} from "./entries.ts";
import { estimateMessageTokens, type Tokenizer } from "./shouldCompact.ts";

// ============================================================================
// Prompts
// ============================================================================

export const SUMMARIZATION_SYSTEM_PROMPT =
  "You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.\n\n" +
  "Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.";

export const COMPACTION_SUMMARY_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

export const UPDATE_SUMMARIZATION_PROMPT = `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- If something is no longer relevant, you may remove it

Use this EXACT format:

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Constraints & Preferences
- [Preserve existing, add new ones discovered]

## Progress
### Done
- [x] [Include previously done items AND newly completed items]

### In Progress
- [ ] [Current work - update based on progress]

### Blocked
- [Current blockers - remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

export const TURN_PREFIX_SUMMARIZATION_PROMPT = `The messages above are earlier context from an ongoing conversation. Later messages are stored separately and do not need to be reconstructed.

Create a concise checkpoint of the user's request and the progress shown above. This checkpoint will be placed before the later messages so the conversation can continue with the necessary context.

## Original Request
[What did the user ask for?]

## Progress So Far
- [Key decisions and work completed in these messages]

## Context Needed to Continue
- [Information from these messages needed to understand the later work]

Only summarize information explicitly present above. Do not infer or recreate later messages.`;

/** Branch summaries stop after Next Steps (Pi branch format). */
export const BRANCH_SUMMARY_PROMPT = `Create a structured summary of this conversation branch for context when returning later.

Use this EXACT format:

## Goal
[What was the user trying to accomplish in this branch?]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Work that was started but not finished]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [What should happen next to continue this work]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

// ============================================================================
// File operation tracking
// ============================================================================

export interface FileOperations {
  read: Set<string>;
  written: Set<string>;
  edited: Set<string>;
}

export function createFileOps(): FileOperations {
  return { read: new Set(), written: new Set(), edited: new Set() };
}

function addFileOp(toolName: unknown, args: unknown, ops: FileOperations): void {
  if (typeof toolName !== "string" || !args || typeof args !== "object") return;
  const path = (args as { path?: unknown }).path;
  if (typeof path !== "string" || !path) return;
  if (toolName === "read") ops.read.add(path);
  else if (toolName === "write") ops.written.add(path);
  else if (toolName === "edit") ops.edited.add(path);
}

export function extractFileOpsFromMessage(message: TranscriptMessage, ops: FileOperations = createFileOps()): FileOperations {
  if (message.role === "toolResult") {
    const nested = (message as { nestedCalls?: { calls?: Array<{ name?: unknown; arguments?: unknown }> } }).nestedCalls;
    for (const call of nested?.calls ?? []) addFileOp(call?.name, call?.arguments, ops);
    return ops;
  }
  if (message.role !== "assistant" || !Array.isArray(message.content)) return ops;
  for (const block of message.content) {
    if (block && typeof block === "object" && (block as { type?: string }).type === "toolCall") {
      const call = block as { name?: unknown; arguments?: unknown };
      addFileOp(call.name, call.arguments, ops);
    }
  }
  return ops;
}

export function extractFileOps(messages: TranscriptMessage[], seed?: FileOperations): FileOperations {
  const ops = seed ?? createFileOps();
  for (const message of messages) extractFileOpsFromMessage(message, ops);
  return ops;
}

export function computeFileLists(ops: FileOperations): CompactionDetails {
  const modified = new Set([...ops.edited, ...ops.written]);
  const readFiles = [...ops.read].filter((file) => !modified.has(file)).sort();
  return { readFiles, modifiedFiles: [...modified].sort() };
}

export function formatFileOperations(readFiles: string[], modifiedFiles: string[]): string {
  const sections: string[] = [];
  if (readFiles.length > 0) sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
  if (modifiedFiles.length > 0) sections.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
  return sections.length > 0 ? `\n\n${sections.join("\n\n")}` : "";
}

// ============================================================================
// Serialization
// ============================================================================

/** Pi truncates each tool result to 2000 characters before summarizing. */
export const TOOL_RESULT_MAX_CHARS = 2000;

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && typeof block === "object" && (block as { type?: string }).type === "text")
    .map((block) => (block as { text?: string }).text ?? "")
    .join("");
}

function truncateForSummary(text: string, maxChars = TOOL_RESULT_MAX_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n[... ${text.length - maxChars} more characters truncated]`;
}

/**
 * Serialize messages as a transcript, not a conversation to continue. Thinking
 * blocks are deliberately omitted (Pi: replayed thinking may not match the live
 * context and can make the summary request larger than its input).
 */
export function serializeConversation(messages: TranscriptMessage[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    if (message.role === "user" || message.role === "custom") {
      const text = contentText(message.content);
      if (text) parts.push(`[User]: ${text}`);
      continue;
    }
    if (message.role === "assistant") {
      const toolCalls: string[] = [];
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (!block || typeof block !== "object") continue;
          if ((block as { type?: string }).type !== "toolCall") continue;
          const call = block as { name?: string; arguments?: unknown };
          let args = "";
          try {
            args = Object.entries((call.arguments ?? {}) as Record<string, unknown>)
              .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
              .join(", ");
          } catch {
            args = "[unserializable]";
          }
          toolCalls.push(`${call.name ?? "unknown"}(${args})`);
        }
      }
      const text = contentText(message.content);
      if (text) parts.push(`[Assistant]: ${text}`);
      if (toolCalls.length > 0) parts.push(`[Assistant tool calls]: ${toolCalls.join("; ")}`);
      continue;
    }
    if (message.role === "toolResult") {
      const text = contentText(message.content);
      if (text) parts.push(`[Tool result]: ${truncateForSummary(text)}`);
      continue;
    }
    if (message.role === "bashExecution") {
      const command = typeof message.command === "string" ? message.command : "";
      const output = typeof message.output === "string" ? message.output : "";
      if (command || output) {
        parts.push(`[Bash]: ${command}\n${truncateForSummary(output)}`);
      }
      continue;
    }
    if (message.role === "branchSummary" || message.role === "compactionSummary") {
      const summary = typeof message.summary === "string" ? message.summary : "";
      if (summary) parts.push(`[Summary]: ${summary}`);
    }
  }
  return parts.join("\n\n");
}

// ============================================================================
// Summary generation
// ============================================================================

export interface SummaryGenerationRequest {
  systemPrompt: string;
  promptText: string;
  /** Pi uses the model output limit; reduced by the caller when needed. */
  maxOutputTokens: number;
  signal?: AbortSignal;
  /** Always off for one-off summaries. */
  thinking: "off";
  /** Prompt-cache writes are pointless for a one-off summary. */
  cacheWrite: false;
}

export interface SummaryGenerationResult {
  text: string;
  usage?: Usage;
  stopReason?: string;
}

export type SummaryGenerator = (request: SummaryGenerationRequest) => Promise<SummaryGenerationResult>;

export interface GenerateSummaryOptions {
  messages: TranscriptMessage[];
  generate: SummaryGenerator;
  maxOutputTokens: number;
  previousSummary?: string;
  customInstructions?: string;
  signal?: AbortSignal;
}

export interface SummaryWithUsage {
  text: string;
  usage?: Usage;
}

function buildPrompt(
  messages: TranscriptMessage[],
  basePrompt: string,
  previousSummary?: string,
  customInstructions?: string,
): string {
  const conversation = serializeConversation(messages);
  let prompt = `<conversation>\n${conversation}\n</conversation>\n\n`;
  if (previousSummary) prompt += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`;
  prompt += basePrompt;
  if (customInstructions) prompt += `\n\nAdditional focus: ${customInstructions}`;
  return prompt;
}

export async function generateSummary(options: GenerateSummaryOptions): Promise<SummaryWithUsage> {
  const basePrompt = options.previousSummary ? UPDATE_SUMMARIZATION_PROMPT : COMPACTION_SUMMARY_PROMPT;
  const promptText = buildPrompt(
    options.messages,
    basePrompt,
    options.previousSummary,
    options.customInstructions,
  );
  const result = await options.generate({
    systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
    promptText,
    maxOutputTokens: options.maxOutputTokens,
    signal: options.signal,
    thinking: "off",
    cacheWrite: false,
  });
  assertSummaryResult(result, "Summarization");
  return { text: result.text, usage: result.usage };
}

export async function generateTurnPrefixSummary(options: GenerateSummaryOptions): Promise<SummaryWithUsage> {
  const conversation = serializeConversation(options.messages);
  let promptText = `# Conversation\n${conversation}\n\n# Instructions\n${TURN_PREFIX_SUMMARIZATION_PROMPT}`;
  if (options.customInstructions) promptText += `\n\nAdditional focus: ${options.customInstructions}`;
  const result = await options.generate({
    systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
    promptText,
    maxOutputTokens: options.maxOutputTokens,
    signal: options.signal,
    thinking: "off",
    cacheWrite: false,
  });
  assertSummaryResult(result, "Turn prefix summarization");
  return { text: result.text, usage: result.usage };
}

function assertSummaryResult(result: SummaryGenerationResult, label: string): void {
  if (result.stopReason === "error") throw new Error(`${label} failed: generation returned an error`);
  if (result.stopReason === "length") {
    throw new Error(`${label} failed: generation hit the token cap and the summary is incomplete`);
  }
  if (!result.text || !result.text.trim()) throw new Error(`${label} failed: empty summary`);
}

/** Pi merges split-turn summaries with this exact separator. */
export function mergeSplitSummaries(historySummary: string, turnPrefixSummary: string): string {
  return `${historySummary}\n\n---\n\n**Turn Context (split turn):**\n\n${turnPrefixSummary}`;
}

function addUsage(a: Usage | undefined, b: Usage | undefined): Usage | undefined {
  if (!a) return b;
  if (!b) return a;
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    cost: a.cost + b.cost,
  };
}

function emptyUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
}

export interface CompactionResult {
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  usage?: Usage;
  details: CompactionDetails;
}

export interface CompactPreparedOptions {
  generate: SummaryGenerator;
  maxOutputTokens: number;
  customInstructions?: string;
  signal?: AbortSignal;
}

/**
 * Generate the summary/summaries for a prepared compaction and append file
 * lists. Two summaries are produced when a single user-message span was split.
 */
export async function compactPrepared(
  preparation: CompactionPreparation,
  options: CompactPreparedOptions,
): Promise<CompactionResult> {
  const common = {
    generate: options.generate,
    maxOutputTokens: options.maxOutputTokens,
    customInstructions: options.customInstructions,
    signal: options.signal,
  };

  let summary: string;
  let usage: Usage | undefined;
  if (preparation.isSplitTurn && preparation.turnPrefixMessages.length > 0) {
    let historyText = preparation.previousSummary ?? "No prior history.";
    let historyUsage: Usage | undefined;
    if (preparation.messagesToSummarize.length > 0) {
      const history = await generateSummary({
        ...common,
        messages: preparation.messagesToSummarize,
        previousSummary: preparation.previousSummary,
      });
      historyText = history.text;
      historyUsage = history.usage;
    }
    const prefix = await generateTurnPrefixSummary({
      ...common,
      messages: preparation.turnPrefixMessages,
    });
    summary = mergeSplitSummaries(historyText, prefix.text);
    usage = addUsage(historyUsage, prefix.usage);
  } else {
    const history = await generateSummary({
      ...common,
      messages: preparation.messagesToSummarize,
      previousSummary: preparation.previousSummary,
    });
    summary = history.text;
    usage = history.usage;
  }

  const ops = extractFileOps(preparation.messagesToSummarize);
  if (preparation.isSplitTurn) extractFileOps(preparation.turnPrefixMessages, ops);
  const { readFiles, modifiedFiles } = computeFileLists(ops);
  summary += formatFileOperations(readFiles, modifiedFiles);

  return {
    summary,
    firstKeptEntryId: preparation.firstKeptEntryId,
    tokensBefore: preparation.tokensBefore,
    usage: usage ?? emptyUsage(),
    details: { readFiles, modifiedFiles },
  };
}

// ============================================================================
// Message-level compaction (agent runtime)
// ============================================================================

export interface MessageCut {
  /** Messages before the split-turn start (may be empty). */
  history: TranscriptMessage[];
  /** Early part of the split user-message span; empty when not split. */
  turnPrefix: TranscriptMessage[];
  /** Messages kept verbatim, starting at a valid cut point. */
  keep: TranscriptMessage[];
  isSplitTurn: boolean;
}

function isCutPoint(message: TranscriptMessage): boolean {
  return (
    message.role === "user" ||
    message.role === "assistant" ||
    message.role === "bashExecution" ||
    message.role === "custom" ||
    message.role === "branchSummary" ||
    message.role === "compactionSummary"
  );
}

function isTurnStart(message: TranscriptMessage): boolean {
  return (
    message.role === "user" ||
    message.role === "bashExecution" ||
    message.role === "custom" ||
    message.role === "branchSummary" ||
    message.role === "compactionSummary"
  );
}

/**
 * Message-level cut walking for the live agent transcript. Tool results are
 * never cut points, so a tool call/result span always stays together.
 */
export function findMessageCut(
  messages: TranscriptMessage[],
  keepRecentTokens: number,
  tokenizer?: Tokenizer,
): MessageCut {
  const cutPoints: number[] = [];
  for (let i = 0; i < messages.length; i++) if (isCutPoint(messages[i])) cutPoints.push(i);
  if (cutPoints.length === 0) return { history: [], turnPrefix: [], keep: messages.slice(), isSplitTurn: false };

  let accumulated = 0;
  let cutIndex = cutPoints[0];
  for (let i = messages.length - 1; i >= 0; i--) {
    const tokens = estimateMessageTokens(messages[i], tokenizer);
    if (tokens === 0) continue;
    accumulated += tokens;
    if (accumulated >= keepRecentTokens) {
      cutIndex = cutPoints.find((candidate) => candidate >= i) ?? cutPoints[cutPoints.length - 1];
      break;
    }
  }

  // Cut points are only user/assistant/... (never toolResult). Defensively walk
  // back if a boundary would still start the kept window with an orphan tool
  // result, so a tool-call/result span is never split across the cut.
  while (cutIndex > 0 && messages[cutIndex]?.role === "toolResult") {
    cutIndex--;
  }

  const startsTurn = isTurnStart(messages[cutIndex]);
  let turnStart = -1;
  for (let i = cutIndex; i >= 0; i--) {
    if (isTurnStart(messages[i])) {
      turnStart = i;
      break;
    }
  }
  const isSplitTurn = !startsTurn && turnStart !== -1;
  return {
    history: messages.slice(0, isSplitTurn ? turnStart : cutIndex),
    turnPrefix: isSplitTurn ? messages.slice(turnStart, cutIndex) : [],
    keep: messages.slice(cutIndex),
    isSplitTurn,
  };
}

export interface CompactMessagesOptions {
  settings: CompactionSettings | ResolvedCompactionSettings;
  generate: SummaryGenerator;
  maxOutputTokens: number;
  tokenizer?: Tokenizer;
  customInstructions?: string;
  signal?: AbortSignal;
}

export interface CompactMessagesResult {
  summary: string;
  tokensBefore: number;
  tokensAfter: number;
  firstKeptMessageIndex: number;
  usage: Usage;
  details: CompactionDetails;
  isSplitTurn: boolean;
}

function findPreviousSummary(messages: TranscriptMessage[]): string | undefined {
  for (const message of messages) {
    if (message.role !== "user") continue;
    const text = contentText(message.content);
    if (text.startsWith(COMPACTION_SUMMARY_PREFIX)) return text.slice(COMPACTION_SUMMARY_PREFIX.length);
  }
  return undefined;
}

/** Compact a live message array; returns the summary pieces plus accounting. */
export async function compactMessages(
  messages: TranscriptMessage[],
  options: CompactMessagesOptions,
): Promise<CompactMessagesResult> {
  const settings =
    "mask" in options.settings && "summarize" in options.settings && !("modelOverrides" in options.settings)
      ? (options.settings as ResolvedCompactionSettings)
      : resolveCompactionSettings(options.settings as CompactionSettings);

  const previousSummary = findPreviousSummary(messages);
  const cut = findMessageCut(messages, settings.keepRecentTokens, options.tokenizer);
  const firstKeptMessageIndex = messages.length - cut.keep.length;
  const tokensBefore = messages.reduce((sum, message) => sum + estimateMessageTokens(message, options.tokenizer), 0);

  let summary: string;
  let usage: Usage | undefined;
  if (cut.isSplitTurn && cut.turnPrefix.length > 0) {
    let historyText = previousSummary ?? "No prior history.";
    let historyUsage: Usage | undefined;
    if (cut.history.length > 0) {
      const history = await generateSummary({
        messages: cut.history,
        generate: options.generate,
        maxOutputTokens: options.maxOutputTokens,
        previousSummary,
        customInstructions: options.customInstructions,
        signal: options.signal,
      });
      historyText = history.text;
      historyUsage = history.usage;
    }
    const prefix = await generateTurnPrefixSummary({
      messages: cut.turnPrefix,
      generate: options.generate,
      maxOutputTokens: options.maxOutputTokens,
      customInstructions: options.customInstructions,
      signal: options.signal,
    });
    summary = mergeSplitSummaries(historyText, prefix.text);
    usage = addUsage(historyUsage, prefix.usage);
  } else {
    const history = await generateSummary({
      messages: cut.history,
      generate: options.generate,
      maxOutputTokens: options.maxOutputTokens,
      previousSummary,
      customInstructions: options.customInstructions,
      signal: options.signal,
    });
    summary = history.text;
    usage = history.usage;
  }

  const ops = extractFileOps(cut.history);
  if (cut.isSplitTurn) extractFileOps(cut.turnPrefix, ops);
  const { readFiles, modifiedFiles } = computeFileLists(ops);
  summary += formatFileOperations(readFiles, modifiedFiles);

  const tokensAfter =
    messages.slice(0, firstKeptMessageIndex).length === 0
      ? estimateMessageTokens({ role: "user", content: summary }, options.tokenizer) +
        cut.keep.reduce((sum, message) => sum + estimateMessageTokens(message, options.tokenizer), 0)
      : estimateMessageTokens({ role: "user", content: summary }, options.tokenizer) +
        cut.keep.reduce((sum, message) => sum + estimateMessageTokens(message, options.tokenizer), 0);

  return {
    summary,
    tokensBefore,
    tokensAfter,
    firstKeptMessageIndex,
    usage: usage ?? emptyUsage(),
    details: { readFiles, modifiedFiles },
    isSplitTurn: cut.isSplitTurn,
  };
}

// ============================================================================
// pi-ai adapter
// ============================================================================

export interface PiSummaryModelLike {
  id?: string;
  provider?: string;
  maxTokens?: number;
  contextWindow?: number;
  [key: string]: unknown;
}

export interface PiSummaryGeneratorOptions {
  apiKey?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  signal?: AbortSignal;
}

function normalizePiUsage(usage: unknown): Usage | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const raw = usage as {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    cost?: number | { total?: number; totalCost?: number };
  };
  const cost =
    typeof raw.cost === "number"
      ? raw.cost
      : typeof raw.cost?.total === "number"
        ? raw.cost.total
        : typeof raw.cost?.totalCost === "number"
          ? raw.cost.totalCost
          : 0;
  return {
    input: raw.input ?? 0,
    output: raw.output ?? 0,
    cacheRead: raw.cacheRead ?? 0,
    cacheWrite: raw.cacheWrite ?? 0,
    cost,
  };
}

/**
 * Wire `SummaryGenerator` to pi-ai's `completeSimple`. Thinking is off (no
 * `reasoning` option) and prompt-cache writes are disabled
 * (`cacheRetention: "none"`), matching Pi's `completeSummarization`.
 */
export function createPiSummaryGenerator(
  model: PiSummaryModelLike,
  generatorOptions: PiSummaryGeneratorOptions = {},
): SummaryGenerator {
  return async (request) => {
    const { completeSimple } = await import("@earendil-works/pi-ai/compat");
    const response = await completeSimple(
      model as never,
      {
        systemPrompt: request.systemPrompt,
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: request.promptText }],
            timestamp: Date.now(),
          },
        ],
      },
      {
        maxTokens: request.maxOutputTokens,
        cacheRetention: "none",
        signal: request.signal ?? generatorOptions.signal,
        apiKey: generatorOptions.apiKey,
        headers: generatorOptions.headers,
        env: generatorOptions.env,
      } as never,
    );
    const content = response.content as Array<{ type: string; text?: string }>;
    if (content.some((block) => block.type === "toolCall")) {
      throw new Error("Summarization attempted to call a tool");
    }
    const text = content
      .filter((block) => block.type === "text")
      .map((block) => block.text ?? "")
      .join("");
    return {
      text,
      usage: normalizePiUsage(response.usage),
      stopReason: response.stopReason,
    };
  };
}