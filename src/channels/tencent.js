// channels/tencent.js — Tencent Cloud Hunyuan native channel (type 23), GAP-007.
//
// Upstream: relay/channel/tencent/{adaptor,dto,relay-tencent,dispatch}.go at
// 185e1e5. A three-part key (`appId|secretId|secretKey`) speaks Tencent Cloud's
// TC3-HMAC-SHA256 wire, not OpenAI's:
//
//   POST {base}/                      (host from base_url, default hunyuan)
//   headers  Authorization: TC3-HMAC-SHA256 Credential=..., SignedHeaders=..., Signature=...
//            X-TC-Action: ChatCompletions / X-TC-Version: 2023-09-01
//            X-TC-Timestamp: <unix seconds>
//   body     { Model, Messages:[{Role,Content}], Stream, TopP, Temperature }
//   reply    { Response: { Choices:[{ Message, FinishReason }], Usage, Error } }
//   SSE      data: { Response: {...} } (or the unwrapped object on older endpoints)
//
// A single-part key is TokenHub's OpenAI-compatible endpoint (upstream
// DispatchAdaptor); it is passed through with the native base replaced by
// tokenhub.tencentmaas.com. No network call happens in this module: all I/O
// is an injected fetch, and signing only uses WebCrypto.

import {
  KIND_CHAT, WIRE_OPENAI, isObj, trimBase, textOfContent, num, nowSec,
  requestError, configError, mappedError, sha256Hex, bytesToHex,
  chatUsage, chatCompletion, relayStreamAsOpenAi,
} from './common.js';

export const TENCENT_CHANNEL_TYPE = 23;
export const TENCENT_KINDS = Object.freeze([KIND_CHAT]);
export const TENCENT_DEFAULT_BASE_URL = 'https://hunyuan.tencentcloudapi.com';
export const TENCENT_TOKENHUB_BASE_URL = 'https://tokenhub.tencentmaas.com';
export const TENCENT_ACTION = 'ChatCompletions';
export const TENCENT_VERSION = '2023-09-01';
const SERVICE = 'hunyuan';
const SIGNED_HEADERS = 'content-type;host;x-tc-action';

const te = new TextEncoder();
const asBytes = (v) => (v instanceof Uint8Array ? v : te.encode(String(v)));

async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', asBytes(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, asBytes(data)));
}

export function tencentCredentials(apiKey) {
  const parts = String(apiKey || '').split('|');
  if (parts.length !== 3 || !parts[0].trim() || !parts[1].trim() || !parts[2].trim()) {
    throw configError('Tencent channel key must be "appId|secretId|secretKey"');
  }
  if (!/^\d+$/.test(parts[0].trim())) throw configError('Tencent appId must be numeric');
  return { appId: parts[0].trim(), secretId: parts[1].trim(), secretKey: parts[2].trim() };
}

export function isTencentNativeKey(apiKey) {
  return String(apiKey || '').includes('|');
}

export function tencentRoot(baseUrl, { apiKey, options } = {}) {
  let root = trimBase(baseUrl) || options?.base_url || options?.baseUrl || '';
  if (!root && !isTencentNativeKey(apiKey)) root = TENCENT_TOKENHUB_BASE_URL;
  if (!root) root = TENCENT_DEFAULT_BASE_URL;
  if (root === TENCENT_DEFAULT_BASE_URL && !isTencentNativeKey(apiKey)) root = TENCENT_TOKENHUB_BASE_URL;
  if (!/^https?:\/\//i.test(root)) throw configError('Tencent channel base_url must be an http(s) URL');
  return root;
}

export function tencentEndpoint(baseUrl, { apiKey, kind = KIND_CHAT, options } = {}) {
  if (String(kind || KIND_CHAT) !== KIND_CHAT) {
    throw requestError(`Tencent channel does not support request kind "${kind}"`);
  }
  const root = tencentRoot(baseUrl, { apiKey, options });
  return isTencentNativeKey(apiKey) ? `${root}/` : `${root}/v1/chat/completions`;
}

// OpenAI messages → Tencent's capitalised request DTO (relay-tencent.go:
// requestOpenAI2Tencent). Role names are the same, only the keys differ.
export function tencentChatRequest(body, { model, stream = false } = {}) {
  const b = isObj(body) ? body : {};
  const messages = [];
  for (const m of Array.isArray(b.messages) ? b.messages : []) {
    if (!isObj(m)) continue;
    const role = String(m.role || 'user').toLowerCase();
    if (!['system', 'user', 'assistant'].includes(role)) continue;
    messages.push({ Role: role, Content: textOfContent(m.content) });
  }
  if (!messages.length) throw requestError('Tencent channel requires at least one message');
  const out = { Model: String(model || b.model || ''), Messages: messages, Stream: !!stream };
  if (!out.Model) throw requestError('model is required');
  if (b.top_p !== undefined && b.top_p !== null) out.TopP = b.top_p;
  if (b.temperature !== undefined && b.temperature !== null) out.Temperature = b.temperature;
  return out;
}

// TC3-HMAC-SHA256. Upstream hardcodes host=hunyuan.tencentcloudapi.com; the
// signature must cover the host actually fetched, so derive it from base_url
// (identical for the default base). Exact algorithm: relay-tencent.go
// getTencentSign(); nothing here performs a network request.
export async function tencentSign({ baseUrl, apiKey, payload, timestamp }) {
  const creds = tencentCredentials(apiKey);
  const host = new URL(tencentRoot(baseUrl, { apiKey })).host;
  const ts = Number.isFinite(Number(timestamp)) ? Math.trunc(Number(timestamp)) : nowSec();
  const date = new Date(ts * 1000).toISOString().slice(0, 10);
  const scope = `${date}/${SERVICE}/tc3_request`;
  const canonicalHeaders = `content-type:application/json\nhost:${host}\nx-tc-action:${TENCENT_ACTION.toLowerCase()}\n`;
  const canonicalRequest = [
    'POST', '/', '', canonicalHeaders, SIGNED_HEADERS, await sha256Hex(payload),
  ].join('\n');
  const stringToSign = [
    'TC3-HMAC-SHA256', String(ts), scope, await sha256Hex(canonicalRequest),
  ].join('\n');
  let key = await hmac(te.encode(`TC3${creds.secretKey}`), date);
  key = await hmac(key, SERVICE);
  key = await hmac(key, 'tc3_request');
  const signature = bytesToHex(await hmac(key, stringToSign));
  return {
    authorization: `TC3-HMAC-SHA256 Credential=${creds.secretId}/${scope}, SignedHeaders=${SIGNED_HEADERS}, Signature=${signature}`,
    host, timestamp: ts, date, scope, signature,
  };
}

export async function tencentAuthHeaders({ baseUrl, apiKey, payload, stream, timestamp } = {}) {
  if (!isTencentNativeKey(apiKey)) {
    const key = String(apiKey || '').trim();
    if (!key) throw configError('Tencent channel requires an API key');
    return { 'content-type': 'application/json', authorization: `Bearer ${key}` };
  }
  const signed = await tencentSign({ baseUrl, apiKey, payload, timestamp });
  const headers = {
    'content-type': 'application/json',
    authorization: signed.authorization,
    'x-tc-action': TENCENT_ACTION,
    'x-tc-version': TENCENT_VERSION,
    'x-tc-timestamp': String(signed.timestamp),
  };
  if (stream) headers.accept = 'text/event-stream';
  return headers;
}

export async function prepareRequest({
  baseUrl, apiKey, model, body, stream = false, kind = KIND_CHAT, options, timestamp,
} = {}) {
  const k = String(kind || KIND_CHAT);
  if (k !== KIND_CHAT) throw requestError(`Tencent channel does not support request kind "${k}"`);
  const native = isTencentNativeKey(apiKey);
  const shaped = native
    ? tencentChatRequest(body, { model, stream })
    : { ...(isObj(body) ? body : {}), model: model || body?.model, stream: !!stream };
  const payload = JSON.stringify(shaped);
  return {
    url: tencentEndpoint(baseUrl, { apiKey, kind: k, options }),
    method: 'POST',
    headers: await tencentAuthHeaders({ baseUrl, apiKey, payload, stream, timestamp }),
    body: payload,
    meta: {
      provider: 'tencent', kind: k, wire: native ? 'tencent' : 'openai',
      stream: k === KIND_CHAT && !!stream, timestamp,
    },
  };
}

export function tencentResponse(payload) {
  const p = isObj(payload) ? payload : {};
  return isObj(p.Response) ? p.Response : p;
}

export function tencentUsage(usage) {
  const u = isObj(usage) ? usage : {};
  return chatUsage(u.PromptTokens, u.CompletionTokens);
}

export function parseResponse(payload, { model, meta } = {}) {
  const r = tencentResponse(payload);
  const choice = Array.isArray(r.Choices) && r.Choices.length ? r.Choices[0] : {};
  const message = isObj(choice.Message) ? choice.Message : (isObj(choice.Delta) ? choice.Delta : {});
  return chatCompletion({
    id: r.Id,
    model: meta?.model || model || '',
    content: message.Content || '',
    created: num(r.Created) || undefined,
    usage: tencentUsage(r.Usage),
    finishReason: choice.FinishReason || undefined,
  });
}

export function mapError(status, payload, { meta } = {}) {
  const error = tencentResponse(payload).Error || {};
  const code = Number(error.Code);
  const text = String(error.Message || (typeof payload === 'string' ? payload : '') || `Tencent upstream HTTP ${status}`);
  return mappedError({
    status,
    message: Number.isFinite(code) && code ? `${code}: ${text}` : text,
    type: meta?.type,
    code: Number.isFinite(code) && code ? String(code) : null,
    provider: 'tencent',
  });
}

export function softError(payload, ctx = {}) {
  const error = tencentResponse(payload).Error;
  if (!isObj(error) || !Number(error.Code)) return null;
  return mapError(ctx.status || 502, payload, ctx);
}

function makeReader(state) {
  return (raw) => {
    let ev;
    try { ev = JSON.parse(raw); } catch { return []; }
    const r = tencentResponse(ev);
    if (!isObj(r)) return [];
    if (isObj(r.Error) && Number(r.Error.Code)) {
      return [{ error: `${r.Error.Code}: ${r.Error.Message || 'Tencent stream error'}` }];
    }
    const out = [];
    for (const choice of Array.isArray(r.Choices) ? r.Choices : []) {
      const delta = isObj(choice.Delta) ? choice.Delta : {};
      if (delta.Content) out.push({ delta: { content: delta.Content } });
      if (choice.FinishReason === 'stop') out.push({ finish_reason: 'stop' });
    }
    if (isObj(r.Usage)) state.usage = tencentUsage(r.Usage);
    return out;
  };
}

export function transformStream(upstreamResponse, opts = {}) {
  return relayStreamAsOpenAi(upstreamResponse, { ...opts, mode: 'sse', makeReader });
}

// The legacy synchronous adapter interface cannot sign on its own; prepared
// requests carry the Authorization header. `prepareNativeRequest()` in
// native_adapters.js always goes through prepareRequest().
export function tencentStaticHeaders({ apiKey } = {}) {
  return {
    'content-type': 'application/json',
    'x-tc-action': TENCENT_ACTION,
    'x-tc-version': TENCENT_VERSION,
  };
}

export const TENCENT_ADAPTER = Object.freeze({
  id: 'tencent',
  channelType: TENCENT_CHANNEL_TYPE,
  protocol: WIRE_OPENAI,
  kinds: TENCENT_KINDS,
  streamPassthrough: false,
  requiresPreparedRequest: true,
  endpoint: tencentEndpoint,
  authHeaders: tencentStaticHeaders,
  buildChatRequest: tencentChatRequest,
  prepareRequest,
  parseResponse,
  transformStream,
  mapError,
  softError,
});
