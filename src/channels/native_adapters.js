// channels/native_adapters.js — native provider adapters for channel_adapter.js
// (GAP-005: Azure / Ollama / AWS Bedrock / Cohere; GAP-006: Vertex AI).
//
// src/channel_adapter.js owns the OpenAI / Anthropic / Gemini wire matrix and is
// imported by src/index.js, so it uses the SAME public adapter interface as the
// three built-in adapters:
//
//   id, protocol ('openai': OpenAI-shaped in/out), chatPath,
//   endpoint(baseUrl, opts), authHeaders({apiKey, ...}), buildChatRequest(body, {model, stream}),
//   parseChatResponse(reply)
//
// and is reached through adapterForChannelType(type) in channel_adapter.js:
//
//   const { adapterForChannelType } = await import('./channel_adapter.js');
//   const adapter = adapterForChannelType(channel.type);      // null => unconvertible
//   const url = adapter.endpoint(upstream, { model: upstreamModel, stream: wantStream });
//   const headers = adapter.authHeaders({ apiKey: upstreamKey, model: upstreamModel,
//                                         stream: wantStream, channel, now });
//   const sent = adapter.buildChatRequest(body, { model: upstreamModel, stream: wantStream });
//   const reply = adapter.parseChatResponse(await res.json(), { meta: { ...request.meta, model: upstreamModel } });
//
// The hard parts (SigV4 + AWS event stream, service-account OAuth, streaming,
// embeddings, error mapping) stay in channels/{azure,ollama,cohere,bedrock,vertex}.js;
// this module only adapts them to that interface and collects the per-channel
// settings the interface cannot carry.
//
//   endpoint() returns request.meta  → pass it (plus { model }) to parseChatResponse
//   authHeaders() returns header map, or { headers, meta } when signing adds
//                 meta (Bedrock); on complete the `x-amzn-*` response headers
//                 must be passed to mapNativeError() for the exception name.
//   buildChatRequest() builds the request synchronously, so an adapter that
//                 needs async work (Vertex token exchange) is prepared first
//                 with prepareNativeRequest(channel, ctx) and the memo is
//                 consumed by these three methods.
//
// Settings come from channels.optionsFromChannel(channel) (channel.other /
// channel.setting / channel.settings, JSON or a bare upstream-style string) and
// may be overridden per request with { options } in each call.
//
// Capability probe (optional in index.js, no imports needed):
//
//   POST /__native_probe/:type    (any request) → module.present ? 204 : 404
//
// The module's startup probe requests its own URL with a `capability` header;
// if the deployed Worker bundle does not contain this module (the integration
// is still pending) the probe 404s and the relay keeps the old behaviour.

import { ChannelError, optionsFromChannel, isObj } from './common.js';
import * as azure from './azure.js';
import * as ollama from './ollama.js';
import * as cohere from './cohere.js';
import * as bedrock from './bedrock.js';
import * as vertex from './vertex.js';
// GAP-006: publisher URL + KV-cached service-account token (thin façade over
// ./vertex.js; keeps the JWT signer in one place).
import * as vertexGap006 from './vertex_gap006.js';
// GAP-007: provider-native Dify / Baidu ERNIE / Cloudflare channels.
import * as dify from './dify.js';
import * as baidu from './baidu.js';
import * as cloudflare from './cloudflare.js';
// GAP-007 batch 2: Tencent TC3 / Qianfan v2 / Coze native wire.
import * as tencent from './tencent.js';
import * as baiduV2 from './baidu_v2.js';
import * as coze from './coze.js';
// GAP-007 remediation: Ali DashScope / Xunfei Spark / MokaAI / Xinference.
import * as ali from './ali.js';
import * as xunfei from './xunfei.js';
import * as mokaai from './mokaai.js';
import * as xinference from './xinference.js';

export const NATIVE_CHANNEL_TYPES = Object.freeze([
  3, 4, 15, 17, 18, 23, 33, 34, 37, 39, 41, 44, 46, 47, 49,
]);
export const PROBE_PATH = '/__native_probe/';
export const PROBE_HEADER = 'x-newapi-native-probe';

// Per-call settings (api-version, region, ...) live in channel.other /
// channel.setting / channel.settings, not in `key`; see channels/common.js.
function apiKeyOf(opts) {
  return opts?.apiKey !== undefined ? opts.apiKey : opts?.channel?.key;
}

const MODULES = Object.freeze({
  3: azure,
  4: ollama,
  33: bedrock,
  34: cohere,
  41: vertex,
  // GAP-007 (the Vertex block above is untouched).
  15: baidu,
  37: dify,
  39: cloudflare,
  23: tencent,
  46: baiduV2,
  49: coze,
  // GAP-007 remediation (the original batch entries above are untouched).
  17: ali,
  18: xunfei,
  44: mokaai,
  47: xinference,
});

export function nativeModuleFor(type) {
  const t = Number(type);
  return Number.isInteger(t) ? (MODULES[t] || null) : null;
}

// Only channel.other/.setting/.settings plus an explicit opts.options; the
// rest of the relay context (channel, body, ...) must never leak into the
// provider settings, which use the same keys (model_family, region, ...).
function channelOptions(channel, opts) {
  return { ...optionsFromChannel(channel), ...(isObj(opts?.options) ? opts.options : {}) };
}

// Prompt tokens of the client body, used when an upstream stream reports none
// (the relay's own estimate is preferred; this is the last resort).
export function estimatePromptTokens(body) {
  let chars = 0;
  for (const m of Array.isArray(body?.messages) ? body.messages : []) {
    const c = m?.content;
    if (typeof c === 'string') chars += c.length;
    else if (Array.isArray(c)) {
      for (const p of c) chars += typeof p?.text === 'string' ? p.text.length : 0;
    }
  }
  return Math.max(1, Math.ceil(chars / 4));
}

function mergeMeta(meta, extra) {
  return { ...(meta || {}), ...(isObj(extra) ? extra : {}) };
}

// Ask the running Worker whether its bundle contains this module.
// `base` is the origin of the running deployment ('' inside a Worker request
// whose origin is not known → relative to the request URL).
export async function probeNativeCapability(type, { base = '', fetchImpl, timeoutMs = 800 } = {}) {
  const doFetch = fetchImpl || ((...a) => fetch(...a));
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await doFetch(`${base}${PROBE_PATH}${type}`, {
      method: 'GET',
      headers: { [PROBE_HEADER]: '1' },
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    return res.status === 204;
  } catch {
    // A timeout or network error is not proof the capability is missing.
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function capProbe(adapter, probeKey, probe) {
  return Object.freeze({
    ...adapter,
    probeKey,
    probe: (opts = {}) => probe({ ...opts, fetchImpl: opts.fetchImpl || opts.fetch }),
    probeURL: `${PROBE_PATH}${adapter.channelType}`,
    probeHeader: PROBE_HEADER,
  });
}

// ---------------------------------------------------------------------------
// Azure OpenAI (type 3)
// ---------------------------------------------------------------------------

function azureHeaders(opts) {
  const headers = azure.azureAuthHeaders({ apiKey: apiKeyOf(opts), options: channelOptions(opts.channel, opts) });
  headers['content-type'] = 'application/json';
  return headers;
}

const azureAdapter = capProbe({
  id: 'azure',
  channelType: 3,
  protocol: 'openai',
  kinds: azure.AZURE_KINDS,
  chatPath: '/chat/completions',
  native: true,

  // → request.meta ({ provider:'azure', kind, wire }).
  endpoint(baseUrl, opts = {}) {
    return azure.azureEndpoint(baseUrl, {
      model: opts.model, kind: opts.kind || 'chat', options: channelOptions(opts.channel, opts),
    });
  },

  prepareRequest: azure.prepareRequest,
  receive(ctx = {}) {
    return azure.prepareRequest({
      ...ctx, options: channelOptions(ctx.channel, ctx),
    });
  },
  authHeaders(opts = {}) {
    return azureHeaders(opts);
  },
  buildChatRequest(body, opts = {}) {
    return azure.azureBuildBody(body, {
      model: opts.model, stream: opts.stream, options: channelOptions(opts.channel, opts),
    });
  },
  // Azure is OpenAI-shaped: replies pass through, usage comes from `reply.usage`.
  parseChatResponse(reply) {
    return reply;
  },
  // Already OpenAI SSE; use the relay's passthrough (sse.passthroughUpstreamStream).
  streamPassthrough: true,
  transformStream: azure.transformStream,
  mapError: azure.mapError,
  softError: azure.softError,
}, 'azure', (o) => probeNativeCapability(3, o));

// ---------------------------------------------------------------------------
// Ollama (type 4)
// ---------------------------------------------------------------------------

const ollamaAdapter = capProbe({
  id: 'ollama',
  channelType: 4,
  protocol: 'openai',
  kinds: ollama.OLLAMA_KINDS,
  chatPath: '/api/chat',
  native: true,

  endpoint(baseUrl, opts = {}) {
    return ollama.ollamaEndpoint(baseUrl, { kind: opts.kind || 'chat' });
  },

  prepareRequest: ollama.prepareRequest,
  receive(ctx = {}) {
    return ollama.prepareRequest({ ...ctx, options: channelOptions(ctx.channel, ctx) });
  },
  authHeaders(opts = {}) {
    return ollama.ollamaAuthHeaders({ apiKey: apiKeyOf(opts) });
  },
  buildChatRequest(body, opts = {}) {
    return ollama.ollamaChatRequest(body, { model: opts.model, stream: opts.stream });
  },
  // The model name is recovered from meta (the adapter contract gives
  // parseChatResponse { model } — pass it in).
  parseChatResponse(reply, opts = {}) {
    return ollama.parseResponse(reply, { model: opts.model, meta: opts.meta, kind: opts.kind });
  },
  streamPassthrough: false,
  transformStream: ollama.transformStream,
  mapError: ollama.mapError,
  softError: ollama.softError,
}, 'ollama', (o) => probeNativeCapability(4, o));

// ---------------------------------------------------------------------------
// Cohere (type 34)
// ---------------------------------------------------------------------------

const cohereAdapter = capProbe({
  id: 'cohere',
  channelType: 34,
  protocol: 'openai',
  kinds: cohere.COHERE_KINDS,
  chatPath: '/v2/chat',
  native: true,

  endpoint(baseUrl, opts = {}) {
    return cohere.cohereEndpoint(baseUrl, { kind: opts.kind || 'chat' });
  },

  prepareRequest: cohere.prepareRequest,
  receive(ctx = {}) {
    return cohere.prepareRequest({ ...ctx, options: channelOptions(ctx.channel, ctx) });
  },
  authHeaders(opts = {}) {
    return cohere.cohereAuthHeaders({ apiKey: apiKeyOf(opts) });
  },
  buildChatRequest(body, opts = {}) {
    return cohere.cohereChatRequest(body, { model: opts.model, stream: opts.stream });
  },
  parseChatResponse(reply, opts = {}) {
    return cohere.parseResponse(reply, { model: opts.model, meta: opts.meta, kind: opts.kind });
  },
  streamPassthrough: false,
  transformStream: cohere.transformStream,
  // OpenAI signature: (status, payload); the cohere.js helper is (status, payload).
  mapError(status, payload) {
    return cohere.mapError(status, payload);
  },
  softError: cohere.softError,
}, 'cohere', (o) => probeNativeCapability(34, o));

// ---------------------------------------------------------------------------
// GAP-007 · Dify (type 37), Baidu ERNIE (type 15), Cloudflare (type 39)
// ---------------------------------------------------------------------------

const difyAdapter = capProbe({
  id: 'dify',
  channelType: dify.DIFY_CHANNEL_TYPE,
  protocol: 'openai',
  kinds: dify.DIFY_KINDS,
  chatPath: '/v1/chat-messages',
  native: true,

  endpoint(baseUrl, opts = {}) {
    return dify.difyEndpoint(baseUrl, { kind: opts.kind || 'chat', options: channelOptions(opts.channel, opts) });
  },
  prepareRequest: dify.prepareRequest,
  receive(ctx = {}) {
    return dify.prepareRequest({ ...ctx, options: channelOptions(ctx.channel, ctx) });
  },
  authHeaders(opts = {}) {
    return dify.difyAuthHeaders({ apiKey: apiKeyOf(opts), stream: opts.stream });
  },
  buildChatRequest(body, opts = {}) {
    return dify.difyChatRequest(body, {
      model: opts.model, stream: opts.stream, options: channelOptions(opts.channel, opts),
    });
  },
  parseChatResponse(reply, opts = {}) {
    return dify.parseResponse(reply, { model: opts.model, meta: opts.meta, kind: opts.kind });
  },
  streamPassthrough: false,
  transformStream: dify.transformStream,
  mapError(status, payload) { return dify.mapError(status, payload); },
  softError: dify.softError,
}, 'dify', (o) => probeNativeCapability(37, o));

// Baidu's access-token exchange happens in prepareRequest (async, injectable
// fetch). The facade's endpoint/authHeaders stay synchronous for the legacy
// channel_adapter.js interface; the query token is carried by prepared.url.
const baiduAdapter = capProbe({
  id: 'baidu',
  channelType: baidu.BAIDU_CHANNEL_TYPE,
  protocol: 'openai',
  kinds: baidu.BAIDU_KINDS,
  chatPath: '/rpc/2.0/ai_custom/v1/wenxinworkshop/chat/{action}',
  native: true,

  endpoint(baseUrl, opts = {}) {
    return baidu.baiduEndpoint(baseUrl, { model: opts.model, kind: opts.kind || 'chat' });
  },
  prepareRequest: baidu.prepareRequest,
  receive(ctx = {}) {
    const options = channelOptions(ctx.channel, ctx);
    return {
      url: baidu.baiduEndpoint(ctx.baseUrl, { model: ctx.model, kind: ctx.kind }),
      meta: { provider: 'baidu', kind: ctx.kind || 'chat', wire: 'baidu', stream: !!ctx.stream },
    };
  },
  authHeaders(opts = {}) {
    return baidu.baiduAuthHeaders({ apiKey: apiKeyOf(opts) });
  },
  buildChatRequest(body, opts = {}) {
    return baidu.baiduChatBody(body, { kind: opts.kind || 'chat', stream: opts.stream });
  },
  parseChatResponse(reply, opts = {}) {
    return baidu.parseResponse(reply, { model: opts.model, meta: opts.meta, kind: opts.kind });
  },
  streamPassthrough: false,
  transformStream: baidu.transformStream,
  mapError(status, payload) { return baidu.mapError(status, payload); },
  softError: baidu.softError,
}, 'baidu', (o) => probeNativeCapability(15, o));

const cloudflareAdapter = capProbe({
  id: 'cloudflare',
  channelType: cloudflare.CLOUDFLARE_CHANNEL_TYPE,
  protocol: 'openai',
  kinds: cloudflare.CLOUDFLARE_KINDS,
  chatPath: '/client/v4/accounts/{account_id}/ai/run/{model}',
  native: true,

  endpoint(baseUrl, opts = {}) {
    return cloudflare.cloudflareEndpoint(baseUrl, {
      model: opts.model, kind: opts.kind || 'chat',
      options: channelOptions(opts.channel, opts),
    });
  },
  prepareRequest: cloudflare.prepareRequest,
  receive(ctx = {}) {
    return cloudflare.prepareRequest({
      ...ctx, options: channelOptions(ctx.channel, ctx),
    });
  },
  authHeaders(opts = {}) {
    return cloudflare.cloudflareAuthHeaders({ apiKey: apiKeyOf(opts), stream: opts.stream });
  },
  buildChatRequest(body, opts = {}) {
    return cloudflare.cloudflareChatRequest(body, {
      stream: opts.stream, options: channelOptions(opts.channel, opts),
    });
  },
  parseChatResponse(reply, opts = {}) {
    return cloudflare.parseResponse(reply, { model: opts.model, meta: opts.meta, kind: opts.kind });
  },
  streamPassthrough: false,
  transformStream: cloudflare.transformStream,
  mapError(status, payload) { return cloudflare.mapError(status, payload); },
  softError: cloudflare.softError,
}, 'cloudflare', (o) => probeNativeCapability(39, o));

// ---------------------------------------------------------------------------
// GAP-007 batch 2 · Tencent (23), Baidu Qianfan v2 (46), Coze (49).
// The wire-specific work stays in the three modules; these facades only add
// the common adapter interface. All three are reached with
// prepareNativeRequest() → prepareRequest(), so no synchronous caller ever
// has to invent a TC3 signature or a Coze chat id.
// ---------------------------------------------------------------------------

const tencentAdapter = capProbe({
  id: 'tencent',
  channelType: tencent.TENCENT_CHANNEL_TYPE,
  protocol: 'openai',
  kinds: tencent.TENCENT_KINDS,
  chatPath: '/',
  native: true,
  requiresPreparedRequest: true,

  endpoint(baseUrl, opts = {}) {
    return tencent.tencentEndpoint(baseUrl, {
      apiKey: apiKeyOf(opts), kind: opts.kind || 'chat',
      options: channelOptions(opts.channel, opts),
    });
  },
  prepareRequest: tencent.prepareRequest,
  receive(ctx = {}) {
    return tencent.prepareRequest({
      ...ctx, options: channelOptions(ctx.channel, ctx),
      timestamp: typeof ctx.now === 'number' ? Math.floor(ctx.now / 1000) : ctx.timestamp,
    });
  },
  // Static headers only: the Authorization signature is added by prepareRequest.
  authHeaders(opts = {}) {
    // A single-part key is TokenHub (OpenAI wire); only the TC3 key form is
    // validated here. The signature itself is always added by prepareRequest.
    if (tencent.isTencentNativeKey(apiKeyOf(opts))) tencent.tencentCredentials(apiKeyOf(opts));
    return tencent.tencentStaticHeaders(opts);
  },
  buildChatRequest(body, opts = {}) {
    return tencent.tencentChatRequest(body, { model: opts.model, stream: opts.stream });
  },
  parseChatResponse(reply, opts = {}) {
    return tencent.parseResponse(reply, { model: opts.model, meta: opts.meta });
  },
  streamPassthrough: false,
  transformStream: tencent.transformStream,
  mapError(status, payload) { return tencent.mapError(status, payload); },
  softError: tencent.softError,
}, 'tencent', (o) => probeNativeCapability(23, o));

const baiduV2Adapter = capProbe({
  id: 'baidu_v2',
  channelType: baiduV2.BAIDU_V2_CHANNEL_TYPE,
  protocol: 'openai',
  kinds: baiduV2.BAIDU_V2_KINDS,
  chatPath: '/v2/chat/completions',
  native: true,

  endpoint(baseUrl, opts = {}) {
    return baiduV2.baiduV2Endpoint(baseUrl, { kind: opts.kind || 'chat' });
  },
  prepareRequest: baiduV2.prepareRequest,
  receive(ctx = {}) {
    return baiduV2.prepareRequest({ ...ctx, options: channelOptions(ctx.channel, ctx) });
  },
  authHeaders(opts = {}) {
    return baiduV2.baiduV2AuthHeaders({ apiKey: apiKeyOf(opts), stream: opts.stream });
  },
  buildChatRequest(body, opts = {}) {
    return baiduV2.baiduV2ChatRequest(body, { model: opts.model });
  },
  parseChatResponse(reply, opts = {}) {
    return baiduV2.parseResponse(reply, { model: opts.model, meta: opts.meta, kind: opts.kind });
  },
  streamPassthrough: false,
  transformStream: baiduV2.transformStream,
  mapError(status, payload) { return baiduV2.mapError(status, payload); },
  softError: baiduV2.softError,
}, 'baidu_v2', (o) => probeNativeCapability(46, o));

const cozeAdapter = capProbe({
  id: 'coze',
  channelType: coze.COZE_CHANNEL_TYPE,
  protocol: 'openai',
  kinds: coze.COZE_KINDS,
  chatPath: '/v3/chat',
  native: true,

  endpoint(baseUrl, opts = {}) {
    return coze.cozeEndpoint(baseUrl, {
      ...opts, options: channelOptions(opts.channel, opts),
    });
  },
  prepareRequest: coze.prepareRequest,
  receive(ctx = {}) {
    return coze.prepareRequest({ ...ctx, options: channelOptions(ctx.channel, ctx) });
  },
  completeChat: coze.completeChat,
  authHeaders(opts = {}) {
    return coze.cozeAuthHeaders({ apiKey: apiKeyOf(opts), stream: opts.stream });
  },
  buildChatRequest(body, opts = {}) {
    return coze.cozeChatRequest(body, {
      model: opts.model, stream: opts.stream, options: channelOptions(opts.channel, opts),
    });
  },
  parseChatResponse(reply, opts = {}) {
    return coze.parseResponse(reply, { model: opts.model, meta: opts.meta });
  },
  streamPassthrough: false,
  transformStream: coze.transformStream,
  mapError(status, payload) { return coze.mapError(status, payload); },
  softError: coze.softError,
}, 'coze', (o) => probeNativeCapability(49, o));

// ---------------------------------------------------------------------------
// GAP-007 remediation · Ali (17), Xunfei (18), MokaAI (44), Xinference (47).
// All four speak OpenAI-shaped replies at the relay boundary; the URL/auth/
// body differences stay in their modules. Xunfei needs a WebSocket handshake,
// so it is always reached through prepareRequest()/completeChat().
// ---------------------------------------------------------------------------

const aliAdapter = capProbe({
  id: 'ali',
  channelType: ali.ALI_CHANNEL_TYPE,
  protocol: 'openai',
  kinds: ali.ALI_KINDS,
  chatPath: '/compatible-mode/v1/chat/completions',
  native: true,

  endpoint(baseUrl, opts = {}) {
    return ali.aliEndpoint(baseUrl, { kind: opts.kind || 'chat', model: opts.model || opts.channel?.model });
  },
  prepareRequest: ali.prepareRequest,
  receive(ctx = {}) {
    return ali.prepareRequest({ ...ctx, options: channelOptions(ctx.channel, ctx) });
  },
  authHeaders(opts = {}) {
    return ali.aliAuthHeaders({ apiKey: apiKeyOf(opts), stream: opts.stream, options: channelOptions(opts.channel, opts) });
  },
  buildChatRequest(body, opts = {}) { return ali.aliChatRequest(body, { model: opts.model }); },
  parseChatResponse(reply, opts = {}) {
    return ali.parseResponse(reply, { model: opts.model, meta: opts.meta, kind: opts.kind });
  },
  streamPassthrough: false,
  transformStream: ali.transformStream,
  mapError(status, payload) { return ali.mapError(status, payload); },
  softError: ali.softError,
}, 'ali', (o) => probeNativeCapability(17, o));

const xunfeiAdapter = capProbe({
  id: 'xunfei',
  channelType: xunfei.XUNFEI_CHANNEL_TYPE,
  protocol: 'openai',
  kinds: xunfei.XUNFEI_KINDS,
  chatPath: '/{version}/chat',
  native: true,
  requiresPreparedRequest: true,

  endpoint(baseUrl, opts = {}) {
    return xunfei.XUNFEI_ADAPTER.endpoint(baseUrl, opts);
  },
  prepareRequest(ctx = {}) {
    return xunfei.prepareRequest({ ...ctx, options: channelOptions(ctx.channel, ctx) });
  },
  receive(ctx = {}) { return ctx; },
  completeChat(ctx = {}) {
    return xunfei.completeChat({ ...ctx, options: channelOptions(ctx.channel, ctx) });
  },
  authHeaders(opts = {}) { return xunfei.XUNFEI_ADAPTER.authHeaders(opts); },
  buildChatRequest(body, opts = {}) { return xunfei.XUNFEI_ADAPTER.buildChatRequest(body, opts); },
  parseChatResponse(reply, opts = {}) {
    return xunfei.parseResponse(reply, { model: opts.model, meta: opts.meta });
  },
  streamPassthrough: false,
  transformStream: xunfei.transformStream,
  mapError(status, payload) { return xunfei.mapError(status, payload); },
  softError: xunfei.softError,
}, 'xunfei', (o) => probeNativeCapability(18, o));

const mokaaiAdapter = capProbe({
  id: 'mokaai',
  channelType: mokaai.MOKAAI_CHANNEL_TYPE,
  protocol: 'openai',
  kinds: mokaai.MOKAAI_KINDS,
  chatPath: '/chat/',
  native: true,

  endpoint(baseUrl, opts = {}) {
    return mokaai.mokaEndpoint(baseUrl, { kind: opts.kind || 'chat', model: opts.model });
  },
  prepareRequest: mokaai.prepareRequest,
  receive(ctx = {}) { return mokaai.prepareRequest(ctx); },
  authHeaders(opts = {}) { return mokaai.mokaAuthHeaders({ apiKey: apiKeyOf(opts), stream: opts.stream }); },
  buildChatRequest(body, opts = {}) { return mokaai.mokaRequest(body, { model: opts.model, kind: opts.kind }); },
  parseChatResponse(reply, opts = {}) {
    return mokaai.parseResponse(reply, { model: opts.model, meta: opts.meta, kind: opts.kind });
  },
  streamPassthrough: false,
  transformStream: mokaai.transformStream,
  mapError(status, payload) { return mokaai.mapError(status, payload); },
  softError: mokaai.softError,
}, 'mokaai', (o) => probeNativeCapability(44, o));

const xinferenceAdapter = capProbe({
  id: 'xinference',
  channelType: xinference.XINFERENCE_CHANNEL_TYPE,
  protocol: 'openai',
  kinds: xinference.XINFERENCE_KINDS,
  chatPath: '/v1/chat/completions',
  native: true,

  endpoint(baseUrl, opts = {}) {
    return xinference.xinferenceEndpoint(baseUrl, { kind: opts.kind || 'chat' });
  },
  prepareRequest: xinference.prepareRequest,
  receive(ctx = {}) { return xinference.prepareRequest(ctx); },
  authHeaders(opts = {}) { return xinference.xinferenceAuthHeaders({ apiKey: apiKeyOf(opts), stream: opts.stream }); },
  buildChatRequest(body, opts = {}) { return xinference.xinferenceRequest(body, { model: opts.model, kind: opts.kind }); },
  parseChatResponse(reply, opts = {}) {
    return xinference.parseResponse(reply, { model: opts.model, meta: opts.meta, kind: opts.kind });
  },
  streamPassthrough: false,
  transformStream: xinference.transformStream,
  mapError(status, payload) { return xinference.mapError(status, payload); },
  softError: xinference.softError,
}, 'xinference', (o) => probeNativeCapability(47, o));

// ---------------------------------------------------------------------------
// AWS Bedrock (type 33) — signing is async, so endpoint/authHeaders return
// { headers, meta }; callers normalise with headersOf()/metaOf().
// ---------------------------------------------------------------------------

function bedrockCreds(opts) {
  return bedrock.parseAwsKey(apiKeyOf(opts), channelOptions(opts.channel, opts));
}

function bedrockPlan(opts) {
  const options = channelOptions(opts.channel, opts);
  const creds = bedrockCreds({ channel: opts.channel, apiKey: apiKeyOf(opts), options });
  const modelId = bedrock.bedrockModelId(opts.model, { region: creds.region, options });
  return { options, creds, modelId, family: bedrock.bedrockModelFamily(modelId, options) };
}

function bedrockMeta(opts) {
  const { creds, modelId, family } = opts;
  return {
    provider: 'bedrock',
    kind: opts.kind || 'chat',
    wire: family === bedrock.FAMILY_CLAUDE ? 'anthropic'
      : (family === bedrock.FAMILY_TITAN_TEXT ? 'bedrock-titan' : 'bedrock-titan-embed'),
    family, modelId, region: creds.region, auth: creds.mode,
    clientWire: opts.clientWire || 'openai', stream: !!opts.stream,
  };
}

const bedrockAdapter = capProbe({
  id: 'bedrock',
  channelType: 33,
  protocol: 'openai',
  kinds: bedrock.BEDROCK_KINDS,
  chatPath: '/model/{model}/invoke',
  native: true,

  // Synchronous URL only: the SigV4 signature travels in the headers.
  endpoint(baseUrl, opts = {}) {
    const { creds, modelId } = bedrockPlan(opts);
    return bedrock.bedrockEndpoint(baseUrl || opts.channel?.base_url, {
      region: creds.region, modelId, stream: !!opts.stream,
    });
  },

  prepareRequest: bedrock.prepareRequest,

  // Consumes the memo left by prepareNativeRequest when there is one; the
  // region comes from the key and the family from the model, both synchronously.
  receive(ctx = {}) {
    if (isObj(ctx.native?.meta)) return ctx.native;
    const memo = takeMemo(ctx.channel);
    if (memo?.request?.meta) return { meta: memo.request.meta };
    const { creds, modelId, family } = bedrockPlan(ctx);
    return { meta: bedrockMeta({ ...ctx, creds, modelId, family }) };
  },

  // → { headers, meta }. Signing time is injectable (`now`) for tests.
  async authHeaders(opts = {}) {
    const { options, creds, modelId, family } = bedrockPlan(opts);
    const meta = bedrockMeta({ ...opts, creds, modelId, family });
    const base = { 'content-type': 'application/json' };
    if (opts.stream) base['x-amzn-bedrock-accept'] = 'application/json';
    else base.accept = 'application/json';
    if (creds.mode === 'api_key') return { headers: { ...base, authorization: `Bearer ${creds.apiKey}` }, meta };
    const url = bedrock.bedrockEndpoint(opts.baseUrl || opts.channel?.base_url, {
      region: creds.region, modelId, stream: !!opts.stream,
    });
    const body = opts.body === undefined || opts.body === null
      ? '' : (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body));
    const signed = await bedrock.signSigV4({
      method: 'POST', url, headers: base, body,
      accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey,
      sessionToken: creds.sessionToken, region: creds.region, service: bedrock.BEDROCK_SERVICE,
      now: opts.now, unsignedHeaders: ['accept'], ...(options.sigv4 || {}),
    });
    return { headers: signed.headers, meta };
  },

  buildChatRequest(body, opts = {}) {
    const { options, modelId } = bedrockPlan(opts);
    const family = bedrock.bedrockModelFamily(modelId, options);
    const wire = opts.clientWire || 'openai';
    if (family === bedrock.FAMILY_CLAUDE) {
      return bedrock.bedrockClaudeRequest(body, { clientWire: wire, options });
    }
    if (family === bedrock.FAMILY_TITAN_TEXT) return bedrock.titanTextRequest(isObj(body) ? body : {});
    if (wire !== 'openai') {
      throw new Error(`bedrock: a ${wire} request cannot be served by ${modelId}`);
    }
    // Embedding models: the relay sends embeddings through prepareRequest.
    return bedrock.titanEmbedRequest(isObj(body) ? body : {}, { modelId });
  },

  parseChatResponse(reply, opts = {}) {
    const meta = mergeMeta(opts.meta, { family: opts.meta?.family, clientWire: opts.clientWire || opts.meta?.clientWire });
    return bedrock.parseResponse(reply, { model: opts.model, meta });
  },
  streamPassthrough: false,
  transformStream: bedrock.transformStream,
  mapError(reply, status, ctx = {}) {
    return bedrock.mapError(status, reply, ctx);
  },
  softError: bedrock.softError,
}, 'bedrock', (o) => probeNativeCapability(33, o));

// ---------------------------------------------------------------------------
// Vertex AI (type 41) — async token exchange, see prepareNativeRequest.
// ---------------------------------------------------------------------------

function vertexProject(ctx) {
  const options = channelOptions(ctx.channel, ctx);
  try {
    const creds = vertex.parseVertexKey(apiKeyOf(ctx), options);
    return creds.mode === 'service_account' ? creds.projectId : '';
  } catch {
    return '';
  }
}

function vertexMetaFrom(ctx, memo) {
  const options = channelOptions(ctx.channel, ctx);
  const target = vertex.vertexModelTarget(ctx.model);
  const region = memo?.region || vertex.vertexRegion([String(ctx.model || ''), target.model], options);
  return {
    provider: 'vertex', kind: ctx.kind || 'chat',
    wire: target.publisher === vertex.PUBLISHER_ANTHROPIC ? 'anthropic' : 'gemini',
    publisher: target.publisher, modelId: target.model, region,
    auth: memo?.creds?.mode || '', clientWire: ctx.clientWire || 'openai', stream: !!ctx.stream,
  };
}

const vertexAdapter = capProbe({
  id: 'vertex',
  channelType: 41,
  protocol: 'openai',
  kinds: vertex.VERTEX_KINDS,
  chatPath: '/publishers/google/models/{model}:generateContent',
  native: true,

  endpoint(baseUrl, opts = {}) {
    const options = channelOptions(opts.channel, opts);
    const target = vertex.vertexModelTarget(opts.model);
    const region = opts.meta?.region
      || vertex.vertexRegion([String(opts.model || ''), target.model], options);
    return vertexGap006.publisherModelUrl(baseUrl, {
      region,
      projectId: opts.meta?.projectId || vertexProject({ channel: opts.channel, apiKey: apiKeyOf(opts) }, null),
      publisher: target.publisher,
      model: target.model,
      stream: !!opts.stream,
      version: options.vertex_api_version || 'v1',
    });
  },

  prepareRequest: vertexGap006.prepareVertexRequest,
  // → { meta } (no additional headers needed).
  receive(ctx = {}) {
    return ctx.native || { meta: {} };
  },
  // → { headers, meta }; the access token comes from the memo when the
  // session prepared the request, otherwise it is exchanged now.
  async authHeaders(opts = {}) {
    const meta = vertexMetaFrom(opts, takeMemo(opts.channel));
    meta.projectId = opts.meta?.projectId || vertexProject(opts);
    const options = channelOptions(opts.channel, opts);
    const creds = vertex.parseVertexKey(apiKeyOf(opts), options);
    const headers = { 'content-type': 'application/json' };
    if (opts.stream) headers.accept = 'text/event-stream';
    if (creds.mode === 'api_key') {
      headers['x-goog-api-key'] = creds.apiKey;
    } else {
      const token = opts.accessToken
        || await vertexGap006.accessToken(creds, {
          fetch: opts.fetch, cache: opts.cache || opts.env?.KV, now: opts.now,
        });
      headers.authorization = `Bearer ${token}`;
    }
    return { headers, meta };
  },
  buildChatRequest(body, opts = {}) {
    const target = vertex.vertexModelTarget(opts.model);
    return target.publisher === vertex.PUBLISHER_ANTHROPIC
      ? vertex.vertexClaudeRequest(body, { clientWire: opts.clientWire || 'openai', stream: !!opts.stream })
      : vertex.vertexGeminiRequest(body, { clientWire: opts.clientWire || 'openai', stream: !!opts.stream });
  },
  parseChatResponse(reply, opts = {}) {
    return vertex.parseResponse(reply, { model: opts.model, meta: opts.meta });
  },
  streamPassthrough: false,
  transformStream: vertex.transformStream,
  mapError: vertex.mapError,
  softError: vertex.softError,
}, 'vertex', (o) => probeNativeCapability(41, o));

export const NATIVE_ADAPTERS = Object.freeze({
  3: azureAdapter,
  4: ollamaAdapter,
  33: bedrockAdapter,
  34: cohereAdapter,
  41: vertexAdapter,
  15: baiduAdapter,
  37: difyAdapter,
  39: cloudflareAdapter,
  23: tencentAdapter,
  46: baiduV2Adapter,
  49: cozeAdapter,
  17: aliAdapter,
  18: xunfeiAdapter,
  44: mokaaiAdapter,
  47: xinferenceAdapter,
});

const BY_ID = new Map(Object.values(NATIVE_ADAPTERS).map((a) => [a.id, a]));

export function nativeAdapterFor(type) {
  const t = Number(type);
  return Number.isInteger(t) ? (NATIVE_ADAPTERS[t] || null) : null;
}

export function nativeAdapterById(id) {
  return BY_ID.get(String(id || '')) || null;
}

export function supportsNativeKind(type, kind = 'chat') {
  const a = nativeAdapterFor(type);
  return !!a && a.kinds.includes(String(kind || 'chat'));
}

// Accept both the plain header map and the { headers, meta } form.
export function headersOf(value) {
  return isObj(value) && isObj(value.headers) ? value.headers : (value || {});
}

export function metaOf(value) {
  return isObj(value) && isObj(value.meta) ? value.meta : {};
}

// Adapter error results: our channels return { status, body, errorText, ... };
// plain upstream error envelopes are returned untouched.
export function isAdaptedError(value) {
  return isObj(value) && Number.isFinite(value.status) && isObj(value.body) && typeof value.errorText === 'string';
}

// ---------------------------------------------------------------------------
// Request preparation with support for async work (the Vertex token exchange)
// ---------------------------------------------------------------------------

const DEADLINE_MS = 120_000;
const memos = new WeakMap();

function channelRef(channel) {
  if (channel && typeof channel === 'object') return channel;
  // A primitive channel id: key the memo by a stable string bucket.
  const key = String(channel ?? '');
  let bucket = primitiveMemos.get(key);
  if (!bucket) { bucket = {}; primitiveMemos.set(key, bucket); }
  return bucket;
}
const primitiveMemos = new Map();

function saveMemo(channel, memo) {
  memos.set(channelRef(channel), { memo, at: Date.now() });
}

function takeMemo(channel) {
  const ref = channelRef(channel);
  const entry = memos.get(ref);
  if (!entry) return null;
  if (Date.now() - entry.at > DEADLINE_MS) {
    memos.delete(ref);
    return null;
  }
  memos.delete(ref);
  return entry.memo;
}

// Prepare one native channel request.
//
//   ctx = { baseUrl, apiKey, model, body, stream, kind, clientWire, channel,
//           options, fetch, cache, now }
//
// → { adapter, headers, meta, async, receive, signedBody, tokenExchanged }
//
//   async === false: endpoint(), authHeaders() and buildChatRequest() are
//     cheap/complete; `meta` already carries what parseChatResponse needs.
//
// The returned `receive` object is passed to adapter.receive(receive) after the
// response arrives; it is { meta, native }, where `native` is what
// parseChatResponse/transformStream/mapError expect as `meta`.
//   async === true : the preparation may have called the provider (Vertex
//     token exchange). A memo is stored per channel and consumed by the
//     adapter's authHeaders()/receive(); it carries no body, so any call order
//     works. `meta` is complete already.
//
// ChannelUpstreamError (the provider rejected the channel's credentials) is
// thrown as-is; ChannelError marks local faults.
export async function prepareNativeRequest(channel, ctx = {}) {
  const type = isObj(channel) ? channel.type : channel;
  const adapter = nativeAdapterFor(type);
  if (!adapter) {
    throw new ChannelError(`channel type ${type} has no native adapter`, {
      status: 500, type: 'channel_error', code: 'channel_type_unsupported',
    });
  }
  const options = channelOptions(channel, ctx);
  const base = {
    ...ctx, channel, options, kind: ctx.kind || 'chat', stream: !!ctx.stream,
  };

  // Bedrock: signing has no network step, but the family picker and the key
  // parsing must succeed before the relay commits to this channel.
  if (adapter.id === 'bedrock') {
    const plan = bedrockPlan({ ...base, model: ctx.model });
    const meta = {
      provider: 'bedrock', kind: base.kind, stream: base.stream, family: plan.family,
      modelId: plan.modelId, region: plan.creds.region, auth: plan.creds.mode,
    };
    return { adapter, headers: null, meta, async: false, receive: { meta, native: { meta } }, tokenExchanged: false };
  }

  // Vertex: exchange the service-account token exactly once and keep it for
  // authHeaders(). A token cache hit still counts as asynchronous here, so the
  // call sites stay on one path.
  if (adapter.id === 'vertex') {
    // Count token-endpoint calls to report whether real I/O happened.
    const fetchImpl = ctx.fetch || ((...a) => fetch(...a));
    let exchanged = false;
    const countingFetch = (...a) => { exchanged = true; return fetchImpl(...a); };
    const prepared = await vertexGap006.prepareVertexRequest({ ...base, fetch: countingFetch });
    const memo = {
      request: prepared,
      region: prepared.meta.region,
      creds: vertex.parseVertexKey(ctx.apiKey, options),
      exchanged,
      at: Date.now(),
    };
    saveMemo(channel, memo);
    const meta = { ...prepared.meta, projectId: memo.creds.mode === 'service_account' ? memo.creds.projectId : '' };
    return {
      adapter,
      headers: prepared.headers,
      meta,
      async: true,
      receive: { meta, native: { meta } },
      signedBody: prepared.body,
      // Whether a token exchange actually hit the network (for "async I/O").
      tokenExchanged: exchanged,
    };
  }

  const prepared = await adapter.prepareRequest(base);
  return {
    adapter,
    headers: headersOf(prepared),
    meta: mergeMeta(null, prepared.meta),
    async: false,
    // Pass this object back into adapter.receive() (see the header comment):
    // the module meta and the per-adapter receive slot.
    receive: { meta: { ...prepared.meta }, native: { meta: { ...prepared.meta } } },
    signedBody: prepared.body,
    tokenExchanged: false,
  };
}

// The probe endpoint for index.js: return a 204 for a real capability probe,
// null for anything else (the relay's 404 stays in place).
export function handleProbeRequest(request) {
  let url;
  try { url = new URL(request.url); } catch { return null; }
  if (!url.pathname.startsWith(PROBE_PATH)) return null;
  const type = url.pathname.slice(PROBE_PATH.length);
  const adapter = nativeAdapterFor(type);
  if (!adapter) return null;
  if (request.headers.get(PROBE_HEADER) !== '1') return null;
  return { adapter, response: new Response(null, { status: 204 }) };
}
