// channels/ali.js — Ali/DashScope native channel (type 17), GAP-007.
//
// Upstream: relay/channel/ali/{adaptor,embedding,rerank,dto}.go at 185e1e5.
// Chat uses DashScope's compatible-mode endpoint (not bare `/v1`), streams
// require `X-DashScope-SSE: enable`, and native rerank/multimodal-embedding
// use `/api/v1/services/...` endpoints with a DashScope-shaped body. A 200
// response may still carry `{ code, message, request_id }`: that is a failure.
// All I/O stays at the caller; this module only builds requests / maps replies.

import {
  KIND_CHAT, KIND_EMBEDDINGS, KIND_RERANK, WIRE_OPENAI, isObj, trimBase, num,
  requestError, configError, mappedError, chatUsage, chatCompletion,
  embeddingList, embeddingInputs, relayStreamAsOpenAi,
} from './common.js';

export const ALI_CHANNEL_TYPE = 17;
export const ALI_KINDS = Object.freeze([KIND_CHAT, KIND_EMBEDDINGS, KIND_RERANK]);
export const ALI_DEFAULT_BASE_URL = 'https://dashscope.aliyuncs.com';

export function aliRoot(baseUrl) {
  const root = trimBase(baseUrl) || ALI_DEFAULT_BASE_URL;
  if (!/^https?:\/\//i.test(root)) throw configError('Ali channel base_url must be an http(s) URL');
  return root;
}

export function isMultimodalEmbeddingModel(model) {
  const name = String(model || '').toLowerCase();
  return name.includes('vl-embedding') || name.includes('embedding-vision')
    || name.startsWith('multimodal-embedding');
}

export function aliEndpoint(baseUrl, { kind = KIND_CHAT, model } = {}) {
  const root = aliRoot(baseUrl);
  const k = String(kind || KIND_CHAT);
  if (k === KIND_CHAT) return `${root}/compatible-mode/v1/chat/completions`;
  if (k === KIND_EMBEDDINGS) {
    return isMultimodalEmbeddingModel(model)
      ? `${root}/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding`
      : `${root}/compatible-mode/v1/embeddings`;
  }
  if (k === KIND_RERANK) return `${root}/api/v1/services/rerank/text-rerank/text-rerank`;
  throw requestError(`Ali channel does not support request kind "${k}"`);
}

export function aliAuthHeaders({ apiKey, stream, options } = {}) {
  const key = String(apiKey || '').trim();
  if (!key) throw configError('Ali channel requires an API key');
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${key}` };
  if (stream) headers['X-DashScope-SSE'] = 'enable';
  const plugin = options?.plugin || options?.dashscope_plugin;
  if (plugin) headers['X-DashScope-Plugin'] = String(plugin);
  return headers;
}

// DashScope rejects top_p at the 0/1 boundaries (ali/text.go). Clamp only an
// explicitly supplied value; omitting top_p must keep the model default.
export function aliChatRequest(body, { model } = {}) {
  const out = { ...(isObj(body) ? body : {}), ...(model ? { model } : {}) };
  if (typeof out.top_p === 'number') {
    if (out.top_p >= 1) out.top_p = 0.99;
    else if (out.top_p <= 0) out.top_p = 0.01;
  }
  return out;
}

export function aliEmbeddingRequest(body, { model } = {}) {
  const b = isObj(body) ? body : {};
  if (!isMultimodalEmbeddingModel(model || b.model)) {
    return { ...b, ...(model ? { model } : {}) };
  }
  const input = Array.isArray(b.input) ? b.input : [b.input];
  const contents = input.map((item) => {
    if (typeof item === 'string') return { text: item };
    const part = isObj(item) ? item : {};
    const type = String(part.type || '');
    if (type === 'text' || (!type && typeof part.text === 'string')) return { text: String(part.text || '') };
    if (type === 'image_url') return { image: String(part.image_url?.url || '') };
    if (type === 'video_url') return { video: String(part.video_url?.url || '') };
    throw requestError(`unsupported Ali multimodal input type: ${type || 'unknown'}`);
  });
  if (!contents.length || contents.some((c) => !Object.values(c)[0])) {
    throw requestError('Ali multimodal embedding input must not be empty');
  }
  const out = { model: model || b.model || '', input: { contents } };
  if (b.dimensions !== undefined) out.parameters = { dimension: b.dimensions };
  return out;
}

// Jina-style relay body → DashScope rerank body (ali/rerank.go).
export function aliRerankRequest(body, { model } = {}) {
  const b = isObj(body) ? body : {};
  const out = {
    model: model || b.model || '',
    input: { query: String(b.query ?? ''), documents: Array.isArray(b.documents) ? b.documents : [] },
  };
  const parameters = {};
  if (b.top_n !== undefined) parameters.top_n = b.top_n;
  // Upstream defaults `return_documents` to true.
  parameters.return_documents = b.return_documents !== false;
  out.parameters = parameters;
  return out;
}

export async function prepareRequest({
  baseUrl, apiKey, model, body, stream = false, kind = KIND_CHAT, options,
} = {}) {
  const k = String(kind || KIND_CHAT);
  const streaming = k === KIND_CHAT && !!stream;
  const shaped = k === KIND_CHAT ? aliChatRequest(body, { model })
    : k === KIND_EMBEDDINGS ? aliEmbeddingRequest(body, { model })
      : aliRerankRequest(body, { model });
  return {
    url: aliEndpoint(baseUrl, { kind: k, model: model || body?.model }),
    method: 'POST',
    headers: aliAuthHeaders({ apiKey, stream: streaming, options }),
    body: JSON.stringify(shaped),
    meta: {
      provider: 'ali', kind: k, wire: 'ali', stream: streaming,
      model: model || body?.model || '',
      multimodal: k === KIND_EMBEDDINGS && isMultimodalEmbeddingModel(model || body?.model),
    },
  };
}

// `num()` in common.js floors token counts; relevance scores are fractional.
function score(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function aliUsage(usage) {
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
    // Compatible-mode embeddings are already OpenAI-shaped; the native
    // multimodal endpoint wraps them in `output.embeddings`.
    const vectors = Array.isArray(p.data)
      ? p.data.map((e) => e?.embedding)
      : (Array.isArray(p.output?.embeddings) ? p.output.embeddings.map((e) => e?.embedding) : []);
    return embeddingList(meta?.model || model || p.model, vectors,
      p.usage?.prompt_tokens ?? p.usage?.input_tokens);
  }
  if (k === KIND_RERANK) {
    const results = (Array.isArray(p.output?.results) ? p.output.results : (Array.isArray(p.results) ? p.results : []))
      .map((r) => ({
        index: num(r?.index),
        relevance_score: score(r?.relevance_score),
        ...(r?.document !== undefined ? { document: r.document } : {}),
      }));
    const tokens = num(p.usage?.total_tokens);
    return {
      results,
      usage: { prompt_tokens: tokens, completion_tokens: 0, total_tokens: tokens },
    };
  }
  // Compatible-mode chat is OpenAI wire on the request side; normalise the
  // reply like every other adapter so `usage.total_tokens` is always present.
  const choice = Array.isArray(p.choices) && p.choices.length ? p.choices[0] : {};
  return chatCompletion({
    id: p.id || p.request_id,
    model: meta?.model || model || p.model || '',
    content: choice.message?.content ?? choice.delta?.content ?? '',
    created: num(p.created) || undefined,
    usage: aliUsage(p.usage),
    finishReason: choice.finish_reason || undefined,
  });
}

export function aliErrorParts(payload) {
  const p = isObj(payload) ? payload : {};
  const code = p.code ?? p.error?.code ?? null;
  const message = p.message ?? p.error?.message ?? (typeof payload === 'string' ? payload : '');
  return { code, text: String(message || 'Ali upstream error'), requestId: p.request_id || '' };
}

export function mapError(status, payload) {
  const { code, text } = aliErrorParts(payload);
  return mappedError({
    status,
    message: code ? `${code}: ${text}` : text,
    code: code ? String(code) : null,
    provider: 'ali',
  });
}

export function softError(payload, ctx = {}) {
  if (!isObj(payload)) return null;
  const failed = typeof payload.code === 'string' && payload.code.length > 0;
  const success = Array.isArray(payload.choices) || Array.isArray(payload.data)
    || Array.isArray(payload.output?.embeddings) || Array.isArray(payload.output?.results);
  return failed && !success ? mapError(ctx.status || 502, payload) : null;
}

export function transformStream(upstreamResponse, opts = {}) {
  const makeReader = (state) => (raw) => {
    if (raw === '[DONE]') return [];
    let ev;
    try { ev = JSON.parse(raw); } catch { return []; }
    if (!isObj(ev)) return [];
    if (typeof ev.code === 'string' && ev.code) {
      const { code, text } = aliErrorParts(ev);
      return [{ error: `${code}: ${text}` }];
    }
    const out = [];
    if (isObj(ev.usage)) state.usage = aliUsage(ev.usage);
    for (const choice of Array.isArray(ev.choices) ? ev.choices : []) {
      if (choice.delta?.content) out.push({ delta: { content: choice.delta.content } });
      if (choice.finish_reason) out.push({ finish_reason: choice.finish_reason });
    }
    return out;
  };
  return relayStreamAsOpenAi(upstreamResponse, {
    ...opts, mode: 'sse', makeReader,
    finalize: opts.finalize,
    fallbackUsage: opts.fallbackUsage,
    onUsage: opts.onUsage,
  });
}

export const ALI_ADAPTER = Object.freeze({
  id: 'ali',
  channelType: ALI_CHANNEL_TYPE,
  protocol: WIRE_OPENAI,
  kinds: ALI_KINDS,
  streamPassthrough: false,
  endpoint: aliEndpoint,
  authHeaders: aliAuthHeaders,
  buildChatRequest: aliChatRequest,
  prepareRequest,
  parseResponse,
  transformStream,
  mapError,
  softError,
});
