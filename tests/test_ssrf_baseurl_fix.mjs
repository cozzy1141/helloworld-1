// GAP-020 (C3/C4) — channel.base_url is SSRF-validated on the chat relay path.
//   node tests/test_ssrf_baseurl_fix.mjs
//
// The chat path (/v1/chat/completions) does not run runRelayPipeline; it
// resolves the upstream through channel_failover.channelContext(). Before this
// fix a stored channel.base_url reached fetch() unchecked, so a malicious or
// mistyped row could make the Worker call 127.0.0.1 / cloud metadata /
// file:// URLs. This suite drives the *real* Worker entry, the real D1 schema
// (node:sqlite) and a fetch spy — no provider is ever contacted.
//
// IMPORTANT: run with the DEFAULT environment. SSRF_ALLOW_PRIVATE_IP=1 makes
// the private-IP assertions vacuous (they would be false green), so this file
// refuses to run with that flag set.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import * as db from '../src/db.js';
import * as failover from '../src/channel_failover.js';
import worker from '../src/index.js';

let pass = 0, fail = 0;
const failures = [];
async function t(name, fn) {
  try { await fn(); pass++; console.log(`  ok  - ${name}`); }
  catch (e) {
    fail++;
    failures.push({ name, message: e.stderr || e.message });
    console.log(`  NOT OK - ${name} :: ${String(e.message).split('\n').slice(0, 3).join(' | ')}`);
  }
}

if (String(process.env.SSRF_ALLOW_PRIVATE_IP || '').toLowerCase() === 'true'
  || process.env.SSRF_ALLOW_PRIVATE_IP === '1') {
  console.error('FATAL: SSRF_ALLOW_PRIVATE_IP is set — this suite must run with the default env.');
  process.exit(2);
}

const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const JWT = 'dev-only-insecure-secret-change-me';
const MODEL = 'gpt-4o-mini';

async function world({ channels = [], env: extraEnv = {} } = {}) {
  const DB = createFakeD1();
  DB._exec(SCHEMA);
  const user = await db.createUser(DB, { username: 'ssrf-t', password_hash: 'x', quota: 10_000_000 });
  const { key } = await db.createToken(DB, user.id, {
    name: 'ssrf', remain_quota: -1, unlimited_quota: true, model_limits: '', allow_ips: '',
  });
  const rows = [];
  for (const c of channels) rows.push(await db.createChannel(DB, c));
  const calls = [];
  // The only upstream the Worker can reach in this suite: a canned 200.
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', headers: init.headers || {} });
    return new Response(JSON.stringify({
      id: 'chatcmpl-spy', object: 'chat.completion', created: 1, model: MODEL,
      choices: [{ index: 0, message: { role: 'assistant', content: 'spy' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const env = { DB, JWT_SECRET: JWT, UPSTREAM_BASE_URL: '', ...extraEnv };
  async function chat(body = {}) {
    const req = new Request('https://gw.test/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], ...body }),
    });
    const res = await worker.fetch(req, env, { waitUntil() {}, passThroughOnException() {} });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* plain body */ }
    return { res, status: res.status, text, json, headers: res.headers };
  }
  return { DB, user, key, rows, calls, env, chat };
}
const evil = (base_url, over = {}) => ({
  name: 'evil', type: 1, key: 'sk-up', base_url, models: MODEL,
  group_name: 'default', weight: 0, priority: 10, status: 1, model_mapping: '', remark: '', ...over,
});

function assertRejected(out, calls, label) {
  assert.equal(out.status, 400, `${label}: status ${out.status} body=${out.text.slice(0, 200)}`);
  assert.match(out.text, /channel base_url rejected/, `${label}: body=${out.text.slice(0, 200)}`);
  assert.equal(calls.length, 0, `${label}: upstream fetch attempted -> ${JSON.stringify(calls)}`);
}

console.log('== C4: malicious channel.base_url is rejected before any fetch ==');

await t('127.0.0.1:8899 is rejected (400, zero fetch)', async () => {
  const w = await world({ channels: [evil('http://127.0.0.1:8899/v1')] });
  const out = await w.chat();
  assertRejected(out, w.calls, 'loopback');
});

await t('169.254.169.254 (cloud metadata) is rejected', async () => {
  const w = await world({ channels: [evil('http://169.254.169.254/latest')] });
  assertRejected(await w.chat(), w.calls, 'metadata');
});

await t('file:// is rejected', async () => {
  const w = await world({ channels: [evil('file:///etc/passwd')] });
  assertRejected(await w.chat(), w.calls, 'file');
});

await t('[::1] and localhost are rejected', async () => {
  for (const base of ['http://[::1]:8899/v1', 'http://localhost:8899/v1']) {
    const w = await world({ channels: [evil(base)] });
    assertRejected(await w.chat(), w.calls, base);
  }
});

console.log('== C4: legitimate upstreams are not false-positived ==');

await t('public base_url still relays (200)', async () => {
  const w = await world({ channels: [evil('https://api.openai.com/v1')] });
  const out = await w.chat();
  assert.equal(out.status, 200, out.text.slice(0, 200));
  assert.equal(w.calls.length, 1, JSON.stringify(w.calls));
  assert.equal(w.calls[0].url, 'https://api.openai.com/v1/v1/chat/completions');
});

await t('operator env.UPSTREAM_BASE_URL (private) stays allowed', async () => {
  const w = await world({ env: { UPSTREAM_BASE_URL: 'http://127.0.0.1:8899/v1', UPSTREAM_API_KEY: 'sk-env' } });
  const out = await w.chat();
  assert.equal(out.status, 200, out.text.slice(0, 200));
  assert.equal(w.calls.length, 1, JSON.stringify(w.calls));
  assert.match(w.calls[0].url, /^http:\/\/127\.0\.0\.1:8899\/v1\//);
});

await t('self-hosted gateway on a public domain still relays (200)', async () => {
  const w = await world({ channels: [evil('https://gw.eu.mycorp-gateway.example.com/v1')] });
  const out = await w.chat();
  assert.equal(out.status, 200, out.text.slice(0, 200));
  assert.equal(w.calls.length, 1, JSON.stringify(w.calls));
});

console.log('== C4: a rejected base_url never fails over / degrades ==');

await t('bad channel first + good channel second: exactly one attempt, no fetch', async () => {
  const w = await world({
    channels: [evil('http://127.0.0.1:8899/v1', { priority: 10 }), evil('https://api.openai.com/v1', { name: 'good', priority: 5 })],
    env: { RETRY_TIMES: '2', AUTO_DISABLE_CHANNEL: 'true' },
  });
  const out = await w.chat();
  assertRejected(out, w.calls, 'failover');
  assert.equal(out.headers.get('x-newapi-attempts'), '1', 'only one attempt may run');
  // The rejected channel is a local config fault: it must not be cooled down
  // (and the healthy channel must not inherit a sentinel attempt).
  const rows = await w.DB.prepare('SELECT id, status FROM channels ORDER BY id').all();
  assert.equal(rows.results.length, 2);
  assert.deepEqual(rows.results.map((r) => Number(r.status)), [1, 1]);
});

console.log('== channelContext carries the rejection (unit) ==');

await t('channelContext rejects a channel base_url but allows env fallback', () => {
  const bad = failover.channelContext(
    { id: 1, name: 'c', base_url: 'http://127.0.0.1:8899/v1' }, MODEL, {});
  assert.ok(bad.baseUrlRejected, 'channel base_url must be rejected');
  assert.equal(typeof bad.baseUrlRejected, 'string');
  const envOnly = failover.channelContext(
    { id: 'direct', name: 'direct', base_url: 'http://127.0.0.1:8899/v1' }, MODEL,
    { UPSTREAM_BASE_URL: 'http://127.0.0.1:8899/v1' });
  // The synthetic direct channel is built from env.UPSTREAM_BASE_URL; the
  // operator-controlled fallback must stay allowed.
  assert.equal(envOnly.baseUrlRejected, '');
  const ok = failover.channelContext(
    { id: 2, name: 'c', base_url: 'https://api.openai.com/v1' }, MODEL, {});
  assert.equal(ok.baseUrlRejected, '');
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
  for (const f of failures) console.log(`FAILED: ${f.name}\n  ${f.message}`);
  process.exitCode = 1;
}
