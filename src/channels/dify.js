// channels/dify.js — Dify native channel (channel type 37), GAP-007.
//
// Upstream: relay/channel/dify/{adaptor,dto,relay-dify}.go at 185e1e5.
// Dify does NOT speak OpenAI's /v1/chat/completions wire format:
//
//   chat   POST {base}/v1/chat-messages   (or /v1/workflows/run,
//                                          /v1/completion-messages)
//          body  { inputs, query, response_mode, user, files,
//                  auto_generate_name }
//          reply { conversation_id, answer, metadata.usage }
//          SSE   event + answer; `message_end` carries the final usage
//
// This module keeps the OpenAI-shaped adapter boundary used by the relay:
// OpenAI request in, OpenAI chat.completion / chat.completion.chunk out.
// No network call is made here; every upstream interaction is a plain
// { url, method, headers, body } handed back to the caller.

import {
  KIND_CHAT, WIRE_OPENAI, isObj, trimBase, textOfContent, num,
  requestError, configError, mappedError, chatUsage, chatCompletion,
  relayStreamAsOpenAi,
} from './common.js';

export const DIFY_CHANNEL_TYPE = 37;
export const DIFY_KINDS = Object.freeze([KIND_CHAT]);
export const DIFY_DEFAULT_BASE_URL = 'https://api.dify.ai';

const PATHS = Object.freeze({
  chatflow: '/v1/chat-messages',
  agent: '/v1/chat-messages',
  workflow: '/v1/workflows/run',
  completion: '/v1/completion-messages',
});

// Upstream Adaptor.BotType defaults to BotTypeChatFlow and only changes on an
// explicit configuration; model names alone never switch the endpoint.
function botType(options) {
  const raw = String(options?.bot_type ?? options?.botType ?? 'chatflow').trim().toLowerCase();
  if (raw === '2' || raw === 'agent') return 'agent';
  if (raw === '3' || raw === 'workflow') return 'workflow';
  if (raw === '4' || raw === 'completion') return 'completion';
  return 'chatflow';
}

export function difyRoot(baseUrl) {
  const root = trimBase(baseUrl) || DIFY_DEFAULT_BASE_URL;
  if (!/^https?:\/\//i.test(root)) {
    throw configError('Dify channel base_url must be an http(s) URL');
  }
  return root;
}

export function difyEndpoint(baseUrl, { kind = KIND_CHAT, options } = {}) {
  if (String(kind || KIND_CHAT) !== KIND_CHAT) {
    throw requestError(`Dify channel does not support request kind "${kind}"`);
  }
  return `${difyRoot(baseUrl)}${PATHS[botType(options)]}`;
}

export function difyAuthHeaders({ apiKey, stream } = {}) {
  const key = String(apiKey || '').trim();
  if (!key) throw configError('Dify channel requires an API key');
  const headers = {
    'content-type': 'application/json',
    authorization: `Bearer ${key}`,
  };
  if (stream) headers.accept = 'text/event-stream';
  return headers;
}

// OpenAI messages → Dify's single `query` string. Upstream prefixes each
// non-user turn (`SYSTEM: \n`, `ASSISTANT: \n`, `USER: \n`) so a chat that
// used several roles stays intelligible to the Dify app.
export function difyChatRequest(body, { model: _model, stream, options } = {}) {
  const b = isObj(body) ? body : {};
  const parts = [];
  const files = [];
  for (const m of Array.isArray(b.messages) ? b.messages : []) {
    if (!isObj(m)) continue;
    const role = String(m.role || 'user');
    const text = textOfContent(m.content);
    if (role === 'system' || role === 'developer') {
      if (text) parts.push(`SYSTEM: \n${text}\n`);
      continue;
    }
    if (role === 'assistant') {
      if (text) parts.push(`ASSISTANT: \n${text}\n`);
      continue;
    }
    if (role !== 'user') continue;
    if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (!isObj(part) || part.type !== 'image_url') continue;
        const image = isObj(part.image_url) ? part.image_url.url : part.image_url;
        if (typeof image !== 'string' || !image) continue;
        if (/^https?:\/\//i.test(image)) {
          files.push({ type: 'image', transfer_mode: 'remote_url', url: image });
        } else if (image.startsWith('data:')) {
          // Upstream uploads data URLs through /v1/files/upload before the
          // chat call. A stateless adapter cannot make that second request,
          // so refuse instead of silently dropping an image the user sent.
          throw requestError('Dify image_url data URLs are not supported; upload the file first and pass its URL');
        }
      }
    }
    if (text) parts.push(`USER: \n${text}\n`);
  }

  const out = {
    inputs: isObj(b.inputs) ? { ...b.inputs } : {},
    query: parts.join(''),
    response_mode: stream ? 'streaming' : 'blocking',
    user: String(b.user ?? options?.user ?? 'newapi-user'),
    auto_generate_name: false,
    files,
  };
  return out;
}

export async function prepareRequest({
  baseUrl, apiKey, model, body, stream, kind = KIND_CHAT, options,
} = {}) {
  const k = String(kind || KIND_CHAT);
  return {
    url: difyEndpoint(baseUrl, { kind: k, options }),
    method: 'POST',
    headers: difyAuthHeaders({ apiKey, stream: k === KIND_CHAT && !!stream }),
    body: JSON.stringify(difyChatRequest(body, { model, stream: !!stream, options })),
    meta: { provider: 'dify', kind: k, wire: 'dify', stream: k === KIND_CHAT && !!stream },
  };
}

export function difyUsage(usage) {
  const u = isObj(usage) ? usage : {};
  return chatUsage(
    u.prompt_tokens ?? u.input_tokens,
    u.completion_tokens ?? u.output_tokens,
  );
}

// Dify reply → OpenAI chat.completion. `conversation_id` is the only stable
// identifier Dify returns, so the upstream value becomes the OpenAI id.
export function parseResponse(payload, { model, meta } = {}) {
  const p = isObj(payload) ? payload : {};
  return chatCompletion({
    id: p.conversation_id || undefined,
    model: model || p.model || '',
    content: typeof p.answer === 'string' ? p.answer : '',
    created: num(p.create_at) || undefined,
    usage: difyUsage(p.metadata?.usage),
    finishReason: 'stop',
  });
}

// Dify error envelopes use `{ code, message, status }`; some deployments put
// the text under `error` or `error_msg`. Preserve the provider code and its
// wording so retry/keyword rules see the native semantics.
export function mapError(status, payload, _ctx = {}) {
  const p = isObj(payload) ? payload : {};
  const message = p.message || p.error_msg || p.error || (typeof payload === 'string' ? payload : '');
  const code = p.code || p.error_code || null;
  const text = String(message || `Dify upstream HTTP ${status}`);
  return mappedError({
    status,
    message: code ? `${code}: ${text}` : text,
    code: code ? String(code) : null,
    provider: 'dify',
  });
}

export function softError(payload, ctx = {}) {
  if (!isObj(payload)) return null;
  const failed = payload.status === 'error'
    || (!!payload.code && !('answer' in payload) && !('event' in payload));
  return failed ? mapError(502, payload, ctx) : null;
}

function makeReader(state) {
  return (raw) => {
    if (raw === '[DONE]') return [];
    let ev;
    try { ev = JSON.parse(raw); } catch { return []; }
    if (!isObj(ev)) return [];
    if (ev.event === 'message_end') {
      state.usage = difyUsage(ev.metadata?.usage);
      return [{ finish_reason: 'stop' }];
    }
    if (ev.event === 'error') {
      return [{ error: String(ev.message || ev.code || 'dify stream error') }];
    }
    // Debug workflow_/node_ events are deliberately ignored (upstream gates
    // them behind DifyDebug, which is off by default).
    if (ev.event !== 'message' && ev.event !== 'agent_message') return [];
    let answer = typeof ev.answer === 'string' ? ev.answer : '';
    // Match upstream's <think> normalisation for agent reasoning markers.
    if (answer.includes('<summary> Thinking... </summary>')) answer = '<think>';
    else if (answer === '</details>') answer = '</think>';
    return answer ? [{ delta: { content: answer } }] : [];
  };
}

export function transformStream(upstreamResponse, opts = {}) {
  return relayStreamAsOpenAi(upstreamResponse, { ...opts, mode: 'sse', makeReader });
}

export const DIFY_ADAPTER = Object.freeze({
  id: 'dify',
  channelType: DIFY_CHANNEL_TYPE,
  protocol: WIRE_OPENAI,
  kinds: DIFY_KINDS,
  streamPassthrough: false,
  endpoint: difyEndpoint,
  authHeaders: difyAuthHeaders,
  buildChatRequest: difyChatRequest,
  prepareRequest,
  parseResponse,
  transformStream,
  mapError,
  softError,
});
