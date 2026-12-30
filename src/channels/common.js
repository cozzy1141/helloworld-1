// channels/common.js — shared helpers + the unified native-channel contract
// (iteration C: Azure / AWS Bedrock / Vertex AI / Ollama / Cohere).
//
// Upstream new-api gives every provider an Adaptor (relay/channel/*/adaptor.go)
// with the same five steps: resolve the request URL, set auth headers, convert
// the request, do the request, convert the response. The modules in this
// directory are that contract for Workers, kept free of routing / DB / billing
// so each one is unit-testable on its own.
//
// Unified adapter contract (every channels/*.js adapter object implements it):
//
//   adapter.id            'azure' | 'bedrock' | 'vertex' | 'ollama' | 'cohere'
//   adapter.channelType   channels.type id (mirrors upstream constant/channel.go)
//   adapter.protocol      wire format at the adapter boundary — always 'openai':
//                         prepareRequest takes an OpenAI-shaped body, and
//                         parseResponse / transformStream give OpenAI shapes back
//   adapter.kinds         request kinds the adapter can serve ('chat', ...)
//
//   await adapter.prepareRequest(ctx)
//       → { url, method, headers, body, meta }
//     ctx = {
//       baseUrl,   channel base_url ('' → the provider default, when it has one)
//       apiKey,    the selected channel key (provider-specific encoding)
//       model,     upstream model (after model_mapping)
//       body,      client request body (OpenAI shape unless ctx.clientWire says
//                  otherwise and the adapter documents native passthrough)
//       stream,    boolean
//       kind,      'chat' (default) | 'embeddings' | ... (see adapter.kinds)
//       options,   provider settings (api version, region, ...) — see
//                  optionsFromChannel()
//       clientWire 'openai' (default). Bedrock/Vertex also take 'anthropic'
//                  for Claude models, and Vertex 'gemini' for Google models:
//                  the client body is then passed through natively and the
//                  reply / stream / usage stay in that dialect.
//       fetch, cache, now   injectable I/O for adapters that must exchange
//                  credentials (Vertex) or sign with a clock (Bedrock)
//     }
//     `body` is a string ready for fetch(). `meta` MUST be passed back to
//     parseResponse / transformStream / mapError: it records which upstream
//     dialect the request used (e.g. Bedrock Claude vs Titan).
//
//   adapter.parseResponse(payload, { model, meta, kind })
//       → OpenAI-shaped success object (chat.completion / embedding list)
//
//   adapter.transformStream(upstreamResponse, {
//       model, meta, id, created, headers, includeUsage, fallbackUsage, onUsage })
//       → Response whose body is OpenAI chat.completion.chunk SSE.
//     `onUsage(usage)` is called exactly once (normal end, upstream read error
//     or client cancel) with OpenAI-shaped usage, so a quota reservation is
//     always settled.
//
//   adapter.mapError(status, payload, { headers, meta })
//       → { status, type, code, message, errorText, body }
//     `body` is an OpenAI error envelope; `errorText` is the string
//     channel_failover / retry_policy keyword matching expects.
//
//   adapter.softError(payload, { headers, meta })
//       → the same mapped-error object when an HTTP 2xx reply is really a
//         failure (error envelope in the body), else null. Call it before
//         parseResponse.
//
// A local fault (bad channel config, unsupported request) is thrown as a
// ChannelError. It never reached the provider, so callers must surface it with
// `noRetry` and must not cool the channel down for it. A ChannelUpstreamError
// is the opposite: the provider refused the channel's credentials before the
// model call, and it is handled like any failed upstream response.

import { WIRE_OPENAI, WIRE_ANTHROPIC, WIRE_GEMINI } from '../channel_types.js';

export { WIRE_OPENAI, WIRE_ANTHROPIC, WIRE_GEMINI };

// Channel type ids — mirror upstream constant/channel.go (see channel_types.js).
export const CHANNEL_TYPE_AZURE = 3;
export const CHANNEL_TYPE_OLLAMA = 4;
export const CHANNEL_TYPE_AWS = 33;
export const CHANNEL_TYPE_COHERE = 34;
export const CHANNEL_TYPE_VERTEX = 41;

export const KIND_CHAT = 'chat';
export const KIND_EMBEDDINGS = 'embeddings';
export const KIND_RERANK = 'rerank';

// ---------------------------------------------------------------------------
// Local faults
// ---------------------------------------------------------------------------

export class ChannelError extends Error {
  constructor(message, { status = 400, type = 'invalid_request_error', code = null } = {}) {
    super(String(message || 'channel error'));
    this.name = 'ChannelError';
    this.status = status;
    this.type = type;
    this.code = code;
    // Never an upstream failure: do not retry on another channel, do not cool down.
    this.local = true;
  }

  toBody() {
    return openAiErrorBody(this.message, this.type, this.code);
  }
}

// A channel that cannot be used as configured (missing key part, bad region).
export function configError(message, code = 'channel_config_invalid') {
  return new ChannelError(message, { status: 500, type: 'channel_error', code });
}

// A request this channel type cannot express.
export function requestError(message, code = null) {
  return new ChannelError(message, { status: 400, type: 'invalid_request_error', code });
}

// A provider-side failure that happened while PREPARING the request (Vertex's
// OAuth token exchange). Unlike ChannelError this is a channel fault: feed
// `status` / `mapped.errorText` to the failover loop exactly like a failed
// upstream response, so the channel can be retried elsewhere and cooled down.
export class ChannelUpstreamError extends Error {
  constructor(mapped) {
    super(String(mapped?.message || 'upstream error'));
    this.name = 'ChannelUpstreamError';
    this.status = mapped?.status || 502;
    this.mapped = mapped;
    this.local = false;
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

export function isObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
}

export function trimBase(baseUrl) {
  return String(baseUrl || '').trim().replace(/\/+$/, '');
}

export function nowSec() {
  return Math.floor(Date.now() / 1000);
}

export function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const part of content) {
    if (typeof part === 'string') out += part;
    else if (part && typeof part.text === 'string') out += part.text;
  }
  return out;
}

// data:<mime>;base64,<payload> → { mediaType, data } (null for anything else).
export function parseDataUrl(url) {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(String(url || ''));
  if (!m) return null;
  return { mediaType: m[1], data: m[2] };
}

// RFC 3986 percent-encoding (encodeURIComponent leaves !'()* alone).
export function encodeRfc3986(value) {
  return encodeURIComponent(String(value))
    .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

export function bytesToHex(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  for (let i = 0; i < b.length; i++) out += b[i].toString(16).padStart(2, '0');
  return out;
}

export function base64ToBytes(b64) {
  const bin = atob(String(b64 || '').replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToBase64(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  // Chunked so a large payload never overflows the argument list.
  for (let i = 0; i < b.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export function bytesToBase64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function sha256Hex(input) {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  return bytesToHex(await crypto.subtle.digest('SHA-256', data));
}

// Provider settings that do not fit `key` / `base_url`. The channels table has
// no `other` / `setting` column yet (P1 gap "渠道 setting/other 缺失"); once
// one lands this reads it without further changes. Accepted, in order:
//   channel.other / channel.setting / channel.settings as a JSON object, or a
//   bare string, which is returned as { value } for the adapter to interpret
//   (upstream stores the Azure api-version and the Vertex region that way).
export function optionsFromChannel(channel) {
  const out = {};
  if (!isObj(channel)) return out;
  for (const field of ['other', 'setting', 'settings']) {
    const raw = channel[field];
    if (isObj(raw)) { Object.assign(out, raw); continue; }
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const text = raw.trim();
    if (text.startsWith('{')) {
      try {
        const parsed = JSON.parse(text);
        if (isObj(parsed)) { Object.assign(out, parsed); continue; }
      } catch { /* not JSON: fall through to the bare-string form */ }
    }
    if (out.value === undefined) out.value = text;
  }
  return out;
}

export function jsonHeaders(extra = {}) {
  return { 'content-type': 'application/json', ...extra };
}

// ---------------------------------------------------------------------------
// OpenAI-shaped builders
// ---------------------------------------------------------------------------

export function chatUsage(promptTokens, completionTokens, { cached = 0, reasoning = 0 } = {}) {
  const prompt = num(promptTokens);
  const completion = num(completionTokens);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: num(cached) },
    completion_tokens_details: { reasoning_tokens: num(reasoning) },
  };
}

export function chatCompletion({
  id, model, content = '', toolCalls, finishReason, usage, reasoning, created,
} = {}) {
  const calls = Array.isArray(toolCalls) && toolCalls.length ? toolCalls : null;
  const message = { role: 'assistant', content: String(content ?? '') };
  if (reasoning) message.reasoning_content = String(reasoning);
  if (calls) message.tool_calls = calls;
  return {
    id: id || `chatcmpl-${crypto.randomUUID()}`,
    object: 'chat.completion',
    created: created || nowSec(),
    model: model || '',
    choices: [{
      index: 0,
      message,
      finish_reason: finishReason || (calls ? 'tool_calls' : 'stop'),
    }],
    usage: usage || chatUsage(0, 0),
  };
}

export function toolCall(name, args, id) {
  return {
    id: id ? String(id) : `call_${crypto.randomUUID()}`,
    type: 'function',
    function: {
      name: String(name || ''),
      arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
    },
  };
}

export function embeddingList(model, vectors, promptTokens) {
  const prompt = num(promptTokens);
  return {
    object: 'list',
    data: (Array.isArray(vectors) ? vectors : []).map((embedding, index) => ({
      object: 'embedding', index, embedding,
    })),
    model: model || '',
    usage: { prompt_tokens: prompt, total_tokens: prompt },
  };
}

// OpenAI `input` (string | string[]) → string[]; token-id inputs are rejected
// because no native provider here accepts them.
export function embeddingInputs(body) {
  const input = isObj(body) ? body.input : undefined;
  const list = Array.isArray(input) ? input : [input];
  if (!list.length || list.some((v) => typeof v !== 'string')) {
    throw requestError('embeddings input must be a string or an array of strings');
  }
  return list;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export function openAiErrorBody(message, type = 'invalid_request_error', code = null) {
  return { error: { message: String(message || ''), type, code: code ?? null } };
}

export function errorTypeForStatus(status) {
  const s = Number(status);
  if (s === 401) return 'authentication_error';
  if (s === 403) return 'permission_error';
  if (s === 404) return 'not_found_error';
  if (s === 408) return 'timeout_error';
  if (s === 429) return 'rate_limit_error';
  if (s >= 500) return 'api_error';
  return 'invalid_request_error';
}

// Best-effort message extraction across the provider envelopes seen here:
//   OpenAI/Azure/Google  { error: { message } }      Anthropic { error: { message } }
//   AWS                  { message } / { Message }   Cohere    { message }
//   Ollama               { error: "text" }           OAuth     { error_description }
export function extractErrorMessage(payload) {
  if (typeof payload === 'string') return payload.trim().slice(0, 2000);
  if (Array.isArray(payload)) return payload.length ? extractErrorMessage(payload[0]) : '';
  if (!isObj(payload)) return '';
  const err = payload.error;
  if (typeof err === 'string') {
    return typeof payload.error_description === 'string' && payload.error_description
      ? `${err}: ${payload.error_description}` : err;
  }
  const src = isObj(err) ? err : payload;
  const msg = src.message ?? src.Message ?? src.msg ?? src.detail;
  if (typeof msg === 'string' && msg) return msg;
  try { return JSON.stringify(payload).slice(0, 500); } catch { return ''; }
}

// HTTP 200 that still carries a failure ("soft error"): OpenAI/Google/Anthropic
// `{ error: {...} }`, Ollama `{ error: "text" }`, Anthropic `{ type: "error" }`.
export function hasErrorEnvelope(payload) {
  if (Array.isArray(payload)) return payload.length > 0 && hasErrorEnvelope(payload[0]);
  if (!isObj(payload)) return false;
  if (payload.type === 'error') return true;
  return typeof payload.error === 'string' ? payload.error.length > 0 : isObj(payload.error);
}

// Normalise a status that is not a usable HTTP error status (0, NaN, 2xx with
// an error envelope) to 502 so the failover loop treats it as a channel fault.
export function errorStatus(status) {
  const s = Math.trunc(Number(status));
  return Number.isFinite(s) && s >= 400 && s <= 599 ? s : 502;
}

export function mappedError({ status, message, type, code = null, provider = '' } = {}) {
  const s = errorStatus(status);
  const text = String(message || '') || `upstream HTTP ${s}`;
  const t = type || errorTypeForStatus(s);
  return {
    status: s,
    type: t,
    code: code ?? null,
    message: text,
    // Keep the provider's own wording: retry_policy keyword matching
    // (DISABLE_KEYWORDS) runs over this string.
    errorText: provider ? `${provider}: ${text}` : text,
    body: openAiErrorBody(text, t, code),
  };
}

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

const enc = new TextEncoder();

export function sseDataFrame(obj) {
  return `data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`;
}

export function sseEventFrame(type, obj) {
  return `event: ${type}\ndata: ${JSON.stringify(obj)}\n\n`;
}

export function sseResponseHeaders(headers = {}) {
  return {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    ...headers,
  };
}

// A splitter turns upstream bytes into payload strings (one per upstream
// event): `push(Uint8Array) → string[]`, `flush() → string[]` at end of stream.
//
//   mode 'sse'     only `data:` lines carry a payload (Cohere v2, Vertex)
//   mode 'ndjson'  every non-empty line is a payload (Ollama)
//
// Bedrock supplies its own splitter for the binary AWS event-stream framing.
export function lineSplitter(mode = 'sse') {
  const decoder = new TextDecoder();
  let buffer = '';
  const payloadOf = (line) => {
    const l = line.replace(/\r$/, '');
    if (mode === 'ndjson') return l.trim();
    if (!l.startsWith('data:')) return '';
    return l.slice(5).trim();
  };
  const drain = (final) => {
    const out = [];
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const payload = payloadOf(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
      if (payload) out.push(payload);
    }
    if (final) {
      // The last line may arrive without its trailing newline.
      const payload = payloadOf(buffer);
      buffer = '';
      if (payload) out.push(payload);
    }
    return out;
  };
  return {
    push(bytes) {
      buffer += decoder.decode(bytes, { stream: true });
      return drain(false);
    },
    flush() {
      buffer += decoder.decode();
      return drain(true);
    },
  };
}

// Stream pump shared by every upstream stream.
//
// `onData(payload)` and `finish()` return arrays of client frames (strings).
// `finalize()` is awaited exactly once — on normal end, upstream read failure
// and client cancellation.
//
// pull() keeps reading until it has enqueued at least one frame or the stream
// ended: a ReadableStream does not call pull() again after a pull that
// enqueued nothing, so returning early on a chunk that produced no client
// frame (a keep-alive, a split line) would stall the response.
export function pumpFramed(upstreamResponse, {
  splitter, headers, onData, finish, finalize, status,
} = {}) {
  if (!upstreamResponse || !upstreamResponse.body) {
    throw new Error('pumpFramed requires an upstream response body');
  }
  const split = splitter || lineSplitter('sse');
  const reader = upstreamResponse.body.getReader();
  let settled = false;
  let closed = false;

  async function settle() {
    if (settled) return;
    settled = true;
    try { if (finalize) await finalize(); } catch { /* billing must not break the stream */ }
  }

  // A splitter or reader bug on one chunk must not strand the reservation.
  function payloads(fn) {
    try { return fn() || []; } catch { return []; }
  }

  function framesFor(list) {
    const out = [];
    for (const payload of list) {
      if (!payload) continue;
      try { out.push(...((onData ? onData(payload) : []) || [])); } catch { /* skip this event */ }
    }
    return out;
  }

  function tailFrames() {
    try { return (finish ? finish() : []) || []; } catch { return []; }
  }

  const body = new ReadableStream({
    async pull(controller) {
      while (!closed) {
        let chunk;
        try {
          chunk = await reader.read();
        } catch (e) {
          for (const f of tailFrames()) controller.enqueue(enc.encode(f));
          await settle();
          closed = true;
          try { controller.error(e); } catch { /* already closed */ }
          return;
        }
        if (closed) return;
        if (chunk.done) {
          for (const f of framesFor(payloads(() => split.flush()))) controller.enqueue(enc.encode(f));
          for (const f of tailFrames()) controller.enqueue(enc.encode(f));
          await settle();
          closed = true;
          try { controller.close(); } catch { /* already closed */ }
          return;
        }
        const frames = framesFor(payloads(() => split.push(chunk.value)));
        for (const f of frames) controller.enqueue(enc.encode(f));
        if (frames.length) return;
      }
    },
    async cancel(reason) {
      closed = true;
      try { await reader.cancel(reason); } catch { /* upstream gone */ }
      await settle();
    },
  });

  return new Response(body, {
    status: status || upstreamResponse.status || 200,
    headers: sseResponseHeaders(headers),
  });
}

// Text-framed convenience wrapper around pumpFramed.
export function pumpLines(upstreamResponse, { mode = 'sse', ...rest } = {}) {
  return pumpFramed(upstreamResponse, { ...rest, splitter: lineSplitter(mode) });
}

// Writer for the OpenAI chat.completion.chunk SSE dialect. Every method
// returns the frames to send; nothing is emitted after the terminal frame.
export function createOpenAiStreamWriter({ id, created, model, includeUsage = false } = {}) {
  const cid = id || `chatcmpl-${crypto.randomUUID()}`;
  const ts = created || nowSec();
  const name = model || '';
  let roleSent = false;
  let finished = false;

  const chunk = (delta, finishReason = null) => ({
    id: cid, object: 'chat.completion.chunk', created: ts, model: name,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
  const role = (out) => {
    if (roleSent) return;
    roleSent = true;
    out.push(sseDataFrame(chunk({ role: 'assistant', content: '' })));
  };

  return {
    get finished() { return finished; },

    delta(delta) {
      if (finished || !isObj(delta)) return [];
      const out = [];
      role(out);
      const d = {};
      if (typeof delta.content === 'string' && delta.content) d.content = delta.content;
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
        d.reasoning_content = delta.reasoning_content;
      }
      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) d.tool_calls = delta.tool_calls;
      if (Object.keys(d).length) out.push(sseDataFrame(chunk(d)));
      return out;
    },

    finish(reason, usage) {
      if (finished) return [];
      finished = true;
      const out = [];
      role(out);
      out.push(sseDataFrame(chunk({}, reason || 'stop')));
      if (includeUsage && usage) {
        out.push(sseDataFrame({
          id: cid, object: 'chat.completion.chunk', created: ts, model: name,
          choices: [], usage,
        }));
      }
      out.push(sseDataFrame('[DONE]'));
      return out;
    },

    // Same terminal shape protocol_convert's OpenAI writer uses for a
    // mid-stream upstream failure.
    error(message, type = 'upstream_error') {
      if (finished) return [];
      finished = true;
      return [
        sseDataFrame({
          ...chunk({}, 'stop'),
          error: { message: String(message || 'upstream stream error'), type },
        }),
        sseDataFrame('[DONE]'),
      ];
    },
  };
}

// Usage reported to billing when the upstream stream carried none: bill at
// least one prompt token so a silent provider never yields a zero-cost row
// (same rule as protocol_convert.convertStream).
export function fallbackChatUsage(fallbackUsage) {
  const prompt = num(fallbackUsage?.prompt_tokens ?? fallbackUsage?.input_tokens, 1) || 1;
  const completion = num(fallbackUsage?.completion_tokens ?? fallbackUsage?.output_tokens, 0);
  return chatUsage(prompt, completion);
}

// Turn an upstream stream into OpenAI chat chunks.
//
// `makeReader(state)` returns `(payload) => events[]`, where each event is one
//   { delta: { content | reasoning_content | tool_calls } }
//   { finish_reason }      { error: 'message' }
// and the reader stores OpenAI-shaped usage in `state.usage` when it sees it.
//
// The finish frame is written when the upstream stream ends, not when the
// finish reason arrives, so usage that trails the last content frame (Gemini,
// Anthropic) is still billed and reported.
export function relayStreamAsOpenAi(upstreamResponse, {
  mode = 'sse', splitter, makeReader, model, id, created, headers,
  includeUsage = false, fallbackUsage = null, onUsage,
} = {}) {
  if (typeof makeReader !== 'function') throw new Error('relayStreamAsOpenAi requires makeReader');
  const state = { usage: null, finishReason: null, sawToolCall: false };
  const read = makeReader(state);
  const writer = createOpenAiStreamWriter({ id, created, model, includeUsage });
  const usage = () => state.usage || fallbackChatUsage(fallbackUsage);

  return pumpFramed(upstreamResponse, {
    splitter: splitter || lineSplitter(mode),
    headers,
    onData(payload) {
      const out = [];
      for (const ev of read(payload) || []) {
        if (!ev) continue;
        if (ev.error) { out.push(...writer.error(ev.error)); continue; }
        if (ev.delta) {
          if (Array.isArray(ev.delta.tool_calls) && ev.delta.tool_calls.length) state.sawToolCall = true;
          out.push(...writer.delta(ev.delta));
        }
        if (ev.finish_reason) state.finishReason = ev.finish_reason;
      }
      return out;
    },
    finish() {
      const reason = state.finishReason || (state.sawToolCall ? 'tool_calls' : 'stop');
      return writer.finish(reason, usage());
    },
    finalize() {
      if (onUsage) return onUsage(usage());
      return undefined;
    },
  });
}

// ---- shared upstream readers ----------------------------------------------

const ANTHROPIC_STOP = {
  end_turn: 'stop', max_tokens: 'length', tool_use: 'tool_calls',
  stop_sequence: 'stop', refusal: 'content_filter',
};

// Anthropic usage → OpenAI usage. Anthropic `input_tokens` EXCLUDES cache
// reads/writes; OpenAI `prompt_tokens` includes them (same rule as
// protocol_convert.usageToChat).
export function anthropicUsageToChat(u) {
  const usage = isObj(u) ? u : {};
  const cached = num(usage.cache_read_input_tokens);
  const creation = num(usage.cache_creation_input_tokens);
  const prompt = num(usage.input_tokens) + cached + creation;
  const out = chatUsage(prompt, num(usage.output_tokens), { cached });
  if (creation) out.prompt_tokens_details.cache_creation_input_tokens = creation;
  return out;
}

// Anthropic Messages stream events → canonical events (Bedrock Claude after
// event-stream decoding, Vertex Claude natively).
export function makeAnthropicEventReader(state) {
  let toolIndex = 0;
  const toolByBlock = new Map();
  let usage = {};
  return (raw) => {
    if (raw === '[DONE]') return [];
    let ev;
    try { ev = JSON.parse(raw); } catch { return []; }
    if (!isObj(ev)) return [];
    if (ev.type === 'message_start') {
      usage = { ...(isObj(ev.message?.usage) ? ev.message.usage : {}) };
      state.usage = anthropicUsageToChat(usage);
      return [];
    }
    if (ev.type === 'content_block_start' && isObj(ev.content_block)) {
      if (ev.content_block.type !== 'tool_use') return [];
      const idx = toolIndex++;
      toolByBlock.set(ev.index, idx);
      return [{
        delta: {
          tool_calls: [{
            index: idx,
            id: String(ev.content_block.id || `call_${crypto.randomUUID()}`),
            type: 'function',
            function: { name: String(ev.content_block.name || ''), arguments: '' },
          }],
        },
      }];
    }
    if (ev.type === 'content_block_delta' && isObj(ev.delta)) {
      if (ev.delta.type === 'text_delta' && typeof ev.delta.text === 'string') {
        return [{ delta: { content: ev.delta.text } }];
      }
      if (ev.delta.type === 'thinking_delta' && typeof ev.delta.thinking === 'string') {
        return [{ delta: { reasoning_content: ev.delta.thinking } }];
      }
      if (ev.delta.type === 'input_json_delta' && typeof ev.delta.partial_json === 'string') {
        return [{
          delta: {
            tool_calls: [{
              index: toolByBlock.get(ev.index) ?? 0,
              function: { arguments: ev.delta.partial_json },
            }],
          },
        }];
      }
      return [];
    }
    if (ev.type === 'message_delta') {
      // message_delta usage is cumulative and may restate the input side.
      if (isObj(ev.usage)) {
        usage = { ...usage, ...ev.usage };
        state.usage = anthropicUsageToChat(usage);
      }
      const reason = ANTHROPIC_STOP[ev.delta?.stop_reason];
      return reason ? [{ finish_reason: reason }] : [];
    }
    if (ev.type === 'error') {
      return [{ error: extractErrorMessage(ev) || 'upstream stream error' }];
    }
    return [];
  };
}

// Anthropic usage reported when the upstream stream carried none (see
// fallbackChatUsage).
export function fallbackAnthropicUsage(fallbackUsage) {
  const u = fallbackChatUsage(fallbackUsage);
  return { input_tokens: u.prompt_tokens, output_tokens: u.completion_tokens };
}

// Native passthrough for an Anthropic client on a Claude upstream (Bedrock
// Claude, Vertex Claude): every upstream event is re-framed as Anthropic SSE
// unchanged. `onUsage` receives ANTHROPIC-shaped usage here (input_tokens
// excludes cache), because that is the dialect the /v1/messages relay bills.
export function relayAnthropicStream(upstreamResponse, {
  splitter, headers, fallbackUsage = null, onUsage,
} = {}) {
  let usage = null;
  return pumpFramed(upstreamResponse, {
    splitter: splitter || lineSplitter('sse'),
    headers,
    onData(payload) {
      if (payload === '[DONE]') return [];
      let ev;
      try { ev = JSON.parse(payload); } catch { return []; }
      if (!isObj(ev) || typeof ev.type !== 'string') return [];
      if (ev.type === 'message_start' && isObj(ev.message?.usage)) {
        usage = { ...ev.message.usage };
      } else if (ev.type === 'message_delta' && isObj(ev.usage)) {
        usage = { ...(usage || {}), ...ev.usage };
      }
      return [`event: ${ev.type}\ndata: ${payload}\n\n`];
    },
    finalize() {
      if (!onUsage) return undefined;
      if (!usage) return onUsage(fallbackAnthropicUsage(fallbackUsage));
      return onUsage({
        input_tokens: num(usage.input_tokens),
        output_tokens: num(usage.output_tokens),
        cache_read_input_tokens: num(usage.cache_read_input_tokens),
        cache_creation_input_tokens: num(usage.cache_creation_input_tokens),
      });
    },
  });
}
