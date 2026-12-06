/**
 * Wave 6 generation turn.
 *
 * Uses pi-agent-core's `Agent` as the turn owner and its low-level
 * `agentLoop()` as the executor. Events are forwarded to the UI so streamed
 * text deltas can be rendered incrementally; the final assistant message is
 * returned for transcript/usage accounting.
 *
 * Q4 orchestration (OA-GAP-Q4-20261206): when the caller supplies `queues`
 * and/or `compaction`, the live turn stops bypassing the Pi orchestration
 * order that `WaveAgent` (agent.ts) implements for the library surface:
 *   1. pre-turn compaction check (before-user-prompt checkpoint),
 *   2. `prepareNextTurn` — compaction check first, then the loop polls
 *      steering (Pi order: prepareNextTurn -> getSteeringMessages),
 *   3. follow-ups are drained by the loop when the agent would otherwise
 *      stop, opening a new turn inside the same run,
 *   4. a provider context-overflow ends the run into exactly one
 *      compact-and-retry; a second overflow terminates with the provider
 *      error message delivered through the normal event stream.
 * Without those options the turn behaves exactly as before (SR Stop/Retry
 * semantics in the Wave3 shell rely on the unchanged event/result shape).
 * Session-entry-level compaction persistence lives in
 * `compactSessionBeforePrompt` below (the Wave3 shell calls it before a new
 * user prompt so the `compaction` entry lands in SessionManager/JSONL).
 *
 * Ownership: agent loop wiring (Wave 6).
 */

import {
  Agent,
  agentLoop,
  agentLoopContinue,
  type AgentEvent,
  type AgentLoopConfig,
  type AgentMessage,
  type AgentTool,
  type StreamFn,
} from "@earendil-works/pi-agent-core";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import type { Model } from "@earendil-works/pi-ai";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";

import { adaptTool } from "./agent.ts";
import type { AgentQueues } from "./queues.ts";
import type { Tool } from "../contracts/tool.ts";
import type { Usage } from "../contracts/usage.ts";
import {
  COMPACTION_SUMMARY_PREFIX,
  createCompactionEntry,
  prepareCompaction,
  type CompactionDetails,
  type CompactionEntry,
  type SessionEntry,
  type TranscriptMessage,
} from "../compaction/entries.ts";
import { maskMessages } from "../compaction/mask.ts";
import {
  DEFAULT_COMPACTION_SETTINGS,
  compactionModelKey,
  resolveCompactionSettings,
  type CompactionSettings,
  type ResolvedCompactionSettings,
} from "../compaction/settings.ts";
import {
  estimateContextTokens,
  isContextOverflowError,
  shouldCompact as shouldCompactAtThreshold,
  type CompactionCheckpoint,
} from "../compaction/shouldCompact.ts";
import {
  compactMessages,
  compactPrepared,
  type CompactionResult,
  type SummaryGenerator,
} from "../compaction/summarize.ts";

export interface GenerationCompactionOptions {
  /** Model context window in tokens (threshold = window - reserveTokens). */
  contextWindow: number;
  /** Output budget for summary calls; defaults to the model ceiling. */
  maxOutputTokens?: number;
  settings?: CompactionSettings;
  /**
   * Summary generator. When omitted, only deterministic masking can run;
   * the Wave3 shell always supplies a gateway-backed generator (see
   * `createStreamFnSummaryGenerator`), so summaries never bypass Worker
   * `/api/proxy`.
   */
  generate?: SummaryGenerator;
  /** Defaults to true. `false` disables every compaction checkpoint. */
  enabled?: boolean;
}

export interface GenerationCompactionOutcome {
  type: "compaction";
  mode: "mask" | "summary" | "mask+summary";
  checkpoint: CompactionCheckpoint;
  tokensBefore: number;
  tokensAfter: number;
  usage?: Usage;
  details?: CompactionDetails;
  firstKeptMessageIndex?: number;
}

/**
 * Outcome of resolving a requested thinking level against a model's
 * pi-ai capability surface (OA-GAP-Q5). `clamped` is the structured,
 * non-silent signal: when true the caller must surface the fallback.
 */
export interface ThinkingLevelResolution {
  requested: ModelThinkingLevel;
  resolved: ModelThinkingLevel;
  supported: ModelThinkingLevel[];
  clamped: boolean;
}

export function resolveThinkingLevel(
  model: Model<any>,
  requested: ModelThinkingLevel | undefined,
): ThinkingLevelResolution {
  const req: ModelThinkingLevel = requested ?? "off";
  const supported = getSupportedThinkingLevels(model);
  const resolved = clampThinkingLevel(model, req);
  return { requested: req, resolved, supported, clamped: resolved !== req };
}

export interface GenerationTurnInput {
  model: Model<any>;
  systemPrompt: string;
  /** Messages before the new user prompt (from the session manager). */
  messages: AgentMessage[];
  prompt: AgentMessage;
  apiKey: string;
  streamFn: StreamFn;
  onEvent: (event: AgentEvent) => void;
  /** Ask-mode gate. The UI must pass approvalBeforeToolCall(controller) here;
   *  a tool call without a human decision is blocked, not executed. */
  beforeToolCall?: NonNullable<AgentLoopConfig["beforeToolCall"]>;
  signal?: AbortSignal;
  /** Contract tools (e.g. ToolLoop.asTool()) or native Pi tools for this turn. */
  tools?: readonly (AgentTool<any> | Tool)[];
  /**
   * Live tool source, re-read before the first request and at every
   * `prepareNextTurn` boundary (OA-GAP-Q1 dynamic assembly). When the
   * assembled set changed — an MCP server connected/refreshed/removed
   * mid-run, a tool was registered — the replacement context reaches the
   * next model request in this same run, mirroring Pi's dynamic tool
   * loading. Takes precedence over `tools` when both are supplied.
   */
  getTools?: () => readonly (AgentTool<any> | Tool)[];
  /**
   * Q4: shared steering/follow-up queues (Wave3 `services.queues`). When
   * present, the loop drains steering at turn boundaries and follow-ups
   * when it would otherwise stop.
   */
  queues?: AgentQueues<AgentMessage>;
  /** Q4: compaction thresholds/settings for the pre-turn, in-loop and
   *  overflow-recovery checkpoints. */
  compaction?: GenerationCompactionOptions;
  /** Q4: notified for every compaction that actually changed the context. */
  onCompaction?: (outcome: GenerationCompactionOutcome) => void;
  /**
   * OA-GAP-Q5: requested thinking level. Optional by design — absent means
   * `"off"`, byte-identical to the pre-Q5 behaviour (the Q1/Q4
   * coordination surface; see reports/oa-gap-q5-20261206.md). Resolved
   * through pi-ai `clampThinkingLevel` against the model's own capability.
   */
  thinkingLevel?: ModelThinkingLevel;
  /** Fired once when the requested level had to be clamped/fallen back. Never silent. */
  onThinkingLevelResolved?: (resolution: ThinkingLevelResolution) => void;
}


interface ContextCompactionResult {
  messages: AgentMessage[];
  outcome: GenerationCompactionOutcome;
}

function modelMaxOutputTokens(model: Model<any>, override?: number): number {
  if (override && override > 0) return override;
  const maxTokens = (model as { maxTokens?: number }).maxTokens;
  return typeof maxTokens === "number" && maxTokens > 0 ? maxTokens : 8192;
}

function resolveTurnSettings(
  input: GenerationTurnInput,
): ResolvedCompactionSettings | undefined {
  if (!input.compaction || input.compaction.enabled === false) return undefined;
  return resolveCompactionSettings(
    input.compaction.settings ?? (DEFAULT_COMPACTION_SETTINGS as CompactionSettings),
    compactionModelKey(
      (input.model as { provider?: string }).provider ?? "unknown",
      (input.model as { id?: string }).id ?? "unknown",
    ),
  );
}

/**
 * One compaction checkpoint over a message array (mask first, then summary
 * if still over budget). Mirrors `WaveAgent.compactNow` semantics for the
 * live-turn surface; returns undefined when nothing changed so callers keep
 * the original context untouched (fail-open).
 */
async function compactContextMessages(
  messages: AgentMessage[],
  checkpoint: CompactionCheckpoint,
  settings: ResolvedCompactionSettings,
  options: Required<Pick<GenerationCompactionOptions, "contextWindow">> &
    GenerationCompactionOptions,
  maxOutputTokens: number,
  signal: AbortSignal | undefined,
): Promise<ContextCompactionResult | undefined> {
  if (!settings.enabled) return undefined;
  const contextWindow = options.contextWindow;
  const threshold = contextWindow - settings.reserveTokens;
  const tokensBefore = estimateContextTokens(messages as unknown as TranscriptMessage[]).tokens;
  if (checkpoint !== "overflow-recovery" && tokensBefore <= threshold) return undefined;

  const system = messages.filter((message) => message.role === "system");
  let working = messages.filter((message) => message.role !== "system") as unknown as TranscriptMessage[];
  let mode: "mask" | "summary" | "mask+summary" | undefined;
  if (settings.mask.enabled) {
    const masked = maskMessages(working, settings.mask);
    if (masked.stats.maskedCount > 0) {
      working = masked.messages;
      mode = "mask";
    }
  }

  const maskedTokens = estimateContextTokens([
    ...(system as unknown as TranscriptMessage[]),
    ...working,
  ]).tokens;
  let summaryUsage: Usage | undefined;
  let details: CompactionDetails | undefined;
  let firstKeptMessageIndex: number | undefined;

  if (maskedTokens > threshold && settings.summarize.enabled && options.generate) {
    try {
      const result = await compactMessages(working, {
        settings,
        generate: options.generate,
        maxOutputTokens,
        signal,
      });
      const summaryMessage = {
        role: "user",
        content: `${COMPACTION_SUMMARY_PREFIX}${result.summary}`,
        timestamp: Date.now(),
      } as unknown as TranscriptMessage;
      working = [summaryMessage, ...working.slice(result.firstKeptMessageIndex)];
      summaryUsage = result.usage;
      details = result.details;
      firstKeptMessageIndex = result.firstKeptMessageIndex;
      mode = mode === "mask" ? "mask+summary" : "summary";
    } catch {
      // Keep the deterministic mask (if any) and continue the run instead of
      // breaking the turn over a summarization failure.
      if (!mode) return undefined;
    }
  }

  if (!mode) return undefined;
  const next = [...system, ...working] as unknown as AgentMessage[];
  const tokensAfter = estimateContextTokens(next as unknown as TranscriptMessage[]).tokens;
  return {
    messages: next,
    outcome: {
      type: "compaction",
      mode,
      checkpoint,
      tokensBefore,
      tokensAfter,
      ...(summaryUsage ? { usage: summaryUsage } : {}),
      ...(details ? { details } : {}),
      ...(firstKeptMessageIndex !== undefined ? { firstKeptMessageIndex } : {}),
    },
  };
}

function isContextOverflow(messages: AgentMessage[]): boolean {
  const last = messages[messages.length - 1];
  if (!last || last.role !== "assistant") return false;
  const assistant = last as { stopReason?: string; errorMessage?: string };
  return assistant.stopReason === "error" && isContextOverflowError(assistant.errorMessage);
}

export async function runGenerationTurn(input: GenerationTurnInput): Promise<AgentMessage[]> {
  // The App passes frozen contract tools (ToolLoop.asTool()); pi-agent-core
  // needs its own AgentTool shape for execution and tool declarations.
  const adaptAll = (list: readonly (AgentTool<any> | Tool)[]): AgentTool<any>[] =>
    list.map((tool) => ("paramsSchema" in tool ? adaptTool(tool) : tool));
  let tools = adaptAll(input.getTools?.() ?? input.tools ?? []);
  const signatureOf = (list: readonly AgentTool<any>[]): string =>
    list
      .map((tool) => `${tool.name}\n${tool.description}\n${JSON.stringify(tool.parameters ?? {})}`)
      .join("\n---\n");
  let toolSignature = signatureOf(tools);
  // AgentLoop context carries system messages inside the transcript; pi-ai's
  // default convertToLlm promotes them to LLM system messages.
  let messages =
    input.messages[0]?.role === "system"
      ? input.messages.slice()
      : [
          {
            role: "system",
            content: [{ type: "text", text: input.systemPrompt }],
            timestamp: Date.now(),
          } as AgentMessage,
          ...input.messages,
        ];

  // OA-GAP-Q5 + Q1/Q4 coordination: the resolved level replaces the former
  //恒 `thinkingLevel: "off"` literal. With no input the resolution is
  // exactly "off" (Q4's no-input verbatim contract holds); with a request
  // pi-ai clamps it to the model's supported set and the fallback is
  // reported through the callback instead of being swallowed.
  const thinkingResolution = resolveThinkingLevel(input.model, input.thinkingLevel);
  if (thinkingResolution.clamped) input.onThinkingLevelResolved?.(thinkingResolution);

  const agent = new Agent({
    initialState: {
      systemPrompt: input.systemPrompt,
      model: input.model,
      thinkingLevel: thinkingResolution.resolved,
      messages,
      tools,
    },
    streamFn: input.streamFn,
    getApiKey: () => input.apiKey,
  });

  // Q4 pre-turn checkpoint: a long prior transcript compacts (mask/summary)
  // before the provider is called, mirroring WaveAgent.prompt()'s
  // compactBefore("before-user-prompt"). The prompt itself stays the last
  // message: compaction keeps the recent tail and prepends the summary.
  const compactionSettings = resolveTurnSettings(input);
  const maxOutputTokens = modelMaxOutputTokens(input.model, input.compaction?.maxOutputTokens);
  if (compactionSettings && input.compaction) {
    const preTurn = await compactContextMessages(
      [...messages, input.prompt],
      "before-user-prompt",
      compactionSettings,
      input.compaction,
      maxOutputTokens,
      input.signal,
    );
    if (preTurn) {
      input.onCompaction?.(preTurn.outcome);
      messages = preTurn.messages.slice(0, -1);
    }
  }

  const config: AgentLoopConfig = {
    model: input.model,
    // OA-GAP-Q5: this turn drives `agentLoop()` directly (not Agent.prompt),
    // so Agent.createLoopConfig's reasoning derivation never runs here. The
    // resolved level must be forwarded explicitly or it would silently
    // stay off — `undefined` for off, the level itself otherwise.
    reasoning: thinkingResolution.resolved === "off" ? undefined : thinkingResolution.resolved,
    convertToLlm: agent.convertToLlm,
    transformContext: agent.transformContext,
    getApiKey: agent.getApiKey,
    onPayload: agent.onPayload,
    onResponse: agent.onResponse,
    onProviderStreamEvent: agent.onProviderStreamEvent,
    transport: agent.transport,
    ...(input.beforeToolCall ? { beforeToolCall: input.beforeToolCall } : {}),
    ...(input.queues
      ? {
          getSteeringMessages: async () => input.queues!.drainSteering(),
          getFollowUpMessages: async () => input.queues!.drainFollowUps(),
        }
      : {}),
  };
  // Single composite prepareNextTurn (T2): Q1 live-tool refresh runs first,
  // then Q4's in-loop compaction check on the same turn boundary. The one
  // return carries both the refreshed tools and the compacted messages.
  // Steering/follow-up polling stays a separate slot (Pi order).
  if (input.getTools || (compactionSettings && input.compaction)) {
    config.prepareNextTurn = async (turn) => {
      let toolsChanged = false;
      if (input.getTools) {
        const refreshed = adaptAll(input.getTools());
        const signature = signatureOf(refreshed);
        if (signature !== toolSignature) {
          toolSignature = signature;
          tools = refreshed;
          agent.state.tools = refreshed;
          toolsChanged = true;
        }
      }
      let messages = turn.context.messages;
      let compacted = false;
      if (compactionSettings && input.compaction) {
        const checkpoint: CompactionCheckpoint =
          turn.context.messages[turn.context.messages.length - 1]?.role === "toolResult"
            ? "after-tool"
            : "before-assistant";
        const result = await compactContextMessages(
          turn.context.messages,
          checkpoint,
          compactionSettings,
          input.compaction,
          maxOutputTokens,
          input.signal,
        );
        if (result) {
          input.onCompaction?.(result.outcome);
          messages = result.messages;
          compacted = true;
        }
      }
      if (!toolsChanged && !compacted) return undefined;
      return { context: { ...turn.context, messages, tools } };
    };
  }

  const stream = agentLoop(
    [input.prompt],
    { messages, tools },
    config,
    input.signal,
    input.streamFn,
  );
  for await (const event of stream) input.onEvent(event);
  let produced = await stream.result();

  // Q4 overflow recovery: exactly one compact-and-retry (Pi). The failed
  // assistant message is dropped from the retry context; a second overflow
  // is delivered unchanged through the event stream (the shell surfaces it
  // as a structured provider error and offers Retry).
  if (
    compactionSettings &&
    input.compaction &&
    isContextOverflow(produced) &&
    !input.signal?.aborted
  ) {
    const contextWithFailed = [...messages, input.prompt, ...produced];
    const retryContext = await compactContextMessages(
      contextWithFailed,
      "overflow-recovery",
      compactionSettings,
      input.compaction,
      maxOutputTokens,
      input.signal,
    );
    if (retryContext) {
      input.onCompaction?.(retryContext.outcome);
      const retryMessages = retryContext.messages.filter(
        (message) => message !== contextWithFailed[contextWithFailed.length - 1],
      );
      const retryStream = agentLoopContinue(
        { messages: retryMessages, tools },
        config,
        input.signal,
        input.streamFn,
      );
      for await (const event of retryStream) input.onEvent(event);
      const retryProduced = await retryStream.result();
      produced = [...produced, ...retryProduced];
      agent.state.messages = [...retryMessages, ...retryProduced];
      return produced;
    }
  }

  agent.state.messages = [...messages, ...produced];
  return produced;
}

// ============================================================================
// Summary generation over the turn streamFn (gateway-backed)
// ============================================================================

function normalizeStreamUsage(usage: unknown): Usage | undefined {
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
 * Wire `SummaryGenerator` to the same `streamFn` the generation turn uses
 * (the Wave3 gateway streamFn tunnels through Worker `/api/proxy`), so a
 * compaction summary is neither a direct provider call nor a new server
 * surface. Thinking/cache options stay off for the one-off summary call,
 * matching `createPiSummaryGenerator`'s contract. Errors are returned as
 * `stopReason: "error"` results, which the compaction library converts to
 * a thrown summary failure that callers handle fail-open.
 */
export function createStreamFnSummaryGenerator(
  streamFn: StreamFn,
  model: Model<any>,
): SummaryGenerator {
  return async (request) => {
    const stream = streamFn(
      model,
      {
        // Both shapes, matching the normal generation context: pi-ai's
        // completions adapter reads the system prompt from the message
        // stream (role=system), while responses/anthropic adapters read
        // `context.systemPrompt` — the gateway provider's streamSimple does
        // not fold the field into messages (compat `completeSimple` does,
        // which is why `createPiSummaryGenerator` can pass the field only).
        systemPrompt: request.systemPrompt,
        messages: [
          {
            role: "system",
            content: request.systemPrompt,
            timestamp: Date.now(),
          },
          {
            role: "user",
            content: [{ type: "text", text: request.promptText }],
            timestamp: Date.now(),
          },
        ],
      } as never,
      {
        signal: request.signal,
        maxTokens: request.maxOutputTokens,
        cacheRetention: "none",
      } as never,
    );
    let text = "";
    let streamError = "";
    for await (const event of stream as AsyncIterable<{
      type: string;
      delta?: string;
      reason?: unknown;
      error?: { message?: string };
    }>) {
      if (event.type === "text_delta" && event.delta) text += event.delta;
      else if (event.type === "error") {
        streamError =
          (event as { error?: { message?: string } }).error?.message ??
          String(event.reason ?? "summary stream error");
      }
    }
    const final = (await (stream as { result(): Promise<unknown> }).result().catch(() => undefined)) as
      | { usage?: unknown; stopReason?: string; errorMessage?: string }
      | undefined;
    if (streamError || final?.stopReason === "error") {
      return {
        text,
        stopReason: "error",
      };
    }
    return {
      text,
      usage: normalizeStreamUsage(final?.usage),
      stopReason: final?.stopReason,
    };
  };
}

// ============================================================================
// Session-entry compaction (durable checkpoint for the Wave3 shell)
// ============================================================================

/** Structural host face satisfied by SessionManager (avoids a layer cycle). */
export interface SessionCompactionHost {
  activeBranch(): SessionEntry[];
  append(entry: SessionEntry): SessionEntry;
  transcript(): TranscriptMessage[];
}

export interface CompactSessionOptions {
  generate: SummaryGenerator;
  contextWindow: number;
  maxOutputTokens?: number;
  settings?: CompactionSettings;
  modelKey?: string;
  signal?: AbortSignal;
  enabled?: boolean;
}

export interface CompactSessionOutcome {
  result: CompactionResult;
  entry: CompactionEntry;
  tokensBefore: number;
  tokensAfter: number;
}

/**
 * Entry-level compaction for a persisted session: when the rebuilt
 * transcript is over threshold, summarize the entries before the cut point
 * and append a real `compaction` entry, so `rebuildTranscript` (and thus
 * every later turn + JSONL reload) projects summary + kept tail instead of
 * replaying the full history. Returns undefined when under threshold or
 * when there is nothing to summarize; callers fail open on generator
 * errors and keep the original transcript.
 */
export async function compactSessionBeforePrompt(
  host: SessionCompactionHost,
  options: CompactSessionOptions,
): Promise<CompactSessionOutcome | undefined> {
  if (options.enabled === false) return undefined;
  const settings = resolveCompactionSettings(
    options.settings ?? (DEFAULT_COMPACTION_SETTINGS as CompactionSettings),
    options.modelKey,
  );
  const tokensBefore = estimateContextTokens(host.transcript()).tokens;
  if (!shouldCompactAtThreshold(tokensBefore, options.contextWindow, settings)) {
    return undefined;
  }
  const preparation = prepareCompaction(host.activeBranch(), settings);
  if (!preparation) return undefined;
  const result = await compactPrepared(preparation, {
    generate: options.generate,
    maxOutputTokens: options.maxOutputTokens ?? 8192,
    signal: options.signal,
  });
  const entry = host.append(
    createCompactionEntry({
      summary: result.summary,
      firstKeptEntryId: result.firstKeptEntryId,
      tokensBefore: result.tokensBefore,
      usage: result.usage,
      details: result.details,
    }),
  ) as CompactionEntry;
  const tokensAfter = estimateContextTokens(host.transcript()).tokens;
  return { result, entry, tokensBefore, tokensAfter };
}
