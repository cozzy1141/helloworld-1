// Regression test for NEWAPI-ANTHROPIC-ERRFIX-20261211.
//
// Drives the real Worker relay (src/index.js worker.fetch) against the
// documented Anthropic mock and asserts two things the simtest harness had
// previously missed:
//   1. a non-2xx upstream reply keeps its HTTP status on the Anthropic path;
//   2. a non-2xx reply to a streaming request is relayed as the provider's
//      error envelope and is NEVER settled/billed (no consumption log, no
//      quota debit).
//
// No real keys, no production config/D1/Cloudflare resources are used.
// run: node tests/simtest/test_anthropic_error_regression.mjs

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import worker from '../../src/index.js';
import * as dbApi from '../../src/db.js';
import { createFakeD1 } from '../fake_d1_node_sqlite.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const TMP = process.env.SIMTEST_TMP || '/tmp/lane-newapi-errfix';
mkdirSync(TMP, { recursive: true });
const PORT = Number(process.env.SIMTEST_REGRESSION_PORT || 8790);
const ANTH_KEY = 'sk-ant-regression-valid';
const LOG = join(TMP, 'anthropic_error_regression_requests.jsonl');
const SCHEMA_SQL = readFileSync(join(here, '..', '..', 'schema.sql'), 'utf8');
const MODEL = 'claude-sonnet-4-20250514';
const WCTX = { waitUntil() {}, passThroughOnException() {} };
writeFileSync(LOG, '');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host: '127.0.0.1', port });
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
    s.setTimeout(500, () => { s.destroy(); resolve(false); });
  });
}

async function fixture(upstream) {
  const DB = createFakeD1();
  DB._exec(SCHEMA_SQL);
  const env = { DB, JWT_SECRET: 'regression-secret', APP_NAME: 'NewAPI', UPSTREAM_BASE_URL: upstream };
  DB.prepare(
    'INSERT INTO users (id,username,password_hash,group_name,quota,used_quota,request_count,created_at,updated_at) '
    + "VALUES (1,'regression','x','default',1000000,0,0,1,1)"
  ).run();
  DB.prepare(
    `INSERT INTO channels (id,name,type,key,base_url,models,group_name,priority,weight,status,
      multi_key_mode,multi_key_status,created_at,updated_at)
     VALUES (14,'regression-anthropic',14,?,'',?,'default',0,0,1,'random','{}',1,1)`
  ).bind(ANTH_KEY, MODEL).run();
  DB.prepare('INSERT INTO abilities ("group",model,channel_id,enabled,priority,weight) VALUES (?,?,?,1,0,0)')
    .bind('default', MODEL, 14).run();
  const { key: tokenKey } = await dbApi.createToken(DB, 1, {
    name: 'regression', remain_quota: 0, unlimited_quota: true, model_limits: '',
  });
  return { env, tokenKey };
}

async function relay(env, tokenKey, body) {
  const res = await worker.fetch(new Request('http://gw.test/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${tokenKey}`,
      'x-api-key': tokenKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
  }), env, WCTX);
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* SSE or plain text */ }
  return { status: res.status, contentType: res.headers.get('content-type') || '', text, data };
}

const child = spawn(process.execPath, [join(here, 'mock_anthropic.mjs')], {
  env: {
    ...process.env,
    SIMTEST_ANTHROPIC_PORT: String(PORT),
    SIMTEST_ANTHROPIC_KEY: ANTH_KEY,
    SIMTEST_LOG: LOG,
  },
  stdio: 'ignore',
});

let failures = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => {
    console.log(`PASS ${name}`);
  }).catch((e) => {
    failures += 1;
    console.log(`FAIL ${name}: ${e?.message || e}`);
  });
}

try {
  let ready = false;
  for (let i = 0; i < 100 && !ready; i += 1) {
    ready = await portOpen(PORT);
    if (!ready) await sleep(100);
  }
  assert.ok(ready, 'anthropic regression mock did not start');
  const upstream = `http://127.0.0.1:${PORT}`;

  // Missing max_tokens is rejected by the mock with a documented HTTP 400.
  const badBody = { model: MODEL, messages: [{ role: 'user', content: 'no max_tokens' }] };
  await check('anthropic non-stream upstream 400 keeps status', async () => {
    const { env, tokenKey } = await fixture(upstream);
    const r = await relay(env, tokenKey, badBody);
    assert.equal(r.status, 400, r.text);
    assert.equal(r.data?.type, 'error', r.text);
    assert.equal(r.data?.error?.type, 'invalid_request_error', r.text);
    assert.match(r.data?.error?.message || '', /max_tokens/, r.text);
  });

  await check('anthropic streaming upstream 400 returns error envelope and is not billed', async () => {
    const { env, tokenKey } = await fixture(upstream);
    const r = await relay(env, tokenKey, { ...badBody, stream: true });
    assert.equal(r.status, 400, r.text);
    assert.equal(r.data?.type, 'error', r.text);
    assert.equal(r.data?.error?.type, 'invalid_request_error', r.text);
    assert.doesNotMatch(r.contentType, /event-stream/, 'must not be a successful SSE stream');
    const logs = (await env.DB.prepare('SELECT id, type, quota FROM logs').all()).results || [];
    assert.equal(logs.length, 0, `no consume log expected for a rejected stream: ${JSON.stringify(logs)}`);
    const wallet = await env.DB.prepare('SELECT quota, used_quota FROM users WHERE id = 1').first();
    assert.equal(wallet?.quota, 1000000, `wallet must not be debited: ${JSON.stringify(wallet)}`);
    assert.equal(wallet?.used_quota, 0, `usage must not be recorded: ${JSON.stringify(wallet)}`);
  });
} finally {
  child.kill();
}

console.log(`anthropic error regression: failures=${failures}`);
process.exitCode = failures ? 1 : 0;
