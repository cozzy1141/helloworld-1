// channels/cloudflare.js — Cloudflare Workers AI native channel (type 39),
// GAP-007.
//
// Upstream: relay/channel/cloudflare/{adaptor,constant,dto,relay_cloudflare}.go
// at 185e1e5. A Cloudflare channel is account-scoped and does not use
// /v1/chat/completions on the public endpoint:
//
//   POST https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/run/{model}
//   body   { messages, max_tokens, temperature, stream }
//   reply  { success, result: { response, usage } }
//   SSE    data: { response } … data: [DONE]
//   error  { success: false, errors: [{ code, message }] }
//
// The adapter boundary stays OpenAI-shaped: OpenAI request in, OpenAI
// chat.completion / chunks out. `account_id` comes from the GAP-025 channel
// settings (`other` bare string, `setting.account_id`, `settings.account_id`)
// and is required — guessing it would leak 403s into every relay.

import {
  KIND_CHAT, WIRE_OPENAI, isObj, trimBase, textOfContent, num,
  requestError, configError, mappedError, chatUsage, chatCompletion,
  relayStreamAsOpenAi,
} from './common.js';

export const CLOUDFLARE_CHANNEL_TYPE = 39;
export const CLOUDFLARE_KINDS = Object.freeze([KIND_CHAT]);
export const CLOUDFLARE_DEFAULT_BASE_URL = 'https://api.cloudflare.com';

export function cloudflareRoot(baseUrl) {
  const root = trimBase(baseUrl) || CLOUDFLARE_DEFAULT_BASE_URL;
  if (!/^https?:\/\//i.test(root)) {
    throw configError('Cloudflare channel base_url must be an http(s) URL');
  }
  return root;
}

export function cloudflareAccountId(options) {
  const id = String(options?.account_id ?? options?.accountId ?? options?.api_version ?? options?.value ?? '').trim();
  if (!id) throw configError('Cloudflare channel requires an account_id in channel settings');
  if (!/^[A-Za-z0-9._-]+$/.test(id)) throw configError('Cloudflare account_id contains unsupported characters');
  return id;
}

export function cloudflareEndpoint(baseUrl, { model, options, kind = KIND_CHAT } = {}) {
  if (String(kind || KIND_CHAT) !== KIND_CHAT) {
    throw requestError(`Cloudflare channel does not support request kind "${kind}"`);
  }
  const name = String(model || '').trim();
  if (!name) throw requestError('model is required');
  const account = cloudflareAccountId(options);
  const root = cloudflareRoot(baseUrl);
  // A pasted base that already ends in /ai/run is accepted as-is so a proxy
  // under /client/v4/.../ai/run keeps its account-scoped path.
  if (/\/ai\/run$/i.test(root)) return `${root}/${encodeURI(name)}`;
  return `${root}/client/v4/accounts/${encodeURIComponent(account)}/ai/run/${encodeURI(name)}`;
}

export function cloudflareAuthHeaders({ apiKey, stream } = {}) {
  const key = String(apiKey || '').trim();
  if (!key) throw configError('Cloudflare channel requires an API token');
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${key}` };
  if (stream) headers.accept = 'text/event-stream';
  return headers;
}

// OpenAI messages → Workers AI `messages` (roles/content only: Workers AI
// rejects OpenAI tool objects on the native run endpoint).
export function cloudflareChatRequest(body, { stream, options } = {}) {
  const b = isObj(body) ? body : {};
  const messages = [];
  for (const m of Array.isArray(b.messages) ? b.messages : []) {
    if (!isObj(m)) continue;
    messages.push({ role: String(m.role || 'user'), content: textOfContent(m.content) });
  }
  const out = { messages };
  const max = b.max_completion_tokens ?? b.max_tokens;
  if (max !== undefined && max !== null && num(max) > 0) out.max_tokens = num(max);
  if (b.temperature !== undefined && b.temperature !== null) out.temperature = b.temperature;
  if (options?.raw === true || b.raw === true) out.raw = true;
  if (stream) out.stream = true;
  return out;
}

export async function prepareRequest({
  baseUrl, apiKey, model, body, stream, kind = KIND_CHAT, options,
} = {}) {
  const k = String(kind || KIND_CHAT);
  const streaming = k === KIND_CHAT && !!stream;
  return {
    url: cloudflareEndpoint(baseUrl, { model, options, kind: k }),
    method: 'POST',
    headers: cloudflareAuthHeaders({ apiKey, stream: streaming }),
    body: JSON.stringify(cloudflareChatRequest(body, { stream: streaming, options })),
    meta: {
      provider: 'cloudflare', kind: k, wire: 'cloudflare', stream: streaming,
    },
  };
}

export function cloudflareUsage(usage) {
  const u = isObj(usage) ? usage : {};
  return chatUsage(
    u.prompt_tokens ?? u.input_tokens,
    u.completion_tokens ?? u.output_tokens,
  );
}

// `result.response` is the Workers AI run reply; a `choices` array is the
// OpenAI-shaped reply from an explicitly configured /ai/v1 base URL, which
// stays parseable for backwards compatibility.
export function parseResponse(payload, { model, meta } = {}) {
  const p = isObj(payload) ? payload : {};
  if (Array.isArray(p.choices)) return p;
  const result = isObj(p.result) ? p.result : {};
  return chatCompletion({
    id: p.id || meta?.id || undefined,
    model: model || '',
    content: typeof result.response === 'string' ? result.response : '',
    created: num(p.created) || undefined,
    usage: cloudflareUsage(result.usage || p.usage),
    finishReason: 'stop',
  });
}

// Cloudflare errors: `{ success:false, errors:[{ code, message }] }`;
// some Worker proxies return `{ messages: ["..."] }` instead.
export function mapError(status, payload, _ctx = {}) {
  const p = isObj(payload) ? payload : {};
  const first = Array.isArray(p.errors) ? p.errors[0] : null;
  const message = isObj(first) ? first.message
    : (Array.isArray(p.messages) ? p.messages[0] : (p.message || (typeof payload === 'string' ? payload : '')));
  const code = isObj(first) ? first.code : (p.code ?? null);
  const text = String(message || `Cloudflare upstream HTTP ${status}`);
  return mappedError({
    status,
    message: code === null || code === undefined ? text : `${code}: ${text}`,
    code: code === null || code === undefined ? null : String(code),
    provider: 'cloudflare',
  });
}

export function softError(payload, ctx = {}) {
  if (!isObj(payload)) return null;
  if (payload.success === false || (Array.isArray(payload.errors) && payload.errors.length)) {
    return mapError(502, payload, ctx);
  }
  return null;
}

function makeReader(state) {
  return (raw) => {
    if (raw === '[DONE]') return [];
    let ev;
    try { ev = JSON.parse(raw); } catch { return []; }
    if (!isObj(ev)) return [];
    if (ev.success === false || (Array.isArray(ev.errors) && ev.errors.length)) {
      return [{ error: mapError(502, ev).message }];
    }
    if (ev.usage) state.usage = cloudflareUsage(ev.usage);
    if (typeof ev.response === 'string' && ev.response) return [{ delta: { content: ev.response } }];
    // OpenAI-shaped chunks from a /ai/v1 base URL.
    const delta = ev.choices?.[0]?.delta;
    if (isObj(delta) && typeof delta.content === 'string' && delta.content) {
      return [{ delta: { content: delta.content } }];
    }
    if (ev.choices?.[0]?.finish_reason) return [{ finish_reason: 'stop' }];
    return [];
  };
}

export function transformStream(upstreamResponse, opts = {}) {
  return relayStreamAsOpenAi(upstreamResponse, { ...opts, mode: 'sse', makeReader });
}

export const CLOUDFLARE_ADAPTER = Object.freeze({
  id: 'cloudflare',
  channelType: CLOUDFLARE_CHANNEL_TYPE,
  protocol: WIRE_OPENAI,
  kinds: CLOUDFLARE_KINDS,
  streamPassthrough: false,
  endpoint: cloudflareEndpoint,
  authHeaders: cloudflareAuthHeaders,
  buildChatRequest: cloudflareChatRequest,
  prepareRequest,
  parseResponse,
  transformStream,
  mapError,
  softError,
});
