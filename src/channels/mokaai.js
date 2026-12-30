// channels/mokaai.js — MokaAI native channel (type 44), GAP-007.
//
// Upstream: relay/channel/mokaai/{adaptor,relay-mokaai}.go at 185e1e5.
// MokaAI is NOT `/v1/chat/completions`: chat is posted to `{base}/chat/` and
// m3e embeddings to `{base}/embeddings` with a plain string[] input. Failures
// use the Baidu-style `error_code` / `error_msg` envelope. No network I/O here.

import {
  KIND_CHAT, KIND_EMBEDDINGS, WIRE_OPENAI, isObj, trimBase, num,
  requestError, configError, mappedError, chatCompletion, embeddingList,
  relayStreamAsOpenAi, chatUsage,
} from './common.js';

export const MOKAAI_CHANNEL_TYPE = 44;
export const MOKAAI_KINDS = Object.freeze([KIND_CHAT, KIND_EMBEDDINGS]);
export const MOKAAI_DEFAULT_BASE_URL = 'https://api.mokaai.com';

export function mokaRoot(baseUrl) {
  const root = trimBase(baseUrl) || MOKAAI_DEFAULT_BASE_URL;
  if (!/^https?:\/\//i.test(root)) throw configError('MokaAI channel base_url must be an http(s) URL');
  return root;
}

export function isMokaEmbeddingModel(model) {
  return String(model || '').toLowerCase().startsWith('m3e');
}

export function mokaEndpoint(baseUrl, { kind = KIND_CHAT, model } = {}) {
  const root = mokaRoot(baseUrl);
  const k = String(kind || KIND_CHAT);
  // Upstream selects `/embeddings` purely by the `m3e` model prefix.
  if (k === KIND_EMBEDDINGS || isMokaEmbeddingModel(model)) return `${root}/embeddings`;
  if (k === KIND_CHAT) return `${root}/chat/`;
  throw requestError(`MokaAI channel does not support request kind "${k}"`);
}

export function mokaAuthHeaders({ apiKey, stream } = {}) {
  const key = String(apiKey || '').trim();
  if (!key) throw configError('MokaAI channel requires an API key');
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${key}` };
  if (stream) headers.accept = 'text/event-stream';
  return headers;
}

export function mokaRequest(body, { model, kind = KIND_CHAT } = {}) {
  const b = isObj(body) ? body : {};
  const effectiveModel = model || b.model || '';
  if (String(kind || KIND_CHAT) === KIND_CHAT && !isMokaEmbeddingModel(effectiveModel)) {
    return { ...b, ...(model ? { model } : {}) };
  }
  const input = Array.isArray(b.input) ? b.input : [b.input];
  if (!input.length || input.some((v) => typeof v !== 'string')) {
    throw requestError('MokaAI embeddings input must be a string or an array of strings');
  }
  return { input, model: effectiveModel };
}

export async function prepareRequest({
  baseUrl, apiKey, model, body, stream = false, kind = KIND_CHAT,
} = {}) {
  const k = String(kind || KIND_CHAT);
  const msg = {
    url: mokaEndpoint(baseUrl, { kind: k, model }),
    method: 'POST',
    headers: mokaAuthHeaders({ apiKey, stream: k === KIND_CHAT && !!stream }),
    body: JSON.stringify(mokaRequest(body, { model, kind: k })),
    meta: {
      provider: 'mokaai', kind: k, wire: 'mokaai',
      stream: k === KIND_CHAT && !!stream, model: model || body?.model || '',
    },
  };
  return msg;
}

export function parseResponse(payload, { model, meta, kind = KIND_CHAT } = {}) {
  const k = String(kind || meta?.kind || KIND_CHAT);
  const p = isObj(payload) ? payload : {};
  if (k === KIND_EMBEDDINGS) {
    const vectors = (Array.isArray(p.data) ? p.data : []).map((e) => e?.embedding);
    return embeddingList(model || meta?.model || p.model || 'baidu-embedding', vectors,
      p.usage?.prompt_tokens);
  }
  const choice = Array.isArray(p.choices) && p.choices.length ? p.choices[0] : {};
  return chatCompletion({
    id: p.id,
    model: meta?.model || model || p.model || '',
    content: choice.message?.content ?? choice.delta?.content ?? '',
    created: num(p.created) || undefined,
    usage: chatUsage(p.usage?.prompt_tokens, p.usage?.completion_tokens),
    finishReason: choice.finish_reason || undefined,
  });
}

export function mokaErrorParts(payload) {
  const p = isObj(payload) ? payload : {};
  const code = p.error_code ?? p.code ?? p.error?.code ?? null;
  const message = p.error_msg ?? p.message ?? p.error?.message
    ?? (typeof payload === 'string' ? payload : 'MokaAI upstream error');
  return { code, text: String(message || 'MokaAI upstream error') };
}

export function mapError(status, payload) {
  const { code, text } = mokaErrorParts(payload);
  return mappedError({
    status, message: code ? `${code}: ${text}` : text,
    code: code ? String(code) : null, provider: 'mokaai',
  });
}

export function softError(payload, ctx = {}) {
  if (!isObj(payload)) return null;
  const failed = !!payload.error_code || (!Array.isArray(payload.choices) && !!payload.error);
  const success = Array.isArray(payload.choices) || Array.isArray(payload.data);
  return failed && !success ? mapError(ctx.status || 502, payload) : null;
}

export function transformStream(upstreamResponse, opts = {}) {
  const makeReader = (_state) => (raw) => {
    if (raw === '[DONE]') return [];
    let ev;
    try { ev = JSON.parse(raw); } catch { return []; }
    if (!isObj(ev)) return [];
    if (ev.error_code || ev.error) {
      const { code, text } = mokaErrorParts(ev);
      return [{ error: code ? `${code}: ${text}` : text }];
    }
    const out = [];
    for (const choice of Array.isArray(ev.choices) ? ev.choices : []) {
      if (choice.delta?.content) out.push({ delta: { content: choice.delta.content } });
      if (choice.finish_reason) out.push({ finish_reason: choice.finish_reason });
    }
    return out;
  };
  return relayStreamAsOpenAi(upstreamResponse, { ...opts, mode: 'sse', makeReader });
}

export const MOKAAI_ADAPTER = Object.freeze({
  id: 'mokaai',
  channelType: MOKAAI_CHANNEL_TYPE,
  protocol: WIRE_OPENAI,
  kinds: MOKAAI_KINDS,
  streamPassthrough: false,
  endpoint: mokaEndpoint,
  authHeaders: mokaAuthHeaders,
  buildChatRequest: mokaRequest,
  prepareRequest,
  parseResponse,
  transformStream,
  mapError,
  softError,
});
