// channels/coze.js — Coze (扣子) native channel (type 49), GAP-007.
//
// Upstream: relay/channel/coze/{adaptor,dto,relay-coze}.go at 185e1e5. Coze does
// not speak /v1/chat/completions:
//
//   POST {base}/v3/chat             { bot_id, user_id, additional_messages,
//                                     stream }  → { code, msg,
//                                                   data:{id, conversation_id,
//                                                         status, usage} }
//   GET  {base}/v3/chat/retrieve?conversation_id=…&chat_id=…   (poll status)
//   GET  {base}/v3/chat/message/list?conversation_id=…&chat_id=…
//          → { code, data:[{ type:'answer', content, created_at }] }
//   SSE  event: conversation.message.delta / conversation.chat.completed /
//              error   (event + data pairs, not OpenAI chunks)
//
// Non-stream completion is a three-step interaction; `completeChat()` performs
// it with an injected fetch and bounded polling. Streaming only needs the
// create request, whose SSE is rewritten to OpenAI chunks. No request is made
// by importing this module.

import {
  KIND_CHAT, WIRE_OPENAI, isObj, trimBase, num, nowSec,
  requestError, configError, mappedError, ChannelUpstreamError,
  chatUsage, chatCompletion, relayStreamAsOpenAi,
} from './common.js';

export const COZE_CHANNEL_TYPE = 49;
export const COZE_KINDS = Object.freeze([KIND_CHAT]);
export const COZE_DEFAULT_BASE_URL = 'https://api.coze.cn';

export function cozeRoot(baseUrl) {
  const root = trimBase(baseUrl) || COZE_DEFAULT_BASE_URL;
  if (!/^https?:\/\//i.test(root)) throw configError('Coze channel base_url must be an http(s) URL');
  return root;
}

export function cozeEndpoint(baseUrl, { path = '/v3/chat', conversationId, chatId } = {}) {
  const url = `${cozeRoot(baseUrl)}${path}`;
  if (!conversationId || !chatId) return url;
  return `${url}?${new URLSearchParams({ conversation_id: String(conversationId), chat_id: String(chatId) })}`;
}

export function cozeBotId(model, options) {
  const bot = options?.bot_id ?? options?.botId ?? options?.bot ?? model;
  const value = String(bot || '').trim();
  if (!value) throw configError('Coze channel requires a bot id (channel setting bot_id or the model name)');
  return value;
}

export function cozeAuthHeaders({ apiKey, stream } = {}) {
  const key = String(apiKey || '').trim();
  if (!key) throw configError('Coze channel requires an API key');
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${key}` };
  if (stream) headers.accept = 'text/event-stream';
  return headers;
}

// Upstream convertCozeChatRequest() keeps only user messages and encodes each
// as a CozeEnterMessage with content_type=text.
export function cozeChatRequest(body, { model, stream = false, options } = {}) {
  const b = isObj(body) ? body : {};
  const messages = [];
  for (const m of Array.isArray(b.messages) ? b.messages : []) {
    if (!isObj(m) || m.role !== 'user') continue;
    messages.push({ role: 'user', content: typeof m.content === 'string' ? m.content : String(m.content ?? ''), content_type: 'text' });
  }
  const out = {
    bot_id: cozeBotId(model, options),
    user_id: String(b.user ?? options?.user ?? 'newapi-user'),
    additional_messages: messages,
    stream: !!stream,
  };
  if (options?.auto_save_history !== undefined) out.auto_save_history = !!options.auto_save_history;
  if (options?.custom_variables !== undefined) out.custom_variables = options.custom_variables;
  return out;
}

export async function prepareRequest({
  baseUrl, apiKey, model, body, stream = false, kind = KIND_CHAT, options,
} = {}) {
  if (String(kind || KIND_CHAT) !== KIND_CHAT) {
    throw requestError(`Coze channel does not support request kind "${kind}"`);
  }
  return {
    url: cozeEndpoint(baseUrl),
    method: 'POST',
    headers: cozeAuthHeaders({ apiKey, stream: !!stream }),
    body: JSON.stringify(cozeChatRequest(body, { model, stream, options })),
    meta: {
      provider: 'coze', kind: KIND_CHAT, wire: 'coze', stream: !!stream,
      botId: cozeBotId(model, options),
    },
  };
}

function cozeError(status, payload) {
  const p = isObj(payload) ? payload : {};
  const code = p.code ?? p.last_error?.code ?? null;
  const text = String(p.msg || p.message || p.last_error?.msg
    || (typeof payload === 'string' ? payload : '') || `Coze upstream HTTP ${status}`);
  return mappedError({
    status,
    message: code ? `${code}: ${text}` : text,
    code: code ? String(code) : null,
    provider: 'coze',
  });
}

export function mapError(status, payload) {
  return cozeError(status, payload);
}

export function softError(payload, ctx = {}) {
  if (!isObj(payload) || !payload.code) return null;
  return cozeError(ctx.status || 502, payload);
}

export function cozeUsage(usage) {
  const u = isObj(usage) ? usage : {};
  return chatUsage(u.input_count ?? u.prompt_tokens, u.output_count ?? u.completion_tokens);
}

// Coze message-list → OpenAI chat.completion (relay-coze.go cozeChatHandler).
export function parseResponse(payload, { model, meta } = {}) {
  const p = isObj(payload) ? payload : {};
  let answer = '';
  let created;
  for (const item of Array.isArray(p.data) ? p.data : []) {
    if (item?.type !== 'answer') continue;
    answer = typeof item.content === 'string' ? item.content : String(item.content ?? '');
    created = num(item.created_at) || undefined;
    break;
  }
  return chatCompletion({
    id: meta?.chatId || undefined,
    model: meta?.model || model || '',
    content: answer,
    created,
    usage: meta?.usage || (p.usage ? cozeUsage(p.usage) : undefined),
    finishReason: 'stop',
  });
}

async function jsonOf(res) {
  const text = await res.text();
  try { return text ? JSON.parse(text) : null; } catch { return text; }
}

async function callUpstream(fetchImpl, url, init) {
  const res = await fetchImpl(url, init);
  const payload = await jsonOf(res);
  if (!res.ok) throw new ChannelUpstreamError(cozeError(res.status, payload));
  const failure = softError(payload, { status: res.ok ? 502 : res.status });
  if (failure) throw new ChannelUpstreamError(failure);
  return payload;
}

// The stateless equivalent of upstream DoRequest + checkIfChatComplete +
// getChatDetail. `sleep` / `maxPolls` are injectable so tests never wait.
export async function completeChat({
  baseUrl, apiKey, model, body, stream = false, kind = KIND_CHAT, options,
  fetch: fetchImpl, sleep, maxPolls = 15,
} = {}) {
  const doFetch = fetchImpl || ((...a) => fetch(...a));
  const prepared = await prepareRequest({ baseUrl, apiKey, model, body, stream: false, kind, options });
  const created = await callUpstream(doFetch, prepared.url, {
    method: prepared.method, headers: prepared.headers, body: prepared.body,
  });
  const data = isObj(created?.data) ? created.data : {};
  const chatId = data.id;
  const conversationId = data.conversation_id;
  if (!chatId || !conversationId) {
    throw new ChannelUpstreamError(cozeError(502, { code: 'missing_ids', msg: 'Coze did not return chat/conversation ids' }));
  }
  let usage = cozeUsage(data.usage);
  const retrieveUrl = cozeEndpoint(baseUrl, { path: '/v3/chat/retrieve', conversationId, chatId });
  const retrieveInit = { method: 'GET', headers: cozeAuthHeaders({ apiKey }) };
  let status = String(data.status || '');
  const wait = typeof sleep === 'function' ? sleep : (ms) => new Promise((r) => setTimeout(r, ms));
  for (let attempt = 0; attempt < Math.max(1, num(maxPolls, 15)); attempt++) {
    if (status === 'completed') break;
    if (['failed', 'canceled', 'requires_action'].includes(status)) {
      throw new ChannelUpstreamError(cozeError(502, { code: status, msg: `Coze chat status: ${status}` }));
    }
    if (attempt) await wait(1);
    const polled = await callUpstream(doFetch, retrieveUrl, retrieveInit);
    const pollData = isObj(polled?.data) ? polled.data : {};
    status = String(pollData.status || '');
    if (isObj(pollData.usage)) usage = cozeUsage(pollData.usage);
  }
  if (status !== 'completed') {
    throw new ChannelUpstreamError(cozeError(504, { code: status || 'timeout', msg: 'Coze chat did not complete' }));
  }
  const listUrl = cozeEndpoint(baseUrl, { path: '/v3/chat/message/list', conversationId, chatId });
  const list = await callUpstream(doFetch, listUrl, retrieveInit);
  const meta = { ...prepared.meta, chatId, conversationId, usage, model: model || undefined };
  return { reply: parseResponse(list, { model, meta }), usage, meta, ids: { chatId, conversationId } };
}

// Coze's SSE is a sequence of `event:` / `data:` pairs separated by a blank
// line. The shared lineSplitter only understands `data:`, so pair them here
// and emit one JSON payload per event for relayStreamAsOpenAi().
export function cozeEventSplitter() {
  const decoder = new TextDecoder();
  let buffer = '';
  let event = '';
  let data = '';
  const emit = () => {
    const out = event && data ? [JSON.stringify({ event, data })] : [];
    event = '';
    data = '';
    return out;
  };
  const consume = (lines, final) => {
    const out = [];
    for (const line of lines) {
      const l = line.replace(/\r$/, '');
      if (!l.trim()) out.push(...emit());
      else if (l.startsWith('event:')) event = l.slice(6).trim();
      else if (l.startsWith('data:')) data = l.slice(5).trim();
    }
    if (final) out.push(...emit());
    return out;
  };
  const drain = (final) => {
    const idxs = [];
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) idxs.push(buffer.slice(0, idx)), buffer = buffer.slice(idx + 1);
    const out = consume(idxs, false);
    if (final && buffer) { out.push(...consume([buffer], true)); buffer = ''; }
    return out;
  };
  return {
    push(bytes) { buffer += decoder.decode(bytes, { stream: true }); return drain(false); },
    flush() { buffer += decoder.decode(); return drain(true); },
  };
}

function makeReader(state) {
  return (raw) => {
    let frame;
    try { frame = JSON.parse(raw); } catch { return []; }
    if (!isObj(frame)) return [];
    if (frame.event === 'error') {
      let err = {};
      try { err = JSON.parse(frame.data); } catch { /* plain text */ }
      return [{ error: String(err.message || err.msg || err.code || frame.data || 'Coze stream error') }];
    }
    if (frame.event === 'conversation.chat.completed') {
      let payload = {};
      try { payload = JSON.parse(frame.data); } catch { /* ignore malformed event */ }
      state.usage = cozeUsage(payload.usage);
      return [{ finish_reason: 'stop' }];
    }
    if (frame.event !== 'conversation.message.delta') return [];
    let message = {};
    try { message = JSON.parse(frame.data); } catch { return []; }
    if (message.type && message.type !== 'answer') return [];
    const content = typeof message.content === 'string'
      ? message.content
      : (message.content === undefined || message.content === null ? '' : JSON.stringify(message.content));
    return content ? [{ delta: { content } }] : [];
  };
}

export function transformStream(upstreamResponse, opts = {}) {
  return relayStreamAsOpenAi(upstreamResponse, {
    ...opts, mode: 'sse', splitter: cozeEventSplitter(), makeReader,
  });
}

export const COZE_ADAPTER = Object.freeze({
  id: 'coze',
  channelType: COZE_CHANNEL_TYPE,
  protocol: WIRE_OPENAI,
  kinds: COZE_KINDS,
  streamPassthrough: false,
  endpoint: cozeEndpoint,
  authHeaders: cozeAuthHeaders,
  buildChatRequest: cozeChatRequest,
  prepareRequest,
  completeChat,
  parseResponse,
  transformStream,
  mapError,
  softError,
});
