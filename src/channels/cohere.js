// channels/cohere.js — Cohere native channel (channel type 34).
//
// Upstream: relay/channel/cohere/{adaptor,relay-cohere,dto}.go, which targets
// the legacy v1 chat API (`message` + `chat_history`, NDJSON stream, no tool
// calling). This module targets Cohere's current v2 API instead: it is the
// documented default, keeps multi-turn history intact, supports tools, and
// streams as standard SSE.
//
//   chat        POST {base}/v2/chat     SSE: message-start / content-delta /
//                                       tool-call-* / message-end
//   embeddings  POST {base}/v2/embed
//   rerank      POST {base}/v2/rerank
//
// Differences from the OpenAI wire format handled here:
//   * `top_p` → `p` (Cohere only accepts 0.01–0.99), `top_k` → `k`,
//     `stop` → `stop_sequences`
//   * an assistant turn with tool calls carries its text in `tool_plan`
//   * `tool_choice` is REQUIRED / NONE (a specific function cannot be forced)
//   * reply text is a content-block array; finish reasons are upper-case enums
//   * usage is `usage.billed_units` (what Cohere charges) / `usage.tokens`
//   * errors are `{ "message": "..." }`

import {
  CHANNEL_TYPE_COHERE, WIRE_OPENAI, KIND_CHAT, KIND_EMBEDDINGS, KIND_RERANK,
  configError, requestError, isObj, trimBase, textOfContent, num,
  chatUsage, chatCompletion, toolCall, embeddingList, embeddingInputs,
  extractErrorMessage, mappedError, relayStreamAsOpenAi,
} from './common.js';

export const COHERE_DEFAULT_BASE_URL = 'https://api.cohere.com';
export const COHERE_KINDS = Object.freeze([KIND_CHAT, KIND_EMBEDDINGS, KIND_RERANK]);

const PATHS = Object.freeze({
  [KIND_CHAT]: '/v2/chat',
  [KIND_EMBEDDINGS]: '/v2/embed',
  [KIND_RERANK]: '/v2/rerank',
});

const FINISH = Object.freeze({
  COMPLETE: 'stop',
  STOP_SEQUENCE: 'stop',
  MAX_TOKENS: 'length',
  TOOL_CALL: 'tool_calls',
  ERROR_TOXIC: 'content_filter',
  ERROR: 'stop',
  TIMEOUT: 'stop',
});

export function cohereRoot(baseUrl) {
  // Tolerate a pasted versioned root (…/v1, …/v2).
  const root = trimBase(baseUrl).replace(/\/v[12]$/i, '') || COHERE_DEFAULT_BASE_URL;
  if (!/^https?:\/\//i.test(root)) throw configError('Cohere channel base_url must be an http(s) URL');
  return root;
}

export function cohereEndpoint(baseUrl, { kind = KIND_CHAT } = {}) {
  const path = PATHS[String(kind || KIND_CHAT)];
  if (!path) throw requestError(`Cohere channel does not support request kind "${kind}"`);
  return `${cohereRoot(baseUrl)}${path}`;
}

export function cohereAuthHeaders({ apiKey } = {}) {
  const key = String(apiKey || '').trim();
  if (!key) throw configError('Cohere channel requires an API key');
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${key}`,
  };
}

function userContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  let hasImage = false;
  for (const part of content) {
    if (typeof part === 'string') { parts.push({ type: 'text', text: part }); continue; }
    if (!isObj(part)) continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      parts.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url') {
      const url = isObj(part.image_url) ? part.image_url.url : part.image_url;
      if (url) { hasImage = true; parts.push({ type: 'image_url', image_url: { url: String(url) } }); }
    }
  }
  // Plain text stays a string: every chat model accepts it.
  return hasImage ? parts : parts.map((p) => p.text).join('');
}

function convertMessages(messages) {
  const out = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!isObj(m)) continue;
    const role = String(m.role || 'user');
    if (role === 'system' || role === 'developer') {
      const text = textOfContent(m.content);
      if (text) out.push({ role: 'system', content: text });
      continue;
    }
    if (role === 'tool' || role === 'function') {
      out.push({
        role: 'tool',
        tool_call_id: String(m.tool_call_id || ''),
        content: typeof m.content === 'string' ? m.content : textOfContent(m.content),
      });
      continue;
    }
    if (role === 'assistant') {
      const text = textOfContent(m.content);
      const calls = [];
      for (const call of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        if (!isObj(call) || !isObj(call.function) || !call.function.name) continue;
        const args = call.function.arguments;
        calls.push({
          id: String(call.id || `call_${crypto.randomUUID()}`),
          type: 'function',
          function: {
            name: String(call.function.name),
            arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
          },
        });
      }
      if (calls.length) {
        // With tool calls, Cohere wants the accompanying text as tool_plan.
        out.push({ role: 'assistant', tool_calls: calls, ...(text ? { tool_plan: text } : {}) });
      } else {
        out.push({ role: 'assistant', content: text });
      }
      continue;
    }
    out.push({ role: 'user', content: userContent(m.content) });
  }
  return out;
}

function clampP(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(0.99, Math.max(0.01, n));
}

// OpenAI chat request → Cohere v2 /chat body.
export function cohereChatRequest(body, { model, stream } = {}) {
  const b = isObj(body) ? body : {};
  const name = String(model ?? b.model ?? '').trim();
  if (!name) throw requestError('model is required');

  const out = { model: name, messages: convertMessages(b.messages) };
  if (stream !== undefined ? !!stream : b.stream === true) out.stream = true;

  const maxTokens = b.max_completion_tokens ?? b.max_tokens;
  if (maxTokens !== undefined && maxTokens !== null) out.max_tokens = maxTokens;
  if (b.temperature !== undefined && b.temperature !== null) out.temperature = b.temperature;
  if (b.top_p !== undefined && b.top_p !== null) {
    const p = clampP(b.top_p);
    if (p !== undefined) out.p = p;
  }
  if (b.top_k !== undefined && b.top_k !== null) out.k = b.top_k;
  if (b.seed !== undefined && b.seed !== null) out.seed = b.seed;
  if (b.frequency_penalty !== undefined && b.frequency_penalty !== null) {
    out.frequency_penalty = b.frequency_penalty;
  }
  if (b.presence_penalty !== undefined && b.presence_penalty !== null) {
    out.presence_penalty = b.presence_penalty;
  }
  if (typeof b.stop === 'string' && b.stop) out.stop_sequences = [b.stop];
  else if (Array.isArray(b.stop) && b.stop.length) out.stop_sequences = b.stop;

  const fmt = b.response_format;
  if (isObj(fmt)) {
    if (fmt.type === 'json_object') {
      out.response_format = { type: 'json_object' };
    } else if (fmt.type === 'json_schema' && isObj(fmt.json_schema) && isObj(fmt.json_schema.schema)) {
      out.response_format = { type: 'json_object', json_schema: fmt.json_schema.schema };
    }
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
  if (out.tools) {
    if (b.tool_choice === 'none') out.tool_choice = 'NONE';
    else if (b.tool_choice === 'required' || isObj(b.tool_choice)) out.tool_choice = 'REQUIRED';
  }
  if (typeof b.safety_mode === 'string' && b.safety_mode) out.safety_mode = b.safety_mode;
  return out;
}

// OpenAI embeddings request → Cohere v2 /embed body. `input_type` is required
// by v3+ embedding models; default to the indexing side unless the client
// sent Cohere's own field.
export function cohereEmbedRequest(body, { model } = {}) {
  const b = isObj(body) ? body : {};
  const name = String(model ?? b.model ?? '').trim();
  if (!name) throw requestError('model is required');
  const out = {
    model: name,
    texts: embeddingInputs(b),
    input_type: typeof b.input_type === 'string' && b.input_type ? b.input_type : 'search_document',
    embedding_types: ['float'],
  };
  if (b.dimensions !== undefined && b.dimensions !== null) out.output_dimension = b.dimensions;
  return out;
}

// Jina/Cohere-shaped rerank request → Cohere v2 /rerank body (v2 documents
// are plain strings).
export function cohereRerankRequest(body, { model } = {}) {
  const b = isObj(body) ? body : {};
  const name = String(model ?? b.model ?? '').trim();
  if (!name) throw requestError('model is required');
  if (typeof b.query !== 'string' || !b.query) throw requestError('query is required');
  if (!Array.isArray(b.documents) || !b.documents.length) throw requestError('documents is required');
  const documents = b.documents.map((d) => {
    if (typeof d === 'string') return d;
    if (isObj(d) && typeof d.text === 'string') return d.text;
    throw requestError('documents must be strings or objects with a text field');
  });
  const out = { model: name, query: b.query, documents };
  if (b.top_n !== undefined && b.top_n !== null) out.top_n = b.top_n;
  if (b.max_tokens_per_doc !== undefined && b.max_tokens_per_doc !== null) {
    out.max_tokens_per_doc = b.max_tokens_per_doc;
  }
  return out;
}

export async function prepareRequest({
  baseUrl, apiKey, model, body, stream, kind = KIND_CHAT,
} = {}) {
  const k = String(kind || KIND_CHAT);
  const url = cohereEndpoint(baseUrl, { kind: k });
  const headers = cohereAuthHeaders({ apiKey });
  let shaped;
  if (k === KIND_EMBEDDINGS) shaped = cohereEmbedRequest(body, { model });
  else if (k === KIND_RERANK) shaped = cohereRerankRequest(body, { model });
  else shaped = cohereChatRequest(body, { model, stream: !!stream });
  const streaming = k === KIND_CHAT && !!stream;
  if (streaming) headers.accept = 'text/event-stream';
  return {
    url,
    method: 'POST',
    headers,
    body: JSON.stringify(shaped),
    meta: { provider: 'cohere', kind: k, wire: 'cohere', stream: streaming },
  };
}

// billed_units is what Cohere invoices (upstream bills from it); `tokens` is
// the raw count and the fallback when billed_units is absent.
export function cohereUsage(usage) {
  const u = isObj(usage) ? usage : {};
  const billed = isObj(u.billed_units) ? u.billed_units : {};
  const tokens = isObj(u.tokens) ? u.tokens : {};
  return chatUsage(
    billed.input_tokens ?? tokens.input_tokens,
    billed.output_tokens ?? tokens.output_tokens,
  );
}

export function cohereChatReply(payload, { model } = {}) {
  const p = isObj(payload) ? payload : {};
  const message = isObj(p.message) ? p.message : {};
  let text = '';
  let reasoning = '';
  for (const block of Array.isArray(message.content) ? message.content : []) {
    if (!isObj(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') text += block.text;
    else if (block.type === 'thinking' && typeof block.thinking === 'string') reasoning += block.thinking;
  }
  const calls = [];
  for (const c of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    if (!isObj(c) || !isObj(c.function) || !c.function.name) continue;
    calls.push(toolCall(c.function.name, c.function.arguments ?? '{}', c.id));
  }
  if (!text && calls.length && typeof message.tool_plan === 'string') text = message.tool_plan;
  return chatCompletion({
    id: p.id ? `chatcmpl-${p.id}` : undefined,
    model: model || '',
    content: text,
    reasoning,
    toolCalls: calls,
    finishReason: FINISH[p.finish_reason] || (calls.length ? 'tool_calls' : 'stop'),
    usage: cohereUsage(p.usage),
  });
}

export function cohereEmbedReply(payload, { model } = {}) {
  const p = isObj(payload) ? payload : {};
  // v2 → { embeddings: { float: [[...]] } }; v1 → { embeddings: [[...]] }.
  const vectors = Array.isArray(p.embeddings)
    ? p.embeddings
    : (isObj(p.embeddings) && Array.isArray(p.embeddings.float) ? p.embeddings.float : []);
  const billed = isObj(p.meta) && isObj(p.meta.billed_units) ? p.meta.billed_units : {};
  return embeddingList(model || '', vectors, billed.input_tokens);
}

// Cohere bills rerank in search units, not tokens, so no usage object is
// produced: the caller keeps its request-side estimate (rerank.usageFromUpstream).
export function cohereRerankReply(payload, { model } = {}) {
  const p = isObj(payload) ? payload : {};
  const results = [];
  for (const r of Array.isArray(p.results) ? p.results : []) {
    if (!isObj(r)) continue;
    const row = { index: num(r.index), relevance_score: Number(r.relevance_score) || 0 };
    if (r.document !== undefined) row.document = r.document;
    results.push(row);
  }
  return { ...(p.id ? { id: p.id } : {}), results, model: model || '' };
}

export function parseResponse(payload, { model, meta, kind } = {}) {
  const k = String(kind || meta?.kind || KIND_CHAT);
  if (k === KIND_EMBEDDINGS) return cohereEmbedReply(payload, { model });
  if (k === KIND_RERANK) return cohereRerankReply(payload, { model });
  return cohereChatReply(payload, { model });
}

function makeReader(state) {
  // Cohere numbers tool calls from 0 in `index`; keep our own mapping so a
  // gap or a restart never produces a duplicate OpenAI index.
  const toolIndex = new Map();
  const indexFor = (i) => {
    const key = num(i);
    if (!toolIndex.has(key)) toolIndex.set(key, toolIndex.size);
    return toolIndex.get(key);
  };
  return (raw) => {
    if (raw === '[DONE]') return [];
    let ev;
    try { ev = JSON.parse(raw); } catch { return []; }
    if (!isObj(ev)) return [];
    const message = isObj(ev.delta) && isObj(ev.delta.message) ? ev.delta.message : {};

    if (ev.type === 'content-delta') {
      const content = isObj(message.content) ? message.content : {};
      const out = [];
      if (typeof content.thinking === 'string' && content.thinking) {
        out.push({ delta: { reasoning_content: content.thinking } });
      }
      if (typeof content.text === 'string' && content.text) {
        out.push({ delta: { content: content.text } });
      }
      return out;
    }
    if (ev.type === 'tool-plan-delta') {
      return typeof message.tool_plan === 'string' && message.tool_plan
        ? [{ delta: { content: message.tool_plan } }] : [];
    }
    if (ev.type === 'tool-call-start') {
      const tc = isObj(message.tool_calls) ? message.tool_calls : {};
      const fn = isObj(tc.function) ? tc.function : {};
      return [{
        delta: {
          tool_calls: [{
            index: indexFor(ev.index),
            id: String(tc.id || `call_${crypto.randomUUID()}`),
            type: 'function',
            function: {
              name: String(fn.name || ''),
              arguments: typeof fn.arguments === 'string' ? fn.arguments : '',
            },
          }],
        },
      }];
    }
    if (ev.type === 'tool-call-delta') {
      const tc = isObj(message.tool_calls) ? message.tool_calls : {};
      const args = isObj(tc.function) ? tc.function.arguments : undefined;
      if (typeof args !== 'string' || !args) return [];
      return [{ delta: { tool_calls: [{ index: indexFor(ev.index), function: { arguments: args } }] } }];
    }
    if (ev.type === 'message-end') {
      const delta = isObj(ev.delta) ? ev.delta : {};
      if (isObj(delta.usage)) state.usage = cohereUsage(delta.usage);
      if (delta.finish_reason === 'ERROR' || delta.error) {
        return [{ error: extractErrorMessage(delta.error) || 'cohere stream error' }];
      }
      return [{ finish_reason: FINISH[delta.finish_reason] || (toolIndex.size ? 'tool_calls' : 'stop') }];
    }
    return [];
  };
}

export function transformStream(upstreamResponse, opts = {}) {
  return relayStreamAsOpenAi(upstreamResponse, { ...opts, mode: 'sse', makeReader });
}

// Cohere errors: `{ "message": "invalid api token" }` (sometimes with `id`).
export function mapError(status, payload) {
  return mappedError({
    status,
    message: extractErrorMessage(payload),
    provider: 'cohere',
  });
}

// A Cohere success body always has `message` as an object (chat) or carries
// embeddings/results; a bare string `message` with nothing else is an error.
export function softError(payload, ctx = {}) {
  if (!isObj(payload)) return null;
  const isError = typeof payload.message === 'string'
    && payload.embeddings === undefined && payload.results === undefined;
  return isError ? mapError(502, payload, ctx) : null;
}

export const COHERE_ADAPTER = Object.freeze({
  id: 'cohere',
  channelType: CHANNEL_TYPE_COHERE,
  protocol: WIRE_OPENAI,
  kinds: COHERE_KINDS,
  streamPassthrough: false,
  endpoint: cohereEndpoint,
  authHeaders: cohereAuthHeaders,
  buildChatRequest: cohereChatRequest,
  prepareRequest,
  parseResponse,
  transformStream,
  mapError,
  softError,
});
