// Q7b · retry re-selection exhaustion (F3) + F2 residual OpenAI faces (S3).
//
// Upstream QuantumNous/new-api @ 185e1e5:
//   controller/relay.go:203       bounded retry loop, re-selects per round.
//   controller/relay.go:346-352   re-selection failure on a retry is
//     get_channel_failed (SkipRetry): error branch renders
//     i18n/locales/en.yaml:40 "(retry): {{.Error}}", nil branch :41 "(retry)".
//   relaykit/types/error.go:54    get_channel_failed (≠ :81 model_not_found).
//   service/relay_error.go        budget exhaustion keeps the last upstream
//     error — it is NOT a get_channel_failed face.
//
// Local contract pinned here:
//   - F3 fires only when >=1 attempt ran and re-selection then found no
//     remaining channel (relayWithFailover decision
//     {retry:false, reason:'no_remaining_channel'}). Reachable locally when
//     every candidate is KV-cooled after a disable-worthy fault
//     (AUTO_DISABLE_CHANNEL=true + 401) — a plain 500 re-selects the same
//     channel via the fail-open third pick, so it stays on the legacy
//     budget-exhausted face (T4).
//   - F3: 503/new_api_error/get_channel_failed via the existing OpenAI shell,
//     reservation + rate lease released before rendering, never bill().
//   - S3: /v1/responses and tool-proxy pool faces gain code
//     channel:no_available_key (status/type/message unchanged).
//   - S4 (tasks underscore code channel_no_available_key) stays excluded.
//
// usage: node tests/test_q7b_retry_exhausted.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import worker from '../src/index.js';
import * as dbApi from '../src/db.js';
import { relayWithFailover } from '../src/channel_failover.js';
import {
  CHANNEL_NO_AVAILABLE_KEY_CODE, RETRY_EXHAUSTED_CODE, distributorExhaustion,
  isRetryExhaustedNoChannel, retryExhaustedFace, retryExhaustedMessage,
} from '../src/relay_exhaustion.js';

const here = dirname(fileURLToPath(import.meta.url));
const readSrc = (rel) => readFileSync(join(here, '..', rel), 'utf8');
const SCHEMA_SQL = readSrc('schema.sql');

let pass = 0; let fail = 0;
const failures = [];
async function t(name, fn) {
  try { await fn(); pass++; console.log(`ok ${pass + fail} - ${name}`); }
  catch (e) {
    fail++; failures.push([name, e]);
    console.log(`not ok ${pass + fail} - ${name}\n  ${e?.message || e}`);
  }
}

const WCTX = { waitUntil() {}, passThroughOnException() {} };
const CHAT_MODEL = 'gpt-4o-mini';

function mockKV() {
  const m = new Map();
  return {
    m,
    async put(k, v, opts) { m.set(k, { v, opts }); },
    async get(k) { return m.has(k) ? m.get(k).v : null; },
    async list({ prefix = '' } = {}) {
      return {
        keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
      };
    },
  };
}

async function fixture({ channels = [], envExtra = {} } = {}) {
  const DB = createFakeD1();
  DB._exec(SCHEMA_SQL);
  const env = { DB, JWT_SECRET: 'q7b-secret', APP_NAME: 'NewAPI', ...envExtra };
  DB.prepare(
    "INSERT INTO users (id,username,password_hash,group_name,quota,used_quota,request_count,created_at,updated_at) "
    + "VALUES (1,'q7b','x','default',1000000,0,0,1,1)"
  ).run();
  for (const ch of channels) {
    DB.prepare(
      `INSERT INTO channels (id,name,type,key,base_url,models,group_name,priority,weight,status,
        multi_key_mode,multi_key_status,created_at,updated_at)
       VALUES (?,?,?,?,?,?,'default',0,0,?,?,?,1,1)`
    ).bind(
      ch.id, ch.name || `q7b-ch-${ch.id}`, ch.type ?? 1, ch.key ?? 'sk-upstream',
      ch.base_url ?? 'https://upstream.test', ch.models ?? CHAT_MODEL, ch.status ?? 1,
      ch.multi_key_mode ?? 'random', ch.multi_key_status ?? '{}',
    ).run();
    for (const m of String(ch.models ?? CHAT_MODEL).split(',').map((s) => s.trim()).filter(Boolean)) {
      DB.prepare(
        'INSERT INTO abilities ("group",model,channel_id,enabled,priority,weight) VALUES (?,?,?, ?,0,0)'
      ).bind('default', m, ch.id, ch.abilityEnabled ?? (ch.status === 2 ? 0 : 1)).run();
    }
  }
  const { key, record } = await dbApi.createToken(DB, 1, {
    name: 'q7b', remain_quota: 0, unlimited_quota: true, model_limits: '',
  });
  return { DB, env, key, tokenId: record.id };
}

async function snapshot(DB, tokenId) {
  const u = await DB.prepare('SELECT quota, used_quota FROM users WHERE id = 1').first();
  const tk = await DB.prepare('SELECT remain_quota FROM tokens WHERE id = ?').bind(tokenId).first();
  const logs = await DB.prepare('SELECT COUNT(*) AS n FROM logs').first();
  return { quota: u.quota, used: u.used_quota, remain: tk.remain_quota, logs: logs.n };
}

async function relay(env, path, { key = '', headers = {}, body = {} } = {}) {
  const h = { 'content-type': 'application/json', ...headers };
  if (key) h.authorization = `Bearer ${key}`;
  const res = await worker.fetch(new Request(`http://gw.test${path}`, {
    method: 'POST', headers: h, body: JSON.stringify(body),
  }), env, WCTX);
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, data, text, headers: res.headers };
}

async function withFetch(impl, fn) {
  const prev = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url, init) => { calls++; return impl(url, init); };
  try { return { out: await fn(), calls }; }
  finally { globalThis.fetch = prev; }
}

const jsonUpstream = (status, payload) => async () => new Response(
  JSON.stringify(payload),
  { status, headers: { 'content-type': 'application/json' } },
);
const chatBody = (model = CHAT_MODEL) => ({ model, messages: [{ role: 'user', content: 'hi' }] });

const poolChannel = {
  id: 7, models: CHAT_MODEL, status: 1, key: 'k1\nk2',
  multi_key_status: JSON.stringify({ 0: { status: 2 }, 1: { status: 2 } }),
};

// ---------------------------------------------------------------- module ---

await t('T1 module: F3 constants, (retry) copy, face and single predicate', async () => {
  const face = retryExhaustedFace({ model: CHAT_MODEL, group: 'default', errorText: 'invalid api key' });
  assert.equal(face.status, 503);
  assert.equal(face.type, 'new_api_error');
  assert.equal(face.code, 'get_channel_failed');
  assert.equal(RETRY_EXHAUSTED_CODE, 'get_channel_failed');
  assert.equal(face.anthropicType, 'api_error');
  assert.equal(face.geminiStatus, 'UNAVAILABLE');
  assert.equal(
    face.message,
    `Failed to get available channel for model ${CHAT_MODEL} under group default (retry): invalid api key`,
  );
  assert.equal(
    retryExhaustedMessage(CHAT_MODEL, '', ''),
    `Failed to get available channel for model ${CHAT_MODEL} under group default (retry): no remaining channel`,
  );
  const f1 = distributorExhaustion({ model: CHAT_MODEL, group: 'default' });
  assert.notEqual(face.code, f1.code);
  assert.notEqual(face.message, f1.message);
  assert.ok(face.message.includes('(retry)') && !face.message.includes('(distributor)'));

  assert.equal(isRetryExhaustedNoChannel({ retry: false, reason: 'no_remaining_channel' }), true);
  assert.equal(isRetryExhaustedNoChannel({ retry: false, reason: 'attempt_budget_exhausted' }), false);
  assert.equal(isRetryExhaustedNoChannel({ retry: true, reason: 'no_remaining_channel' }), false);
  assert.equal(isRetryExhaustedNoChannel({ retry: false, reason: 'local_fault' }), false);
  assert.equal(isRetryExhaustedNoChannel(null), false);
  assert.equal(isRetryExhaustedNoChannel(undefined), false);
});

await t('T2-loop loop semantics: re-select null => no_remaining_channel; budget => exhausted', async () => {
  let picks = 0;
  const exhausted = await relayWithFailover({
    maxRetries: 2,
    selectAvailable: async () => (++picks === 1 ? { id: 1 } : null),
    attempt: async () => ({ status: 500, errorText: 'busy' }),
  });
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.attempts, 1);
  assert.equal(isRetryExhaustedNoChannel(exhausted.decision), true);

  let calls = 0;
  const budget = await relayWithFailover({
    maxRetries: 1,
    selectAvailable: async () => ({ id: 1 }),
    attempt: async () => { calls++; return { status: 500, errorText: 'busy' }; },
  });
  assert.equal(budget.decision.reason, 'attempt_budget_exhausted');
  assert.equal(isRetryExhaustedNoChannel(budget.decision), false);
  assert.equal(calls, 2);
});

// ------------------------------------------------------------- chat F3 ---

await t('T2 chat F3: cooled sole channel + 401 + retry => 503 get_channel_failed, no bill, 1 attempt', async () => {
  const kv = mockKV();
  const { DB, env, key, tokenId } = await fixture({
    channels: [{ id: 7, models: CHAT_MODEL, status: 1 }],
    envExtra: { RETRY_TIMES: '1', AUTO_DISABLE_CHANNEL: 'true', KV: kv },
  });
  const before = await snapshot(DB, tokenId);
  const { out: r, calls } = await withFetch(jsonUpstream(401, {
    error: { message: 'invalid api key', type: 'invalid_request_error', code: 'invalid_api_key' },
  }), () => relay(env, '/v1/chat/completions', { key, body: chatBody() }));
  assert.equal(r.status, 503, r.text);
  assert.equal(r.data.error.type, 'new_api_error', r.text);
  assert.equal(r.data.error.code, 'get_channel_failed', r.text);
  assert.ok(r.data.error.message.includes(
    `Failed to get available channel for model ${CHAT_MODEL} under group default (retry):`,
  ), r.text);
  assert.ok(r.data.error.message.includes('invalid api key'), r.text);
  assert.equal('param' in r.data.error, false, r.text);
  assert.equal(r.headers.get('x-newapi-attempts'), '1', r.text);
  assert.equal(calls, 1, 're-selection must not call upstream again');
  assert.ok(kv.m.has('ch:cool:7'), 'disable-worthy 401 must cool the channel — the F3 trigger');
  assert.deepEqual(await snapshot(DB, tokenId), before, 'quota wallets / consume logs must be unchanged');
});

await t('T3 F1 not stolen: first-pick exhaustion stays model_not_found even with retries armed', async () => {
  const { DB, env, key, tokenId } = await fixture({
    channels: [{ id: 7, models: CHAT_MODEL, status: 2 }],
    envExtra: { RETRY_TIMES: '2', AUTO_DISABLE_CHANNEL: 'true', KV: mockKV() },
  });
  const before = await snapshot(DB, tokenId);
  const { out: r, calls } = await withFetch(
    async () => { throw new Error('upstream must not be called in distributor face'); },
    () => relay(env, '/v1/chat/completions', { key, body: chatBody() }),
  );
  assert.equal(r.status, 503, r.text);
  assert.equal(r.data.error.code, 'model_not_found', r.text);
  assert.ok(r.data.error.message.includes('(distributor)'), r.text);
  assert.equal(calls, 0);
  assert.deepEqual(await snapshot(DB, tokenId), before);
});

await t('T4 budget exhausted: plain 500 re-selects same channel, legacy face (no get_channel_failed)', async () => {
  const { env, key } = await fixture({
    channels: [{ id: 7, models: CHAT_MODEL, status: 1 }],
    envExtra: { RETRY_TIMES: '1' },
  });
  const { out: r, calls } = await withFetch(jsonUpstream(500, {
    error: { message: 'upstream busy', type: 'server_error', code: 'upstream_busy' },
  }), () => relay(env, '/v1/chat/completions', { key, body: chatBody() }));
  assert.equal(calls, 2, 'fail-open re-selection retries the sole channel once');
  assert.equal(r.headers.get('x-newapi-attempts'), '2', r.text);
  assert.notEqual(r.data?.error?.code, 'get_channel_failed', r.text);
  assert.ok(!r.text.includes('get_channel_failed'), r.text);
});

await t('T5 default zero retries: 401 cools the channel but no re-selection, F3 does not fire', async () => {
  const kv = mockKV();
  const { env, key } = await fixture({
    channels: [{ id: 7, models: CHAT_MODEL, status: 1 }],
    envExtra: { AUTO_DISABLE_CHANNEL: 'true', KV: kv },
  });
  const { out: r, calls } = await withFetch(jsonUpstream(401, {
    error: { message: 'invalid api key', type: 'invalid_request_error', code: 'invalid_api_key' },
  }), () => relay(env, '/v1/chat/completions', { key, body: chatBody() }));
  assert.equal(calls, 1);
  assert.ok(kv.m.has('ch:cool:7'), 'cooldown still recorded');
  assert.notEqual(r.data?.error?.code, 'get_channel_failed', r.text);
  assert.ok(!r.text.includes('(retry):'), r.text);
});

// ------------------------------------------------- local faults unrobbed ---

await t('T6a noKey pool face unchanged: 503 service_unavailable + channel:no_available_key', async () => {
  const { DB, env, key, tokenId } = await fixture({
    channels: [poolChannel],
    envExtra: { RETRY_TIMES: '2', AUTO_DISABLE_CHANNEL: 'true', KV: mockKV() },
  });
  const before = await snapshot(DB, tokenId);
  const { out: r, calls } = await withFetch(
    async () => { throw new Error('upstream must not be called for exhausted pool'); },
    () => relay(env, '/v1/chat/completions', { key, body: chatBody() }),
  );
  assert.equal(r.status, 503, r.text);
  assert.equal(r.data.error.type, 'service_unavailable', r.text);
  assert.equal(r.data.error.code, CHANNEL_NO_AVAILABLE_KEY_CODE, r.text);
  assert.equal(calls, 0);
  assert.deepEqual(await snapshot(DB, tokenId), before);
});

await t('T6b baseUrlRejected face unchanged: 400, no fetch, no failover', async () => {
  const { env, key } = await fixture({
    channels: [{ id: 7, models: CHAT_MODEL, status: 1, base_url: 'http://127.0.0.1:8899/v1' }],
    envExtra: { RETRY_TIMES: '2', AUTO_DISABLE_CHANNEL: 'true', KV: mockKV() },
  });
  const { out: r, calls } = await withFetch(
    async () => { throw new Error('upstream must not be called for rejected base_url'); },
    () => relay(env, '/v1/chat/completions', { key, body: chatBody() }),
  );
  assert.equal(r.status, 400, r.text);
  assert.match(r.data.error.message, /channel base_url rejected/, r.text);
  assert.equal(calls, 0);
});

await t('T6c unknown model face unchanged: 400 unknown model', async () => {
  const { env, key } = await fixture({
    channels: [{ id: 7, models: CHAT_MODEL, status: 1 }],
    envExtra: { RETRY_TIMES: '2' },
  });
  const { out: r, calls } = await withFetch(
    async () => { throw new Error('upstream must not be called for unknown model'); },
    () => relay(env, '/v1/chat/completions', { key, body: chatBody('q7b-no-such-model') }),
  );
  assert.equal(r.status, 400, r.text);
  assert.ok(r.data.error.message.includes('unknown model: q7b-no-such-model'), r.text);
  assert.equal(calls, 0);
});

await t('T6d soft-error (HTTP 200 envelope) face unchanged: single attempt, no F3', async () => {
  const { env, key } = await fixture({
    channels: [{ id: 7, models: CHAT_MODEL, status: 1 }],
    envExtra: { RETRY_TIMES: '2', AUTO_DISABLE_CHANNEL: 'true', KV: mockKV() },
  });
  const { out: r, calls } = await withFetch(jsonUpstream(200, {
    error: { message: 'soft overloaded', code: 503 },
  }), () => relay(env, '/v1/chat/completions', { key, body: chatBody() }));
  assert.equal(calls, 1, 'soft errors never fail over');
  assert.notEqual(r.data?.error?.code, 'get_channel_failed', r.text);
  assert.ok(!r.text.includes('get_channel_failed'), r.text);
});

// ------------------------------------------------------------------- S3 ---

await t('T7a S3 /v1/responses pool face gains channel:no_available_key', async () => {
  const { DB, env, key, tokenId } = await fixture({ channels: [poolChannel] });
  const before = await snapshot(DB, tokenId);
  const { out: r, calls } = await withFetch(
    async () => { throw new Error('upstream must not be called for exhausted pool'); },
    () => relay(env, '/v1/responses', { key, body: { model: CHAT_MODEL, input: 'hi' } }),
  );
  assert.equal(r.status, 503, r.text);
  assert.equal(r.data.error.type, 'service_unavailable', r.text);
  assert.equal(r.data.error.code, CHANNEL_NO_AVAILABLE_KEY_CODE, r.text);
  assert.match(r.data.error.message, /没有可用密钥/, r.text);
  assert.equal(calls, 0);
  assert.deepEqual(await snapshot(DB, tokenId), before);
});

await t('T7b S3 tool-proxy pool face gains channel:no_available_key', async () => {
  const { DB, env, key, tokenId } = await fixture({ channels: [poolChannel] });
  const before = await snapshot(DB, tokenId);
  const { out: r, calls } = await withFetch(
    async () => { throw new Error('upstream must not be called for exhausted pool'); },
    () => relay(env, '/v1/tools/search', { key, body: { model: CHAT_MODEL, query: 'hi' } }),
  );
  assert.equal(r.status, 503, r.text);
  assert.equal(r.data.error.type, 'service_unavailable', r.text);
  assert.equal(r.data.error.code, CHANNEL_NO_AVAILABLE_KEY_CODE, r.text);
  assert.match(r.data.error.message, /没有可用密钥/, r.text);
  assert.equal(calls, 0);
  assert.deepEqual(await snapshot(DB, tokenId), before);
});

// ---------------------------------------------------------------- static ---

await t('T8 static: F3 gate after F1 and before unknown/echo, release-first; S3 sites; S4 excluded', () => {
  const src = readSrc('src/index.js');
  const f1 = src.indexOf('isDistributorExhausted(rr.noChannel');
  const f3 = src.indexOf('isRetryExhaustedNoChannel(rr.decision)');
  const unknownAt = src.indexOf('if (out.localError || (rr.noChannel && !modelPriced))');
  const echoAt = src.indexOf('const echo = rr.noChannel || out.echo;');
  assert.ok(f1 > 0 && f3 > f1, 'F3 gate must follow the F1 gate');
  assert.ok(unknownAt > f3, 'F3 gate must precede the unknown-model face');
  assert.ok(echoAt > f3, 'F3 gate must precede the echo face');
  const block = src.slice(f3, src.indexOf('unknown model', f3));
  const releaseAt = block.indexOf('await releaseReservation()');
  const rateAt = block.indexOf('await rateLease?.fail()');
  const returnAt = block.indexOf('return relayErrorEnvelope(face.message');
  assert.ok(releaseAt > 0 && rateAt > releaseAt && returnAt > rateAt,
    'failure cleanup (reservation + rate lease) must precede the F3 return');

  assert.ok(src.includes(
    "return relayErrorEnvelope(`渠道 ${channelLabel} 没有可用密钥`, 'service_unavailable', 503, headers, CHANNEL_NO_AVAILABLE_KEY_CODE);",
  ), '/v1/responses pool face must carry the F2 code');
  assert.ok(src.includes(
    "return tpErr(`渠道 ${channelLabel} 没有可用密钥`, 503, 'service_unavailable', CHANNEL_NO_AVAILABLE_KEY_CODE);",
  ), 'tool-proxy pool face must carry the F2 code');

  for (const rel of ['src/tasks/service.js', 'src/tasks/protocol_engine.js']) {
    const tasks = readSrc(rel);
    assert.equal(tasks.includes('channel:no_available_key'), false, `${rel} must not gain the colon code (S4)`);
    assert.equal(tasks.includes('channel_no_available_key'), false, `${rel} must not gain the underscore code (S4)`);
  }
});

// ---------------------------------------------------------------- report ---

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) {
  for (const [name, e] of failures) console.error(`FAIL ${name}\n  ${e?.stack || e}`);
  process.exit(1);
}
