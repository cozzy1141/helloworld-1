// GAP-010 · `/v1/responses` WebSocket mode (upstream @185e1e5).
//
// Upstream reference:
//   router/relay-router.go   GET /v1/responses is registered BEFORE
//                            ModelRequestRateLimit; every response.create then
//                            runs the ordinary TokenAuth + rate-limit runner.
//   controller/responses_websocket.go
//                            ResponsesWebSocket: upgrade the client socket,
//                            keep credentials from the handshake, and execute
//                            the middleware chain once per create event.
//   relay/responses_websocket.go
//                            ResponsesWebSocketHelper: channel selection on
//                            the first create, a pinned upstream socket for
//                            later creates, stream_id correlation, cancel
//                            control frames, one terminal event per response,
//                            ConsumeResponsesQuota on completion/disconnect.
//   service/responses_usage.go
//                            ResponsesUsageAccumulator: terminal usage wins,
//                            otherwise estimate output from delivered deltas
//                            and bill the prompt once generation started.
//
// This module deliberately builds on GAP-009's Workers-native socket plumbing
// (`isWebSocketUpgrade`, `parseRealtimeEvent`, `createRealtimeSessionRegistry`,
// `defaultConnectUpstream`) and on the existing Responses wire helpers
// (`buildResponseStream`) and cross-wire converters (`convertStream`,
// `toChatRequest`, `fromChatRequest`). Nothing here imports Node's `ws`.
//
// All D1/channel/pricing work is injectable through `deps.services`, so the
// unit suite drives full sessions with mocks and never contacts an upstream.

import * as db from './db.js';
import * as billing from './billing.js';
import * as pricing from './model_pricing.js';
import * as modelRateLimit from './model_rate_limit.js';
import { channelSelectOptions } from './channel_types.js';
import { channelKeyForRelay, keyLogSuffix } from './relay/pipeline.js';
import { tokenModelAllowsModel } from './model_limit.js';
import { messageWithRequestId } from './request_id.js';
import { logExtraFields } from './log_fields.js';
import {
  createRealtimeSessionRegistry, defaultConnectUpstream, isWebSocketUpgrade,
  parseRealtimeEvent,
} from './realtime_ws.js';
import {
  buildResponseStream, inputTokens as responsesInputTokens,
  lastUserText as responsesLastUser, estimateTokens as responsesEstimateTokens,
} from './responses.js';
import {
  convertStream, fromChatRequest, toChatRequest, WIRE_RESPONSES,
} from './protocol_convert.js';
import { adapterForChannelType } from './channel_adapter.js';

export const RESPONSES_WS_PATH = '/v1/responses';

// Upstream relay/responses_websocket.go ends a generation on any of these.
export const RESPONSES_WS_TERMINAL_TYPES = Object.freeze(new Set([
  'response.completed', 'response.done', 'response.failed',
  'response.incomplete', 'response.cancelled', 'response.canceled',
]));

// Envelope members that belong to the WebSocket frame, not to the HTTP-shaped
// Responses request body (upstream normalizeResponsesWSCreateEvent).
export const RESPONSES_WS_ENVELOPE_FIELDS = Object.freeze([
  'type', 'event_id', 'stream_id', 'generate', 'stream', 'stream_options', 'background',
]);

const enc = new TextEncoder();

function randomId(prefix) {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return `${prefix}_${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/** True only for a GET Upgrade request on the Responses path. */
export function isResponsesWebSocketUpgrade(request) {
  if (!isWebSocketUpgrade(request)) return false;
  try { return new URL(request.url).pathname === RESPONSES_WS_PATH; } catch { return false; }
}

/** Parse a WS frame as a Responses event; binary frames are UTF-8 JSON too. */
export function parseResponsesWsEvent(raw) {
  const parsed = parseRealtimeEvent(raw);
  if (!parsed.ok) return { ok: false, error: 'invalid responses websocket event JSON' };
  return { ok: true, event: parsed.event };
}

/**
 * Turn a `response.create` event into the request body the HTTP relay would
 * have received. The upstream envelope (`type`, `event_id`, `stream_id`, ...)
 * never enters the body; the legacy wrapped `response` form is accepted too.
 */
export function normalizeResponsesWsCreate(event) {
  const source = event?.response && typeof event.response === 'object' && !Array.isArray(event.response)
    ? event.response : event;
  const payload = {};
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return { ok: false, error: 'response.create request must be a JSON object' };
  }
  for (const [key, value] of Object.entries(source)) {
    if (!RESPONSES_WS_ENVELOPE_FIELDS.includes(key)) payload[key] = value;
  }
  // The legacy wrapped form carries its stream id inside `response`.
  const innerStream = source.stream_id;
  const streamId = (typeof event?.stream_id === 'string' ? event.stream_id : '')
    || (typeof innerStream === 'string' ? innerStream : '');
  const generate = event?.generate !== undefined ? event.generate : source.generate;
  return {
    ok: true,
    payload,
    streamId: String(streamId || '').slice(0, 256),
    eventId: String(event?.event_id || ''),
    generate,
  };
}

/** OpenAI-shaped error event, the WS equivalent of controller.Relay's envelope. */
export function responsesWsErrorEvent(message, {
  code = 'responses_ws_error', type = 'invalid_request_error',
  eventId, streamId, requestId = '', status = 400,
} = {}) {
  const event = {
    type: 'error',
    event_id: eventId || randomId('evt'),
    status,
    error: { type, code, message: messageWithRequestId(String(message || ''), requestId) },
  };
  if (streamId) event.stream_id = streamId;
  return event;
}

/** Local session state (upstream responsesWSSession + wsmanager entry). */
export function createResponsesWsSession({ model = '', requestId = '', clock = () => Date.now() } = {}) {
  return {
    id: randomId('rws'),
    model: String(model || ''),
    requestId,
    createdAt: clock(),
    clientEvents: 0,
    upstreamEvents: 0,
    generations: 0,
    lastResponseId: '',
    lockedModel: '',
    lockedChannelId: 0,
    lockedGroup: '',
    error: null,
    usage: { prompt: 0, completion: 0, cached: 0 },
    chargedQuota: 0,
  };
}

export const activeResponsesSessions = createRealtimeSessionRegistry();

function toWebSocketUrl(raw) {
  const url = String(raw || '');
  if (url.startsWith('https://')) return `wss://${url.slice(8)}`;
  if (url.startsWith('http://')) return `ws://${url.slice(7)}`;
  return url;
}

function upstreamResponsesUrl(base) {
  const clean = toWebSocketUrl(String(base || '').replace(/\/+$/, ''));
  if (!clean) return '';
  return `${clean}/v1/responses`;
}

function upstreamHeaders({ headers, channelKey, apiKey }) {
  const out = new Headers();
  out.set('Authorization', `Bearer ${apiKey || channelKey || ''}`);
  out.set('Content-Type', 'application/json');
  const subprotocol = headers?.get?.('sec-websocket-protocol');
  if (subprotocol) out.set('Sec-WebSocket-Protocol', subprotocol);
  return out;
}

/**
 * Build the upstream `response.create` frame. Native Responses channels get
 * the OpenAI wire event; other channel wires are converted through the same
 * canonical-chat bridge as POST /v1/responses.
 */
export function buildResponsesWsCreateFrame(normalized, { model, wire = WIRE_RESPONSES } = {}) {
  const { payload, streamId, eventId, generate } = normalized;
  const frame = wire === WIRE_RESPONSES
    ? { ...payload, model: model || payload.model }
    : fromChatRequest(
      wire,
      toChatRequest(WIRE_RESPONSES, payload, { model, stream: true }),
      { model, stream: true },
    );
  frame.type = 'response.create';
  if (eventId) frame.event_id = eventId;
  if (streamId) frame.stream_id = streamId;
  if (generate !== undefined) frame.generate = generate;
  return frame;
}

function terminalType(event) {
  return RESPONSES_WS_TERMINAL_TYPES.has(String(event?.type || ''));
}

function channelTerminal(wire, event) {
  if (!event || typeof event !== 'object') return false;
  if (wire === WIRE_RESPONSES) return terminalType(event);
  if (wire === 'anthropic') {
    return event.type === 'message_stop' || typeof event.stop_reason === 'string';
  }
  if (wire === 'gemini') {
    return !!(event.candidates || []).some?.((c) => !!c?.finishReason)
      || (event.done === true && !!event.candidates);
  }
  // OpenAI chat chunks on a WebSocket channel.
  return !!(event.choices || []).some?.((c) => !!c?.finish_reason);
}

function usageFromResponsesEvent(event) {
  const usage = event?.response?.usage || event?.usage;
  if (!usage || typeof usage !== 'object') return null;
  const input = usage.input_tokens_details || {};
  const output = usage.output_tokens_details || {};
  return {
    prompt: num(usage.input_tokens ?? usage.prompt_tokens),
    completion: num(usage.output_tokens ?? usage.completion_tokens),
    cached: num(input.cached_tokens ?? usage.cached_tokens),
    cacheCreation: num(usage.cache_creation_tokens ?? input.cache_creation_tokens),
    total: num(usage.total_tokens),
  };
}

const DEFAULT_SERVICES = {
  selectChannel: (...args) => db.selectChannel(...args),
  channelKeyForRelay: (...args) => channelKeyForRelay(...args),
  reserveForRelay: (...args) => billing.reserveForRelay(...args),
  settleForRelay: (...args) => billing.settleForRelay(...args),
  releaseForRelay: (...args) => billing.releaseForRelay(...args),
  addLog: (...args) => db.addLog(...args),
  computeQuota: (...args) => pricing.computeQuota(...args),
  isKnownModel: (...args) => pricing.isKnownModel(...args),
  tokenAllowsModel: (...args) => tokenModelAllowsModel(...args),
};

/**
 * Handle an authenticated `/v1/responses` WebSocket upgrade.
 *
 * The caller (src/index.js handleV1) has already resolved the key, expiry,
 * user status, IP allowlist, pricing and group. Channel selection and request
 * rate limiting are deliberately NOT done here at handshake time: they run
 * on each `response.create`, matching upstream's route ordering.
 *
 * Injectable for tests: pairFactory, connectUpstream, makeResponse, services,
 * registry, clock, admitModelRequest. No real upstream is contacted unless
 * the default dial is used.
 */
export async function handleResponsesUpgrade(request, env, ctx, deps = {}) {
  const {
    requestId = '', headers = {}, token, user, pricingCfg,
    groupCtx = { group: 'default', ratio: 1 },
    registry = activeResponsesSessions,
    clock = () => Date.now(),
  } = deps;
  const svc = { ...DEFAULT_SERVICES, ...(deps.services || {}) };
  const admitModelRequest = deps.admitModelRequest
    || ((args) => modelRateLimit.admitModelRequest(env.DB, { ...args, env }));
  const connectUpstream = deps.connectUpstream || defaultConnectUpstream;
  const makeResponse = deps.makeResponse || ((ws) => new Response(null, { status: 101, webSocket: ws }));
  const pairFactory = deps.pairFactory || (() => new WebSocketPair());

  const pair = pairFactory();
  const client = pair[0];
  const server = pair[1];
  // Workers requires the Worker-side socket to be accepted; the browser-facing
  // socket (pair[0]) is the one returned in the 101 response.
  server.accept();

  const url = new URL(request.url);
  const modelHint = String(url.searchParams.get('model') || deps.model || '').trim();
  const session = createResponsesWsSession({ model: modelHint, requestId, clock });
  session.clientSocket = client;
  session.serverSocket = server;

  let upstream = null;
  let upstreamAttached = false;
  let channel = null;
  let channelWire = WIRE_RESPONSES;
  let upstreamKey = '';
  let upstreamModel = '';
  let active = null;
  let finalized = false;
  let finalizeResolve;
  session.finished = new Promise((resolve) => { finalizeResolve = resolve; });

  let clientQueue = Promise.resolve();
  let upstreamQueue = Promise.resolve();
  const listeners = new Map();

  function attach(ws, side) {
    const handlers = {};
    for (const type of ['message', 'close', 'error']) {
      handlers[type] = (event) => {
        if (side === 'client') {
          clientQueue = clientQueue.then(() => onEvent(side, type, event)).catch((e) => {
            sendError(`responses websocket client event failed: ${e?.message || e}`, {
              code: 'client_event_error',
            });
          });
        } else {
          upstreamQueue = upstreamQueue.then(() => onEvent(side, type, event)).catch((e) => {
            console.error(`responses websocket ${side} event failed`, e);
          });
        }
      };
      ws.addEventListener(type, handlers[type]);
    }
    listeners.set(ws, handlers);
  }
  function detachAll() {
    for (const [ws, handlers] of listeners) {
      for (const [type, fn] of Object.entries(handlers)) {
        try { ws.removeEventListener(type, fn); } catch { /* socket already gone */ }
      }
    }
    listeners.clear();
  }

  function send(ws, value) {
    if (!ws) return false;
    try {
      ws.send(typeof value === 'string' ? value : JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  }
  const sendClient = (event) => send(server, event);
  const sendUpstream = (event) => send(upstream, event);
  const sendError = (message, options = {}) => sendClient(responsesWsErrorEvent(message, {
    ...options, requestId, eventId: options.eventId || active?.eventId,
    streamId: options.streamId || active?.streamId,
  }));
  let closeRequested = null;
  function closeBoth(code, reason) {
    if (closeRequested !== null) return; // preserve a policy close (1008)
    closeRequested = code;
    for (const ws of [client, upstream]) {
      try { ws?.close(code, reason); } catch { /* already closed */ }
    }
  }

  // The registry key is pinned to the handshake id: no upstream event may
  // replace it with a response id and strand the entry.
  const registryId = session.id;
  registry.register(session, (reason) => {
    closeBoth(1008, String(reason || 'session closed'));
    void finalize('registry_close');
  });
  const unregisterSession = () => registry.unregister(registryId);

  /**
   * Settle one generation exactly once. A terminal event supplies the real
   * usage; a disconnect supplies an estimate from the frames already delivered
   * (upstream ConsumeResponsesQuota defers to accumulator.Finish()). A response
   * that started but delivered nothing still bills its estimated prompt.
   */
  async function settleGeneration(gen, reason, { bill = true } = {}) {
    if (!gen || gen.settled) return null;
    gen.settled = true;
    gen.reason = reason;
    if (active === gen) active = null;
    let quota = 0;
    if (gen.reservation && gen.reservationOpen) {
      gen.reservationOpen = false;
      if (bill) {
        const terminalUsage = gen.usage || {};
        const prompt = num(terminalUsage.prompt) || responsesInputTokens(gen.payload);
        const completion = num(terminalUsage.completion)
          || (gen.outputText ? responsesEstimateTokens(gen.outputText) : 0);
        const cached = num(terminalUsage.cached);
        const cacheCreation = num(terminalUsage.cacheCreation);
        const normalized = {
          prompt_tokens: prompt, completion_tokens: completion,
          cached_tokens: cached, cache_creation_tokens: cacheCreation,
          total_tokens: prompt + completion,
        };
        try {
          quota = Math.max(0, Math.trunc(Number(svc.computeQuota({
            model: session.model, usage: normalized,
            groupRatio: Number(groupCtx.ratio) || 1, cfg: pricingCfg,
            request: { body: gen.payload },
          }).quota) || 0));
        } catch (e) {
          console.error('responses websocket quota computation failed', e);
        }
        session.usage.prompt += prompt;
        session.usage.completion += completion;
        session.usage.cached += cached;
        session.chargedQuota += quota;
        try {
          await svc.settleForRelay(env.DB, {
            tokenId: token?.id, userId: user?.id,
            reserved: gen.reservation.reserved, actual: quota,
          });
        } catch (e) {
          console.error('responses websocket settlement failed', e);
        }
        const detail = [
          `模型: ${session.model}`,
          '协议: responses-ws',
          `渠道: ${channel ? `${channel.name}#${channel.id}` : 'direct'}`,
          `分组: ${groupCtx.group || 'default'}(x${groupCtx.ratio ?? 1})`,
          `响应: ${gen.responseId || gen.id}`, `流: ${gen.streamId || '-'}`,
          `输入: ${prompt}`, `输出: ${completion}`,
        ].join(' | ') + keyLogSuffix({ isMulti: false });
        const logPromise = svc.addLog(env.DB, {
          user_id: user?.id || 0, token_id: token?.id || 0,
          token_name: token?.name || '', model_name: session.model,
          type: 2, content: detail, quota,
          prompt_tokens: prompt, completion_tokens: completion,
          group_name: groupCtx.group || 'default', channel_id: channel?.id || 0,
          request_id: gen.requestId || requestId, upstream_request_id: '',
          ...logExtraFields({
            request, user, startedAt: gen.startedAt, isStream: true,
            other: { cache_tokens: cached, cache_write_tokens: cacheCreation },
          }),
        }).catch((e) => { console.error('responses websocket log write failed', e); });
        if (typeof ctx?.waitUntil === 'function') ctx.waitUntil(logPromise);
        else await logPromise;
        gen.lease?.commit?.();
      } else {
        try {
          await svc.releaseForRelay(env.DB, {
            tokenId: token?.id, userId: user?.id, reserved: gen.reservation.reserved,
          });
        } catch (e) {
          console.error('responses websocket reservation release failed', e);
        }
        gen.lease?.fail?.();
      }
    } else {
      // No quota reservation was ever taken; still resolve the request lease.
      if (bill) gen.lease?.commit?.();
      else if (gen.lease) await gen.lease.fail?.();
    }
    return { gen, reason, charge: quota };
  }

  async function finalize(reason) {
    if (finalized) return { session, reason, charge: session.chargedQuota };
    finalized = true;
    unregisterSession();
    detachAll();
    closeBoth(1000, String(reason || 'session closed'));
    const pending = active;
    if (pending) {
      // A generation without a terminal event still owes whatever was already
      // delivered; never silently releases a started stream's slot.
      await settleGeneration(pending, reason, { bill: !!pending.started });
    }
    const result = { session, reason, charge: session.chargedQuota };
    finalizeResolve?.(result);
    return result;
  }

  /** Maintain one stateful convertStream() bridge per generated response. */
  function ensureConverter(gen) {
    if (channelWire === WIRE_RESPONSES || gen.converter) return;
    let inputController;
    const input = new ReadableStream({
      start(controller) { inputController = controller; },
    });
    const fallbackUsage = {
      prompt_tokens: responsesInputTokens(gen.payload), completion_tokens: 0,
    };
    const converted = convertStream(new Response(input), {
      from: channelWire, to: WIRE_RESPONSES, model: session.model,
      id: gen.responseId || undefined,
      fallbackUsage,
      onUsage(usage, success = true) {
        gen.usage = {
          prompt: num(usage.prompt_tokens ?? usage.input_tokens),
          completion: num(usage.completion_tokens ?? usage.output_tokens),
        };
        void settleGeneration(gen, success ? 'terminal' : 'upstream_error', { bill: success });
      },
    });
    gen.converterClosed = false;
    gen.converter = {
      feed(raw) {
        try { inputController.enqueue(enc.encode(`data: ${raw}\n\n`)); } catch { /* closed */ }
      },
      finish() {
        if (gen.converterClosed) return;
        gen.converterClosed = true;
        try { inputController.close(); } catch { /* already closed */ }
      },
    };
    gen.converterPump = (async () => {
      const reader = converted.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (!finalized) {
        let chunk;
        try { chunk = await reader.read(); } catch { break; }
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value || new Uint8Array(), { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          const text = line.trim();
          if (!text.startsWith('data:')) continue;
          const payload = text.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            const event = JSON.parse(payload);
            if (event?.type === 'response.output_text.delta' && typeof event.delta === 'string') {
              gen.outputText += event.delta;
            }
            if (event?.response?.id) gen.responseId = String(event.response.id);
            sendClient(event);
          } catch { /* ignore non-JSON emitted frames */ }
        }
      }
    })();
  }

  async function dial(gen) {
    if (dialPromise) return dialPromise;
    dialPromise = (async () => {
      if (!channel) return false;
      const base = (channel && channel.base_url) || env.UPSTREAM_BASE_URL || '';
      const target = upstreamResponsesUrl(base);
      if (!target) return false; // local echo: no upstream channel configured
      try {
        upstream = await connectUpstream(target, upstreamHeaders({
          headers: request.headers, channelKey: upstreamKey, apiKey: upstreamKey,
        }), { request, channel, session, headers });
        attach(upstream, 'upstream');
        upstreamAttached = true;
        return true;
      } catch (e) {
        sendError(`upstream responses websocket unavailable: ${e?.message || e}`, {
          code: e?.status ? `upstream_http_${e.status}` : 'upstream_connect_failed',
          eventId: gen.eventId, streamId: gen.streamId,
        });
        await settleGeneration(gen, 'upstream_connect_failed', { bill: false });
        return false;
      }
    })();
    return dialPromise;
  }
  let dialPromise = null;

  /** Deterministic offline echo, using the same Responses SSE builder as POST. */
  async function pumpLocalEcho(gen) {
    const content = `[newapi cloudflare] responses echo: ${responsesLastUser(gen.payload)}`;
    const input = responsesInputTokens(gen.payload);
    const output = responsesEstimateTokens(content);
    const stream = buildResponseStream({
      model: session.model, content, input, output, chunkSize: 8,
    });
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    while (!finalized) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const text = decoder.decode(chunk.value || new Uint8Array());
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        let event;
        try { event = JSON.parse(trimmed.slice(5).trim()); } catch { continue; }
        if (event?.type === 'response.output_text.delta' && typeof event.delta === 'string') {
          gen.outputText += event.delta;
        }
        if (event?.response?.id) gen.responseId = String(event.response.id);
        gen.started = true;
        sendClient(event);
        if (terminalType(event)) {
          gen.usage = usageFromResponsesEvent(event) || {
            prompt: input, completion: output, cached: 0, cacheCreation: 0,
          };
          await settleGeneration(gen, 'terminal');
        }
      }
    }
  }

  async function startGeneration(event) {
    if (finalized) return;
    if (active) {
      sendError('another response.create is already in progress on this websocket connection', {
        code: 'concurrent_response', eventId: normalizeEventId(event), streamId: normalizeStreamId(event),
      });
      return;
    }
    const normalized = normalizeResponsesWsCreate(event);
    if (!normalized.ok) {
      sendError(normalized.error, { eventId: normalizeEventId(event) });
      return;
    }
    const model = String(normalized.payload.model || '').trim();
    if (!model) {
      sendError('model is required in response.create', {
        eventId: normalized.eventId, streamId: normalized.streamId,
      });
      return;
    }
    if (session.lockedModel && session.lockedModel !== model) {
      sendError(`responses websocket connection is locked to model ${session.lockedModel}`, {
        eventId: normalized.eventId, streamId: normalized.streamId,
      });
      return;
    }

    // Upstream re-runs TokenAuth + ModelRequestRateLimit for every create.
    const admission = await admitModelRequest({
      userId: user?.id, group: groupCtx.group || 'default',
    });
    if (!admission?.allowed) {
      const limit = admission?.reason === 'total'
        ? admission?.limits?.total : admission?.limits?.success;
      sendError(`请求速率限制：每 ${admission?.config?.duration_minutes || 1} 分钟最多 ${limit} 次请求`, {
        code: 'rate_limit_exceeded', eventId: normalized.eventId,
        streamId: normalized.streamId, status: 429,
      });
      return;
    }

    if (!svc.isKnownModel(model, pricingCfg)
      || !svc.tokenAllowsModel(token?.model_limits, model)) {
      await admission.lease?.fail?.();
      sendError('unknown model or model not allowed for this token', {
        eventId: normalized.eventId, streamId: normalized.streamId,
      });
      return;
    }

    session.generations++;
    const gen = {
      id: `gen_${session.generations}`,
      requestId: `${requestId}-ws-${session.generations}`,
      eventId: normalized.eventId, streamId: normalized.streamId,
      payload: normalized.payload, startedAt: clock(),
      outputText: '', usage: null, upstreamEvents: 0,
      reservation: null, reservationOpen: false, lease: admission.lease || null,
      settled: false, started: false, responseId: '', converter: null,
    };
    active = gen;

    try {
      if (!channel) {
        channel = await svc.selectChannel(
          env.DB, model, groupCtx.group || 'default', null, channelSelectOptions('openai')
        );
        if (channel?.pool_exhausted) throw new Error(`channel ${channel.name}#${channel.id} has no enabled key`);
        const keySelection = await svc.channelKeyForRelay(env, channel, headers);
        if (!keySelection.ok) throw new Error(keySelection.message || 'no enabled key');
        upstreamKey = (channel ? (keySelection.key || env.UPSTREAM_API_KEY || token?.key) : null)
          || env.UPSTREAM_API_KEY || '';
        upstreamModel = model;
        if (channel?.model_mapping) {
          try {
            const map = JSON.parse(channel.model_mapping);
            if (map && map[model]) upstreamModel = String(map[model]);
          } catch { /* malformed mapping keeps the requested model */ }
        }
        const adapter = channel ? adapterForChannelType(channel.type, WIRE_RESPONSES) : null;
        // An OpenAI channel on the Responses WebSocket endpoint speaks the
        // Responses wire directly (upstream's FilterResponsesWebSocket); only
        // genuinely different channel protocols use the SSE bridge.
        channelWire = adapter?.protocol === 'openai' ? WIRE_RESPONSES : (adapter?.protocol || WIRE_RESPONSES);
        session.lockedModel = model;
        session.lockedChannelId = channel?.id || 0;
        session.lockedGroup = groupCtx.group || 'default';
      } else {
        const keySelection = await svc.channelKeyForRelay(env, channel, headers);
        if (!keySelection.ok) throw new Error(keySelection.message || 'no enabled key');
        upstreamKey = keySelection.key || upstreamKey;
      }
      session.model = model;
      gen.reservation = await svc.reserveForRelay(env.DB, {
        token, user, model, body: gen.payload,
        groupRatio: groupCtx.ratio, cfg: pricingCfg,
      });
      if (!gen.reservation.ok) throw new Error('insufficient quota');
      gen.reservationOpen = true;

      const connected = await dial(gen);
      if (!connected && upstreamResponsesUrl((channel && channel.base_url) || env.UPSTREAM_BASE_URL)) {
        throw new Error('upstream responses websocket unavailable');
      }

      const frame = buildResponsesWsCreateFrame(normalized, { model: upstreamModel, wire: channelWire });
      if (channelWire !== WIRE_RESPONSES) ensureConverter(gen);
      gen.started = true;
      if (connected) {
        if (!sendUpstream(frame)) throw new Error('upstream websocket is closed');
      } else {
        await pumpLocalEcho(gen);
      }
    } catch (e) {
      sendError(`responses websocket request failed: ${e?.message || e}`, {
        code: 'upstream_connect_failed', eventId: gen.eventId, streamId: gen.streamId,
      });
      await settleGeneration(gen, 'request_failed', { bill: false });
    }
  }

  function normalizeEventId(event) {
    return typeof event?.event_id === 'string' ? event.event_id : '';
  }
  function normalizeStreamId(event) {
    return typeof event?.stream_id === 'string' ? event.stream_id : '';
  }

  async function handleUpstreamMessage(event) {
    const gen = active;
    if (!gen) {
      // Idle/duplicate frames from the pinned socket are forwarded, but never
      // settle a response that has already completed.
      sendClient(event);
      return;
    }
    if (event.stream_id && gen.streamId && event.stream_id !== gen.streamId) {
      sendClient(event); // another stream_id on the shared connection
      return;
    }
    if (event.response?.id && event.response.id === session.lastResponseId && terminalType(event)) {
      return; // repeated terminal from the previous generation
    }
    gen.upstreamEvents++;
    session.upstreamEvents++;
    gen.started = true;
    if (event.response?.id) gen.responseId = String(event.response.id);
    if (channelWire !== WIRE_RESPONSES) {
      gen.converter?.feed(JSON.stringify(event));
      if (channelTerminal(channelWire, event)) {
        gen.converter?.finish();
        // onUsage() settles; a converter that never reports usage still owes
        // the estimated prompt once the terminal has been consumed.
      }
      return;
    }
    const usage = usageFromResponsesEvent(event);
    if (usage) gen.usage = usage;
    if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
      gen.outputText += event.delta;
    }
    if (event.type === 'error') {
      session.error = String(event.error?.message || event.error || 'upstream responses error');
    }
    sendClient(event);
    if (terminalType(event)) {
      if (event.response?.id) session.lastResponseId = String(event.response.id);
      gen.converter?.finish();
      await settleGeneration(gen, 'terminal');
    }
  }

  async function handleClientMessage(raw) {
    const parsed = parseResponsesWsEvent(raw);
    if (!parsed.ok) {
      sendError(parsed.error, { code: 'invalid_event' });
      return;
    }
    const event = parsed.event;
    session.clientEvents++;
    if (event.type === 'response.create') return startGeneration(event);
    if (event.type === 'response.cancel') {
      if (!upstream || !active) {
        sendError('no active response to cancel', {
          code: 'response_not_active', eventId: normalizeEventId(event),
          streamId: normalizeStreamId(event),
        });
        return;
      }
      sendUpstream(event);
      return;
    }
    sendError(`unsupported websocket event "${event.type}"`, {
      code: 'invalid_request_error', eventId: normalizeEventId(event),
      streamId: normalizeStreamId(event),
    });
  }

  async function onEvent(side, type, event) {
    if (finalized) return;
    if (side === 'client' && type === 'message') return handleClientMessage(event?.data);
    if (side === 'client' && (type === 'close' || type === 'error')) {
      return finalize('client_closed');
    }
    if (side === 'upstream' && type === 'message') {
      const parsed = parseResponsesWsEvent(event?.data);
      if (!parsed.ok) {
        sendError('invalid responses event from upstream', { code: 'bad_response' });
        return;
      }
      return handleUpstreamMessage(parsed.event);
    }
    if (side === 'upstream' && (type === 'close' || type === 'error')) {
      if (Number(event?.code || 1000) !== 1000) {
        sendError(`upstream websocket closed (${event?.code || 0})`, { code: 'upstream_closed' });
      }
      return finalize('upstream_closed');
    }
  }

  // Browser frames arrive on the accepted Worker-side socket; sending on it
  // delivers to the socket returned to the browser.
  attach(server, 'client');
  ctx?.waitUntil?.(session.finished);
  return makeResponse(client);
}

// Kept as a named export so callers/tests can share the GAP-009 registry type
// without creating a second session table.
export { createRealtimeSessionRegistry as createResponsesSessionRegistry };
