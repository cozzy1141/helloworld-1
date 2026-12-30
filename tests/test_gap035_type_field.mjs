// GAP-035 · error envelope `type` must never be dropped (narrow fix).
//
// The 1744 decision pack (reports/newapi-gap035-shell-decisionpack-20261202.md
// §1.2 #10/#19, §4.3) found two reachable chat-shell responses where the local
// `relayErrorEnvelope` is called with `type === undefined`, so
// `JSON.stringify` drops the key entirely:
//
//   POST /v1/<unknown path>           404  {"error":{"message","request_id"}}
//   upstream fetch reject / unparsable 502  {"error":{"message","request_id"}}
//
// Upstream (QuantumNous/new-api @ 185e1e5, middleware/utils.go:14-36) builds
// every local rejection with a hard-coded `type` key, so "type present" is the
// upstream contract even where the *value domain* differs. This suite pins
// presence-only (`type` is a non-empty string) and the exact value taken from
// the existing local domain (`src/channels/common.js:errorTypeForStatus`), and
// does NOT touch the value taxonomy, the shell shape, or the A/B decision.
//
// usage: node tests/test_gap035_type_field.mjs
// Needs nothing beyond node >= 22 (tests/fake_d1_node_sqlite.mjs, node:sqlite).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import worker from '../src/index.js';
import * as dbApi from '../src/db.js';
import { errorTypeForStatus } from '../src/channels/common.js';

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
const MODEL = 'gap035-type-model';

async function fixture() {
  const DB = createFakeD1();
  DB._exec(SCHEMA_SQL);
  const env = { DB, JWT_SECRET: 'gap035-type-secret', APP_NAME: 'NewAPI' };
  DB.prepare(
    "INSERT INTO users (id,username,password_hash,group_name,quota,used_quota,request_count,created_at,updated_at) "
    + "VALUES (1,'gap035','x','default',1000000,0,0,1,1)"
  ).run();
  DB.prepare(
    `INSERT INTO channels (id,name,type,key,base_url,models,group_name,priority,weight,status,created_at,updated_at)
     VALUES (7,'type-ch',1,'sk-upstream','https://upstream.test',?,'default',0,0,1,1,1)`
  ).bind(MODEL).run();
  DB.prepare(
    'INSERT INTO abilities ("group",model,channel_id,enabled,priority,weight) VALUES (?,?,7,1,0,0)'
  ).bind('default', MODEL).run();
  const { key } = await dbApi.createToken(DB, 1, {
    name: 'gap035-type', remain_quota: 0, unlimited_quota: true, model_limits: '',
  });
  return { DB, env, key };
}

async function relay(env, key, path, body = {}) {
  const headers = { 'content-type': 'application/json' };
  if (key) headers.authorization = `Bearer ${key}`;
  const res = await worker.fetch(new Request(`http://gw.test${path}`, {
    method: 'POST', headers, body: JSON.stringify(body),
  }), env, WCTX);
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, data, text };
}

async function withUpstreamFetch(impl, fn) {
  const prev = globalThis.fetch;
  globalThis.fetch = impl;
  try { return await fn(); } finally { globalThis.fetch = prev; }
}

const typeOf = (r) => (r.data && r.data.error ? r.data.error.type : undefined);

// ---------------------------------------------------------------------------
// The two type-missing points found by the 1744 pack.
// ---------------------------------------------------------------------------

await t('404 unknown relay path keeps error.type (was dropped as undefined)', async () => {
  const { env, key } = await fixture();
  const r = await relay(env, key, '/v1/no-such-endpoint', {});
  assert.equal(r.status, 404, r.text);
  assert.ok(r.text.includes('"type"'), `type key missing from body: ${r.text}`);
  assert.equal(typeof typeOf(r), 'string', `type is ${typeof typeOf(r)}: ${r.text}`);
  assert.equal(typeOf(r), errorTypeForStatus(404), r.text);
  assert.equal(typeOf(r), 'not_found_error');
});

await t('502 upstream transport failure keeps error.type (was dropped as undefined)', async () => {
  const { env, key } = await fixture();
  const r = await withUpstreamFetch(
    async () => { throw new Error('network down'); },
    () => relay(env, key, '/v1/chat/completions', {
      model: MODEL, messages: [{ role: 'user', content: 'hi' }],
    }),
  );
  assert.equal(r.status, 502, r.text);
  assert.ok(r.text.includes('"type"'), `type key missing from body: ${r.text}`);
  assert.equal(typeof typeOf(r), 'string', `type is ${typeof typeOf(r)}: ${r.text}`);
  assert.equal(typeOf(r), errorTypeForStatus(502), r.text);
  assert.equal(typeOf(r), 'api_error');
});

await t('502 unparsable upstream body keeps error.type', async () => {
  const { env, key } = await fixture();
  const r = await withUpstreamFetch(
    async () => new Response('<html>bad gateway</html>', {
      status: 502, headers: { 'content-type': 'text/html' },
    }),
    () => relay(env, key, '/v1/chat/completions', {
      model: MODEL, messages: [{ role: 'user', content: 'hi' }],
    }),
  );
  assert.equal(r.status, 502, r.text);
  assert.ok(r.text.includes('"type"'), `type key missing from body: ${r.text}`);
  assert.equal(typeOf(r), 'api_error', r.text);
});

// ---------------------------------------------------------------------------
// Regression anchors: the neighbouring chat-shell statuses already carried a
// type and must keep carrying the exact same value after the narrow fix.
// ---------------------------------------------------------------------------

await t('401 missing key still carries invalid_request_error', async () => {
  const { env } = await fixture();
  const r = await relay(env, '', '/v1/chat/completions', {
    model: MODEL, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(r.status, 401, r.text);
  assert.equal(typeOf(r), 'invalid_request_error', r.text);
});

await t('400 unknown model still carries invalid_request_error', async () => {
  const { env, key } = await fixture();
  const r = await withUpstreamFetch(
    async () => { throw new Error('must not be called for an unknown model'); },
    () => relay(env, key, '/v1/chat/completions', {
      model: 'no-such-gap035-model', messages: [{ role: 'user', content: 'hi' }],
    }),
  );
  assert.equal(r.status, 400, r.text);
  assert.equal(typeOf(r), 'invalid_request_error', r.text);
});

// ---------------------------------------------------------------------------
// Static guard: a future edit must not reintroduce a `undefined`/empty type
// argument at any relayErrorEnvelope call site.
// ---------------------------------------------------------------------------

await t('no relayErrorEnvelope call site passes undefined/empty type', () => {
  const src = readSrc('src/index.js');
  const offenders = [...src.matchAll(/relayErrorEnvelope\(([\s\S]{0,400}?)\)/g)]
    .map((m) => m[1].split(',')[1]?.trim())
    .filter((second) => second !== undefined && /^(undefined|null|''|"")$/.test(second));
  assert.deepEqual(offenders, [], `call sites with a missing type: ${JSON.stringify(offenders)}`);
  assert.ok(src.includes('relayErrorEnvelope('), 'relayErrorEnvelope disappeared — update this guard');
});

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) {
  for (const [name, e] of failures) console.error(`FAIL ${name}\n  ${e?.stack || e}`);
  process.exit(1);
}
