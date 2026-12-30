// newapi · Anthropic Messages protocol helpers (iteration 11).
//
// Upstream New API relays POST /v1/messages as RelayFormatClaude
// (router/relay-router.go). one-api-workers lists /v1/messages as a first-class
// proxy route too. The Cloudflare build previously only spoke OpenAI's
// /v1/chat/completions, so Claude Code / Anthropic SDK clients could not use
// the gateway at all. This module implements the Anthropic wire contract:
//
//   - request:  {model, max_tokens, messages[], system?, temperature?, stream?}
//   - response: {id:"msg_...", type:"message", role:"assistant", content:[{type:"text",text}],
//                stop_reason, stop_sequence:null, usage:{input_tokens,output_tokens}}
//   - stream:   SSE frames carrying BOTH `event:` and `data:` lines in the
//               Anthropic order: message_start → content_block_start →
//               content_block_delta* → content_block_stop → message_delta →
//               message_stop.
//   - errors:   {type:"error", error:{type, message}}
//
// Billing maps Anthropic input_tokens/output_tokens onto the same
// prompt_tokens/completion_tokens used by the OpenAI path.

import { passthroughSSE, anthropicStreamUsageFallback } from './sse.js';
import { messageWithRequestId, relayRequestId } from './request_id.js';

const enc = new TextEncoder();

// Error type constants mirror Anthropic's official error taxonomy.
export const ERR = {
  INVALID_REQUEST: 'invalid_request_error',
  AUTHENTICATION: 'authentication_error',
  PERMISSION: 'permission_error',
  NOT_FOUND: 'not_found_error',
  RATE_LIMIT: 'rate_limit_error',
  API: 'api_error',
  OVERLOADED: 'overloaded_error',
};

// Build an Anthropic-shaped error response. `status` is a real HTTP status
// (Anthropic clients expect 400/401/403/404/429/500), unlike the admin API
// envelope which is always HTTP 200.
// Iteration 38: `extra` is the shared relay header bag, which always carries the
// per-request correlation id. Upstream controller/relay.go appends
// `common.MessageWithRequestId` to relay errors regardless of wire format, so
// the Claude envelope carries it too (message suffix + machine-readable
// `error.request_id`, matching this build's SSE terminal frames).
export function anthropicError(message, type = ERR.INVALID_REQUEST, status = 400, extra = {}) {
  const requestId = relayRequestId(extra);
  const error = { type, message: messageWithRequestId(message, requestId) };
  if (requestId) error.request_id = requestId;
  return new Response(JSON.stringify({ type: 'error', error }), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extra,
    },
  });
}

// Anthropic SSE needs `event:` + `data:` lines (OpenAI only uses data:).
export function eventFrame(type, payload) {
  return `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
}

// Extract plain text from an Anthropic content value. Content may be a plain
// string or an array of blocks ({type:"text",text:"..."} and image blocks,
// which we ignore for text extraction).
export function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && (b.type === 'text' || typeof b.text === 'string'))
      .map((b) => String(b.text ?? ''))
      .join('\n');
  }
  return '';
}

// Return the last user message text in an Anthropic messages array. System
// prompts live in a top-level `system` field, so the last user turn is the
// closest analogue to OpenAI's extractLastUser().
export function extractLastUser(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user') return contentText(m.content).slice(0, 200);
  }
  return '';
}

// Token estimate identical to the OpenAI path (ceil(chars/4), min 1) so the
// independent oracle can reproduce billing for both protocols.
export function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text ?? '').length / 4));
}

// Approximate input tokens for an Anthropic request: system + all messages.
export function inputTokens(body) {
  let text = '';
  if (typeof body?.system === 'string') text += body.system;
  else if (Array.isArray(body?.system)) text += contentText(body.system);
  if (Array.isArray(body?.messages)) {
    for (const m of body.messages) text += '\n' + contentText(m?.content);
  }
  return estimateTokens(text || ' ');
}

// Build a non-streaming Anthropic Message object from a text reply + usage.
export function buildMessage({ id, model, content, input = 0, output = 0, stopReason = 'end_turn' }) {
  return {
    id: id || ('msg_' + crypto.randomUUID()),
    type: 'message',
    role: 'assistant',
    model,
    content: [{ type: 'text', text: String(content ?? '') }],
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: input, output_tokens: output },
  };
}

// Build an Anthropic SSE stream for a locally generated reply. Chunks are cut
// into `chunkSize`-char pieces; usage is carried by message_start (input) and
// message_delta (output), exactly where Anthropic SDKs read it.
export function buildMessageStream({ id, model, content, input = 0, output = 0, stopReason = 'end_turn', chunkSize = 8 }) {
  const mid = id || ('msg_' + crypto.randomUUID());
  const text = String(content ?? '');
  const pieces = [];
  for (let i = 0; i < text.length; i += chunkSize) pieces.push(text.slice(i, i + chunkSize));
  if (pieces.length === 0) pieces.push('');

  return new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(eventFrame('message_start', {
        type: 'message_start',
        message: {
          id: mid, type: 'message', role: 'assistant', model,
          content: [], stop_reason: null, stop_sequence: null,
          usage: { input_tokens: input, output_tokens: 1 },
        },
      })));
      controller.enqueue(enc.encode(eventFrame('content_block_start', {
        type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' },
      })));
      for (const piece of pieces) {
        controller.enqueue(enc.encode(eventFrame('content_block_delta', {
          type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece },
        })));
      }
      controller.enqueue(enc.encode(eventFrame('content_block_stop', {
        type: 'content_block_stop', index: 0,
      })));
      controller.enqueue(enc.encode(eventFrame('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: output },
      })));
      controller.enqueue(enc.encode(eventFrame('message_stop', { type: 'message_stop' })));
      controller.close();
    },
  });
}

// Wrap an upstream Anthropic SSE stream: pass frames through verbatim while
// accumulating usage from Anthropic events (message_start.input_tokens +
// message_delta.output_tokens). `finalize(usage)` runs once at stream end so
// quota/logging reflect the real token counts.
//
// A provider that omits usage entirely (or dies before message_delta) used to
// finalize 0/0, writing a zero-token consume log row. Upstream
// `HandleStreamFinalResponse` fills the missing half from the streamed text
// (`service.ResponseText2Usage`) and charges 40 output tokens per tool_use
// block; `fallbackPrompt` opts this relay into the same behaviour.
export function passthroughAnthropicStream(upstreamResponse, cors, finalize, options = {}) {
  const headers = {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    ...cors,
  };
  let inTokens = 0;
  let outTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let responseText = '';
  const toolUseIndices = new Set();

  const onLine = (raw) => {
    if (!raw || raw === '[DONE]') return;
    try {
      const obj = JSON.parse(raw);
      if (obj?.type === 'message_start' && typeof obj.message?.usage?.input_tokens === 'number') {
        const mu = obj.message.usage;
        inTokens = mu.input_tokens;
        // Anthropic reports cache reads/writes alongside input_tokens and
        // bills them at CacheRatio / CreateCacheRatio.
        if (typeof mu.cache_read_input_tokens === 'number') cacheReadTokens = mu.cache_read_input_tokens;
        if (typeof mu.cache_creation_input_tokens === 'number') cacheWriteTokens = mu.cache_creation_input_tokens;
      }
      if (obj?.type === 'message_delta' && typeof obj.usage?.output_tokens === 'number') {
        outTokens = obj.usage.output_tokens;
      }
      // Accumulate the text that was actually sent so an usage-less stream can
      // still be billed from content (thinking / tool JSON are counted too).
      if (obj?.type === 'content_block_start' && obj.content_block?.type === 'tool_use') {
        toolUseIndices.add(obj.index ?? toolUseIndices.size);
      }
      if (obj?.type === 'content_block_delta') {
        const delta = obj.delta || {};
        if (delta.type === 'text_delta' && typeof delta.text === 'string') responseText += delta.text;
        else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') responseText += delta.thinking;
        else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') responseText += delta.partial_json;
      }
    } catch { /* ignore non-JSON data lines */ }
  };

  return passthroughSSE(upstreamResponse, headers, onLine, () => {
    const usage = {
      input_tokens: inTokens, output_tokens: outTokens,
      prompt_tokens: inTokens, completion_tokens: outTokens,
      cache_read_input_tokens: cacheReadTokens,
      cache_creation_input_tokens: cacheWriteTokens,
      total_tokens: inTokens + outTokens,
    };
    const withFallback = options.fallbackPrompt === undefined || options.fallbackPrompt === null
      ? usage
      : anthropicStreamUsageFallback({
        promptTokens: options.fallbackPrompt,
        text: responseText,
        toolUses: toolUseIndices.size,
      }, usage);
    return finalize && finalize(withFallback);
  });
}
