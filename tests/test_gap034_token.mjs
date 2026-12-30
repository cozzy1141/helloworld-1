// GAP-034 acceptance — token supplement (controller/token.go @185e1e5).
//
// Fully in-process: the real Worker entry (src/index.js) is driven through
// worker.fetch(), on top of a node:sqlite D1 shim with a seeded fake database.
// No wrangler instance, no port, no network — and therefore no self-gate and
// no short-circuit path: all assertions always run, whatever the environment.
//
// Covers the five routes the CF build was missing (GET /:id, GET /search,
// GET /auto-groups, POST /:id/key, POST /batch/keys) plus the full-update,
// batch-delete and audit contracts that only exist in index.js wiring.
//
// usage: node tests/test_gap034_token.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import worker from '../src/index.js';
import * as db from '../src/db.js';
import { hashPassword } from '../src/lib.js';
import { applyAuthSchema } from '../src/auth/schema.js';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SCHEMA = readFileSync(join(here, '..', 'schema.sql'), 'utf8');
const SECRET = 'dev-only-insecure-secret-change-me';
const ORIGIN = 'http://gw.test';
const ctx = { waitUntil() {}, passThroughOnException() {} };

// Seed credentials are fixed constants now (no env: the seeded D1 is ours).
const ADMIN = { username: 'admin', password: 'AdminPass123!' };
const DEMO = { username: 'demo', password: 'DemoPass123' };

// R2: node:sqlite hands out a single connection, so overlapping batch() calls
// would nest BEGIN and throw "cannot start a transaction within a transaction";
// the worker's user-critical gate swallows that error (fail-open), so the suite
// could go green for the wrong reason. Production D1 pools transactions, so
// serialising here reproduces the platform rather than weakening the test.
function serialiseBatch(fake) {
  const batch = fake.batch.bind(fake);
  let queue = Promise.resolve();
  fake.batch = (...args) => {
    const p = queue.then(() => batch(...args));
    queue = p.catch(() => {});
    return p;
  };
  return fake;
}

// R2 evidence: swallow nothing, but keep a copy of everything the Worker logs on
// stderr so the suite can prove no nested-transaction (or fail-open) happened.
// Installed before any request so the warm-up and the seed are covered too.
const errorLog = [];
const realError = console.error.bind(console);
console.error = (...args) => { errorLog.push(args.map((a) => String(a)).join(' ')); realError(...args); };

// index.js keeps one lazily-created schema promise per isolate. Resolve it on a
// throwaway binding so the seeded database below owns exactly schema.sql plus
// the auth schema (same warm-up as tests/test_gap023_access_tokens.mjs), and
// through the serialised wrapper like the main binding (R2 applies to both).
{
  const warm = serialiseBatch(createFakeD1());
  await worker.fetch(new Request(`${ORIGIN}/api/user/self`), { DB: warm }, ctx);
}

const DB = serialiseBatch(createFakeD1());
DB._exec(SCHEMA);
const env = { DB, JWT_SECRET: SECRET, APP_NAME: 'NewAPI' };
await applyAuthSchema(env);
await db.createUser(DB, {
  username: ADMIN.username, password_hash: await hashPassword(ADMIN.password), role: 10,
  aff_code: 'G034ADMIN', quota: 50000000,
});
await db.createUser(DB, {
  username: DEMO.username, password_hash: await hashPassword(DEMO.password), role: 1,
  aff_code: 'G034USER', quota: 500000,
});

let passed = 0, failed = 0;
const failures = [];
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok ${passed + failed} - ${name}`); }
  catch (e) { failed++; failures.push([name, e]); console.log(`not ok ${passed + failed} - ${name}\n  ${e?.message || e}`); }
}

function jar() {
  const cookies = new Map();
  return {
    header() { return [...cookies].map(([k, v]) => `${k}=${v}`).join('; '); },
    absorb(res) {
      for (const raw of res.headers.getSetCookie ? res.headers.getSetCookie() : []) {
        const [pair] = raw.split(';');
        const i = pair.indexOf('=');
        if (i > 0) cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1));
      }
    },
  };
}

async function call(method, path, { body, session } = {}) {
  const h = {};
  if (body !== undefined) h['content-type'] = 'application/json';
  if (session) h.cookie = session.header();
  const res = await worker.fetch(new Request(ORIGIN + path, {
    method, headers: h, body: body === undefined ? undefined : JSON.stringify(body),
  }), env, ctx);
  session?.absorb(res);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
}

async function login(cred) {
  const s = jar();
  const r = await call('POST', '/api/user/login', { body: cred, session: s });
  assert.equal(r.status, 200, `login ${cred.username}`);
  assert.equal(r.data?.success, true);
  return s;
}

async function createToken(session, body) {
  const r = await call('POST', '/api/token/', { body, session });
  assert.equal(r.status, 200, `create ${JSON.stringify(body)} -> ${JSON.stringify(r.data)}`);
  assert.equal(r.data?.success, true);
  return r.data.data;
}

const admin = await login(ADMIN);
const demo = await login(DEMO);
const mark = `${Date.now()}`;
const ids = [];
const track = (tok) => { ids.push(tok.id); return tok; };

// ---------------------------------------------------------------------------
await t('all five new routes require a session', async () => {
  for (const [method, path] of [
    ['GET', '/api/token/1'], ['GET', '/api/token/search'],
    ['GET', '/api/token/auto-groups'], ['POST', '/api/token/1/key'],
    ['POST', '/api/token/batch/keys'],
  ]) {
    const r = await call(method, path, { body: method === 'POST' ? {} : undefined });
    assert.equal(r.status, 401, `${method} ${path}`);
  }
});

// ---------------------------------------------------------------------------
await t('list is paged with a real total and a capped page size', async () => {
  for (let i = 0; i < 3; i++) track(await createToken(demo, { name: `gap034-page-${mark}-${i}`, unlimited_quota: true }));
  const r = await call('GET', '/api/token/?page=1&page_size=2', { session: demo });
  assert.equal(r.status, 200);
  assert.equal(r.data.data.page, 1);
  assert.equal(r.data.data.page_size, 2);
  assert.equal(r.data.data.items.length, 2);
  assert.ok(r.data.data.total >= 3, `total ${r.data.data.total}`);

  const capped = await call('GET', '/api/token/?page=1&page_size=500', { session: demo });
  assert.equal(capped.data.data.page_size, 100, 'page_size capped at 100');
});

// ---------------------------------------------------------------------------
let main = null;
await t('create persists the 034b columns and derives model_limits_enabled', async () => {
  main = track(await createToken(demo, {
    name: `gap034-main-${mark}`, unlimited_quota: true,
    model_limits: 'gpt-4o,claude-3', allow_ips: ['1.2.3.4'], group: 'default',
  }));
  assert.ok(main.accessed_time > 0, 'accessed_time written');
  assert.equal(main.model_limits_enabled, true, 'limits non-empty => enabled');
  assert.equal(main.cross_group_retry, false);
  assert.ok(main.key && main.key.startsWith('sk-'), 'create still reveals the key');

  const open = track(await createToken(demo, { name: `gap034-open-${mark}`, unlimited_quota: true }));
  assert.equal(open.model_limits_enabled, false, 'empty limits => disabled');
});

// ---------------------------------------------------------------------------
await t('GET /:id returns the masked token and 404s on foreign rows', async () => {
  const r = await call('GET', `/api/token/${main.id}`, { session: demo });
  assert.equal(r.status, 200);
  assert.equal(r.data.data.id, main.id);
  assert.equal(r.data.data.name, `gap034-main-${mark}`);
  assert.ok(r.data.data.key.includes('…') || r.data.data.key.includes('*'), 'masked key');
  assert.ok(!r.data.data.key.includes(main.key), 'full key never leaks from the list view');

  const foreign = await call('GET', `/api/token/${main.id}`, { session: admin });
  assert.equal(foreign.status, 404, 'admin cannot read another user\'s token');
});

// ---------------------------------------------------------------------------
await t('search filters by name keyword and by exact name', async () => {
  const fuzzy = await call('GET', `/api/token/search?keyword=${encodeURIComponent('%' + mark + '%')}`, { session: demo });
  assert.equal(fuzzy.status, 200, JSON.stringify(fuzzy.data));
  assert.equal(fuzzy.data.data.total >= 3, true, 'wildcard search finds the batch');

  const exact = await call('GET', `/api/token/search?keyword=${encodeURIComponent(`gap034-main-${mark}`)}`, { session: demo });
  assert.equal(exact.data.data.total, 1);
  assert.equal(exact.data.data.items[0].id, main.id);
});

// ---------------------------------------------------------------------------
await t('search by a full sk- key (51 chars) works', async () => {
  assert.equal(main.key.length, 51);
  const r = await call('GET', `/api/token/search?token=${encodeURIComponent(main.key)}`, { session: demo });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.data.total, 1);
  assert.equal(r.data.data.items[0].id, main.id);

  const masked = await call('GET', `/api/token/search?token=${encodeURIComponent(main.key.slice(0, 12) + '%')}`, { session: demo });
  assert.ok(masked.data.data.items.some((x) => x.id === main.id), 'wildcard key search still works');
});

// ---------------------------------------------------------------------------
await t('search sanitises LIKE patterns', async () => {
  const consecutive = await call('GET', '/api/token/search?keyword=a%25%25b', { session: demo });
  assert.equal(consecutive.data?.success, false);
  assert.match(consecutive.data.message, /连续/);

  const tooMany = await call('GET', '/api/token/search?keyword=%25a%25b%25c', { session: demo });
  assert.equal(tooMany.data?.success, false);

  const tooShort = await call('GET', '/api/token/search?keyword=%25a', { session: demo });
  assert.equal(tooShort.data?.success, false);
  assert.match(tooShort.data.message, /至少/);

  const long = await call('GET', `/api/token/search?keyword=${encodeURIComponent('%' + 'a'.repeat(60) + '%')}`, { session: demo });
  assert.equal(long.data?.success, false, 'over-long patterns fail cleanly (D1 LIKE cap)');
  assert.match(long.data.message, /过长/);
});

// ---------------------------------------------------------------------------
await t('auto-groups reports usable groups and the default cap', async () => {
  const r = await call('GET', '/api/token/auto-groups', { session: demo });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(Array.isArray(r.data.data.groups));
  assert.ok(r.data.data.groups.includes('default'));
  assert.equal(r.data.data.max_count, 5);
});

// ---------------------------------------------------------------------------
await t('POST /:id/key returns the stored key', async () => {
  const r = await call('POST', `/api/token/${main.id}/key`, { session: demo });
  assert.equal(r.status, 200);
  assert.equal(r.data.data.key, main.key);

  const foreign = await call('POST', `/api/token/${main.id}/key`, { session: admin });
  assert.equal(foreign.status, 404);
});

// ---------------------------------------------------------------------------
await t('POST /batch/keys maps ids and skips unknown rows', async () => {
  const r = await call('POST', '/api/token/batch/keys', { body: { ids: [main.id, openId()] }, session: demo });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.data.keys[main.id], main.key);
  assert.ok(Object.keys(r.data.data.keys).length >= 2);

  const missing = await call('POST', '/api/token/batch/keys', { body: { ids: [999999] }, session: demo });
  assert.equal(missing.data?.success, true);
  assert.deepEqual(missing.data.data.keys, {});
});

// ---------------------------------------------------------------------------
await t('POST /batch/keys rejects empty and oversized requests', async () => {
  const empty = await call('POST', '/api/token/batch/keys', { body: { ids: [] }, session: demo });
  assert.equal(empty.data?.success, false);

  const big = await call('POST', '/api/token/batch/keys', {
    body: { ids: Array.from({ length: 101 }, (_, i) => i + 1) }, session: demo,
  });
  assert.equal(big.data?.success, false);
  assert.match(big.data.message, /100/);
});

// ---------------------------------------------------------------------------
await t('PUT /api/token/ updates the full token by body.id', async () => {
  const r = await call('PUT', '/api/token/', {
    body: {
      id: main.id, name: `gap034-renamed-${mark}`, unlimited_quota: false, remain_quota: 5000,
      model_limits: 'gpt-4o', model_limits_enabled: true, allow_ips: '5.6.7.8',
      group: 'default', cross_group_retry: false, expired_time: -1, status: 1,
    }, session: demo,
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const d = r.data.data;
  assert.equal(d.name, `gap034-renamed-${mark}`);
  assert.equal(d.unlimited_quota, false);
  assert.equal(d.remain_quota, 5000);
  assert.deepEqual(d.model_limits, ['gpt-4o']);
  assert.deepEqual(d.allow_ips, ['5.6.7.8']);
  assert.equal(d.model_limits_enabled, true);
  assert.ok(!('key_full' in d), 'response never carries key_full');
});

// ---------------------------------------------------------------------------
await t('status_only updates only the status and guards re-enabling', async () => {
  const off = await call('PUT', '/api/token/?status_only=1', { body: { id: main.id, status: 2 }, session: demo });
  assert.equal(off.data.data.status, 2);
  assert.equal(off.data.data.remain_quota, 5000, 'other fields untouched');

  const on = await call('PUT', '/api/token/?status_only=1', { body: { id: main.id, status: 1 }, session: demo });
  assert.equal(on.data.data.status, 1);

  // expired + disabled => cannot be enabled
  const exp = track(await createToken(demo, { name: `gap034-exp-${mark}`, unlimited_quota: true }));
  await call('PUT', '/api/token/', {
    body: { id: exp.id, name: exp.name, unlimited_quota: true, expired_time: Math.floor(Date.now() / 1000) - 60, status: 3 },
    session: demo,
  });
  const expired = await call('PUT', '/api/token/?status_only=1', { body: { id: exp.id, status: 1 }, session: demo });
  assert.equal(expired.data?.success, false);
  assert.match(expired.data.message, /过期/);

  // exhausted + disabled => cannot be enabled
  const ex = track(await createToken(demo, { name: `gap034-exh-${mark}`, unlimited_quota: false, remain_quota: 100 }));
  await call('PUT', '/api/token/', {
    body: { id: ex.id, name: ex.name, unlimited_quota: false, remain_quota: 0, status: 4 },
    session: demo,
  });
  const exhausted = await call('PUT', '/api/token/?status_only=1', { body: { id: ex.id, status: 1 }, session: demo });
  assert.equal(exhausted.data?.success, false);
  assert.match(exhausted.data.message, /额度/);
});

// ---------------------------------------------------------------------------
await t('full update validates name and quota bounds', async () => {
  const longName = await call('PUT', '/api/token/', {
    body: { id: main.id, name: 'x'.repeat(51), unlimited_quota: true }, session: demo,
  });
  assert.equal(longName.data?.success, false);
  assert.match(longName.data.message, /过长/);

  const negative = await call('PUT', '/api/token/', {
    body: { id: main.id, unlimited_quota: false, remain_quota: -5 }, session: demo,
  });
  assert.equal(negative.data?.success, false);
  assert.match(negative.data.message, /负数/);

  const noId = await call('PUT', '/api/token/', { body: { name: 'x' }, session: demo });
  assert.equal(noId.data?.success, false);

  const missing = await call('PUT', '/api/token/', { body: { id: 999999, name: 'x' }, session: demo });
  assert.equal(missing.status, 404);
});

// ---------------------------------------------------------------------------
await t('legacy PUT /:id stays partial (no implicit status reset)', async () => {
  const tok = track(await createToken(demo, { name: `gap034-legacy-${mark}`, unlimited_quota: true }));
  await call('PUT', `/api/token/${tok.id}`, { body: { status: 2 }, session: demo });
  const patch = await call('PUT', `/api/token/${tok.id}`, { body: { allow_ips: ['9.9.9.9'] }, session: demo });
  assert.equal(patch.data?.success, true);
  const check = await call('GET', `/api/token/${tok.id}`, { session: demo });
  assert.equal(check.data.data.status, 2, 'disabled state preserved');
  assert.deepEqual(check.data.data.allow_ips, ['9.9.9.9']);
});

// ---------------------------------------------------------------------------
await t('batch delete counts only the caller\'s rows', async () => {
  const a = track(await createToken(demo, { name: `gap034-del-a-${mark}`, unlimited_quota: true }));
  const b = track(await createToken(demo, { name: `gap034-del-b-${mark}`, unlimited_quota: true }));
  const r = await call('POST', '/api/token/batch', { body: { ids: [a.id, b.id, 999999] }, session: demo });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(Number(r.data.data), 2);
  const gone = await call('GET', `/api/token/${a.id}`, { session: demo });
  assert.equal(gone.status, 404);

  const empty = await call('POST', '/api/token/batch', { body: { ids: [] }, session: demo });
  assert.equal(empty.data?.success, false);
});

// ---------------------------------------------------------------------------
await t('DELETE /:id removes the token', async () => {
  const tok = track(await createToken(demo, { name: `gap034-single-del-${mark}`, unlimited_quota: true }));
  const del = await call('DELETE', `/api/token/${tok.id}`, { session: demo });
  assert.equal(del.data?.success, true);
  const gone = await call('GET', `/api/token/${tok.id}`, { session: demo });
  assert.equal(gone.status, 404);
});

// ---------------------------------------------------------------------------
await t('all seven token audit actions are written', async () => {
  const r = await call('GET', '/api/audit/?page=1&page_size=100', { session: admin });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const actions = new Set((r.data.data.items || []).map((x) => x.action));
  for (const action of ['token.create', 'token.update', 'token.status_update', 'token.delete', 'token.delete_batch', 'token.key_view', 'token.key_view_batch']) {
    assert.ok(actions.has(action), `missing audit action ${action} (have ${[...actions].filter((a) => a.startsWith('token.')).join(',')})`);
  }
});

// ---------------------------------------------------------------------------
await t('tokenView round-trips quota query + cross-group flags', async () => {
  const tok = track(await createToken(demo, {
    name: `gap034-flags-${mark}`, unlimited_quota: true, allow_user_quota_query: false,
    group: 'auto', cross_group_retry: true,
  }));
  assert.equal(tok.allow_user_quota_query, false);
  assert.equal(tok.group, '', 'auto downgrades to inherit');
  assert.equal(tok.cross_group_retry, true, 'intent flag kept for GAP-052');
  const view = await call('GET', `/api/token/${tok.id}`, { session: demo });
  assert.equal(view.data.data.cross_group_retry, true);
  assert.equal(view.data.data.allow_user_quota_query, false);
});

// ---------------------------------------------------------------------------
// R2 self-proof: the serialised batch wrapper is load-bearing, not decoration.
// Positive control — the same overlap without the wrapper must reproduce the
// nested-BEGIN error node:sqlite throws, otherwise this proof is vacuous.
await t('R2: serialised batch keeps node:sqlite free of nested transactions', async () => {
  const raw = createFakeD1();
  raw._exec('CREATE TABLE IF NOT EXISTS r2_probe (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)');
  const probe = () => raw.prepare('INSERT INTO r2_probe (v) VALUES (?)').bind('x');
  const settled = await Promise.allSettled([raw.batch([probe()]), raw.batch([probe()])]);
  const boom = settled.find((s) => s.status === 'rejected');
  assert.ok(boom, 'unwrapped concurrent batch() must reject');
  assert.match(String(boom.reason?.message), /cannot start a transaction/, `got ${boom.reason?.message}`);
  raw._close();

  // Negative control — the wrapped copy of the very same overlap must settle
  // clean, which is what makes the wrapper (not luck) the thing preventing it.
  const wrapped = serialiseBatch(createFakeD1());
  wrapped._exec('CREATE TABLE IF NOT EXISTS r2_probe (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)');
  const wprobe = () => wrapped.prepare('INSERT INTO r2_probe (v) VALUES (?)').bind('x');
  const wrappedRuns = await Promise.allSettled([wrapped.batch([wprobe()]), wrapped.batch([wprobe()])]);
  assert.deepEqual(wrappedRuns.map((s) => s.status), ['fulfilled', 'fulfilled'], 'the wrapper serialises the same overlap');
  wrapped._close();

  // Negative side — the seeded DB ran the whole suite through the wrapper and
  // never logged a nested-transaction or fail-open line.
  const noisy = errorLog.filter((line) => /cannot start a transaction|failed open/i.test(line));
  assert.deepEqual(noisy, [], 'no nested transaction / fail-open log line');
  const alive = await call('GET', '/api/token/auto-groups', { session: demo });
  assert.equal(alive.status, 200, 'database still answers after the whole suite');
});

// ---------------------------------------------------------------------------
function openId() { return ids.find((id) => id !== main.id); }

for (const id of ids) await call('DELETE', `/api/token/${id}`, { session: demo }).catch(() => {});

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) {
  for (const [name, e] of failures) console.error(`\n${name}\n${e?.stack || e}`);
  process.exit(1);
}
