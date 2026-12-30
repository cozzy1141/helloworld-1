// End-to-end simulated channel test for newapi type 14 (Anthropic) / type 24
// (Gemini). Boots two documented-contract mock upstreams, then drives the REAL
// Worker relay (src/index.js worker.fetch) through an in-process D1 fixture.
//
// No production config, no D1 production writes, no real keys, no offline echo:
// every request must pass the mock's documented request validation.
//
// run: node tests/simtest/run_simtest.mjs
// evidence: /tmp/lane-newapi-errfix/simtest-evidence.json + mock *.jsonl

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import worker from '../../src/index.js';
import * as dbApi from '../../src/db.js';
import { createFakeD1 } from '../fake_d1_node_sqlite.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SCHEMA_SQL = readFileSync(join(here, '..', '..', 'schema.sql'), 'utf8');
const TMP = process.env.SIMTEST_TMP || '/tmp/lane-newapi-errfix';
mkdirSync(TMP, { recursive: true });

const ANTH_PORT = 8788;
const GEM_PORT = 8789;
const ANTH_KEY = 'sk-ant-simtest-valid';
const GEM_KEY = 'simtest-google-valid';
const ANTH_LOG = join(TMP, 'mock_anthropic_requests.jsonl');
const GEM_LOG = join(TMP, 'mock_gemini_requests.jsonl');
for (const f of [ANTH_LOG, GEM_LOG]) writeFileSync(f, '');

const WCTX = { waitUntil() {}, passThroughOnException() {} };
const CLAUDE_MODEL = 'claude-sonnet-4-20250514';
const GEMINI_MODEL = 'gemini-2.5-pro';

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host: '127.0.0.1', port });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
    s.setTimeout(500, () => { s.destroy(); resolve(false); });
  });
}
async function startMock(label, script, port, key, log) {
  const child = spawn(process.execPath, [join(here, script)], {
    env: {
      ...process.env,
      SIMTEST_ANTHROPIC_PORT: String(ANTH_PORT),
      SIMTEST_GEMINI_PORT: String(GEM_PORT),
      SIMTEST_ANTHROPIC_KEY: ANTH_KEY,
      SIMTEST_GEMINI_KEY: GEM_KEY,
      SIMTEST_LOG: log,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => process.stdout.write(`[${label}] ${d}`));
  child.stderr.on('data', (d) => process.stderr.write(`[${label}] ${d}`));
  for (let i = 0; i < 60; i += 1) {
    if (await portOpen(port)) return child;
    await sleep(100);
  }
  child.kill();
  throw new Error(`${label} mock did not start on port ${port}`);
}

async function fixture({ upstream, anthropicKey = ANTH_KEY, geminiKey = GEM_KEY }) {
  const DB = createFakeD1();
  DB._exec(SCHEMA_SQL);
  const env = {
    DB, JWT_SECRET: 'simtest-secret', APP_NAME: 'NewAPI',
    UPSTREAM_BASE_URL: upstream, // channel.base_url is empty in both channels
  };
  DB.prepare(
    'INSERT INTO users (id,username,password_hash,group_name,quota,used_quota,request_count,created_at,updated_at) '
    + "VALUES (1,'simtest','x','default',1000000,0,0,1,1)"
  ).run();
  const channels = [
    { id: 14, type: 14, key: anthropicKey, models: CLAUDE_MODEL },
    { id: 24, type: 24, key: geminiKey, models: GEMINI_MODEL },
  ];
  for (const ch of channels) {
    DB.prepare(
      `INSERT INTO channels (id,name,type,key,base_url,models,group_name,priority,weight,status,
        multi_key_mode,multi_key_status,created_at,updated_at)
       VALUES (?,?,?,?,?,?,'default',0,0,1,'random','{}',1,1)`
    ).bind(ch.id, `simtest-${ch.type}`, ch.type, ch.key, '', ch.models).run();
    DB.prepare(
      'INSERT INTO abilities ("group",model,channel_id,enabled,priority,weight) VALUES (?,?,?,1,0,0)'
    ).bind('default', ch.models, ch.id).run();
  }
  const { key: tokenKey } = await dbApi.createToken(DB, 1, {
    name: 'simtest', remain_quota: 0, unlimited_quota: true, model_limits: '',
  });
  return { env, tokenKey };
}

function redact(h) {
  const out = {};
  for (const [k, v] of Object.entries(h || {})) {
    if (['x-api-key', 'x-goog-api-key', 'authorization'].includes(String(k).toLowerCase())) out[k] = '<token>';
    else out[k] = v;
  }
  return out;
}

async function relay(env, path, { tokenKey, body, extraHeaders = {} }) {
  const headers = { 'content-type': 'application/json', ...extraHeaders };
  if (tokenKey) headers.authorization = `Bearer ${tokenKey}`;
  if (path.startsWith('/v1/messages')) headers['x-api-key'] = tokenKey;
  if (path.startsWith('/v1beta/models')) headers['x-goog-api-key'] = tokenKey;
  const res = await worker.fetch(new Request(`http://gw.test${path}`, {
    method: 'POST', headers, body: JSON.stringify(body),
  }), env, WCTX);
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* SSE or plain text */ }
  return {
    status: res.status,
    contentType: res.headers.get('content-type') || '',
    retryAfter: res.headers.get('retry-after') || '',
    text, data,
    responseHeaders: Object.fromEntries(res.headers.entries()),
  };
}

function logLines(file) {
  try { return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); }
  catch { return []; }
}

// Reassemble the text a real SDK would see from SSE frames.
function streamedText(sse, kind) {
  let text = '';
  for (const line of sse.split('\n')) {
    if (!line.startsWith('data: ')) continue;
    try {
      const p = JSON.parse(line.slice(6));
      if (kind === 'anthropic') {
        if (p.type === 'content_block_delta' && p.delta?.type === 'text_delta') text += p.delta.text || '';
      } else {
        for (const c of p.candidates || []) {
          for (const part of c.content?.parts || []) text += part.text || '';
        }
      }
    } catch { /* ignore non-JSON frames */ }
  }
  return text;
}

const evidence = [];
let pass = 0; let fail = 0;
async function test(name, fn) {
  let ctx = {};
  const beforeA = logLines(ANTH_LOG).length;
  const beforeG = logLines(GEM_LOG).length;
  try {
    const detail = await fn(ctx);
    const upstream = {
      anthropic: logLines(ANTH_LOG).slice(beforeA),
      gemini: logLines(GEM_LOG).slice(beforeG),
    };
    evidence.push({ name, result: 'PASS', ...detail, upstream });
    pass += 1;
    console.log(`PASS ${name}`);
  } catch (e) {
    const upstream = {
      anthropic: logLines(ANTH_LOG).slice(beforeA),
      gemini: logLines(GEM_LOG).slice(beforeG),
    };
    evidence.push({ name, result: 'FAIL', error: String(e?.stack || e), detail: ctx.detail, upstream });
    fail += 1;
    console.log(`FAIL ${name}: ${e?.message || e}`);
  }
}

const anthBase = `http://127.0.0.1:${ANTH_PORT}`;
const gemBase = `http://127.0.0.1:${GEM_PORT}`;
const claudeBody = (extra = {}) => ({
  model: CLAUDE_MODEL, max_tokens: 64,
  messages: [{ role: 'user', content: 'hello from simtest' }], ...extra,
});
const geminiBody = (extra = {}) => ({
  contents: [{ role: 'user', parts: [{ text: 'hello from simtest' }] }],
  generationConfig: { maxOutputTokens: 128 }, ...extra,
});

const mocks = [
  await startMock('anthropic', 'mock_anthropic.mjs', ANTH_PORT, ANTH_KEY, ANTH_LOG),
  await startMock('gemini', 'mock_gemini.mjs', GEM_PORT, GEM_KEY, GEM_LOG),
];
try {
  // ---------------------------------------------------------- Claude cases --
  await test('CLAUDE-01 non-stream happy path', async () => {
    const { env, tokenKey } = await fixture({ upstream: anthBase });
    const request = { path: '/v1/messages', body: claudeBody(), headers: { 'anthropic-version': '2023-06-01' } };
    const r = await relay(env, request.path, { tokenKey, body: request.body, extraHeaders: request.headers });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data?.type, 'message', r.text);
    assert.equal(r.data?.content?.[0]?.type, 'text', r.text);
    assert.match(r.data?.content?.[0]?.text || '', /Simulated Anthropic reply/, r.text);
    assert.equal(r.data?.usage?.input_tokens, 11, r.text);
    assert.equal(r.data?.usage?.output_tokens, 7, r.text);
    return { request: { ...request, headers: redact(request.headers) }, response: { status: r.status, contentType: r.contentType, body: r.data } };
  });

  await test('CLAUDE-02 streaming happy path', async () => {
    const { env, tokenKey } = await fixture({ upstream: anthBase });
    const request = { path: '/v1/messages', body: claudeBody({ stream: true }), headers: { 'anthropic-version': '2023-06-01' } };
    const r = await relay(env, request.path, { tokenKey, body: request.body, extraHeaders: request.headers });
    assert.equal(r.status, 200, r.text);
    assert.match(r.contentType, /text\/event-stream/, r.text);
    for (const ev of ['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']) {
      assert.match(r.text, new RegExp(`event: ${ev}`), `missing ${ev}: ${r.text.slice(0, 500)}`);
    }
    const assembled = streamedText(r.text, 'anthropic');
    assert.match(assembled, /Simulated Anthropic reply/, r.text);
    assert.match(r.text, /"output_tokens":7/, r.text);
    return { request: { ...request, headers: redact(request.headers) }, response: { status: r.status, contentType: r.contentType, assembledText: assembled, sseFrames: r.text.match(/event: [a-z_]+/g) || [], sseBytes: r.text.length } };
  });

  await test('CLAUDE-03 invalid request (missing max_tokens) => 400', async (ctx) => {
    const { env, tokenKey } = await fixture({ upstream: anthBase });
    const body = { model: CLAUDE_MODEL, messages: [{ role: 'user', content: 'no max_tokens' }] };
    const request = { path: '/v1/messages', body, headers: { 'anthropic-version': '2023-06-01' } };
    const r = await relay(env, request.path, { tokenKey, body, extraHeaders: request.headers });
    assert.equal(r.data?.type, 'error', r.text);
    assert.equal(r.data?.error?.type, 'invalid_request_error', r.text);
    assert.match(r.data?.error?.message || '', /max_tokens/, r.text);
    const detail = {
      request: { ...request, headers: redact(request.headers) },
      response: { status: r.status, contentType: r.contentType, body: r.data },
      expectation: 'Anthropic docs: HTTP 400 invalid_request_error',
      note: `upstream mock returned 400; newapi client saw HTTP ${r.status}`,
    };
    ctx.detail = detail;
    assert.equal(r.status, 400, `upstream 400 must stay 400; got ${r.status}: ${r.text}`);
    return detail;
  });

  await test('CLAUDE-04 bad upstream key => 401', async (ctx) => {
    const { env, tokenKey } = await fixture({ upstream: anthBase, anthropicKey: 'sk-ant-simtest-BAD' });
    const request = { path: '/v1/messages', body: claudeBody(), headers: { 'anthropic-version': '2023-06-01' } };
    const r = await relay(env, request.path, { tokenKey, body: request.body, extraHeaders: request.headers });
    assert.equal(r.data?.error?.type, 'authentication_error', r.text);
    const detail = {
      request: { ...request, headers: redact(request.headers) },
      response: { status: r.status, contentType: r.contentType, body: r.data },
      expectation: 'Anthropic docs: HTTP 401 authentication_error',
      note: `upstream mock returned 401; newapi client saw HTTP ${r.status}`,
    };
    ctx.detail = detail;
    assert.equal(r.status, 401, `upstream 401 must stay 401; got ${r.status}: ${r.text}`);
    return detail;
  });

  await test('CLAUDE-05 upstream 429 rate limit', async (ctx) => {
    const { env, tokenKey } = await fixture({ upstream: anthBase });
    const body = claudeBody({ messages: [{ role: 'user', content: 'SIMTEST_FORCE_429' }] });
    const request = { path: '/v1/messages', body, headers: { 'anthropic-version': '2023-06-01' } };
    const r = await relay(env, request.path, { tokenKey, body, extraHeaders: request.headers });
    assert.equal(r.data?.error?.type, 'rate_limit_error', r.text);
    const detail = {
      request: { ...request, headers: redact(request.headers) },
      response: { status: r.status, contentType: r.contentType, body: r.data, retryAfter: r.retryAfter },
      expectation: 'Anthropic docs: HTTP 429 rate_limit_error (+ retry-after)',
      note: `upstream mock returned 429 + retry-after:1; newapi client saw HTTP ${r.status}, retry-after='${r.retryAfter}'`,
    };
    ctx.detail = detail;
    assert.equal(r.status, 429, `upstream 429 must stay 429; got ${r.status}: ${r.text}`);
    assert.equal(r.retryAfter, '1', `retry-after header must be preserved; got '${r.retryAfter}'`);
    return detail;
  });

  await test('CLAUDE-06 streaming upstream 400 (error swallowed into empty SSE)', async (ctx) => {
    const { env, tokenKey } = await fixture({ upstream: anthBase });
    const body = { model: CLAUDE_MODEL, stream: true, messages: [{ role: 'user', content: 'no max_tokens on stream' }] };
    const request = { path: '/v1/messages', body, headers: { 'anthropic-version': '2023-06-01' } };
    const r = await relay(env, request.path, { tokenKey, body, extraHeaders: request.headers });
    const detail = {
      request: { ...request, headers: redact(request.headers) },
      response: { status: r.status, contentType: r.contentType, sse: r.text.slice(0, 800) },
      expectation: 'Anthropic docs: HTTP 400 invalid_request_error error envelope',
      note: `upstream mock returned 400; newapi client saw HTTP ${r.status} with ${r.text.includes('invalid_request_error') ? 'error envelope' : 'empty message SSE'}`,
    };
    ctx.detail = detail;
    assert.equal(r.status, 400, `upstream 400 must stay 400; got ${r.status}: ${r.text.slice(0, 300)}`);
    assert.equal(r.data?.error?.type, 'invalid_request_error', r.text);
    assert.doesNotMatch(r.contentType, /event-stream/, 'upstream error must not be an SSE success stream');
    // Regression guard: a rejected stream releases its reservation instead of
    // settling a consumption log/debiting the wallet with fallback usage.
    const consumeLogs = (await env.DB.prepare('SELECT id, quota FROM logs WHERE user_id = 1 AND type = 2').all()).results || [];
    assert.equal(consumeLogs.length, 0, `streaming upstream error must not be billed: ${JSON.stringify(consumeLogs)}`);
    const wallet = await env.DB.prepare('SELECT quota, used_quota FROM users WHERE id = 1').first();
    assert.equal(wallet?.quota, 1000000, `streaming upstream error must not debit quota: ${JSON.stringify(wallet)}`);
    assert.equal(wallet?.used_quota, 0, `streaming upstream error must not record usage: ${JSON.stringify(wallet)}`);
    return detail;
  });

  // ----------------------------------------------------------- Gemini cases --
  await test('GEMINI-01 non-stream happy path', async () => {
    const { env, tokenKey } = await fixture({ upstream: gemBase });
    const path = `/v1beta/models/${GEMINI_MODEL}:generateContent`;
    const request = { path, body: geminiBody() };
    const r = await relay(env, path, { tokenKey, body: request.body });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.data?.candidates?.[0]?.content?.parts?.[0]?.text?.includes('Simulated Gemini reply'), true, r.text);
    assert.equal(r.data?.candidates?.[0]?.finishReason, 'STOP', r.text);
    assert.ok(r.data?.usageMetadata?.promptTokenCount > 0, r.text);
    return { request: { ...request, headers: { 'x-goog-api-key': '<token>' } }, response: { status: r.status, contentType: r.contentType, body: r.data } };
  });

  await test('GEMINI-02 streaming happy path', async () => {
    const { env, tokenKey } = await fixture({ upstream: gemBase });
    const path = `/v1beta/models/${GEMINI_MODEL}:streamGenerateContent`;
    const request = { path, body: geminiBody() };
    const r = await relay(env, path, { tokenKey, body: request.body });
    assert.equal(r.status, 200, r.text);
    assert.match(r.contentType, /text\/event-stream/, r.text);
    assert.match(r.text, /^data: /m, r.text);
    assert.match(r.text, /"finishReason":"STOP"/, r.text);
    const assembled = streamedText(r.text, 'gemini');
    assert.match(assembled, /Simulated Gemini reply/, r.text);
    assert.match(r.text, /"usageMetadata"/, r.text);
    return { request: { ...request, headers: { 'x-goog-api-key': '<token>' } }, response: { status: r.status, contentType: r.contentType, assembledText: assembled, sseBytes: r.text.length, sseFrames: (r.text.match(/^data: /gm) || []).length, firstFrame: r.text.slice(0, 260), lastFrame: r.text.slice(-260) } };
  });

  await test('GEMINI-03 invalid request (missing contents) => 400', async () => {
    const { env, tokenKey } = await fixture({ upstream: gemBase });
    const path = `/v1beta/models/${GEMINI_MODEL}:generateContent`;
    const body = { generationConfig: { maxOutputTokens: 32 } };
    const request = { path, body };
    const r = await relay(env, path, { tokenKey, body });
    assert.equal(r.status, 400, r.text);
    assert.equal(r.data?.error?.code, 400, r.text);
    assert.equal(r.data?.error?.status, 'INVALID_ARGUMENT', r.text);
    assert.match(r.data?.error?.message || '', /contents/, r.text);
    return { request: { ...request, headers: { 'x-goog-api-key': '<token>' } }, response: { status: r.status, contentType: r.contentType, body: r.data } };
  });

  await test('GEMINI-06 upstream 400 passthrough (mock INVALID_ARGUMENT)', async () => {
    const { env, tokenKey } = await fixture({ upstream: gemBase });
    const path = `/v1beta/models/${GEMINI_MODEL}:generateContent`;
    const body = geminiBody({ contents: [{ role: 'user', parts: [{ text: 'SIMTEST_FORCE_400' }] }] });
    const request = { path, body };
    const r = await relay(env, path, { tokenKey, body });
    assert.equal(r.status, 400, r.text);
    assert.equal(r.data?.error?.code, 400, r.text);
    assert.equal(r.data?.error?.status, 'INVALID_ARGUMENT', r.text);
    assert.match(r.data?.error?.message || '', /Simulated upstream invalid argument/, r.text);
    return { request: { ...request, headers: { 'x-goog-api-key': '<token>' } }, response: { status: r.status, contentType: r.contentType, body: r.data } };
  });

  await test('GEMINI-04 bad upstream key => 401', async () => {
    const { env, tokenKey } = await fixture({ upstream: gemBase, geminiKey: 'simtest-google-BAD' });
    const path = `/v1beta/models/${GEMINI_MODEL}:generateContent`;
    const request = { path, body: geminiBody() };
    const r = await relay(env, path, { tokenKey, body: request.body });
    assert.equal(r.status, 401, r.text);
    assert.equal(r.data?.error?.status, 'UNAUTHENTICATED', r.text);
    return { request: { ...request, headers: { 'x-goog-api-key': '<token>' } }, response: { status: r.status, contentType: r.contentType, body: r.data } };
  });

  await test('GEMINI-05 upstream 429 rate limit', async () => {
    const { env, tokenKey } = await fixture({ upstream: gemBase });
    const path = `/v1beta/models/${GEMINI_MODEL}:generateContent`;
    const body = geminiBody({ contents: [{ role: 'user', parts: [{ text: 'SIMTEST_FORCE_429' }] }] });
    const request = { path, body };
    const r = await relay(env, path, { tokenKey, body });
    assert.equal(r.status, 429, r.text);
    assert.equal(r.data?.error?.status, 'RESOURCE_EXHAUSTED', r.text);
    assert.equal(r.retryAfter, '1', r.text);
    return { request: { ...request, headers: { 'x-goog-api-key': '<token>' } }, response: { status: r.status, contentType: r.contentType, body: r.data, retryAfter: r.retryAfter } };
  });
} finally {
  for (const m of mocks) m.kill();
}

const summary = {
  at: new Date().toISOString(),
  branch: 'investigate/newapi-key-simtest-20261211',
  commit: 'a14b72b8240f296b53344160cb0fa336cf82c8a3',
  total: pass + fail, pass, fail,
  evidence,
};
writeFileSync(join(TMP, 'simtest-evidence.json'), JSON.stringify(summary, null, 2));
appendFileSync(join(TMP, 'simtest-summary.txt'), `${summary.at} pass=${pass} fail=${fail}\n`);
console.log(`\nSUMMARY pass=${pass} fail=${fail} evidence=${join(TMP, 'simtest-evidence.json')}`);
process.exitCode = fail ? 1 : 0;
