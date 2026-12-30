// channels/ollama.js — Ollama native channel (channel type 4).
//
// Upstream: relay/channel/ollama/{adaptor,relay-ollama,stream}.go.
//
//   chat        POST {base}/api/chat     NDJSON stream (one JSON object a line)
//   embeddings  POST {base}/api/embed
//
// Differences from the OpenAI wire format handled here:
//   * sampling parameters live under `options` (num_predict, top_k, stop, ...)
//   * `stream` defaults to TRUE upstream, so it is always sent explicitly
//   * images are raw base64 strings in `message.images` (no URLs)
//   * tool-call arguments are JSON objects, not JSON strings; tool results
//     are matched by `tool_name` instead of `tool_call_id`
//   * usage is prompt_eval_count / eval_count on the final object
//   * errors are `{ "error": "text" }`
//
// The key is optional (a bare Ollama has no auth); when set it is sent as a
// Bearer token, which is what Ollama Cloud and the usual reverse proxies expect.

import {
  CHANNEL_TYPE_OLLAMA, WIRE_OPENAI, KIND_CHAT, KIND_EMBEDDINGS,
  configError, requestError, isObj, trimBase, parseDataUrl,
  chatUsage, chatCompletion, toolCall, embeddingList, embeddingInputs,
  extractErrorMessage, mappedError, hasErrorEnvelope, relayStreamAsOpenAi,
} from './common.js';

export const OLLAMA_KINDS = Object.freeze([KIND_CHAT, KIND_EMBEDDINGS]);

const PATHS = Object.freeze({
  [KIND_CHAT]: '/api/chat',
  [KIND_EMBEDDINGS]: '/api/embed',
});

const ROLES = new Set(['system', 'user', 'assistant', 'tool']);

export function ollamaRoot(baseUrl) {
  // Tolerate a pasted OpenAI-compat (/v1) or API (/api) suffix.
  const root = trimBase(baseUrl).replace(/\/(v1|api)$/i, '');
  if (!root) throw configError('Ollama channel requires a base_url (e.g. http://host:11434)');
  if (!/^https?:\/\//i.test(root)) throw configError('Ollama channel base_url must be an http(s) URL');
  return root;
}

export function ollamaEndpoint(baseUrl, { kind = KIND_CHAT } = {}) {
  const path = PATHS[String(kind || KIND_CHAT)];
  if (!path) throw requestError(`Ollama channel does not support request kind "${kind}"`);
  return `${ollamaRoot(baseUrl)}${path}`;
}

export function ollamaAuthHeaders({ apiKey } = {}) {
  const h = { 'content-type': 'application/json' };
  const key = String(apiKey || '').trim();
  if (key) h.authorization = `Bearer ${key}`;
  return h;
}

function parseArguments(raw) {
  if (isObj(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return isObj(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function convertMessages(messages) {
  const out = [];
  // tool_call_id → function name: Ollama matches a tool result by name.
  const callNames = new Map();
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!isObj(m)) continue;
    let role = String(m.role || 'user');
    if (role === 'developer') role = 'system';
    else if (role === 'function') role = 'tool';
    else if (!ROLES.has(role)) role = 'user';

    const msg = { role, content: '' };
    const images = [];
    if (typeof m.content === 'string') {
      msg.content = m.content;
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (typeof part === 'string') { msg.content += part; continue; }
        if (!isObj(part)) continue;
        if (part.type === 'text' && typeof part.text === 'string') {
          msg.content += part.text;
        } else if (part.type === 'image_url') {
          const raw = isObj(part.image_url) ? part.image_url.url : part.image_url;
          const inline = parseDataUrl(raw);
          // Ollama cannot fetch URLs, and fetching them here would turn the
          // relay into an open proxy; refuse instead of silently dropping.
          if (!inline) {
            throw requestError(
              'Ollama channel accepts images only as base64 data URLs',
              'unsupported_image_url',
            );
          }
          images.push(inline.data);
        }
      }
    }
    if (images.length) msg.images = images;

    if (role === 'assistant' && Array.isArray(m.tool_calls)) {
      const calls = [];
      for (const call of m.tool_calls) {
        if (!isObj(call) || !isObj(call.function)) continue;
        const name = String(call.function.name || '');
        if (call.id) callNames.set(String(call.id), name);
        calls.push({ function: { name, arguments: parseArguments(call.function.arguments) } });
      }
      if (calls.length) msg.tool_calls = calls;
    }

    if (role === 'tool') {
      const name = callNames.get(String(m.tool_call_id || ''))
        || (typeof m.name === 'string' ? m.name : '');
      if (name) msg.tool_name = name;
    }
    out.push(msg);
  }
  return out;
}

// OpenAI chat request → Ollama /api/chat body.
export function ollamaChatRequest(body, { model, stream } = {}) {
  const b = isObj(body) ? body : {};
  const name = String(model ?? b.model ?? '').trim();
  if (!name) throw requestError('model is required');

  const out = {
    model: name,
    messages: convertMessages(b.messages),
    stream: stream !== undefined ? !!stream : b.stream === true,
  };

  const options = isObj(b.options) ? { ...b.options } : {};
  if (b.temperature !== undefined && b.temperature !== null) options.temperature = b.temperature;
  if (b.top_p !== undefined && b.top_p !== null) options.top_p = b.top_p;
  if (b.top_k !== undefined && b.top_k !== null) options.top_k = b.top_k;
  if (b.seed !== undefined && b.seed !== null) options.seed = b.seed;
  if (b.frequency_penalty !== undefined && b.frequency_penalty !== null) {
    options.frequency_penalty = b.frequency_penalty;
  }
  if (b.presence_penalty !== undefined && b.presence_penalty !== null) {
    options.presence_penalty = b.presence_penalty;
  }
  const maxTokens = b.max_completion_tokens ?? b.max_tokens;
  if (maxTokens !== undefined && maxTokens !== null) options.num_predict = maxTokens;
  if (typeof b.stop === 'string' && b.stop) options.stop = [b.stop];
  else if (Array.isArray(b.stop) && b.stop.length) options.stop = b.stop;
  if (Object.keys(options).length) out.options = options;

  const fmt = b.response_format;
  if (isObj(fmt)) {
    if (fmt.type === 'json_object') out.format = 'json';
    else if (fmt.type === 'json_schema' && isObj(fmt.json_schema) && isObj(fmt.json_schema.schema)) {
      out.format = fmt.json_schema.schema;
    }
  } else if (b.format !== undefined) {
    out.format = b.format;
  }

  if (Array.isArray(b.tools)) {
    const tools = b.tools
      .filter((t) => isObj(t) && isObj(t.function) && t.function.name)
      .map((t) => ({
        type: 'function',
        function: {
          name: String(t.function.name),
          ...(t.function.description ? { description: String(t.function.description) } : {}),
          parameters: isObj(t.function.parameters) ? t.function.parameters : { type: 'object', properties: {} },
        },
      }));
    if (tools.length) out.tools = tools;
  }

  // Native extensions pass straight through when the client sent them.
  if (typeof b.think === 'boolean' || typeof b.think === 'string') out.think = b.think;
  if (b.keep_alive !== undefined) out.keep_alive = b.keep_alive;
  return out;
}

export function ollamaEmbedRequest(body, { model } = {}) {
  const b = isObj(body) ? body : {};
  const name = String(model ?? b.model ?? '').trim();
  if (!name) throw requestError('model is required');
  const inputs = embeddingInputs(b);
  const out = { model: name, input: inputs.length === 1 ? inputs[0] : inputs };
  if (b.dimensions !== undefined && b.dimensions !== null) out.dimensions = b.dimensions;
  if (b.keep_alive !== undefined) out.keep_alive = b.keep_alive;
  return out;
}

export async function prepareRequest({
  baseUrl, apiKey, model, body, stream, kind = KIND_CHAT,
} = {}) {
  const k = String(kind || KIND_CHAT);
  const url = ollamaEndpoint(baseUrl, { kind: k });
  const shaped = k === KIND_EMBEDDINGS
    ? ollamaEmbedRequest(body, { model })
    : ollamaChatRequest(body, { model, stream: !!stream });
  return {
    url,
    method: 'POST',
    headers: ollamaAuthHeaders({ apiKey }),
    body: JSON.stringify(shaped),
    meta: { provider: 'ollama', kind: k, wire: 'ollama', stream: k === KIND_CHAT && !!stream },
  };
}

function replyToolCalls(message) {
  const calls = [];
  for (const c of Array.isArray(message?.tool_calls) ? message.tool_calls : []) {
    if (!isObj(c) || !isObj(c.function) || !c.function.name) continue;
    calls.push(toolCall(c.function.name, c.function.arguments ?? {}, c.id));
  }
  return calls;
}

function finishReason(payload, hasTools) {
  if (hasTools) return 'tool_calls';
  return payload?.done_reason === 'length' ? 'length' : 'stop';
}

export function ollamaChatReply(payload, { model } = {}) {
  const p = isObj(payload) ? payload : {};
  const message = isObj(p.message) ? p.message : {};
  const calls = replyToolCalls(message);
  return chatCompletion({
    model: model || p.model || '',
    content: typeof message.content === 'string' ? message.content : '',
    reasoning: typeof message.thinking === 'string' ? message.thinking : '',
    toolCalls: calls,
    finishReason: finishReason(p, calls.length > 0),
    usage: chatUsage(p.prompt_eval_count, p.eval_count),
  });
}

export function ollamaEmbedReply(payload, { model } = {}) {
  const p = isObj(payload) ? payload : {};
  // /api/embed → embeddings[][]; the legacy /api/embeddings → embedding[].
  const vectors = Array.isArray(p.embeddings)
    ? p.embeddings
    : (Array.isArray(p.embedding) ? [p.embedding] : []);
  return embeddingList(model || p.model || '', vectors, p.prompt_eval_count);
}

export function parseResponse(payload, { model, meta, kind } = {}) {
  const k = String(kind || meta?.kind || KIND_CHAT);
  return k === KIND_EMBEDDINGS
    ? ollamaEmbedReply(payload, { model })
    : ollamaChatReply(payload, { model });
}

function makeReader(state) {
  let toolIndex = 0;
  return (raw) => {
    let ev;
    try { ev = JSON.parse(raw); } catch { return []; }
    if (!isObj(ev)) return [];
    if (ev.error) return [{ error: extractErrorMessage(ev) || 'ollama stream error' }];

    const out = [];
    const message = isObj(ev.message) ? ev.message : {};
    if (typeof message.thinking === 'string' && message.thinking) {
      out.push({ delta: { reasoning_content: message.thinking } });
    }
    if (typeof message.content === 'string' && message.content) {
      out.push({ delta: { content: message.content } });
    }
    // Ollama sends each tool call whole (never as argument fragments).
    for (const call of replyToolCalls(message)) {
      out.push({ delta: { tool_calls: [{ index: toolIndex++, ...call }] } });
    }
    if (ev.done === true) {
      state.usage = chatUsage(ev.prompt_eval_count, ev.eval_count);
      out.push({ finish_reason: finishReason(ev, toolIndex > 0) });
    }
    return out;
  };
}

export function transformStream(upstreamResponse, opts = {}) {
  return relayStreamAsOpenAi(upstreamResponse, { ...opts, mode: 'ndjson', makeReader });
}

// Ollama errors: `{ "error": "model 'x' not found" }` with a 4xx/5xx status.
export function mapError(status, payload) {
  const message = extractErrorMessage(payload);
  const s = Number(status);
  const notFound = s === 404 || /model .*not found/i.test(message);
  return mappedError({
    status: s,
    message,
    type: notFound ? 'not_found_error' : undefined,
    code: notFound ? 'model_not_found' : null,
    provider: 'ollama',
  });
}

export function softError(payload, ctx = {}) {
  return hasErrorEnvelope(payload) ? mapError(502, payload, ctx) : null;
}

export const OLLAMA_ADAPTER = Object.freeze({
  id: 'ollama',
  channelType: CHANNEL_TYPE_OLLAMA,
  protocol: WIRE_OPENAI,
  kinds: OLLAMA_KINDS,
  streamPassthrough: false,
  endpoint: ollamaEndpoint,
  authHeaders: ollamaAuthHeaders,
  buildChatRequest: ollamaChatRequest,
  prepareRequest,
  parseResponse,
  transformStream,
  mapError,
  softError,
});
