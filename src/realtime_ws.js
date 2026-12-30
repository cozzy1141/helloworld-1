// GAP-009 · `/v1/realtime` WebSocket relay (upstream @185e1e5).
//
// Upstream reference:
//   router/relay-router.go  GET /v1/realtime -> RelayFormatOpenAIRealtime
//                           (TokenAuth -> ModelRequestRateLimit -> Distribute)
//   controller/relay.go     upgrade the client socket, then relay.WssHelper
//   relay/websocket.go      adaptor.DoRequest (DoWssRequest) + DoResponse
//   relay/channel/api_request.go::DoWssRequest  dial the upstream socket
//   relay/channel/openai/relay_realtime.go      two reader pumps, event-type
//                           aware token counting, per-response quota, logs
//   pkg/wsmanager           active-session registry (close on channel change)
//
// Workers have no goroutines and no `gorilla/websocket`: the client socket is
// a `WebSocketPair` and the upstream socket comes from a `fetch()` carrying an
// `Upgrade: websocket` header. Both expose the same addEventListener/send/
// close surface, so this module keeps the upstream architecture (one reader
// per side, event-type mapping, session state, last-close cleanup) while using
// only platform APIs. There is deliberately no dependency on Node's `ws`.
//
// Everything that needs D1, a channel or pricing is injectable through
// `deps.services`, so the unit suite can drive a full session with mocks and
// never contact a real realtime upstream.

import * as db from './db.js';
import * as billing from './billing.js';
import * as pricing from './model_pricing.js';
import { channelSelectOptions, isOpenAICompatibleChannelType } from './channel_types.js';
import { channelKeyForRelay, keyLogSuffix } from './relay/pipeline.js';
import { relayFetch } from './relay/http.js';
import { tokenModelAllowsModel } from './model_limit.js';
import { messageWithRequestId } from './request_id.js';
// GAP-031: the realtime WebSocket consume log is a streaming bill() call site,
// so it writes the same four upstream model/log.go fields as the HTTP relays.
import { logExtraFields } from './log_fields.js';
// D1-impl (2026-12-06): upstream router order is TokenAuth ->
// ModelRequestRateLimit -> Distribute, so the handshake admits once here
// (the Responses WS relay already does the equivalent per response.create).
import * as modelRateLimit from './model_rate_limit.js';
// D1-impl: reuse the native Azure adapter's version/deployment/root rules
// instead of the hardcoded 2024-10-01-beta string this module used to dial
// with (upstream adaptor.go reads info.ApiVersion, defaulting to
// AZURE_DEFAULT_API_VERSION = 2025-04-01-preview).
import { azureApiVersion, azureDeployment, azureResourceRoot } from './channels/azure.js';
import { channelOptions } from './channel_setting.js';

export const REALTIME_PATH = '/v1/realtime';

// Upstream relaykit/dto/realtime.go plus the remaining OpenAI realtime wire
// events. Unknown types are passed through untouched (forward compatibility):
// the sets drive accounting/mapping, they are not an allowlist that drops
// events a newer upstream may introduce.
export const CLIENT_EVENT_TYPES = Object.freeze(new Set([
  'error', 'session.update', 'conversation.item.create', 'conversation.item.delete',
  'conversation.item.retrieve', 'input_audio_buffer.append', 'input_audio_buffer.commit',
  'input_audio_buffer.clear', 'response.create', 'response.cancel',
]));
export const SERVER_EVENT_TYPES = Object.freeze(new Set([
  'error', 'session.created', 'session.updated', 'conversation.item.created',
  'conversation.item.deleted', 'conversation.item.retrieved', 'conversation.item.truncated',
  'input_audio_buffer.committed', 'input_audio_buffer.speech_started',
  'input_audio_buffer.speech_stopped', 'response.created', 'response.in_progress',
  'response.completed', 'response.done', 'response.output_item.added',
  'response.output_item.done', 'response.content_part.added', 'response.content_part.done',
  'response.audio.delta', 'response.audio.done', 'response.audio_transcript.delta',
  'response.audio_transcript.done', 'response.text.delta', 'response.text.done',
  'response.function_call_arguments.delta', 'response.function_call_arguments.done',
  'rate_limits.updated',
]));

// Tolerated spellings from SDKs that predate the GA realtime API. Canonical
// names are the ones upstream new-api forwards.
export const EVENT_ALIASES = Object.freeze({
  'session.config': 'session.update',
  'audio.append': 'input_audio_buffer.append',
  'audio.commit': 'input_audio_buffer.commit',
  'item.create': 'conversation.item.create',
  'response.completed': 'response.done',
});

const SESSION_FIELDS = Object.freeze([
  'model', 'modalities', 'instructions', 'voice', 'input_audio_format',
  'output_audio_format', 'input_audio_transcription', 'turn_detection',
  'tool_choice', 'temperature', 'max_response_output_tokens',
]);

function randomId(prefix) {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return `${prefix}_${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** True only for a GET Upgrade request on the realtime path. */
export function isWebSocketUpgrade(request) {
  if (!request || String(request.method || 'GET').toUpperCase() !== 'GET') return false;
  const upgrade = String(request.headers?.get?.('upgrade') || '').toLowerCase();
  return upgrade === 'websocket';
}

/** OpenAI-shaped error event, the WS equivalent of controller.Relay's WssError. */
export function realtimeErrorEvent(message, {
  code = 'realtime_error',
  type = 'invalid_request_error',
  eventId,
  requestId = '',
} = {}) {
  return {
    type: 'error',
    event_id: eventId || randomId('evt'),
    error: { type, code, message: messageWithRequestId(String(message || ''), requestId) },
  };
}

/** Parse a WS frame into a realtime event; binary frames are UTF-8 JSON too. */
export function parseRealtimeEvent(raw) {
  let text = raw;
  if (typeof raw !== 'string') {
    try {
      if (raw instanceof ArrayBuffer) text = new TextDecoder().decode(raw);
      else if (raw?.buffer instanceof ArrayBuffer && typeof raw.byteLength === 'number') {
        text = new TextDecoder().decode(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
      } else text = String(raw ?? '');
    } catch {
      return { ok: false, error: 'invalid realtime event encoding' };
    }
  }
  try {
    const event = JSON.parse(text);
    if (!event || typeof event !== 'object' || Array.isArray(event)
      || typeof event.type !== 'string' || !event.type) {
      return { ok: false, error: 'realtime event must be an object with a string type' };
    }
    return { ok: true, event };
  } catch {
    return { ok: false, error: 'invalid realtime event JSON' };
  }
}

/** Local session state (upstream RelayInfo + wsmanager entry). */
export function createSession({ model = '', requestId = '', clock = () => Date.now() } = {}) {
  return {
    id: randomId('sess'),
    model: String(model || ''),
    requestId,
    createdAt: clock(),
    config: { input_audio_format: 'pcm16', output_audio_format: 'pcm16' },
    tools: null,
    // D1-impl: requested (origin) model drives pricing/logs (upstream
    // PreWssConsumeQuota uses OriginModelName); upstreamModel is the
    // channel-mapped name used only for the dial. isFirstRequest mirrors
    // upstream RelayInfo.IsFirstRequest for the response.done tool count.
    originModel: String(model || ''),
    upstreamModel: '',
    isFirstRequest: true,
    localUsage: { inputText: 0, inputAudio: 0, outputText: 0, outputAudio: 0 },
    clientEvents: 0,
    upstreamEvents: 0,
    firstResponseAt: null,
    error: null,
    usage: { inputText: 0, inputAudio: 0, outputText: 0, outputAudio: 0 },
    chargedQuota: 0,
  };
}

/** Local `session.created` shape; useful for mock channels and diagnostics. */
export function sessionCreatedEvent(session) {
  return {
    type: 'session.created',
    event_id: randomId('evt'),
    session: { id: session.id, model: session.model, ...session.config, ...(session.tools ? { tools: session.tools } : {}) },
  };
}

/**
 * Client -> upstream mapping. Mirrors OpenaiRealtimeHandler: a session.update
 * installs tools / audio format into RelayInfo before the frame is forwarded;
 * alias types are canonicalised. Returns the event actually sent upstream.
 */
export function mapClientEvent(event, session) {
  const type = EVENT_ALIASES[event.type] || event.type;
  const mapped = type === event.type ? event : { ...event, type };
  if (type === 'session.update' && event.session && typeof event.session === 'object') {
    for (const field of SESSION_FIELDS) {
      if (event.session[field] !== undefined) session.config[field] = event.session[field];
    }
    if (event.session.model) session.model = String(event.session.model);
    if (event.session.tools !== undefined) session.tools = event.session.tools;
  }
  return mapped;
}

/**
 * Upstream -> client mapping plus session/usage extraction. Unknown event
 * types are forwarded verbatim. response.done carries the authoritative
 * RealtimeUsage (upstream preConsumeUsage); when absent we fall back to the
 * locally accumulated text/audio counters.
 */
export function mapServerEvent(event, session) {
  const type = EVENT_ALIASES[event.type] || event.type;
  if (type === 'session.created' || type === 'session.updated') {
    if (event.session && typeof event.session === 'object') {
      for (const field of SESSION_FIELDS) {
        if (event.session[field] === undefined) continue;
        // Upstream updates audio formats with GetStringIfEmpty(new, old):
        // an empty string from the wire must not clobber the pcm16 default.
        if ((field === 'input_audio_format' || field === 'output_audio_format')
          && !String(event.session[field] || '')) continue;
        session.config[field] = event.session[field];
      }
      if (event.session.id) session.id = String(event.session.id);
      if (event.session.model) session.model = String(event.session.model);
      if (event.session.tools !== undefined) session.tools = event.session.tools;
    }
  }
  let usage = null;
  if (type === 'response.done' || type === 'response.completed') {
    const raw = event.response?.usage || event.usage;
    if (raw && typeof raw === 'object') {
      const input = raw.input_token_details || {};
      const output = raw.output_token_details || {};
      usage = {
        total: num(raw.total_tokens),
        input: num(raw.input_tokens),
        output: num(raw.output_tokens),
        inputText: num(input.text_tokens),
        inputAudio: num(input.audio_tokens),
        inputCached: num(input.cached_tokens),
        outputText: num(output.text_tokens),
        outputAudio: num(output.audio_tokens),
      };
    }
  }
  if (type === 'error') {
    session.error = String(event.error?.message || event.error || 'upstream realtime error');
  }
  return { event: type === event.type ? event : { ...event, type }, type, usage };
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function estimateTextTokens(text) {
  const s = typeof text === 'string' ? text : (text == null ? '' : JSON.stringify(text));
  return Math.ceil(s.length / 4);
}

// Mirrors upstream service.parseAudio exactly: pcm16 is 2 bytes/sample at
// 24 kHz, g711_ulaw/g711_alaw are 1 byte/sample at 8 kHz, and every other
// (unknown) format falls into upstream's default branch of 1 byte/sample
// at 8 kHz. Byte length accounts for base64 padding (upstream decodes the
// payload; the previous floor(len*3/4) over-counted padded inputs).
function audioTokens(base64, format, direction) {
  if (typeof base64 !== 'string' || !base64) return 0;
  const padding = base64.endsWith('==') ? 2 : (base64.endsWith('=') ? 1 : 0);
  const bytes = Math.max(0, Math.floor(base64.length * 3 / 4) - padding);
  if (!bytes) return 0;
  let bytesPerSample = 1;
  let rate = 8000;
  if (String(format || '') === 'pcm16') { bytesPerSample = 2; rate = 24000; }
  const seconds = (bytes / bytesPerSample) / rate;
  const perSecond = direction === 'input' ? (100 / 60 / 0.06) : (200 / 60 / 0.24);
  return Math.max(0, Math.round(seconds * perSecond));
}

/** Event-type aware token counting (upstream service.CountTokenRealtime). */
export function countRealtimeTokens(event, session = {}) {
  let text = 0;
  let audio = 0;
  switch (event.type) {
    case 'session.update':
      // Upstream counts instructions only when the frame carries a session.
      if (event.session) text += estimateTextTokens(event.session.instructions);
      break;
    case 'response.audio.delta':
      audio += audioTokens(event.delta ?? event.audio, session.config?.output_audio_format, 'output');
      break;
    case 'response.audio_transcript.delta':
    case 'response.function_call_arguments.delta':
      text += estimateTextTokens(event.delta);
      break;
    case 'input_audio_buffer.append':
      audio += audioTokens(event.audio, session.config?.input_audio_format, 'input');
      break;
    // Upstream's switch arms the *server* conversation.item.created event
    // (message items, input_text parts only); the client-side
    // conversation.item.create frame is not counted upstream.
    case 'conversation.item.created': {
      if (event.item?.type === 'message' && Array.isArray(event.item.content)) {
        for (const part of event.item.content) {
          if (part?.type === 'input_text') text += estimateTextTokens(part.text);
        }
      }
      break;
    }
    case 'response.done':
      // Upstream counts tool definitions only after the first request
      // (!info.IsFirstRequest); the flag flips in the no-usage billing path.
      if (session.isFirstRequest === false
        && Array.isArray(session.tools) && session.tools.length) {
        for (const tool of session.tools) text += 8 + estimateTextTokens(tool);
      }
      break;
    default:
      break;
  }
  return { text, audio };
}

/** Active-session registry (upstream pkg/wsmanager, without Redis pub/sub). */
export function createRealtimeSessionRegistry() {
  const entries = new Map();
  const registry = {
    get size() { return entries.size; },
    register(session, close) {
      entries.set(session.id, { session, close });
      return () => registry.unregister(session.id);
    },
    unregister(id) { return entries.delete(id); },
    has(id) { return entries.has(id); },
    get(id) { return entries.get(id) || null; },
    list() { return [...entries.values()].map((e) => e.session); },
    close(id, reason = 'channel disabled or deleted') {
      const entry = entries.get(id);
      if (!entry) return false;
      try { entry.close(reason); } catch (e) { console.error('realtime close hook failed', e); }
      return true;
    },
    closeAll(reason) {
      const ids = [...entries.keys()];
      for (const id of ids) registry.close(id, reason);
      return ids.length;
    },
  };
  return registry;
}
export const activeRealtimeSessions = createRealtimeSessionRegistry();

function toWebSocketUrl(raw) {
  const url = String(raw || '');
  if (url.startsWith('https://')) return `wss://${url.slice(8)}`;
  if (url.startsWith('http://')) return `ws://${url.slice(7)}`;
  return url;
}

/** Channel model_mapping (JSON object) -> upstream model name. */
// Mirrors the HTTP gates' channelClaimsModel (index.js): "" models is an
// excluded set, and only OpenAI-compatible channel types may claim-serve
// an unpriced model on the realtime wire.
export function channelClaimsModel(channel, model) {
  if (!channel || !isOpenAICompatibleChannelType(channel.type)) return false;
  const listed = String(channel.models || '').split(',').map((m) => m.trim()).filter(Boolean);
  return listed.length > 0 && listed.includes(String(model));
}

export function mappedUpstreamModel(channel, model) {
  const requested = String(model || '');
  const raw = channel?.model_mapping;
  if (!raw || !requested) return requested;
  try {
    const map = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (map && typeof map === 'object' && !Array.isArray(map)
      && typeof map[requested] === 'string' && map[requested]) return map[requested];
  } catch { /* malformed mapping keeps the requested model (responses_ws parity) */ }
  return requested;
}

export function upstreamRealtimeUrl({ base, model, channel, upstreamModel } = {}) {
  const effectiveModel = String(upstreamModel || model || '');
  const clean = toWebSocketUrl(String(base || '').replace(/\/+$/, ''));
  if (!clean) return '';
  // Azure deployments use the query-driven realtime endpoint (upstream
  // openai/adaptor.go::GetRequestURL, ChannelTypeAzure branch): the
  // deployment name and api-version come from the channel (its `other`
  // api_version, default AZURE_DEFAULT_API_VERSION), and the resource root
  // tolerates a pasted /openai suffix (native Azure adapter parity).
  if (Number(channel?.type) === 3) {
    const options = channelOptions(channel);
    const deployment = azureDeployment(effectiveModel, options);
    const version = azureApiVersion(options);
    let root = clean;
    try { root = toWebSocketUrl(azureResourceRoot(base)); } catch { /* keep appended shape */ }
    return `${root}/openai/realtime?deployment=${encodeURIComponent(deployment)}&api-version=${encodeURIComponent(version)}`;
  }
  const separator = clean.includes('?') ? '&' : '?';
  return `${clean}/v1/realtime${separator}model=${encodeURIComponent(effectiveModel)}`;
}

export function upstreamHeaders({ request, channelKey, model, apiKey, channel } = {}) {
  const headers = new Headers();
  const key = apiKey || channelKey || '';
  // Azure (upstream SetupRequestHeader returns early for ChannelTypeAzure):
  // the key travels in `api-key`, never Authorization/Sec-WebSocket-Protocol
  // (unless the channel explicitly opts into bearer auth_mode here).
  if (Number(channel?.type) === 3) {
    const options = channelOptions(channel);
    const mode = String(options.auth_mode || options.authMode || '').trim().toLowerCase();
    if (mode === 'bearer') headers.set('Authorization', `Bearer ${key}`);
    else headers.set('api-key', key);
    return headers;
  }
  // Upstream realtime branch: the two auth shapes are exclusive. With a
  // client Sec-WebSocket-Protocol the key is bound into the subprotocol
  // list and neither Authorization nor the OpenAI-Beta header is sent;
  // without it, Authorization is sent and the beta header is kept only for
  // legacy -realtime-preview models (GA models reject it upstream).
  // No Content-Type: a WS handshake GET carries no body (upstream's
  // DoWssRequest only copies the client's, which is empty on an upgrade).
  const legacyBeta = String(model || '').includes('-realtime-preview');
  const subprotocol = request?.headers?.get?.('sec-websocket-protocol');
  if (subprotocol) {
    const protocols = ['realtime', `openai-insecure-api-key.${key}`];
    if (legacyBeta) protocols.push('openai-beta.realtime-v1');
    headers.set('Sec-WebSocket-Protocol', protocols.join(', '));
  } else {
    headers.set('Authorization', `Bearer ${key}`);
    if (legacyBeta) headers.set('OpenAI-Beta', 'realtime=v1');
  }
  return headers;
}

function subprotocolsFromHeaders(headers) {
  let raw = '';
  if (headers && typeof headers.get === 'function') raw = headers.get('sec-websocket-protocol') || '';
  else if (Array.isArray(headers)) {
    const hit = headers.find((pair) => String(pair?.[0] || '').toLowerCase() === 'sec-websocket-protocol');
    raw = hit ? String(hit[1] || '') : '';
  } else if (headers && typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === 'sec-websocket-protocol') { raw = String(v || ''); break; }
    }
  }
  return raw.split(',').map((p) => p.trim()).filter(Boolean);
}

/**
 * Default upstream dial. Two legs, order by scheme (both legs verified
 * against wrangler/workerd, OG-2):
 *   - TLS targets (wss://): fetch the https:// twin with Upgrade headers
 *     (the documented Workers outbound-WebSocket pattern; preserves
 *     Authorization/api-key headers), then accept response.webSocket.
 *     A real HTTP handshake result (any status) ends the dial — never
 *     retried on the other leg.
 *   - Plain targets (ws://): the WebSocket constructor first. Workerd's
 *     fetch rejects ws:// outright ("Fetch API cannot load: ws://...")
 *     and hangs on http://+Upgrade, while the constructor connects
 *     directly. It cannot carry custom headers — only subprotocols
 *     survive, which is exactly where the SWP-path key is bound.
 *     If the constructor never opens, fall back to the fetch leg.
 */
export async function defaultConnectUpstream(url, headers, { onStatus, env = {}, fetchImpl, webSocketFactory } = {}) {
  const target = String(url);
  const httpUrl = target.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:');
  const secure = /^wss:|^https:/i.test(target);

  async function viaFetch() {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 15000) : null;
    let response;
    try {
      response = await relayFetch(httpUrl, {
        method: 'GET', headers, ...(controller ? { signal: controller.signal } : {}),
      }, { env, fetchImpl });
    } finally {
      if (timer) clearTimeout(timer);
    }
    onStatus?.(response.status);
    if (response.status !== 101 || !response.webSocket) {
      const detail = await response.text().catch(() => '');
      const error = new Error(`upstream websocket handshake failed (HTTP ${response.status})`);
      error.status = response.status;
      error.detail = String(detail || '').slice(0, 512);
      throw error;
    }
    response.webSocket.accept();
    return response.webSocket;
  }

  async function viaWebSocketCtor() {
    const WS = webSocketFactory || globalThis.WebSocket;
    if (typeof WS !== 'function') throw new Error('no WebSocket constructor available');
    const protocols = subprotocolsFromHeaders(headers);
    return await new Promise((resolve, reject) => {
      let ws;
      try { ws = protocols.length ? new WS(target, protocols) : new WS(target); }
      catch (e) { reject(e); return; }
      const timer = setTimeout(() => {
        try { ws.close(); } catch { /* already gone */ }
        reject(new Error('upstream websocket open timed out'));
      }, 15000);
      let settled = false;
      const succeed = () => { if (settled) return; settled = true; clearTimeout(timer); onStatus?.(101); resolve(ws); };
      const fail = (e) => { if (settled) return; settled = true; clearTimeout(timer); reject(e instanceof Error ? e : new Error('upstream websocket error')); };
      if (typeof ws.addEventListener === 'function') {
        ws.addEventListener('error', () => fail(new Error('upstream websocket error')), { once: true });
        ws.addEventListener('close', () => fail(new Error('upstream websocket closed before open')), { once: true });
        ws.addEventListener('open', succeed, { once: true });
      } else {
        ws.onopen = succeed;
        ws.onerror = () => fail(new Error('upstream websocket error'));
        ws.onclose = () => fail(new Error('upstream websocket closed before open'));
      }
    });
  }

  if (secure) {
    try {
      return await viaFetch();
    } catch (e) {
      if (e?.status) throw e;
      return viaWebSocketCtor();
    }
  }
  try {
    return await viaWebSocketCtor();
  } catch {
    return viaFetch();
  }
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
 * Handle an authenticated `/v1/realtime` upgrade.
 *
 * The caller (src/index.js handleV1) has already run TokenAuth equivalents:
 * key lookup, expiry, user status, IP allowlist, group resolution. Everything
 * else — dial, pumps, accounting, cleanup — lives here.
 *
 * Injectable for tests: pairFactory, connectUpstream, makeResponse, services,
 * registry, clock. No real upstream is contacted unless the default dial is
 * used.
 */
export async function handleRealtimeUpgrade(request, env, ctx, deps = {}) {
  const {
    requestId = '', headers = {}, token, user, pricingCfg,
    groupCtx = { group: 'default', ratio: 1 },
    registry = activeRealtimeSessions,
    clock = () => Date.now(),
  } = deps;
  const svc = { ...DEFAULT_SERVICES, ...(deps.services || {}) };
  const connectUpstream = deps.connectUpstream || defaultConnectUpstream;
  const admitModelRequest = deps.admitModelRequest
    || ((args) => modelRateLimit.admitModelRequest(env.DB, { ...args, env }));
  const makeResponse = deps.makeResponse || ((ws) => new Response(null, { status: 101, webSocket: ws }));
  const pairFactory = deps.pairFactory || (() => new WebSocketPair());

  const url = new URL(request.url);
  const pair = pairFactory();
  const client = pair[0];
  const server = pair[1];
  server.accept();

  const modelHint = String(url.searchParams.get('model') || deps.model || '').trim();
  const session = createSession({ model: modelHint, requestId, clock });
  session.clientSocket = client;
  session.serverSocket = server;

  let upstream = null;
  let channel = null;
  let reservation = null;
  let reservationOpen = false;
  let dialPromise = null;
  let rateLease = null;
  let clientQueue = Promise.resolve();
  let finalized = false;
  let finalizeResolve;
  session.finished = new Promise((resolve) => { finalizeResolve = resolve; });

  const listeners = new Map();
  function attach(ws, side) {
    const handlers = {};
    for (const type of ['message', 'close', 'error']) {
      handlers[type] = (event) => {
        if (side === 'client') clientQueue = clientQueue.then(() => onEvent(side, type, event)).catch((e) => {
          sendError(`realtime client event failed: ${e?.message || e}`, { code: 'client_event_error' });
        });
        else void onEvent(side, type, event).catch((e) => {
          console.error(`realtime ${side} event failed`, e);
        });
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
  const sendError = (message, options = {}) => sendClient(realtimeErrorEvent(message, { ...options, requestId }));
  function closeBoth(code, reason) {
    // Close the client first: a registry-driven close (1008, channel disabled)
    // then reaches both peers with that reason, and finalize()'s normal 1000
    // is a no-op on sockets that are already closed.
    for (const ws of [server, upstream]) {
      try { ws?.close(code, reason); } catch { /* already closed */ }
    }
  }

  // Pin the registry key: mapServerEvent(session.created) replaces session.id
  // with the upstream id, which must not strand the original registry entry.
  const registryId = session.id;
  registry.register(session, (reason) => {
    closeBoth(1008, String(reason || 'session closed'));
    void finalize('registry_close');
  });
  const unregisterSession = () => registry.unregister(registryId);

  async function finalize(reason) {
    if (finalized) return { session, reason, charge: session.chargedQuota };
    finalized = true;
    unregisterSession();
    detachAll();
    closeBoth(1000, String(reason || 'session closed'));
    try {
      if (reservation && reservationOpen) {
        reservationOpen = false;
        if (session.chargedQuota > 0) {
          await svc.settleForRelay(env.DB, {
            tokenId: token?.id, userId: user?.id,
            reserved: reservation.reserved, actual: session.chargedQuota,
          });
        } else {
          await svc.releaseForRelay(env.DB, {
            tokenId: token?.id, userId: user?.id, reserved: reservation.reserved,
          });
        }
      }
    } catch (e) {
      console.error('realtime settlement failed', e);
    }
    try {
      // Resolve the handshake rate-limit lease if dial/billing never did:
      // a charged session keeps its success slot, anything else releases it.
      if (rateLease && typeof rateLease.isSettled === 'function' && !rateLease.isSettled()) {
        if (session.chargedQuota > 0) rateLease.commit?.();
        else await rateLease.fail?.();
      }
    } catch (e) {
      console.error('realtime rate lease resolution failed', e);
    }
    finalizeResolve?.({ session, reason, charge: session.chargedQuota });
    return { session, reason, charge: session.chargedQuota };
  }

  async function billUsage(usage) {
    const billingModel = session.originModel || session.model;
    const normalized = {
      prompt_tokens: usage.input || usage.inputText || 0,
      completion_tokens: usage.output || usage.outputText || 0,
      cached_tokens: usage.inputCached || 0,
      cache_creation_tokens: 0,
      total_tokens: usage.total || 0,
    };
    let quota = 0;
    try {
      quota = Math.max(0, Math.trunc(Number(svc.computeQuota({
        model: billingModel, usage: normalized,
        groupRatio: Number(groupCtx.ratio) || 1, cfg: pricingCfg,
      }).quota) || 0));
    } catch (e) {
      console.error('realtime quota computation failed', e);
    }
    session.chargedQuota += quota;
    const detail = [
      `模型: ${billingModel}`,
      `渠道: ${channel ? `${channel.name}#${channel.id}` : 'direct'}`,
      `分组: ${groupCtx.group || 'default'}(x${groupCtx.ratio ?? 1})`,
      `实时事件: ${session.upstreamEvents}`,
      `输入: ${normalized.prompt_tokens}`, `输出: ${normalized.completion_tokens}`,
    ].join(' | ') + keyLogSuffix({ isMulti: false });
    const logPromise = svc.addLog(env.DB, {
      user_id: user?.id || 0,
      token_id: token?.id || 0,
      token_name: token?.name || '',
      model_name: billingModel,
      type: 2,
      content: detail,
      quota,
      prompt_tokens: normalized.prompt_tokens,
      completion_tokens: normalized.completion_tokens,
      group_name: groupCtx.group || 'default',
      channel_id: channel?.id || 0,
      request_id: requestId,
      upstream_request_id: '',
      ...logExtraFields({
        request, user,
        startedAt: Math.floor(Number(session.createdAt) / 1000),
        isStream: true,
        other: {
          protocol: 'realtime',
          client_events: session.clientEvents,
          upstream_events: session.upstreamEvents,
        },
      }),
    }).catch((e) => { console.error('realtime log write failed', e); });
    if (typeof ctx?.waitUntil === 'function') ctx.waitUntil(logPromise);
    else await logPromise;
  }

  async function dial(event) {
    if (dialPromise) return dialPromise;
    dialPromise = (async () => {
      session.model = String(session.model || event?.session?.model || '').trim();
      if (!session.originModel) session.originModel = session.model;
      // Upstream middleware order (router/relay-router.go @185e1e5):
      // TokenAuth -> ModelRequestRateLimit -> Distribute. Admit once per
      // realtime session, at dial time (the client socket is already 101,
      // so a refusal is an error frame + close, lease-holder semantics
      // mirror responses_ws.js).
      try {
        const admission = await admitModelRequest({
          userId: user?.id, group: groupCtx.group || 'default',
        });
        if (!admission?.allowed) {
          const limit = admission?.reason === 'total'
            ? admission?.limits?.total : admission?.limits?.success;
          const minutes = admission?.config?.duration_minutes || 1;
          sendError(
            admission?.reason === 'total'
              ? `请求速率限制：每 ${minutes} 分钟最多 ${limit} 次请求`
              : `请求速率限制：每 ${minutes} 分钟最多 ${limit} 次成功请求`,
            { code: 'rate_limit_exceeded' },
          );
          await finalize('rate_limited');
          return false;
        }
        rateLease = admission?.lease || null;
      } catch (e) {
        console.error('realtime model rate limit admission failed', e);
        rateLease = null;
      }
      // Empty model / token model-limit denial stays an up-front refusal.
      // Pricing-known-ness is decided after channel selection (PXRFIX
      // parity with the HTTP gates): an unpriced model — e.g. the GA
      // realtime names, which appear only in the audio-completion map —
      // may still be served when the selected OpenAI-compatible channel
      // explicitly lists it (settled at ratio 1). Unknown and unclaimed
      // models keep the original invalid_request_error refusal.
      if (!session.model
        || !svc.tokenAllowsModel(token?.model_limits, session.model)) {
        await rateLease?.fail?.().catch(() => {});
        sendError('unknown model or model not allowed for this token', { code: 'invalid_request_error' });
        await finalize('invalid_model');
        return false;
      }
      try {
        channel = await svc.selectChannel(
          env.DB, session.model, groupCtx.group || 'default', null, channelSelectOptions('openai')
        );
        if (channel?.pool_exhausted) throw new Error(`channel ${channel.name}#${channel.id} has no enabled key`);
        if (!svc.isKnownModel(session.model, pricingCfg)
          && !channelClaimsModel(channel, session.model)) {
          const invalidModel = new Error('unknown model or model not allowed for this token');
          invalidModel.code = 'invalid_request_error';
          invalidModel.expose = true;
          throw invalidModel;
        }
        const keySelection = await svc.channelKeyForRelay(env, channel, headers);
        if (!keySelection.ok) throw new Error(keySelection.message || 'no enabled key');
        const apiKey = (channel ? (keySelection.key || env.UPSTREAM_API_KEY || token?.key) : null)
          || env.UPSTREAM_API_KEY || '';
        const base = (channel && channel.base_url) || env.UPSTREAM_BASE_URL || '';
        const upstreamModel = mappedUpstreamModel(channel, session.model);
        session.upstreamModel = upstreamModel;
        const target = upstreamRealtimeUrl({ base, model: session.model, channel, upstreamModel });
        if (!target) throw new Error('no upstream channel configured for realtime');
        reservation = await svc.reserveForRelay(env.DB, {
          token, user, model: session.model, body: { model: session.model, stream: true },
          groupRatio: groupCtx.ratio, cfg: pricingCfg,
        });
        if (!reservation.ok) throw new Error('insufficient quota');
        reservationOpen = true;
        upstream = await connectUpstream(target, upstreamHeaders({ request, channelKey: apiKey, model: upstreamModel, apiKey, channel }), {
          request, channel, session, headers, env,
        });
        attach(upstream, 'upstream');
        // Upstream records a success when the writer status is <400 for the
        // whole session; the local equivalent is the 101 dial succeeding.
        rateLease?.commit?.();
        return true;
      } catch (e) {
        await rateLease?.fail?.().catch(() => {});
        sendError(e?.expose ? e.message : `upstream realtime unavailable: ${e?.message || e}`, {
          code: e?.code || (e?.status ? `upstream_http_${e.status}` : 'upstream_connect_failed'),
        });
        await finalize('upstream_connect_failed');
        return false;
      }
    })();
    return dialPromise;
  }

  async function handleClientMessage(event) {
    const parsed = parseRealtimeEvent(event?.data);
    if (!parsed.ok) {
      sendError(parsed.error, { code: 'invalid_event' });
      return;
    }
    const mapped = mapClientEvent(parsed.event, session);
    session.clientEvents++;
    const tokens = countRealtimeTokens(mapped, session);
    session.usage.inputText += tokens.text;
    session.usage.inputAudio += tokens.audio;
    session.localUsage.inputText += tokens.text;
    session.localUsage.inputAudio += tokens.audio;

    if (!dialPromise) {
      if (!session.model) {
        sendError('model is required (use ?model= or the first session.update)', { code: 'invalid_request_error' });
        await finalize('missing_model');
        return;
      }
      if (!(await dial(mapped))) return;
    }
    sendUpstream(mapped);
  }

  async function handleServerMessage(event) {
    const parsed = parseRealtimeEvent(event?.data);
    if (!parsed.ok) {
      sendError('invalid realtime event from upstream', { code: 'bad_response' });
      return;
    }
    const mapped = mapServerEvent(parsed.event, session);
    session.upstreamEvents++;
    if (!session.firstResponseAt) session.firstResponseAt = clock();
    const tokens = countRealtimeTokens(mapped.event, session);
    session.usage.outputText += tokens.text;
    session.usage.outputAudio += tokens.audio;
    // Local-usage accumulator for the no-usage fallback below. Upstream
    // folds a response.done event's own count into *input* details in its
    // no-usage branch; every other server event counts as output.
    if (mapped.type === 'response.done' && !mapped.usage) {
      session.localUsage.inputText += tokens.text;
      session.localUsage.inputAudio += tokens.audio;
    } else {
      session.localUsage.outputText += tokens.text;
      session.localUsage.outputAudio += tokens.audio;
    }
    sendClient(mapped.event); // upstream error events are forwarded verbatim
    if (mapped.usage) {
      await billUsage(mapped.usage);
      session.localUsage = { inputText: 0, inputAudio: 0, outputText: 0, outputAudio: 0 };
    } else if (mapped.type === 'response.done') {
      // Upstream relay_realtime.go: a response.done without authoritative
      // usage is billed from the locally accumulated counters instead of
      // being served free. Clear the accumulator either way.
      const lu = session.localUsage;
      const input = lu.inputText + lu.inputAudio;
      const output = lu.outputText + lu.outputAudio;
      session.isFirstRequest = false;
      session.localUsage = { inputText: 0, inputAudio: 0, outputText: 0, outputAudio: 0 };
      if (input + output > 0) {
        await billUsage({
          input, output, total: input + output,
          inputText: lu.inputText, inputAudio: lu.inputAudio,
          outputText: lu.outputText, outputAudio: lu.outputAudio,
          inputCached: 0,
        });
      }
    }
  }

  async function onEvent(side, type, event) {
    if (finalized) return;
    if (side === 'client' && type === 'message') return handleClientMessage(event);
    if (side === 'upstream' && type === 'message') return handleServerMessage(event);
    if (type === 'close' || type === 'error') {
      if (side === 'upstream' && type === 'close' && Number(event?.code || 1000) !== 1000) {
        sendError(`upstream websocket closed (${event?.code || 0})`, { code: 'upstream_closed' });
      }
      await finalize(side === 'client' ? 'client_closed' : 'upstream_closed');
    }
  }

  // Workers semantics (verified against wrangler/workerd, OG-2): browser
  // frames arrive on the accepted Worker-side socket (pair[1]); the
  // browser-facing socket (pair[0]) is the one returned in the 101
  // response. Returning pair[1] after accept() throws
  // "Can't return WebSocket in a Response after calling accept()" in
  // workerd, and listening on pair[0] never receives browser frames.
  // (responses_ws.js already wires this correctly.)
  attach(server, 'client');
  if (modelHint) {
    // Upstream resolves model/channel from the query at handshake time. Dial
    // eagerly so a missing channel fails the handshake with an error frame
    // instead of silently swallowing the first client event.
    await dial(null);
  }

  return makeResponse(client);
}
