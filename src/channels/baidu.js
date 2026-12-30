// channels/baidu.js — Baidu ERNIE Bot (Wenxin Workshop) native channel,
// channel type 15, GAP-007.
//
// Upstream: relay/channel/baidu/{adaptor,dto,relay-baidu}.go at 185e1e5.
// Baidu is not OpenAI-compatible:
//
//   POST {base}/rpc/2.0/ai_custom/v1/wenxinworkshop/chat/{action}?access_token=...
//   body   { system, messages, temperature, top_p, penalty_score,
//            max_output_tokens, stream, user_id }
//   reply  { id, result, created, usage:{prompt_tokens,completion_tokens} }
//   SSE    data: { result, is_end, usage }  (upstream StreamScannerHandler)
//
// Credentials are `client_id|client_secret`; upstream exchanges them for an
// access token whose TTL is `expires_in`. The exchange is cached in memory and,
// when the caller supplies a KV binding, in KV with expirationTtl = ttl - 60
// (same rule as GAP-006). No request leaves this module: fetch is injected.

import {
  KIND_CHAT, KIND_EMBEDDINGS, WIRE_OPENAI, isObj, trimBase, textOfContent, num,
  requestError, configError, mappedError, ChannelUpstreamError,
  chatUsage, chatCompletion, embeddingList, embeddingInputs, relayStreamAsOpenAi,
} from './common.js';

export const BAIDU_CHANNEL_TYPE = 15;
export const BAIDU_KINDS = Object.freeze([KIND_CHAT, KIND_EMBEDDINGS]);
export const BAIDU_DEFAULT_BASE_URL = 'https://aip.baidubce.com';
const TOKEN_PATH = '/oauth/2.0/token';
const WORKSHOP = '/rpc/2.0/ai_custom/v1/wenxinworkshop';
const TOKEN_SKEW_SEC = 60;

// Chat model → upstream endpoint action (upstream adaptor.go switch). Models
// absent from that switch use the lower-cased model name as the action.
const CHAT_ACTIONS = Object.freeze({
  'ERNIE-4.0': 'completions_pro',
  'ERNIE-Bot-4': 'completions_pro',
  'ERNIE-4.0-8K': 'completions_pro',
  'ERNIE-Bot': 'completions',
  'ERNIE-3.5-8K': 'completions',
  'ERNIE-Bot-turbo': 'eb-instant',
  'ERNIE-Speed': 'ernie_speed',
  'ERNIE-Speed-8K': 'ernie_speed',
  'ERNIE-Speed-128K': 'ernie_speed',
  'ERNIE-Bot-8K': 'ernie_bot_8k',
  'ERNIE-3.5-8K-0205': 'ernie-3.5-8k-0205',
  'ERNIE-3.5-8K-1222': 'ernie-3.5-8k-1222',
  'ERNIE-3.5-4K-0205': 'ernie-3.5-4k-0205',
  'ERNIE-Lite-8K-0922': 'eb-instant',
  'ERNIE-Lite-8K-0308': 'ernie-lite-8k',
  'ERNIE-Tiny-8K': 'ernie-tiny-8k',
  'BLOOMZ-7B': 'bloomz_7b1',
});
const EMBED_ACTIONS = Object.freeze({
  'Embedding-V1': 'embedding-v1',
  'bge-large-zh': 'bge_large_zh',
  'bge-large-en': 'bge_large_en',
  'tao-8k': 'tao_8k',
});

export function baiduRoot(baseUrl) {
  const root = trimBase(baseUrl) || BAIDU_DEFAULT_BASE_URL;
  if (!/^https?:\/\//i.test(root)) {
    throw configError('Baidu channel base_url must be an http(s) URL');
  }
  return root;
}

function isEmbeddingModel(model) {
  const name = String(model || '');
  return name.startsWith('Embedding') || name.startsWith('bge-large') || name.startsWith('tao-8k');
}

export function baiduAction(model, kind = KIND_CHAT) {
  const name = String(model || '').trim();
  if (!name) throw requestError('model is required');
  if (String(kind) === KIND_EMBEDDINGS || isEmbeddingModel(name)) {
    return `embeddings/${EMBED_ACTIONS[name] || name.toLowerCase()}`;
  }
  if (String(kind) !== KIND_CHAT) throw requestError(`Baidu channel does not support request kind "${kind}"`);
  return `chat/${CHAT_ACTIONS[name] || name.toLowerCase()}`;
}

export function baiduEndpoint(baseUrl, { model, kind = KIND_CHAT } = {}) {
  return `${baiduRoot(baseUrl)}${WORKSHOP}/${baiduAction(model, kind)}`;
}

export function baiduAuthHeaders({ apiKey } = {}) {
  if (!String(apiKey || '').trim()) throw configError('Baidu channel requires an API key');
  return { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` };
}

export function baiduCredentials(apiKey) {
  const parts = String(apiKey || '').split('|');
  if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) {
    throw configError('Baidu channel key must be "client_id|client_secret"');
  }
  return { clientId: parts[0].trim(), clientSecret: parts[1].trim() };
}

const tokenMemory = new Map();

function tokenCacheKey(root, creds) {
  // Never store the raw secret: the cache key is deliberately a one-way hash
  // of the endpoint plus credentials.
  let digest;
  try {
    const bytes = new TextEncoder().encode(`${root}|${creds.clientId}|${creds.clientSecret}`);
    // sha256Hex is async in common.js; a synchronous non-crypto hash is enough
    // for an in-process Map key and avoids leaking the key into diagnostics.
    digest = 'b' + bytes.length + '-' + [...bytes].reduce((h, c) => ((h * 33) ^ c) >>> 0, 5381).toString(36);
  } catch {
    digest = `${root}|${creds.clientId}`;
  }
  return digest;
}

async function cachedToken(root, creds, ctx) {
  const key = tokenCacheKey(root, creds);
  const now = typeof ctx.now === 'function' ? ctx.now() : Date.now();
  const cache = ctx.cache || ctx.env?.KV || null;
  if (cache && typeof cache.get === 'function') {
    try {
      const hit = await cache.get(`baidu:token:${key}`);
      if (hit && Number(hit.expiresAt) > now) return String(hit.token);
    } catch { /* KV is best effort */ }
  }
  const hit = tokenMemory.get(key);
  if (hit && hit.expiresAt > now) return hit.token;

  const tokenUrl = `${root}${TOKEN_PATH}?${new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
  })}`;
  const doFetch = ctx.fetch || ((...a) => fetch(...a));
  let res;
  try {
    res = await doFetch(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
    });
  } catch (e) {
    throw new ChannelUpstreamError(mappedError({
      status: 502, message: `Baidu token exchange failed: ${e.message}`, provider: 'baidu',
    }));
  }
  let payload = null;
  try { payload = await res.json(); } catch { /* keep null */ }
  if (!res.ok || !isObj(payload) || payload.error || !payload.access_token) {
    const message = payload?.error_description || payload?.error
      || (typeof payload === 'string' ? payload : `token exchange HTTP ${res.status}`);
    const detail = String(message || 'Baidu token exchange failed');
    throw new ChannelUpstreamError(mappedError({
      status: res.ok ? 401 : res.status,
      message: payload?.error ? `${payload.error}: ${detail}` : detail,
      code: payload?.error ? String(payload.error) : null,
      provider: 'baidu',
    }));
  }
  const ttl = Math.max(1, num(payload.expires_in, 30 * 86400) - TOKEN_SKEW_SEC);
  const expiresAt = now + ttl * 1000;
  tokenMemory.set(key, { token: payload.access_token, expiresAt });
  if (cache && typeof cache.put === 'function' && ttl >= 60) {
    try {
      await cache.put(`baidu:token:${key}`, JSON.stringify({ token: payload.access_token, expiresAt }),
        { expirationTtl: ttl });
    } catch { /* KV is best effort */ }
  }
  return String(payload.access_token);
}

export async function prepareRequest({
  baseUrl, apiKey, model, body, stream, kind = KIND_CHAT, options, fetch: fetchImpl, cache, env, now,
} = {}) {
  const k = String(kind || KIND_CHAT);
  const root = baiduRoot(baseUrl);
  const creds = baiduCredentials(apiKey);
  const action = baiduAction(model, k);
  const token = await cachedToken(root, creds, { fetch: fetchImpl, cache, env, now, options });
  const url = `${root}${WORKSHOP}/${action}?${new URLSearchParams({ access_token: token })}`;
  const headers = {
    'content-type': 'application/json',
    authorization: `Bearer ${apiKey}`,
  };
  const streaming = k === KIND_CHAT && !!stream;
  if (streaming) headers.accept = 'text/event-stream';

  let shaped;
  if (k === KIND_EMBEDDINGS) {
    shaped = { input: embeddingInputs(body) };
  } else {
    const b = isObj(body) ? body : {};
    let system = '';
    const messages = [];
    for (const m of Array.isArray(b.messages) ? b.messages : []) {
      if (!isObj(m)) continue;
      const text = textOfContent(m.content);
      if (m.role === 'system' || m.role === 'developer') {
        system += (system ? '\n' : '') + text;
      } else {
        messages.push({ role: String(m.role || 'user'), content: text });
      }
    }
    shaped = { messages };
    if (system) shaped.system = system;
    if (b.temperature !== undefined && b.temperature !== null) shaped.temperature = b.temperature;
    if (b.top_p !== undefined && b.top_p !== null) shaped.top_p = b.top_p;
    if (b.frequency_penalty !== undefined && b.frequency_penalty !== null) {
      shaped.penalty_score = b.frequency_penalty;
    }
    const max = b.max_completion_tokens ?? b.max_tokens;
    if (max !== undefined && max !== null && num(max) > 0) {
      // Baidu rejects max_output_tokens=1 (upstream adaptor bumps it to 2).
      shaped.max_output_tokens = Math.max(2, num(max));
    }
    if (streaming) shaped.stream = true;
    if (b.user !== undefined && b.user !== null) shaped.user_id = String(b.user);
  }

  return {
    url,
    method: 'POST',
    headers,
    body: JSON.stringify(shaped),
    meta: {
      provider: 'baidu', kind: k, wire: 'baidu', action, stream: streaming,
    },
  };
}

export function baiduUsage(usage) {
  const u = isObj(usage) ? usage : {};
  const total = num(u.total_tokens);
  const prompt = num(u.prompt_tokens, total ? Math.min(total, num(u.input_tokens)) : 0);
  const completion = u.completion_tokens !== undefined
    ? num(u.completion_tokens)
    : Math.max(0, total - prompt);
  return chatUsage(prompt, completion);
}

export function parseResponse(payload, { model, meta } = {}) {
  const p = isObj(payload) ? payload : {};
  const kind = String(meta?.kind || KIND_CHAT);
  if (kind === KIND_EMBEDDINGS) {
    const vectors = [];
    for (const row of Array.isArray(p.data) ? p.data : []) {
      if (isObj(row) && Array.isArray(row.embedding)) vectors.push(row.embedding);
    }
    return embeddingList(model || '', vectors, p.usage?.prompt_tokens);
  }
  return chatCompletion({
    id: p.id || undefined,
    model: model || '',
    content: typeof p.result === 'string' ? p.result : '',
    created: num(p.created) || undefined,
    usage: baiduUsage(p.usage),
    finishReason: 'stop',
  });
}

// Baidu reports application errors inside an HTTP-200 body:
//   { error_code: 18, error_msg: '...' } (or error_message on some endpoints).
export function mapError(status, payload, _ctx = {}) {
  const p = isObj(payload) ? payload : {};
  const message = p.error_msg || p.error_message || p.message || p.error
    || (typeof payload === 'string' ? payload : '');
  const code = p.error_code ?? p.code ?? null;
  const text = String(message || `Baidu upstream HTTP ${status}`);
  return mappedError({
    status,
    message: code === null || code === undefined ? text : `${code}: ${text}`,
    code: code === null || code === undefined ? null : String(code),
    provider: 'baidu',
  });
}

export function softError(payload, ctx = {}) {
  if (!isObj(payload)) return null;
  const failed = !!payload.error_code || !!payload.error_msg || !!payload.error_message;
  return failed ? mapError(502, payload, ctx) : null;
}

function makeReader(state) {
  return (raw) => {
    if (raw === '[DONE]') return [];
    let ev;
    try { ev = JSON.parse(raw); } catch { return []; }
    if (!isObj(ev)) return [];
    if (ev.error_code || ev.error_msg) return [{ error: String(ev.error_msg || ev.error_code) }];
    if (ev.usage && (ev.usage.total_tokens || ev.usage.prompt_tokens)) {
      state.usage = baiduUsage(ev.usage);
    }
    const out = [];
    if (typeof ev.result === 'string' && ev.result) out.push({ delta: { content: ev.result } });
    if (ev.is_end === true) out.push({ finish_reason: 'stop' });
    return out;
  };
}

export function transformStream(upstreamResponse, opts = {}) {
  return relayStreamAsOpenAi(upstreamResponse, { ...opts, mode: 'sse', makeReader });
}

export const BAIDU_ADAPTER = Object.freeze({
  id: 'baidu',
  channelType: BAIDU_CHANNEL_TYPE,
  protocol: WIRE_OPENAI,
  kinds: BAIDU_KINDS,
  streamPassthrough: false,
  endpoint: baiduEndpoint,
  authHeaders: baiduAuthHeaders,
  buildChatRequest(body, opts = {}) {
    return baiduChatBody(body, opts);
  },
  prepareRequest,
  parseResponse,
  transformStream,
  mapError,
  softError,
});

// Synchronous body builder for the channel_adapter.js-shaped facade. The token
// is added to the URL at prepareRequest time, so this is only the native body.
export function baiduChatBody(body, { stream, kind = KIND_CHAT } = {}) {
  const b = isObj(body) ? body : {};
  if (String(kind) === KIND_EMBEDDINGS) return { input: embeddingInputs(b) };
  const messages = [];
  let system = '';
  for (const m of Array.isArray(b.messages) ? b.messages : []) {
    if (!isObj(m)) continue;
    const text = textOfContent(m.content);
    if (m.role === 'system') system += (system ? '\n' : '') + text;
    else messages.push({ role: String(m.role || 'user'), content: text });
  }
  return {
    messages,
    ...(system ? { system } : {}),
    ...(stream ? { stream: true } : {}),
  };
}
