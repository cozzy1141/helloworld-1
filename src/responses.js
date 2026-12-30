// newapi · OpenAI Responses API helpers (iteration 12).
//
// Upstream New API relays POST /v1/responses as RelayFormatOpenAIResponses
// (a first-class relay format), and one-api-workers exposes /v1/responses as a
// first-class proxy route backed by openai-responses-proxy.ts. The Cloudflare
// build previously only spoke /v1/chat/completions and /v1/messages, so the
// OpenAI Agents SDK / Codex CLI / newer OpenAI clients that default to the
// Responses API received 404. This module implements the Responses wire
// contract end-to-end:
//
//   - request:  {model, input (string | [{role,content}]), instructions?, stream?}
//   - response: {id:"resp_...", object:"response", status:"completed", model,
//                output:[{id:"msg_...", type:"message", role:"assistant",
//                         content:[{type:"output_text", text, annotations:[]}]}],
//                usage:{input_tokens, input_tokens_details:{cached_tokens},
//                       output_tokens, output_tokens_details:{reasoning_tokens},
//                       total_tokens}}
//   - stream:   SSE frames carrying BOTH `event:` and `data:` lines in the
//               Responses order: response.created → response.in_progress →
//               response.output_item.added → response.content_part.added →
//               response.output_text.delta* → response.output_text.done →
//               response.content_part.done → response.output_item.done →
//               response.completed (NO [DONE] — Responses ends on completed).
//   - errors:   OpenAI shape {error:{message,type,code}} (as with /v1/chat).
//
// Billing maps Responses input_tokens/output_tokens onto the same
// prompt_tokens/completion_tokens used by the chat + anthropic paths.

import { passthroughSSE } from './sse.js';

const enc = new TextEncoder();

// Responses SSE needs `event:` + `data:` lines (OpenAI chat uses data: only).
export function eventFrame(type, payload) {
  return `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
}

// Extract plain text from a Responses `input` value. `input` may be a plain
// string or an array of items ({type:"message",role,content} where content is
// a string or an array of {type:"input_text",text}); top-level `instructions`
// is the Responses analogue of a system prompt.
export function extractInputText(body) {
  let text = '';
  if (typeof body?.instructions === 'string') text += body.instructions;
  const input = body?.input;
  if (typeof input === 'string') {
    text += '\n' + input;
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === 'string') { text += '\n' + item; continue; }
      if (!item) continue;
      const c = item.content ?? item.text ?? '';
      if (typeof c === 'string') text += '\n' + c;
      else if (Array.isArray(c)) {
        for (const part of c) {
          if (typeof part === 'string') text += '\n' + part;
          else if (part && typeof part.text === 'string') text += '\n' + part.text;
        }
      }
    }
  }
  return text.replace(/^\n/, '');
}

// Return the last user text from a Responses input array (for local echo).
export function lastUserText(body) {
  const input = body?.input;
  if (Array.isArray(input)) {
    for (let i = input.length - 1; i >= 0; i--) {
      const it = input[i];
      if (it && (it.role === 'user' || it.type === 'message')) {
        const c = it.content;
        if (typeof c === 'string') return c.slice(0, 200);
        if (Array.isArray(c)) {
          for (const p of c) if (p && typeof p.text === 'string') return p.text.slice(0, 200);
        }
      }
    }
  }
  if (typeof input === 'string') return input.slice(0, 200);
  return '';
}

// Token estimate identical to the chat/anthropic paths so one independent
// oracle can reproduce billing for all three protocols.
export function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text ?? '').length / 4));
}

// Approximate input tokens for a Responses request (instructions + input).
export function inputTokens(body) {
  return estimateTokens(extractInputText(body) || ' ');
}

// POST /v1/responses/compact only forwards the fields documented for the
// compaction endpoint (upstream relay/responses_handler.go). Undocumented
// Codex-parity fields are accepted by clients but must not reach the upstream.
export const RESPONSES_COMPACTION_FIELDS = Object.freeze([
  'model', 'input', 'instructions', 'previous_response_id',
  'parallel_tool_calls', 'prompt_cache_key', 'prompt_cache_options',
  'prompt_cache_retention', 'service_tier',
]);

export function normalizeResponsesCompactionRequest(body) {
  const src = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const out = {};
  for (const field of RESPONSES_COMPACTION_FIELDS) {
    if (src[field] !== undefined) out[field] = src[field];
  }
  return out;
}

// Build a non-streaming Responses object from a text reply + usage.
export function buildResponse({ id, model, content, input = 0, output = 0, prior = {} }) {
  const mid = 'msg_' + crypto.randomUUID();
  return {
    id: id || ('resp_' + crypto.randomUUID()),
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: 'completed',
    model,
    output: [{
      id: mid,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: String(content ?? ''), annotations: [] }],
    }],
    parallel_tool_calls: true,
    tool_choice: 'auto',
    tools: [],
    output_text: String(content ?? ''),
    ...prior,
    usage: {
      input_tokens: input,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: output,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: input + output,
    },
  };
}

// Build a Responses SSE stream for a locally generated reply. Usage is carried
// by the terminal response.completed event (where Responses SDKs read it).
export function buildResponseStream({ id, model, content, input = 0, output = 0, prior = {}, chunkSize = 8 }) {
  const rid = id || ('resp_' + crypto.randomUUID());
  const mid = 'msg_' + crypto.randomUUID();
  const text = String(content ?? '');
  const pieces = [];
  for (let i = 0; i < text.length; i += chunkSize) pieces.push(text.slice(i, i + chunkSize));
  if (pieces.length === 0) pieces.push('');

  const base = {
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    model,
    ...prior,
  };
  const finalResponse = buildResponse({ id: rid, model, content: text, input, output, prior });
  const msgItem = finalResponse.output[0];

  return new ReadableStream({
    start(controller) {
      const send = (type, payload) => controller.enqueue(enc.encode(eventFrame(type, payload)));
      send('response.created', { type: 'response.created', response: { ...base, id: rid, status: 'in_progress', output: [] } });
      send('response.in_progress', { type: 'response.in_progress', response: { ...base, id: rid, status: 'in_progress', output: [] } });
      send('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { ...msgItem, content: [] } });
      send('response.content_part.added', {
        type: 'response.content_part.added', item_id: mid, output_index: 0, content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      });
      for (const piece of pieces) {
        send('response.output_text.delta', {
          type: 'response.output_text.delta', item_id: mid, output_index: 0, content_index: 0, delta: piece,
        });
      }
      send('response.output_text.done', {
        type: 'response.output_text.done', item_id: mid, output_index: 0, content_index: 0, text,
      });
      send('response.content_part.done', {
        type: 'response.content_part.done', item_id: mid, output_index: 0, content_index: 0,
        part: { type: 'output_text', text, annotations: [] },
      });
      send('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: msgItem });
      send('response.completed', { type: 'response.completed', response: finalResponse });
      controller.close();
    },
  });
}

// Wrap an upstream Responses SSE stream: pass frames through verbatim while
// accumulating usage from `response.completed` (or `response.done/failed`)
// events and output text from `response.output_text.delta`. `finalize(usage)`
// runs once at stream end so quota/logging reflect the real token counts.
export function passthroughResponsesStream(upstreamResponse, cors, finalize) {
  const headers = {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    ...cors,
  };
  let inTokens = 0;
  let outTokens = 0;
  let outputText = '';
  let lastUsage = null;

  const readUsage = (u) => {
    if (!u || typeof u !== 'object') return;
    lastUsage = u;
    const i = u.input_tokens ?? u.prompt_tokens;
    const o = u.output_tokens ?? u.completion_tokens;
    if (typeof i === 'number') inTokens = i;
    if (typeof o === 'number') outTokens = o;
  };

  const onLine = (raw) => {
    if (!raw || raw === '[DONE]') return;
    try {
      const ev = JSON.parse(raw);
      if (ev?.type === 'response.output_text.delta' && typeof ev.delta === 'string') {
        outputText += ev.delta;
      }
      if (ev?.type === 'response.completed' || ev?.type === 'response.done' ||
          ev?.type === 'response.failed' || ev?.type === 'response.incomplete') {
        readUsage(ev?.response?.usage);
      }
    } catch { /* ignore non-JSON data lines */ }
  };

  return passthroughSSE(upstreamResponse, headers, onLine, () => {
    if (!finalize) return undefined;
    const prompt = inTokens || estimateTokens(' ');
    const completion = outTokens || (outputText ? estimateTokens(outputText) : 0);
    // Forward the full usage object when the upstream supplied one so
    // input_tokens_details.cached_tokens reaches cache-aware settlement.
    return finalize(lastUsage || {
      input_tokens: prompt, output_tokens: completion, total_tokens: prompt + completion,
    });
  });
}
