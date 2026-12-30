// channels/baidu_v2.js — Baidu Qianfan v2 native channel (type 46), GAP-007.
//
// Upstream: relay/channel/baidu_v2/{adaptor,constants}.go at 185e1e5. Although
// the JSON shapes are OpenAI-like, the wire is Qianfan-native:
//
//   POST {base}/v2/chat/completions   (also /v2/embeddings, /v2/rerank, ...)
//   Authorization: Bearer <token>    appid: <appid>   (key = "token|appid")
//   model "<name>-search" → upstream model "<name>" + native web_search object
//
// Reply/stream are OpenAI-shaped but Qianfan signals failures with its own
// `error.code` / `error_code` values, including on HTTP 200. Those are kept in
// errorText/code for the relay's retry policy. No fetch is performed here.

import {
  KIND_CHAT, KIND_EMBEDDINGS, KIND_RERANK, WIRE_OPENAI, isObj, trimBase, num,
  requestError, configError, mappedError, chatUsage, chatCompletion,
  embeddingList, relayStreamAsOpenAi,
} from './common.js';

export const BAIDU_V2_CHANNEL_TYPE = 46;
export const BAIDU_V2_KINDS = Object.freeze([KIND_CHAT, KIND_EMBEDDINGS, KIND_RERANK]);
export const BAIDU_V2_DEFAULT_BASE_URL = 'https://qianfan.baidubce.com';

const PATHS = Object.freeze({
  [KIND_CHAT]: '/v2/chat/completions',
  [KIND_EMBEDDINGS]: '/v2/embeddings',
  [KIND_RERANK]: '/v2/rerank',
  'images/generations': '/v2/images/generations',
  'images/edits': '/v2/images/edits',
});

export function baiduV2Root(baseUrl) {
  const root = trimBase(baseUrl) || BAIDU_V2_DEFAULT_BASE_URL;
  if (!/^https?:\/\//i.test(root)) throw configError('Baidu v2 channel base_url must be an http(s) URL');
  return root;
}

export function baiduV2Credentials(apiKey) {
  const key = String(apiKey || '').trim();
  if (!key) throw configError('Baidu v2 channel requires an API key');
  const [token, ...rest] = key.split('|');
  if (!token.trim()) throw configError('Baidu v2 channel key must be "token|appid"');
  const appid = rest.join('|').trim();
  if (rest.length > 1) throw configError('Baidu v2 channel key must be "token|appid"');
  return { token: token.trim(), appid };
}

export function baiduV2Endpoint(baseUrl, { kind = KIND_CHAT } = {}) {
  const path = PATHS[String(kind || KIND_CHAT)];
  if (!path) throw requestError(`Baidu v2 channel does not support request kind "${kind}"`);
  return `${baiduV2Root(baseUrl)}${path}`;
}

export function baiduV2AuthHeaders({ apiKey, stream } = {}) {
  const { token, appid } = baiduV2Credentials(apiKey);
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
  // Upstream only sets appid when the channel key actually carries one.
  if (appid) headers.appid = appid;
  if (stream) headers.accept = 'text/event-stream';
  return headers;
}

// Qianfan's native `-search` models are plain model names upstream plus a
// web_search object. Respect an explicit web_search from the caller.
export function baiduV2Model(model) {
  const name = String(model || '').trim();
  if (!name) throw requestError('model is required');
  return name.endsWith('-search') ? name.slice(0, -'-search'.length) : name;
}

export const BAIDU_V2_WEB_SEARCH = Object.freeze({
  enable: true, enable_citation: true, enable_trace: true, enable_status: false,
});

export function baiduV2ChatRequest(body, { model } = {}) {
  const b = isObj(body) ? body : {};
  const original = String(model || b.model || '');
  const effective = baiduV2Model(original);
  const out = { ...b, model: effective };
  if (original !== effective && !Object.hasOwn(out, 'web_search')) {
    out.web_search = { ...BAIDU_V2_WEB_SEARCH };
  }
  return out;
}

export async function prepareRequest({
  baseUrl, apiKey, model, body, stream = false, kind = KIND_CHAT, options: _options,
} = {}) {
  const k = String(kind || KIND_CHAT);
  const streaming = k === KIND_CHAT && !!stream;
  const shaped = k === KIND_CHAT
    ? baiduV2ChatRequest(body, { model })
    : { ...(isObj(body) ? body : {}), ...(model ? { model } : {}) };
  return {
    url: baiduV2Endpoint(baseUrl, { kind: k }),
    method: 'POST',
    headers: baiduV2AuthHeaders({ apiKey, stream: streaming }),
    body: JSON.stringify(shaped),
    meta: {
      provider: 'baidu_v2', kind: k, wire: 'baidu_v2', stream: streaming,
      model: k === KIND_CHAT ? baiduV2Model(model || body?.model) : (model || body?.model || ''),
      webSearch: k === KIND_CHAT && String(model || body?.model || '').endsWith('-search'),
    },
  };
}

export function baiduV2Usage(usage) {
  const u = isObj(usage) ? usage : {};
  return chatUsage(
    u.prompt_tokens ?? u.input_tokens,
    u.completion_tokens ?? u.output_tokens,
  );
}

export function parseResponse(payload, { model, meta, kind = KIND_CHAT } = {}) {
  const k = String(kind || meta?.kind || KIND_CHAT);
  const p = isObj(payload) ? payload : {};
  if (k === KIND_EMBEDDINGS) {
    const vectors = (Array.isArray(p.data) ? p.data : []).map((e) => e?.embedding);
    return embeddingList(meta?.model || model || p.model, vectors, p.usage?.prompt_tokens);
  }
  if (k === KIND_RERANK) return p;
  const choice = Array.isArray(p.choices) && p.choices.length ? p.choices[0] : {};
  return chatCompletion({
    id: p.id,
    model: meta?.model || model || p.model || '',
    content: choice.message?.content ?? choice.delta?.content ?? '',
    created: num(p.created) || undefined,
    usage: baiduV2Usage(p.usage),
    finishReason: choice.finish_reason || undefined,
  });
}

function errorParts(payload) {
  const p = isObj(payload) ? payload : {};
  const code = p.error?.code ?? p.error_code ?? null;
  const message = p.error?.message ?? p.error_msg ?? p.error
    ?? (typeof payload === 'string' ? payload : '') ?? '';
  return { code, text: String(message || `Baidu v2 upstream error`) };
}

export function mapError(status, payload) {
  const { code, text } = errorParts(payload);
  return mappedError({
    status,
    message: code ? `${code}: ${text}` : text,
    code: code ? String(code) : null,
    provider: 'baidu_v2',
  });
}

export function softError(payload, ctx = {}) {
  if (!isObj(payload)) return null;
  const failed = !!payload.error || !!payload.error_code;
  const success = Array.isArray(payload.choices) || Array.isArray(payload.data) || !!payload.results;
  return failed && !success ? mapError(ctx.status || 502, payload) : null;
}

function makeReader(state) {
  return (raw) => {
    if (raw === '[DONE]') return [];
    let ev;
    try { ev = JSON.parse(raw); } catch { return []; }
    if (!isObj(ev)) return [];
    if (ev.error || ev.error_code) {
      const { code, text } = errorParts(ev);
      return [{ error: code ? `${code}: ${text}` : text }];
    }
    const out = [];
    if (isObj(ev.usage)) state.usage = baiduV2Usage(ev.usage);
    for (const choice of Array.isArray(ev.choices) ? ev.choices : []) {
      if (choice.delta?.content) out.push({ delta: { content: choice.delta.content } });
      if (choice.finish_reason) out.push({ finish_reason: choice.finish_reason });
    }
    return out;
  };
}

export function transformStream(upstreamResponse, opts = {}) {
  return relayStreamAsOpenAi(upstreamResponse, { ...opts, mode: 'sse', makeReader });
}

export const BAIDU_V2_ADAPTER = Object.freeze({
  id: 'baidu_v2',
  channelType: BAIDU_V2_CHANNEL_TYPE,
  protocol: WIRE_OPENAI,
  kinds: BAIDU_V2_KINDS,
  streamPassthrough: false,
  endpoint: baiduV2Endpoint,
  authHeaders: baiduV2AuthHeaders,
  buildChatRequest: baiduV2ChatRequest,
  prepareRequest,
  parseResponse,
  transformStream,
  mapError,
  softError,
});
