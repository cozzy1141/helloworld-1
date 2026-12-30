// channels/xinference.js — Xinference native channel (type 47), GAP-007.
//
// Upstream: relay/relay_adaptor.go maps APITypeXinference to the OpenAI
// adaptor (chat/embeddings are ordinary OpenAI wire), while
// relay/common_handler/rerank.go gives type 47 a *native* rerank reply shape:
// `{ results: [{ index, relevance_score, document }] }` instead of Jina's
// `{ results: [{ index, relevance_score, document }], usage }`. This module
// keeps the chat passthrough and adds the rerank mapping; no new transport.

import {
  KIND_CHAT, KIND_EMBEDDINGS, KIND_RERANK, WIRE_OPENAI, isObj, trimBase, num,
  requestError, configError, mappedError, chatCompletion, embeddingList,
  relayStreamAsOpenAi, chatUsage,
} from './common.js';

export const XINFERENCE_CHANNEL_TYPE = 47;
export const XINFERENCE_KINDS = Object.freeze([KIND_CHAT, KIND_EMBEDDINGS, KIND_RERANK]);
export const XINFERENCE_DEFAULT_BASE_URL = 'http://127.0.0.1:9997';

const PATHS = Object.freeze({
  [KIND_CHAT]: '/v1/chat/completions',
  [KIND_EMBEDDINGS]: '/v1/embeddings',
  [KIND_RERANK]: '/v1/rerank',
});

export function xinferenceRoot(baseUrl) {
  const root = trimBase(baseUrl) || XINFERENCE_DEFAULT_BASE_URL;
  if (!/^https?:\/\//i.test(root)) throw configError('Xinference channel base_url must be an http(s) URL');
  return root;
}

export function xinferenceEndpoint(baseUrl, { kind = KIND_CHAT } = {}) {
  const k = String(kind || KIND_CHAT);
  const path = PATHS[k];
  if (!path) throw requestError(`Xinference channel does not support request kind "${k}"`);
  return `${xinferenceRoot(baseUrl)}${path}`;
}

export function xinferenceAuthHeaders({ apiKey, stream } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  if (stream) headers.accept = 'text/event-stream';
  return headers;
}

export function xinferenceRequest(body, { model, kind = KIND_CHAT } = {}) {
  const out = { ...(isObj(body) ? body : {}) };
  if (model) out.model = model;
  return out;
}

export async function prepareRequest({
  baseUrl, apiKey, model, body, stream = false, kind = KIND_CHAT,
} = {}) {
  const k = String(kind || KIND_CHAT);
  return {
    url: xinferenceEndpoint(baseUrl, { kind: k }),
    method: 'POST',
    headers: xinferenceAuthHeaders({ apiKey, stream: k === KIND_CHAT && !!stream }),
    body: JSON.stringify(xinferenceRequest(body, { model, kind: k })),
    meta: {
      provider: 'xinference', kind: k, wire: 'openai',
      stream: k === KIND_CHAT && !!stream, model: model || body?.model || '',
      documents: Array.isArray(body?.documents) ? body.documents : [],
      returnDocuments: body?.return_documents !== false,
    },
  };
}

// `num()` in common.js floors token counts; relevance scores are fractional.
function score(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function parseResponse(payload, { model, meta, kind = KIND_CHAT } = {}) {
  const k = String(kind || meta?.kind || KIND_CHAT);
  const p = isObj(payload) ? payload : {};
  if (k === KIND_RERANK) {
    // common_handler/rerank.go: results[] are native, usage is prompt-only and
    // an empty document is filled from the caller's documents array.
    const results = (Array.isArray(p.results) ? p.results : []).map((r) => {
      const idx = num(r?.index);
      let document = r?.document;
      if (meta?.returnDocuments) {
        if (document === '' || document === null || document === undefined) {
          document = Array.isArray(meta.documents) ? meta.documents[idx] : undefined;
        }
      } else document = undefined;
      const out = { index: idx, relevance_score: score(r?.relevance_score) };
      if (document !== undefined) out.document = document;
      return out;
    });
    const promptTokens = num(p.usage?.prompt_tokens || p.usage?.total_tokens);
    return {
      results,
      usage: { prompt_tokens: promptTokens, completion_tokens: 0, total_tokens: promptTokens },
    };
  }
  if (k === KIND_EMBEDDINGS) {
    const vectors = (Array.isArray(p.data) ? p.data : []).map((e) => e?.embedding);
    return embeddingList(meta?.model || model || p.model, vectors, p.usage?.prompt_tokens);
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

export function mapError(status, payload) {
  const err = isObj(payload?.error) ? payload.error : (isObj(payload) ? payload : {});
  const text = String(err.message || err.msg || (typeof payload === 'string' ? payload : '') || 'Xinference upstream error');
  return mappedError({
    status, message: text, code: err.code ? String(err.code) : null, provider: 'xinference',
  });
}

export function softError(payload, ctx = {}) {
  if (!isObj(payload)) return null;
  const failed = !!payload.error || !!(payload.detail && !Array.isArray(payload.results));
  const success = Array.isArray(payload.choices) || Array.isArray(payload.data) || Array.isArray(payload.results);
  return failed && !success ? mapError(ctx.status || 502, payload) : null;
}

export function transformStream(upstreamResponse, opts = {}) {
  const makeReader = (state) => (raw) => {
    if (raw === '[DONE]') return [];
    let ev;
    try { ev = JSON.parse(raw); } catch { return []; }
    if (!isObj(ev)) return [];
    if (isObj(ev.usage)) state.usage = ev.usage;
    if (ev.error) return [{ error: mapError(502, ev).message }];
    const out = [];
    for (const choice of Array.isArray(ev.choices) ? ev.choices : []) {
      if (choice.delta?.content) out.push({ delta: { content: choice.delta.content } });
      if (choice.finish_reason) out.push({ finish_reason: choice.finish_reason });
    }
    return out;
  };
  return relayStreamAsOpenAi(upstreamResponse, { ...opts, mode: 'sse', makeReader });
}

export const XINFERENCE_ADAPTER = Object.freeze({
  id: 'xinference',
  channelType: XINFERENCE_CHANNEL_TYPE,
  protocol: WIRE_OPENAI,
  kinds: XINFERENCE_KINDS,
  streamPassthrough: false,
  endpoint: xinferenceEndpoint,
  authHeaders: xinferenceAuthHeaders,
  buildChatRequest: xinferenceRequest,
  prepareRequest,
  parseResponse,
  transformStream,
  mapError,
  softError,
});
