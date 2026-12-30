// Faithful Gemini generateContent mock for the newapi key-simtest lane.
//
// Validates the documented generateContent / streamGenerateContent contract
// (model in path, x-goog-api-key header, contents + generationConfig body)
// and returns documented candidates / usageMetadata bodies, SSE frames and
// Google-shaped error envelopes. Synthetic key only; no real credential read.
//
// run: node tests/simtest/mock_gemini.mjs
// env: SIMTEST_GEMINI_PORT, SIMTEST_GEMINI_KEY, SIMTEST_LOG

import http from 'node:http';
import { appendFileSync } from 'node:fs';

const PORT = Number(process.env.SIMTEST_GEMINI_PORT || 8789);
const VALID_KEY = process.env.SIMTEST_GEMINI_KEY || 'simtest-google-valid';
const LOG = process.env.SIMTEST_LOG || '/tmp/lane-newapi-errfix/mock_gemini_requests.jsonl';
const MODEL = 'gemini-2.5-pro';

function logRequest(entry) {
  appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
}

function redactedHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (['x-goog-api-key', 'authorization', 'cookie'].includes(String(k).toLowerCase())) {
      out[k] = (typeof v === 'string' && v.length > 8) ? `<redacted:${v.length}chars>` : '<redacted>';
    } else out[k] = v;
  }
  return out;
}

function sendError(res, status, geminiStatus, message, extraHeaders = {}) {
  const body = { error: { code: status, message, status: geminiStatus } };
  logRequest({ outcome: 'rejected', status, error: body.error });
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(JSON.stringify(body));
}

function validContent(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
  if (!['user', 'model'].includes(c.role)) return false;
  if (!Array.isArray(c.parts) || c.parts.length === 0) return false;
  return c.parts.every((p) => p && typeof p === 'object'
    && (typeof p.text === 'string' || p.functionCall || p.inlineData || p.functionResponse));
}

function validateRequest(headers, path, query, body) {
  const auth = headers['x-goog-api-key'] || String(headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!auth) return { status: 401, gstatus: 'UNAUTHENTICATED', message: 'missing x-goog-api-key header' };
  if (auth !== VALID_KEY) return { status: 401, gstatus: 'UNAUTHENTICATED', message: 'API key not valid' };
  if (!String(headers['content-type'] || '').includes('application/json')) {
    return { status: 400, gstatus: 'INVALID_ARGUMENT', message: 'content-type must be application/json' };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, gstatus: 'INVALID_ARGUMENT', message: 'body must be a JSON object' };
  }
  if (!Array.isArray(body.contents) || body.contents.length === 0 || !body.contents.every(validContent)) {
    return { status: 400, gstatus: 'INVALID_ARGUMENT', message: 'contents must be a non-empty array of Content objects' };
  }
  if (body.generationConfig !== undefined
    && (!body.generationConfig || typeof body.generationConfig !== 'object' || Array.isArray(body.generationConfig))) {
    return { status: 400, gstatus: 'INVALID_ARGUMENT', message: 'generationConfig must be an object' };
  }
  const m = /^\/v1beta\/models\/([^:]+):(generateContent|streamGenerateContent)$/.exec(path);
  if (!m) return { status: 404, gstatus: 'NOT_FOUND', message: `unknown endpoint ${path}` };
  if (decodeURIComponent(m[1]) !== MODEL) {
    return { status: 404, gstatus: 'NOT_FOUND', message: `model not found: ${m[1]}` };
  }
  if (m[2] === 'streamGenerateContent' && query.get('alt') !== 'sse') {
    return { status: 400, gstatus: 'INVALID_ARGUMENT', message: 'streamGenerateContent requires alt=sse' };
  }
  return { action: m[2] };
}

const REPLY = 'Simulated Gemini reply: mock validated your generateContent request.';
const USAGE = { promptTokenCount: 9, candidatesTokenCount: 12, totalTokenCount: 21 };

function candidate(text, finishReason) {
  return {
    content: { parts: [{ text }], role: 'model' },
    finishReason,
    index: 0,
    safetyRatings: [
      { category: 'HARM_CATEGORY_HARASSMENT', probability: 'NEGLIGIBLE', blocked: false },
    ],
  };
}

const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  let body = null;
  try { body = JSON.parse(raw); } catch { /* validated below */ }

  const url = new URL(req.url || '/', 'http://mock.local');
  const path = url.pathname;
  if (req.method !== 'POST') {
    sendError(res, 404, 'NOT_FOUND', `unknown endpoint ${req.method} ${path}`);
    return;
  }

  if (JSON.stringify(body?.contents || '').includes('SIMTEST_FORCE_429')) {
    sendError(res, 429, 'RESOURCE_EXHAUSTED', 'Resource exhausted. Please try again later.', { 'retry-after': '1' });
    return;
  }
  if (JSON.stringify(body?.contents || '').includes('SIMTEST_FORCE_400')) {
    sendError(res, 400, 'INVALID_ARGUMENT', 'Simulated upstream invalid argument.');
    return;
  }

  const result = validateRequest(req.headers, path, url.searchParams, body);
  if (result.status) {
    sendError(res, result.status, result.gstatus, result.message);
    return;
  }

  logRequest({ outcome: 'accepted', status: 200, method: req.method, path: req.url, headers: redactedHeaders(req.headers), requestBody: body });

  if (result.action === 'streamGenerateContent') {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
    const chunks = [];
    for (let i = 0; i < REPLY.length; i += 8) chunks.push(REPLY.slice(i, i + 8));
    for (const piece of chunks) {
      const payload = { candidates: [candidate(piece, '')], modelVersion: MODEL };
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    }
    const last = {
      candidates: [candidate('', 'STOP')],
      modelVersion: MODEL,
      usageMetadata: USAGE,
    };
    res.write(`data: ${JSON.stringify(last)}\n\n`);
    res.end();
    logRequest({ outcome: 'streamed', status: 200, responseEvents: [`candidate chunk x${chunks.length}`, 'final chunk with finishReason=STOP + usageMetadata'] });
    return;
  }

  const reply = {
    candidates: [candidate(REPLY, 'STOP')],
    modelVersion: MODEL,
    responseId: 'simtest-gemini-001',
    usageMetadata: USAGE,
  };
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(reply));
  logRequest({ outcome: 'responded', status: 200, responseBody: reply });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`gemini mock listening on http://127.0.0.1:${PORT}/v1beta/models/${MODEL}:generateContent`);
});
