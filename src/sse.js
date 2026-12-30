// newapi · OpenAI-compatible streaming (SSE) helpers.
//
// Implements the Server-Sent Events contract used by upstream New API and by
// every mainstream OpenAI client (SDK, LobeChat, ChatGPT-Next-Web, ...):
//   - Content-Type: text/event-stream, no-cache, keep-alive
//   - a sequence of `data: <json>\n\n` frames of object `chat.completion.chunk`
//   - the first chunk carries delta.role, later chunks delta.content
//   - a final frame with finish_reason, optionally a usage-only frame when
//     stream_options.include_usage is set, then `data: [DONE]\n\n`
//
// Cloudflare Workers support ReadableStream natively, so streaming is a
// first-class fit here (no buffering on the edge).
//
// Iteration 34 (issue #42) — stream liveness & typed termination:
//   The pass-through pump used to be a faithful relay: data in → data out,
//   upstream done → close(), read error → error(). A stalled or half-failed
//   upstream therefore produced a *frozen* stream: the client saw no bytes
//   (and no heartbeat) for minutes and could not distinguish "still thinking"
//   from "connection dead"; a mid-stream failure carried no typed signal, so
//   the `retryable` / `suggested_action` semantics from the retry work (#38)
//   had no carrier. The quota reservation could also be held indefinitely.
//
//   `passthroughSSE` now optionally (a) emits an SSE comment heartbeat during
//   idle periods, (b) enforces an idle timeout, and (c) injects a typed
//   terminal event before closing on any abnormal end (read error, idle
//   timeout, premature close without `[DONE]`). Every terminal path calls
//   `finalize()` exactly once, so billing cannot double-charge or strand a
//   reservation. `finalize()` is awaited *before* the downstream frame closes:
//   once close() runs the runtime treats the response as finished and drops
//   in-flight I/O, which previously let a streamed reply settle its quota while
//   its consume log never landed (iteration 36 regression hunt). All of this is opt-in via `options`; existing callers that
//   pass no options keep byte-for-byte legacy behaviour.

const enc = new TextEncoder();

// An SSE comment line. Per the SSE spec comments are ignored by every client
// (browser EventSource, OpenAI SDK, ...), but they keep proxies / edge buffers
// from treating an idle stream as dead. Kept as bytes to avoid re-encoding on
// every heartbeat tick.
const HEARTBEAT_BYTES = enc.encode(': heartbeat\n\n');

// Defaults mirror the issue's recommendation and AWS/FastAPI SSE guidance
// (heartbeat 15s, idle ceiling 120s). Both can be overridden per relay.
export const DEFAULT_HEARTBEAT_MS = 15000;
export const DEFAULT_IDLE_TIMEOUT_MS = 120000;

// ---- env parsing (Workers-friendly, no throws on bad config) ----

function parseMs(raw, fallback, min, max) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  if (n <= 0) return 0; // explicit 0 disables the timer
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

// Heartbeat interval. Clamped to 5s..120s; 0 disables. Bad/missing → default.
export function envSseHeartbeatMs(env, fallback = DEFAULT_HEARTBEAT_MS) {
  return parseMs(env?.SSE_HEARTBEAT_MS, fallback, 5000, 120000);
}

// Idle ceiling before an abnormal terminal is emitted. Clamped 15s..600s;
// 0 disables. Bad/missing → default.
export function envSseIdleTimeoutMs(env, fallback = DEFAULT_IDLE_TIMEOUT_MS) {
  return parseMs(env?.SSE_IDLE_TIMEOUT_MS, fallback, 15000, 600000);
}

// ---- stream usage accounting (upstream ResponseText2Usage parity) --------
//
// OpenAI only emits a `usage` object inside a stream when the client asked for
// `stream_options.include_usage`. A plain `stream: true` request (SDK default,
// LobeChat, NextChat, ...) therefore carries content frames only. Upstream
// new-api relays the stream verbatim and, when no frame carried usage, bills an
// estimate derived from the accumulated response text:
//   relay/channel/openai/relay-openai.go @ 185e1e5
//     if !containStreamUsage {
//         usage = service.ResponseText2Usage(c, responseTextBuilder.String(), info.UpstreamModelName, info.GetEstimatePromptTokens())
//         usage.CompletionTokens += toolCount * 7
//     }
// and `relay/channel/claude/relay-claude.go::HandleStreamFinalResponse` does the
// same for Anthropic, filling only the missing fields and adding 40 tokens per
// tool_use block.
//
// This build used to finalize such a stream with `null`: computeQuota then saw
// zero tokens, so the consume log row was written with quota = 0 and
// prompt_tokens = completion_tokens = 0. The row existed but its usage was
// never wired (rec.usage 未接线) — streaming traffic was free and every
// dashboard/token statistic under-reported. The helpers below are pure so the
// estimate can be unit-tested without a stream.

export const STREAM_TOOL_CALL_TOKEN_ESTIMATE = 7;
export const ANTHROPIC_TOOL_USE_TOKEN_ESTIMATE = 40;

function usageNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// Upstream `dto.MergeUsageNonZero` (relay/channel/openai/relay-openai.go): keep
// the largest non-zero value per field. Some compatible gateways repeat usage
// cumulatively on several frames and one sends a partial snapshot last; a
// plain "last frame wins" would truncate the bill.
export function mergeUsageNonZero(acc, next) {
  if (!next || typeof next !== 'object') return acc;
  const out = acc && typeof acc === 'object' ? { ...acc } : {};
  for (const [key, value] of Object.entries(next)) {
    if (value === null || value === undefined) continue;
    if (typeof value === 'number') {
      out[key] = Math.max(usageNumber(out[key]), usageNumber(value));
      continue;
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = mergeUsageNonZero(out[key], value);
      continue;
    }
    if (out[key] === undefined || out[key] === null || out[key] === '') out[key] = value;
  }
  return out;
}

// Same estimator the rest of the Worker uses (4 UTF-16 code units per token),
// matching `estimateTokens` in src/anthropic.js and src/gemini.js.
export function estimateStreamTokens(text) {
  const s = String(text ?? '');
  return s ? Math.max(1, Math.ceil(s.length / 4)) : 0;
}

// Fallback for an OpenAI-chat stream that carried no usage frame. Prompt tokens
// come from the request estimate (>= 1, like upstream GetEstimatePromptTokens);
// completion tokens from the streamed content plus upstream's flat 7 tokens per
// tool call.
export function openAiStreamUsageFallback({ promptTokens = 0, text = '', toolCalls = 0 } = {}) {
  const prompt = Math.max(1, Math.trunc(Number(promptTokens) || 0));
  const completion = estimateStreamTokens(text)
    + Math.max(0, Math.trunc(Number(toolCalls) || 0)) * STREAM_TOOL_CALL_TOKEN_ESTIMATE;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

// Fallback for an Anthropic Messages stream. Mirrors upstream: only the missing
// half is filled (a refusal that streamed input but no content keeps its zero
// output), a fully cached prompt is not "missing input", and each tool_use
// block adds 40 output tokens.
export function anthropicStreamUsageFallback({ promptTokens = 0, text = '', toolUses = 0 } = {}, current = {}) {
  const out = { ...(current && typeof current === 'object' ? current : {}) };
  const input = usageNumber(out.input_tokens) || usageNumber(out.prompt_tokens);
  const cached = usageNumber(out.cache_read_input_tokens) || usageNumber(out.cache_creation_input_tokens);
  const output = usageNumber(out.output_tokens) || usageNumber(out.completion_tokens);
  const missingInput = input === 0 && cached === 0;
  // A refusal that streamed neither text nor a tool_use keeps its zeros; any
  // streamed content (text, thinking, tool JSON, or a tool_use block) means the
  // provider owed us an output count.
  const hasOutputContent = String(text ?? '').length > 0
    || Math.max(0, Math.trunc(Number(toolUses) || 0)) > 0;
  const missingOutput = output === 0 && hasOutputContent;
  if (!missingInput && !missingOutput) {
    out.total_tokens = ((usageNumber(out.input_tokens) || usageNumber(out.prompt_tokens))
      + (usageNumber(out.output_tokens) || usageNumber(out.completion_tokens)));
    return out;
  }
  const completion = estimateStreamTokens(text)
    + Math.max(0, Math.trunc(Number(toolUses) || 0)) * ANTHROPIC_TOOL_USE_TOKEN_ESTIMATE;
  if (missingOutput) {
    out.output_tokens = completion;
    out.completion_tokens = completion;
  }
  if (missingInput) {
    const prompt = Math.max(1, Math.trunc(Number(promptTokens) || 0));
    out.input_tokens = prompt;
    out.prompt_tokens = prompt;
  }
  if (out.output_tokens === undefined) out.output_tokens = 0;
  if (out.completion_tokens === undefined) out.completion_tokens = 0;
  out.total_tokens = ((usageNumber(out.input_tokens) || usageNumber(out.prompt_tokens))
    + (usageNumber(out.output_tokens) || usageNumber(out.completion_tokens)));
  return out;
}

// ---- error taxonomy (shares retryable/suggested_action with #37/#38) ----

// Normalise an abnormal stream end into a machine-readable descriptor. These
// codes are consumed by BYOK agents exactly like the non-streaming error
// taxonomy, so a client can decide "stop waiting, switch channel" instead of
// hanging on a frozen stream.
export function classifySseError(reason = 'read_error', status) {
  switch (reason) {
    case 'idle_timeout':
      return {
        type: 'upstream_timeout', code: Number(status) || 504,
        message: 'upstream SSE stream idle timeout (no data before deadline)',
        retryable: false, suggested_action: 'switch_channel',
      };
    case 'premature_close':
      return {
        type: 'upstream_disconnect', code: Number(status) || 502,
        message: 'upstream closed the SSE stream before [DONE]',
        retryable: false, suggested_action: 'switch_channel',
      };
    case 'read_error':
    default:
      return {
        type: 'upstream_error', code: Number(status) || 502,
        message: 'upstream SSE stream read failed',
        retryable: true, suggested_action: 'switch_channel',
      };
  }
}

// Build the OpenAI-compatible typed terminal frame(s) for a chat stream.
// Returns a string ready to enqueue, or null on a *normal* end (reason null)
// so the normal path stays byte-for-byte faithful to the upstream.
export function chatTerminalFrame(meta = {}, reason) {
  if (!reason) return null;
  const err = classifySseError(reason, meta.status);
  const id = meta.id || `chatcmpl-${globalThis.crypto?.randomUUID?.() || 'unknown'}`;
  const created = meta.created || Math.floor(Date.now() / 1000);
  const model = meta.model || '';
  const chunk = {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: 'error' }],
    error: {
      ...err,
      request_id: meta.requestId || '',
      upstream: meta.upstream || '',
      degraded: !!meta.degraded,
    },
  };
  // An `error` frame followed by [DONE] so even strict clients terminate.
  return frame(chunk) + frame('[DONE]');
}

export function sseHeaders(cors = {}) {
  return {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    ...cors,
  };
}

// Serialize one SSE data frame. `data` may be an object (JSON encoded) or the
// literal string '[DONE]'.
export function frame(data) {
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  return `data: ${payload}\n\n`;
}

function chunk(id, created, model, delta, finishReason = null, usage = undefined) {
  const c = {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  if (usage !== undefined) c.usage = usage;
  return c;
}

// Build a ReadableStream that streams a locally generated completion one
// content chunk at a time. `content` is the full assistant text; it is sliced
// into `chunkSize`-character pieces. `usage` is emitted as a usage-only chunk
// (empty choices) before [DONE] when `includeUsage` is true.
export function buildChatStream({ id, created, model, content, usage, includeUsage = false, chunkSize = 8 }) {
  const text = String(content ?? '');
  const pieces = [];
  for (let i = 0; i < text.length; i += chunkSize) pieces.push(text.slice(i, i + chunkSize));
  if (pieces.length === 0) pieces.push('');

  return new ReadableStream({
    start(controller) {
      // role frame
      controller.enqueue(enc.encode(frame(chunk(id, created, model, { role: 'assistant', content: '' }))));
      // content frames
      for (const piece of pieces) {
        controller.enqueue(enc.encode(frame(chunk(id, created, model, { content: piece }))));
      }
      // finish frame
      controller.enqueue(enc.encode(frame(chunk(id, created, model, {}, 'stop'))));
      // usage-only frame (OpenAI convention: choices = [])
      if (includeUsage && usage) {
        controller.enqueue(enc.encode(frame({
          id, object: 'chat.completion.chunk', created, model, choices: [], usage,
        })));
      }
      controller.enqueue(enc.encode(frame('[DONE]')));
      controller.close();
    },
  });
}

// Convert a single non-streaming completion object into a one-shot SSE stream.
// Used as a fallback when an upstream ignores stream:true and returns JSON.
export function completionToStream(reply, { includeUsage = false } = {}) {
  const id = reply?.id || ('chatcmpl-' + crypto.randomUUID());
  const created = reply?.created || Math.floor(Date.now() / 1000);
  const model = reply?.model || '';
  const choice = (reply?.choices || [])[0] || {};
  const content = choice?.message?.content ?? '';
  const finish = choice?.finish_reason || 'stop';
  const usage = reply?.usage;

  return new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(frame(chunk(id, created, model, { role: 'assistant', content: '' }))));
      controller.enqueue(enc.encode(frame(chunk(id, created, model, { content }, finish))));
      if (includeUsage && usage) {
        controller.enqueue(enc.encode(frame({
          id, object: 'chat.completion.chunk', created, model, choices: [], usage,
        })));
      }
      controller.enqueue(enc.encode(frame('[DONE]')));
      controller.close();
    },
  });
}

// Generic SSE pass-through with a cancellation-safe finalizer.
//
// The original implementation used `upstream.body.pipeThrough(TransformStream)`,
// whose `flush()` only runs when the upstream closes normally. If the client
// disconnected mid-stream the usage finalizer never ran, so the request was
// never billed. Billing now *reserves* quota up front, so a skipped finalizer
// would also strand that hold. This pump respects backpressure via `pull()` and
// invokes `finalize()` on downstream cancel as well.
//
// `options` (all optional, all opt-in — no options = legacy behaviour):
//   heartbeatMs         >0 → emit `: heartbeat\n\n` every N ms of silence
//   idleTimeoutMs       >0 → abort with a typed terminal if no data arrives
//   terminalBuilder     fn(reason) → string|Uint8Array terminal frame;
//                       called only on abnormal ends, never on normal done
//   detectPrematureClose true → treat "done without seeing [DONE]" as abnormal
//
// Invariant: `finalize()` and `controller.close()`/`error()` each happen at
// most once across normal done, read error, idle timeout and client cancel.
export function passthroughSSE(upstreamResponse, headers, onLine, finalize, options = {}) {
  const decoder = new TextDecoder();
  let buffer = '';
  let finished = false; // finalize() guard
  let closed = false; // controller close/error guard
  let reader;
  let controllerRef = null;
  let heartbeatTimer = null;
  let idleTimer = null;
  let sawDone = false;
  let sawData = false;

  const heartbeatMs = options.heartbeatMs > 0 ? options.heartbeatMs : 0;
  const idleTimeoutMs = options.idleTimeoutMs > 0 ? options.idleTimeoutMs : 0;
  const terminalBuilder = typeof options.terminalBuilder === 'function' ? options.terminalBuilder : null;
  const detectPrematureClose = !!options.detectPrematureClose && !!terminalBuilder;

  const clearHeartbeat = () => {
    if (heartbeatTimer !== null) { clearTimeout(heartbeatTimer); heartbeatTimer = null; }
  };
  const clearIdle = () => {
    if (idleTimer !== null) { clearTimeout(idleTimer); idleTimer = null; }
  };
  const clearTimers = () => { clearHeartbeat(); clearIdle(); };

  const finish = async () => {
    if (finished) return;
    finished = true;
    clearTimers();
    if (!finalize) return;
    try { await finalize(); } catch { /* never break the response */ }
  };

  // Unified abnormal/normal end: inject a typed terminal frame first (when a
  // builder is configured), then close — or error() when no frame was injected
  // so legacy callers keep the "stream failed" signal. Always finalize once.
  const closeStream = async (reason, originalError) => {
    if (closed) return;
    closed = true;
    clearTimers();
    let injected = false;
    if (terminalBuilder && reason) {
      try {
        const bytes = terminalBuilder(reason);
        if (bytes) {
          controllerRef.enqueue(typeof bytes === 'string' ? enc.encode(bytes) : bytes);
          injected = true;
        }
      } catch { /* terminal frame must never break the stream */ }
    }
    // Finalize (billing + consume log) BEFORE closing downstream. Once the
    // frame closes, the runtime considers the response finished and in-flight
    // I/O started afterwards can be dropped — that is how a streamed reply was
    // billed with no consume log (the D1 insert never settled). Awaiting here
    // keeps the pending `pull()` alive until the settle + log commit.
    await finish();
    try {
      if (!injected && reason && originalError) controllerRef.error(originalError);
      else controllerRef.close();
    } catch { /* controller may already be closed */ }
    try { await reader?.cancel(); } catch { /* upstream already gone */ }
  };

  const armHeartbeat = () => {
    clearHeartbeat();
    if (heartbeatMs <= 0 || closed) return;
    heartbeatTimer = setTimeout(() => {
      heartbeatTimer = null;
      if (closed || !controllerRef) return;
      try { controllerRef.enqueue(HEARTBEAT_BYTES); } catch { return; }
      armHeartbeat(); // periodic while the stream is alive
    }, heartbeatMs);
  };

  const armIdle = () => {
    clearIdle();
    if (idleTimeoutMs <= 0 || closed) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (closed) return;
      closeStream('idle_timeout');
    }, idleTimeoutMs);
  };

  // Upstream bytes arrived: reset the idle deadline (heartbeat keeps its own
  // cadence independent of data, so it is NOT re-armed here).
  const noteActivity = () => {
    armIdle();
  };

  const body = new ReadableStream({
    start(controller) {
      controllerRef = controller;
      reader = upstreamResponse.body.getReader();
      noteActivity(); // idle window starts at connection time
      armHeartbeat();
    },
    async pull(controller) {
      if (closed) return;
      let chunk;
      try {
        chunk = await reader.read();
      } catch (e) {
        await closeStream('read_error', e);
        return;
      }
      if (closed) return; // idle timer / cancel ended us while read was pending
      if (chunk.done) {
        if (detectPrematureClose && sawData && !sawDone) await closeStream('premature_close');
        else await closeStream(null);
        return;
      }
      noteActivity();
      controller.enqueue(chunk.value);
      buffer += decoder.decode(chunk.value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line.startsWith('data:')) {
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') sawDone = true;
          else if (payload) sawData = true;
          onLine(payload);
        }
      }
    },
    async cancel(reason) {
      try { await reader?.cancel(reason); } catch { /* upstream already gone */ }
      await finish();
    },
  });

  return new Response(body, {
    status: upstreamResponse.status || 200,
    headers,
  });
}

// Wrap an upstream SSE response so it is passed through verbatim while usage
// is accumulated from any `data: {...}` frames that carry a `usage` object.
// `finalize(usage)` is called once the stream ends (including client cancel)
// so quota/logging reflect the real token counts when available.
//
// `options` may carry { env, requestId, model, id, created, upstream,
// degraded, fallbackPrompt }. With an env it enables heartbeat + idle timeout +
// typed chat terminal frames (issue #42); without one it keeps the original
// faithful relay. `fallbackPrompt` is the request-side prompt-token estimate;
// when the stream never carried usage the finalizer receives an estimate built
// from the streamed content instead of null (upstream ResponseText2Usage).
export function passthroughUpstreamStream(upstreamResponse, cors, finalize, options = {}) {
  const headers = sseHeaders(cors);
  // Preserve upstream request id when present.
  const rid = upstreamResponse.headers?.get?.('x-request-id');
  if (rid) headers['x-request-id'] = rid;

  let seenUsage = null;
  let responseText = '';
  const toolCallIds = new Set();
  const onLine = (raw) => {
    if (!raw || raw === '[DONE]') return;
    try {
      const obj = JSON.parse(raw);
      if (obj && obj.usage && typeof obj.usage === 'object') {
        seenUsage = mergeUsageNonZero(seenUsage, obj.usage);
      }
      if (Array.isArray(obj?.choices)) {
        for (const choice of obj.choices) {
          const delta = choice?.delta;
          if (!delta) continue;
          if (typeof delta.content === 'string') responseText += delta.content;
          if (Array.isArray(delta.tool_calls)) {
            for (const call of delta.tool_calls) {
              // Count each call once: providers repeat the same id on every
              // argument fragment frame.
              const id = call?.id ?? call?.index;
              if (id !== undefined && id !== null) toolCallIds.add(String(id));
              else if (call?.function?.name) toolCallIds.add(`name:${call.function.name}`);
            }
          }
        }
      }
    } catch { /* non-JSON data lines are ignored for accounting */ }
  };

  const finalizeUsage = () => {
    if (seenUsage) return seenUsage;
    if (options.fallbackPrompt === undefined || options.fallbackPrompt === null) return null;
    return openAiStreamUsageFallback({
      promptTokens: options.fallbackPrompt,
      text: responseText,
      toolCalls: toolCallIds.size,
    });
  };

  const hasEnv = options.env !== undefined && options.env !== null;
  const relayOpts = {};
  if (hasEnv) {
    relayOpts.heartbeatMs = envSseHeartbeatMs(options.env);
    relayOpts.idleTimeoutMs = envSseIdleTimeoutMs(options.env);
    relayOpts.detectPrematureClose = true;
    const meta = {
      id: options.id,
      created: options.created,
      model: options.model,
      requestId: options.requestId || rid || '',
      upstream: options.upstream || '',
      degraded: !!options.degraded,
    };
    relayOpts.terminalBuilder = (reason) => chatTerminalFrame(meta, reason);
    // Diagnostics that let a client correlate a frozen/failed stream with a
    // gateway log row (#37/#42). `x-oneapi-request-id` is already added by the
    // top-level withRequestId wrapper, so we expose a distinct upstream label.
    if (meta.upstream) headers['x-newapi-upstream'] = String(meta.upstream).slice(0, 128);
    headers['x-newapi-degraded'] = meta.degraded ? 'true' : 'false';
  }

  return passthroughSSE(
    upstreamResponse, headers, onLine,
    () => finalize && finalize(finalizeUsage()),
    relayOpts,
  );
}
