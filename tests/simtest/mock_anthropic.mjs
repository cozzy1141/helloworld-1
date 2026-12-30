// Faithful Anthropic Messages API mock for the newapi key-simtest lane.
//
// This is NOT an echo server: it validates the documented Messages API
// contract (POST /v1/messages, auth + version headers, body shape) and
// returns documented Message objects, SSE event streams and error envelopes.
// Only synthetic keys are accepted; no real credential is read or stored.
//
// run: node tests/simtest/mock_anthropic.mjs
// env: SIMTEST_ANTHROPIC_PORT, SIMTEST_ANTHROPIC_KEY, SIMTEST_LOG

import http from 'node:http';
import { appendFileSync } from 'node:fs';

const PORT = Number(process.env.SIMTEST_ANTHROPIC_PORT || 8788);
const VALID_KEY = process.env.SIMTEST_ANTHROPIC_KEY || 'sk-ant-simtest-valid';
const LOG = process.env.SIMTEST_LOG || '/tmp/lane-newapi-errfix/mock_anthropic_requests.jsonl';
const MODEL = 'claude-sonnet-4-20250514';

function logRequest(entry) {
  appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
}

function redactedHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (['x-api-key', 'authorization', 'cookie'].includes(String(k).toLowerCase())) {
      out[k] = (typeof v === 'string' && v.length > 8) ? `<redacted:${v.length}chars>` : '<redacted>';
    } else out[k] = v;
  }
  return out;
}

function errorBody(message, type, requestId = 'req_simtest_anthropic') {
  return { type: 'error', error: { type, message }, request_id: requestId };
}

function sendError(res, status, type, message, extraHeaders = {}) {
  const body = errorBody(message, type);
  logRequest({ outcome: 'rejected', status, error: body.error });
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'request-id': 'req_simtest_anthropic',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function validMessage(m) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return false;
  if (!['user', 'assistant'].includes(m.role)) return false;
  if (typeof m.content === 'string') return m.content.length > 0;
  if (!Array.isArray(m.content) || m.content.length === 0) return false;
  return m.content.every((b) => b && typeof b === 'object'
    && typeof b.type === 'string'
    && (typeof b.text === 'string' || b.type !== 'text'));
}

function validateRequest(headers, body) {
  // Official contract: auth (x-api-key or Authorization: Bearer) and
  // anthropic-version are required for direct HTTP requests; content-type JSON.
  const auth = headers['x-api-key'] || String(headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!auth) return { status: 401, type: 'authentication_error', message: 'missing x-api-key / Authorization header' };
  if (auth !== VALID_KEY) return { status: 401, type: 'authentication_error', message: 'invalid x-api-key' };
  if (!headers['anthropic-version']) return { status: 400, type: 'invalid_request_error', message: 'missing anthropic-version header' };
  if (!String(headers['content-type'] || '').includes('application/json')) {
    return { status: 400, type: 'invalid_request_error', message: 'content-type must be application/json' };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, type: 'invalid_request_error', message: 'body must be a JSON object' };
  }
  if (body.model !== MODEL) {
    return { status: 400, type: 'invalid_request_error', message: `unsupported model: ${String(body.model)}` };
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0 || !body.messages.every(validMessage)) {
    return { status: 400, type: 'invalid_request_error', message: 'messages must be a non-empty array of {role, content} objects' };
  }
  if (typeof body.max_tokens !== 'number' || !Number.isFinite(body.max_tokens) || body.max_tokens < 0) {
    return { status: 400, type: 'invalid_request_error', message: 'max_tokens must be a non-negative number' };
  }
  if (body.stream !== undefined && typeof body.stream !== 'boolean') {
    return { status: 400, type: 'invalid_request_error', message: 'stream must be a boolean' };
  }
  return null;
}

function messageObject(replyText, usage) {
  return {
    id: 'msg_simtest_anthropic_001',
    type: 'message',
    role: 'assistant',
    model: MODEL,
    content: [{ type: 'text', text: replyText }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage,
  };
}

function frame(type, payload) {
  return `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
}

function streamReply(res, replyText, usage, streamBody) {
  const chunks = [];
  for (let i = 0; i < replyText.length; i += 8) chunks.push(replyText.slice(i, i + 8));
  if (!chunks.length) chunks.push('');
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    'request-id': 'req_simtest_anthropic',
  });
  res.write(frame('message_start', {
    type: 'message_start',
    message: {
      id: 'msg_simtest_anthropic_001', type: 'message', role: 'assistant', model: MODEL,
      content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: usage.input_tokens, output_tokens: 0 },
    },
  }));
  res.write(frame('content_block_start', {
    type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' },
  }));
  for (const piece of chunks) {
    res.write(frame('content_block_delta', {
      type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece },
    }));
  }
  res.write(frame('content_block_stop', { type: 'content_block_stop', index: 0 }));
  res.write(frame('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: usage.output_tokens },
  }));
  res.write(frame('message_stop', { type: 'message_stop' }));
  res.end();
  logRequest({ outcome: 'streamed', status: 200, requestBody: streamBody, responseEvents: ['message_start', 'content_block_start', `content_block_delta x${chunks.length}`, 'content_block_stop', 'message_delta', 'message_stop'] });
}

const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  let body = null;
  try { body = JSON.parse(raw); } catch { /* validated below */ }

  const path = String(req.url || '').split('?')[0];
  if (path !== '/v1/messages' || req.method !== 'POST') {
    sendError(res, 404, 'not_found_error', `unknown endpoint ${req.method} ${path}`);
    return;
  }

  // 429 injection for the rate-limit test: a documented synthetic prompt.
  const promptText = JSON.stringify(body?.messages || '');
  if (promptText.includes('SIMTEST_FORCE_429')) {
    sendError(res, 429, 'rate_limit_error', 'Number of request tokens has exceeded your per-minute rate limit.', { 'retry-after': '1' });
    return;
  }

  const bad = validateRequest(req.headers, body);
  if (bad) {
    sendError(res, bad.status, bad.type, bad.message);
    return;
  }

  const usage = { input_tokens: 11, output_tokens: 7 };
  const replyText = 'Simulated Anthropic reply: mock validated your Messages request.';
  logRequest({ outcome: 'accepted', status: 200, method: req.method, path, headers: redactedHeaders(req.headers), requestBody: body });
  if (body.stream === true) {
    streamReply(res, replyText, usage, body);
    return;
  }
  const reply = messageObject(replyText, usage);
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'request-id': 'req_simtest_anthropic' });
  res.end(JSON.stringify(reply));
  logRequest({ outcome: 'responded', status: 200, responseBody: reply });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`anthropic mock listening on http://127.0.0.1:${PORT}/v1/messages`);
});
