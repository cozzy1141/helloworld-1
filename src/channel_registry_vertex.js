// channel_registry_vertex.js — GAP-006: production wiring for Vertex AI (41).
//
// Upstream new-api resolves type 41 through relay.GetAdaptor() → vertex.Adaptor
// (relay/relay_adaptor.go @185e1e5). This Worker resolves every channel type
// through the wrappers in src/index.js; ESM bindings are frozen in workerd and
// Node, so — exactly like GAP-005/GAP-008 — the registry is installed by the
// entry point and its resolvers are called directly instead of patching
// channel_adapter.js's namespace.
//
// The request/reply implementation is NOT duplicated here: VERTEX_ADAPTER comes
// from src/channels/registry.js (iteration C) and the JWT/token/URL helpers are
// the single implementations in src/channels/{vertex,vertex_gap006}.js. This
// file only adapts them to the channel_adapter.js-shaped interface used by the
// production resolvers and folds in the GAP-025 channel-row settings.

import { VERTEX_ADAPTER } from './channels/registry.js';
import {
  parseVertexKey, vertexModelTarget, vertexRegion,
  vertexClaudeRequest, vertexGeminiRequest,
  PUBLISHER_ANTHROPIC,
} from './channels/vertex.js';
import {
  vertexRowOptions, accessToken,
} from './channels/vertex_gap006.js';
import { WIRE_OPENAI, WIRE_ANTHROPIC, WIRE_GEMINI } from './channel_types.js';

export const CHANNEL_TYPE_VERTEX = 41;

// Registry contents: the one adapter already implemented in iteration C.
export const REGISTRY = Object.freeze({ [CHANNEL_TYPE_VERTEX]: VERTEX_ADAPTER });
export const REGISTERED_CHANNEL_TYPES = Object.freeze(Object.keys(REGISTRY).map(Number));

function optionsFor(ctx = {}) {
  return vertexRowOptions(ctx.channel, ctx);
}

function credentialsFor(ctx = {}) {
  const apiKey = ctx.apiKey !== undefined ? ctx.apiKey : ctx.channel?.key;
  // Bad key material is reported by prepareRequest/vertex.js with a typed
  // ChannelError; do not turn a local config fault into an auth header here.
  try { return parseVertexKey(apiKey, optionsFor(ctx)); } catch { return null; }
}

// channel_adapter.js contract: endpoint/base URL. Uses the registry adapter's
// own vertexEndpoint (through VERTEX_ADAPTER.endpoint), so publisher actions,
// region hosts and API-version deduplication stay in one place.
function endpoint(baseUrl, opts = {}) {
  const options = optionsFor(opts);
  const target = vertexModelTarget(opts.model);
  const creds = credentialsFor(opts);
  return VERTEX_ADAPTER.endpoint(baseUrl ?? opts.channel?.base_url ?? '', {
    region: opts.region || vertexRegion([String(opts.model || ''), target.model], options),
    projectId: creds?.mode === 'service_account' ? creds.projectId : '',
    publisher: target.publisher,
    model: target.model,
    stream: !!opts.stream,
    version: options.vertex_api_version || 'v1',
  });
}

// Sync for express mode (API key in a header, never in the URL); a
// service-account token exchange is async — callers that need the literal
// header map await it (this matches GAP-005's Bedrock signing facade).
function authHeaders(opts = {}) {
  const headers = { 'content-type': 'application/json' };
  if (opts.stream) headers.accept = 'text/event-stream';
  const creds = credentialsFor(opts);
  if (!creds) return headers;
  if (creds.mode === 'api_key') {
    headers['x-goog-api-key'] = creds.apiKey;
    return headers;
  }
  const token = accessToken(creds, {
    fetch: opts.fetch, cache: opts.cache || opts.env?.KV || null, now: opts.now,
  });
  if (typeof token?.then !== 'function') return { ...headers, authorization: `Bearer ${token}` };
  return token.then((t) => ({ ...headers, authorization: `Bearer ${t}` }));
}

function buildChatRequest(body, opts = {}) {
  const target = vertexModelTarget(opts.model);
  const clientWire = opts.clientWire || WIRE_OPENAI;
  return target.publisher === PUBLISHER_ANTHROPIC
    ? vertexClaudeRequest(body, { clientWire, stream: !!opts.stream })
    : vertexGeminiRequest(body, { clientWire, stream: !!opts.stream });
}

function parseChatResponse(reply, opts = {}) {
  return VERTEX_ADAPTER.parseResponse(reply, { model: opts.model, meta: opts.meta });
}

function transformStream(response, opts = {}) {
  return VERTEX_ADAPTER.transformStream(response, opts);
}

function mapError(status, payload, opts = {}) {
  return VERTEX_ADAPTER.mapError(status, payload, opts);
}

function softError(payload, opts = {}) {
  return VERTEX_ADAPTER.softError(payload, opts);
}

// Row-settings-aware full request builder: the module's JWT/KV/publisher-URL
// path (not a second implementation).
async function prepareRequest(ctx = {}) {
  const channel = ctx.channel || { type: CHANNEL_TYPE_VERTEX, key: ctx.apiKey };
  const options = optionsFor(ctx);
  return VERTEX_ADAPTER.prepareRequest({
    ...ctx,
    channel,
    options,
    cache: ctx.cache || ctx.env?.KV || null,
  });
}

// The channel_adapter.js-shaped facade the production resolvers hand out.
export const VERTEX_ROW_ADAPTER = Object.freeze({
  id: VERTEX_ADAPTER.id,
  channelType: CHANNEL_TYPE_VERTEX,
  protocol: VERTEX_ADAPTER.protocol,
  kinds: VERTEX_ADAPTER.kinds,
  streamPassthrough: VERTEX_ADAPTER.streamPassthrough,
  gap006: true,
  source: VERTEX_ADAPTER,
  endpoint,
  authHeaders,
  buildChatRequest,
  parseChatResponse,
  transformStream,
  mapError,
  softError,
  prepareRequest,
});

export function adapterForRegisteredType(type) {
  if (type === null || type === undefined || type === '') return null;
  const t = Number(type);
  return Number.isInteger(t) ? (REGISTRY[t] ? VERTEX_ROW_ADAPTER : null) : null;
}

// channel_adapter.js's wire matrix: Vertex speaks OpenAI at the relay
// boundary (the adapter converts to Gemini/Anthropic upstream). A different
// client protocol still needs a registered converter, so fail closed.
export function adapterForChannelType(type) {
  // No direct-protocol override is needed: Vertex is always reached through
  // its OpenAI-shaped relay facade, never as a raw OpenAI upstream.
  return adapterForRegisteredType(type);
}

export function adapterForRelay(protocol, type) {
  const source = String(protocol || WIRE_OPENAI).toLowerCase();
  if (!adapterForRegisteredType(type)) return null;
  if (source === VERTEX_ROW_ADAPTER.protocol) return VERTEX_ROW_ADAPTER;
  if (source === WIRE_OPENAI || source === WIRE_ANTHROPIC || source === WIRE_GEMINI) return null;
  return null;
}

/**
 * Add a native Vertex tier to the existing selection plan. Inserted last so
 * the base OpenAI / GAP-005 / GAP-008 tiers keep their priority. An explicit
 * model listing is required: a catch-all channel must not absorb every chat
 * request (same rule as GAP-005/GAP-008 native tiers).
 */
export function channelSelectPlanFor(protocol, plan) {
  const p = String(protocol || '');
  if (p !== 'openai' && p !== 'responses') return plan;
  const native = Array.isArray(plan?.native) ? [...plan.native] : [plan?.native || {}];
  if (native.some((tier) => Array.isArray(tier?.types) && tier.types.includes(CHANNEL_TYPE_VERTEX))) return plan;
  native.push({
    types: [CHANNEL_TYPE_VERTEX],
    requireExplicitModel: true,
    adapterKind: 'chat',
  });
  return { ...plan, native };
}

// Opt-in handle, mirroring installGap005()/registerAdvancedCustomAdapter().
// Idempotent: the Worker entry calls it once at module load.
export function installVertexAdapter() {
  return {
    registered: true,
    adapter: VERTEX_ROW_ADAPTER,
    channelType: CHANNEL_TYPE_VERTEX,
    registeredTypes: REGISTERED_CHANNEL_TYPES,
    adapterForChannelType,
    adapterForRelay,
    channelSelectPlanFor,
  };
}
