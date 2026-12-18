/**
 * Compaction trigger + token accounting.
 *
 * Pi 1.6.1 uses a conservative chars/4 estimate. Phase 1 deliberately upgrades
 * the estimator to js-tiktoken `o200k_base` (MIT) and reconciles it with the
 * provider's real usage from the last assistant response. The trigger itself is
 * still exactly Pi's:
 *
 *     contextTokens > contextWindow - reserveTokens
 */

import { getEncoding, type Tiktoken } from "js-tiktoken";
import type { CompactionSettings, ResolvedCompactionSettings } from "./settings.ts";
import { resolveCompactionSettings } from "./settings.ts";

export interface UsageLike {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** Pi's native aggregate. Combined with the component sum via max. */
  totalTokens?: number;
  /** Contract Usage uses a number; Pi uses an object. Both are accepted. */
  cost?: number | { total?: number };
}

export interface TokenizableContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  name?: string;
  arguments?: unknown;
}

export interface TokenizableMessage {
  role: string;
  content?: string | TokenizableContentBlock[];
  usage?: UsageLike;
  stopReason?: string;
  errorMessage?: string;
  command?: string;
  output?: string;
  summary?: string;
  sections?: Record<string, string | undefined>;
  toolsAdded?: unknown;
  nestedCalls?: { calls?: Array<{ name?: string; arguments?: unknown }> };
  [key: string]: unknown;
}

export interface Tokenizer {
  encode(text: string): number[];
}

export interface ContextUsageEstimate {
  tokens: number;
  /** Tokens from the last real provider usage (0 when none). */
  usageTokens: number;
  /** Tokens estimated for messages after the usage anchor. */
  trailingTokens: number;
  lastUsageIndex: number | null;
  /** True when no real usage anchored the estimate. */
  estimatedOnly: boolean;
}

export interface UsageReconciliation {
  estimatedTokens: number;
  usageTokens: number;
  driftTokens: number;
  driftRatio: number;
  withinTolerance: boolean;
}

/** Pi counts an image as ~4800 chars (~1200 tokens). */
export const ESTIMATED_IMAGE_TOKENS = 1200;

let cachedEncoder: Tiktoken | null = null;

/** Lazily load the o200k_base BPE (large vocabulary; load once per process). */
export function getO200kTokenizer(): Tokenizer {
  if (!cachedEncoder) cachedEncoder = getEncoding("o200k_base");
  return cachedEncoder;
}

/** Test hook: inject a deterministic encoder or reset the cache. */
export function setTokenizerForTesting(tokenizer: Tokenizer | null): void {
  cachedEncoder = tokenizer as Tiktoken | null;
}

export function estimateTextTokens(text: string, tokenizer: Tokenizer = getO200kTokenizer()): number {
  if (!text) return 0;
  return tokenizer.encode(text).length;
}

function blockToText(block: TokenizableContentBlock): string {
  if (block.type === "text") return block.text ?? "";
  if (block.type === "thinking") return block.thinking ?? "";
  if (block.type === "toolCall") {
    let args = "";
    try {
      args = JSON.stringify(block.arguments ?? {});
    } catch {
      args = "[unserializable arguments]";
    }
    return `${block.name ?? ""}${args}`;
  }
  return "";
}

function contentToText(content: string | TokenizableContentBlock[] | undefined): string {
  if (content === undefined || content === null) return "";
  if (typeof content === "string") return content;
  let text = "";
  for (const block of content) {
    if (block && block.type === "image") {
      // Represented as tokens for the estimate, not characters.
      text += "x".repeat(ESTIMATED_IMAGE_TOKENS * 4);
      continue;
    }
    text += blockToText(block);
  }
  return text;
}

/** Canonical text used for token estimation (thinking included, as Pi does). */
export function messageTextForTokens(message: TokenizableMessage): string {
  switch (message.role) {
    case "system": {
      let text = contentToText(message.content as string | TokenizableContentBlock[] | undefined);
      if (message.sections) {
        for (const section of Object.values(message.sections)) {
          if (section) text += section;
        }
      }
      if (message.toolsAdded !== undefined) {
        try {
          text += JSON.stringify(message.toolsAdded);
        } catch {
          /* ignore unserializable prompt metadata */
        }
      }
      return text;
    }
    case "user":
    case "custom":
    case "toolResult":
      return contentToText(message.content as string | TokenizableContentBlock[] | undefined);
    case "assistant": {
      let text = contentToText(message.content as string | TokenizableContentBlock[] | undefined);
      if (message.nestedCalls?.calls) {
        for (const call of message.nestedCalls.calls) {
          try {
            text += `${call.name ?? ""}${JSON.stringify(call.arguments ?? {})}`;
          } catch {
            /* ignore */
          }
        }
      }
      return text;
    }
    case "bashExecution":
      return `${message.command ?? ""}${message.output ?? ""}`;
    case "branchSummary":
    case "compactionSummary":
      return message.summary ?? "";
    default:
      return contentToText(message.content as string | TokenizableContentBlock[] | undefined);
  }
}

export function estimateMessageTokens(
  message: TokenizableMessage,
  tokenizer: Tokenizer = getO200kTokenizer(),
): number {
  return estimateTextTokens(messageTextForTokens(message), tokenizer);
}

/** Pi's context-token aggregate, tolerant of both contract and Pi usage shapes. */
export function calculateContextTokens(usage: UsageLike | undefined): number {
  if (!usage) return 0;
  const total =
    typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens) && usage.totalTokens > 0
      ? usage.totalTokens
      : 0;
  const sum =
    (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  const tokens = Math.max(total, Number.isFinite(sum) ? sum : 0);
  return tokens > 0 ? tokens : 0;
}

function hasUsableUsage(message: TokenizableMessage): boolean {
  if (message.role !== "assistant") return false;
  if (message.stopReason === "aborted" || message.stopReason === "error") return false;
  return calculateContextTokens(message.usage) > 0;
}

export function findLastAssistantUsage(
  messages: TokenizableMessage[],
): { usage: UsageLike; index: number } | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (hasUsableUsage(messages[i])) {
      return { usage: messages[i].usage as UsageLike, index: i };
    }
  }
  return undefined;
}

/**
 * Estimate context tokens, anchoring on the last real provider usage and
 * estimating only the trailing messages. Without usage, estimate everything.
 */
export function estimateContextTokens(
  messages: TokenizableMessage[],
  tokenizer: Tokenizer = getO200kTokenizer(),
): ContextUsageEstimate {
  const anchor = findLastAssistantUsage(messages);
  if (!anchor) {
    let estimated = 0;
    for (const message of messages) estimated += estimateMessageTokens(message, tokenizer);
    return {
      tokens: estimated,
      usageTokens: 0,
      trailingTokens: estimated,
      lastUsageIndex: null,
      estimatedOnly: true,
    };
  }

  const usageTokens = calculateContextTokens(anchor.usage);
  let trailingTokens = 0;
  for (let i = anchor.index + 1; i < messages.length; i++) {
    trailingTokens += estimateMessageTokens(messages[i], tokenizer);
  }
  return {
    tokens: usageTokens + trailingTokens,
    usageTokens,
    trailingTokens,
    lastUsageIndex: anchor.index,
    estimatedOnly: false,
  };
}

/**
 * Compare a tiktoken estimate against real provider usage. This is the
 * "对账" step: it is exposed so the agent can log drift and so tests can pin
 * behaviour instead of silently trusting one estimator.
 */
export function reconcileWithUsage(
  estimatedTokens: number,
  usage: UsageLike | undefined,
  toleranceRatio = 0.05,
  toleranceAbsolute = 256,
): UsageReconciliation {
  const usageTokens = calculateContextTokens(usage);
  const driftTokens = Math.abs(estimatedTokens - usageTokens);
  const driftRatio = usageTokens === 0 ? (estimatedTokens === 0 ? 0 : 1) : driftTokens / usageTokens;
  return {
    estimatedTokens,
    usageTokens,
    driftTokens,
    driftRatio,
    withinTolerance: driftTokens <= Math.max(toleranceAbsolute, usageTokens * toleranceRatio),
  };
}

export type CompactionCheckpoint =
  | "after-tool"
  | "before-assistant"
  | "before-user-prompt"
  | "overflow-recovery"
  | "manual";

export interface CompactionCheckInput {
  contextTokens: number;
  contextWindow: number;
  settings: CompactionSettings | ResolvedCompactionSettings;
  checkpoint: CompactionCheckpoint;
  /** Set false for `compaction.enabled=false`. */
  enabled?: boolean;
}

export interface CompactionCheckResult {
  shouldCompact: boolean;
  checkpoint: CompactionCheckpoint;
  contextTokens: number;
  contextWindow: number;
  reserveTokens: number;
  /** Budget that triggered the check; useful for logging. */
  threshold: number;
}

function isResolved(
  settings: CompactionSettings | ResolvedCompactionSettings,
): settings is ResolvedCompactionSettings {
  return "mask" in settings && "summarize" in settings && !("modelOverrides" in settings);
}

/**
 * Pi trigger: `contextTokens > contextWindow - reserveTokens`.
 *
 * Checkpoints are recorded because Phase 1 requires the same four opportunities
 * as Pi: after tools, before the next assistant response, before a new user
 * prompt, and one compact-and-retry after an overflow.
 */
export function checkCompactionAt(input: CompactionCheckInput): CompactionCheckResult {
  const settings = isResolved(input.settings)
    ? input.settings
    : resolveCompactionSettings(input.settings as CompactionSettings);
  const threshold = input.contextWindow - settings.reserveTokens;
  const enabled = input.enabled !== false && settings.enabled;
  return {
    shouldCompact: enabled && input.contextTokens > threshold,
    checkpoint: input.checkpoint,
    contextTokens: input.contextTokens,
    contextWindow: input.contextWindow,
    reserveTokens: settings.reserveTokens,
    threshold,
  };
}

export function shouldCompact(
  contextTokens: number,
  contextWindow: number,
  settings: CompactionSettings | ResolvedCompactionSettings,
): boolean {
  return checkCompactionAt({
    contextTokens,
    contextWindow,
    settings,
    checkpoint: "before-assistant",
  }).shouldCompact;
}

/** Heuristic used to pick the one compact-and-retry recovery attempt. */
export function isContextOverflowError(message: string | undefined): boolean {
  if (!message) return false;
  return /context.{0,20}(window|length|limit)|maximum context|too many tokens|prompt is too long|exceeds.{0,20}(context|token)/i.test(
    message,
  );
}