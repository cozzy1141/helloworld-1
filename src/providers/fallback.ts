/**
 * Ordered provider/model fallback (blueprint Phase 6).
 *
 * Classification is delegated to Pi's own classifiers so we stay in lock step
 * with the upstream retry taxonomy:
 *   - `@earendil-works/pi-ai/utils/retry`   → transient/transport/5xx/429 wording
 *   - `@earendil-works/pi-ai/utils/overflow` → context overflow
 *
 * Pi already treats 520/524/525 identically (Cloudflare unknown/timeout/TLS),
 * gateway "temporarily unavailable" wording, and rate-limit wording as
 * retryable; quota/billing exhaustion stays fatal.
 *
 * Dependency floor is `pi-ai@1.8.0` (audit item P1-1): 1.6.1 froze the taxonomy
 * and classified Google `MALFORMED_RESPONSE`, Bedrock `Throttling error: Too
 * many tokens`, gateway `upstream_error: upstream SSE stream failed`, and bare
 * Node socket codes (`read ECONNRESET` / `write EPIPE` / `connect ETIMEDOUT`)
 * as fatal, while treating an OpenCode Go request-body overflow (`decoded body
 * exceeds N bytes`) as retryable instead of overflow. 1.8.0 fixes all four; do
 * not downgrade `pi-ai` below 1.8.0 without restoring a local taxonomy layer.
 *
 * Context overflow is NOT retried here. Overflow is Phase 1's compaction job;
 * silently moving to another model would hide it and change the prompt budget
 * behind the user's back.
 *
 * The stream wrapper buffers one candidate's events before replaying them. That
 * costs streaming latency but makes fallback correct: a fallback can never
 * leave the agent loop holding events from the failed attempt.
 */

import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai/compat";
import type { StreamFn } from "@earendil-works/pi-agent-core";

export type FailureClass = "none" | "overflow" | "retryable" | "fatal" | "aborted";

export interface AssistantFailureLike {
  stopReason?: string;
  errorMessage?: string;
  provider?: string;
  model?: string;
  usage?: unknown;
}

/**
 * Classify a finished assistant message. Overflow is checked first: Pi's own
 * guidance is "handle context overflow separately, then retry budget".
 */
export function classifyAssistantFailure(message: AssistantFailureLike | undefined): FailureClass {
  if (!message || typeof message !== "object") return "fatal";
  if (message.stopReason === "aborted") return "aborted";
  if (message.stopReason !== "error" || !message.errorMessage) return "none";
  const asMessage = message as unknown as AssistantMessage;
  if (isContextOverflow(asMessage)) return "overflow";
  if (isRetryableAssistantError(asMessage)) return "retryable";
  return "fatal";
}

export interface FallbackCandidate {
  /** Stable provider id (used in metering/UI). */
  provider: string;
  /** Model id (used in metering/UI). */
  id: string;
  /** The concrete Pi model handed to the provider's stream. */
  model: unknown;
  /** Provider stream executor, usually `models.streamSimple` bound to a collection. */
  streamSimple: (model: never, context: never, options?: unknown) => AssistantMessageStreamLike;
  label?: string;
}

interface AssistantMessageStreamLike extends AsyncIterable<AssistantMessageEvent> {
  result(): Promise<AssistantMessage>;
}

export interface FallbackAttempt {
  attempt: number;
  provider: string;
  id: string;
  label: string;
  ok: boolean;
  failure: FailureClass;
  errorMessage?: string;
  message?: AssistantMessage;
}

export interface FallbackStreamOptions {
  candidates: FallbackCandidate[];
  /** Called for every candidate that was actually invoked. */
  onAttempt?: (attempt: FallbackAttempt) => void;
  /** Cap on candidates tried (default: all). */
  maxCandidates?: number;
  /** Delay between candidates in ms (default 0; tests keep it 0). */
  delayMs?: number;
  /** Injectable classifier (tests). */
  classify?: (message: AssistantFailureLike | undefined) => FailureClass;
  /** Injectable sleeper (tests). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function syntheticError(candidate: FallbackCandidate, error: unknown): AssistantMessage {
  const errorMessage = error instanceof Error ? error.message : String(error);
  return {
    role: "assistant",
    content: [],
    api: "unknown",
    provider: candidate.provider,
    model: candidate.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage,
    timestamp: Date.now(),
  } as unknown as AssistantMessage;
}

function replay(events: AssistantMessageEvent[], result: AssistantMessage): ReturnType<typeof createAssistantMessageEventStream> {
  const stream = createAssistantMessageEventStream();
  for (const event of events) stream.push(event);
  stream.end(result);
  return stream;
}

function errorOnly(message: AssistantMessage): ReturnType<typeof createAssistantMessageEventStream> {
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "error", reason: "error", error: message } as AssistantMessageEvent);
  stream.end(message);
  return stream;
}

/**
 * Wrap a normal `StreamFn` with ordered fallback. The returned function ignores
 * the model the agent passes and walks `candidates` instead; each candidate's
 * model is what actually gets requested.
 *
 * Terminal outcomes (success, overflow, fatal, aborted, or last candidate) are
 * replayed to the agent loop. Only `retryable` failures advance the chain.
 */
export function createFallbackStreamFn(options: FallbackStreamOptions): StreamFn {
  const { candidates } = options;
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new Error("fallback 需要至少一个候选 provider/model");
  }
  const classify = options.classify ?? classifyAssistantFailure;
  const sleep = options.sleep ?? defaultSleep;
  const limit = Math.max(1, Math.min(options.maxCandidates ?? candidates.length, candidates.length));

  const fn = async (_model: unknown, context: unknown, streamOptions?: unknown) => {
    let last: { events: AssistantMessageEvent[]; result: AssistantMessage } | undefined;
    for (let i = 0; i < limit; i++) {
      const candidate = candidates[i];
      const attemptNo = i + 1;
      let events: AssistantMessageEvent[] = [];
      let result: AssistantMessage;
      let thrown: unknown;

      try {
        const stream = candidate.streamSimple(
          candidate.model as never,
          context as never,
          streamOptions,
        );
        for await (const event of stream) events.push(event);
        result = await stream.result();
      } catch (error) {
        thrown = error;
        result = syntheticError(candidate, error);
        events = [{ type: "error", reason: "error", error: result } as AssistantMessageEvent];
      }

      const failure = classify(result as unknown as AssistantFailureLike);
      const ok = failure === "none" || failure === "aborted";
      options.onAttempt?.({
        attempt: attemptNo,
        provider: candidate.provider,
        id: candidate.id,
        label: candidate.label ?? `${candidate.provider}/${candidate.id}`,
        ok,
        failure,
        ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
        message: result,
      });

      last = { events, result };

      // Fall back only on transient failures that still have a candidate left.
      if (failure === "retryable" && i < limit - 1) {
        if (options.delayMs && options.delayMs > 0) {
          try {
            await sleep(options.delayMs, (streamOptions as { signal?: AbortSignal })?.signal);
          } catch {
            return replay(events, result);
          }
        }
        void thrown;
        continue;
      }

      return replay(events, result);
    }

    return last ? replay(last.events, last.result) : errorOnly(syntheticError(candidates[0], new Error("fallback exhausted")));
  };

  return fn as unknown as StreamFn;
}

/**
 * Convenience: try candidates in order for a non-streaming call. Mirrors the
 * stream wrapper's rules (overflow/fatal/aborted stop the chain).
 */
export async function runWithFallback<T>(
  candidates: FallbackCandidate[],
  invoke: (candidate: FallbackCandidate, attempt: number, signal?: AbortSignal) => Promise<T>,
  options: Omit<FallbackStreamOptions, "candidates"> & {
    /** Map a thrown error into a failure class; defaults to the message classifier. */
    classifyError?: (error: unknown) => FailureClass;
  } = {},
): Promise<{ value: T; attempts: FallbackAttempt[] }> {
  const classify = options.classify ?? classifyAssistantFailure;
  const attempts: FallbackAttempt[] = [];
  let lastError: unknown;
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    try {
      const value = await invoke(candidate, i + 1);
      attempts.push({
        attempt: i + 1,
        provider: candidate.provider,
        id: candidate.id,
        label: candidate.label ?? `${candidate.provider}/${candidate.id}`,
        ok: true,
        failure: "none",
      });
      options.onAttempt?.(attempts[attempts.length - 1]);
      return { value, attempts };
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      const failure = options.classifyError
        ? options.classifyError(error)
        : classify({ stopReason: "error", errorMessage: message });
      const attempt: FallbackAttempt = {
        attempt: i + 1,
        provider: candidate.provider,
        id: candidate.id,
        label: candidate.label ?? `${candidate.provider}/${candidate.id}`,
        ok: false,
        failure,
        errorMessage: message,
      };
      attempts.push(attempt);
      options.onAttempt?.(attempt);
      if (failure !== "retryable") break;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}