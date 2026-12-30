// GAP-034 data-layer probe (read-only verification lane).
//
// Method B: reuse the repository's existing D1 test fixture
// (tests/fake_d1_node_sqlite.mjs -> node:sqlite in-memory D1) and the in-memory
// KV shape used by tests/test_gap034_kv_invalidation.mjs::fakeKV. No HTTP-only
// verification, no wrangler/miniflare, no external credentials, no src changes.
//
// Run: node tests/dbverify/gap034-storage-probe.mjs
// Secret hygiene: generated API keys stay in memory; every emitted string is
// passed through redact(); reports record only variable NAMES, never values.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeD1 } from '../fake_d1_node_sqlite.mjs';
import * as db from '../../src/db.js';
import * as tokenGap034 from '../../src/token_gap034.js';
import * as hotpath from '../../src/hotpath_cache.js';
import worker from '../../src/index.js';

const USER = 1;
const HERE = new URL('./', import.meta.url);
const SCHEMA = readFileSync(new URL('../../schema.sql', HERE), 'utf8');
const DB_SOURCE = readFileSync(new URL('../../src/db.js', HERE), 'utf8').split('\n');
const NOW = Math.floor(Date.now() / 1000);
const TTL_EXPECTED = hotpath.CACHE_TTL;

const results = [];
const log = (...a) => console.log(...a);
const j = (v) => JSON.stringify(v);
const redact = (s, key) => String(s).split(key).join('<TOKEN-REDACTED>');
const masked = (key) => `sk-<redacted:${key.length}chars>`;

// ---- fixture: existing node:sqlite fake D1 + in-memory KV of the same shape
// as tests/test_gap034_kv_invalidation.mjs::fakeKV, enlarged with metadata so
// TTL and mutation order can be observed directly.
function makeDB(events) {
  const raw = createFakeD1();
  raw._exec(SCHEMA);
  raw._exec(
    `INSERT INTO users (id, username, password_hash, role, status, quota, used_quota,
       created_at, updated_at) VALUES (1, 'probe-user', 'x', 1, 1, 100000000, 0, 1, 1)`,
  );
  const originalPrepare = raw.prepare.bind(raw);
  const DB = Object.create(raw);
  // One fixture limitation: the existing fake D1 runs batch() synchronously,
  // while index.js deliberately fires two schema batches in Promise.all.
  // Serialising batch() here keeps the fixture faithful to real D1 (one
  // transaction at a time) without touching src/** or existing tests/**.
  let queue = Promise.resolve();
  DB.batch = (stmts) => {
    const p = queue.then(() => raw.batch(stmts));
    queue = p.catch(() => {});
    return p;
  };
  DB.prepare = (sql) => {
    if (/UPDATE tokens SET deleted_at/.test(String(sql))) events.push({ op: 'D1_SOFT_DELETE_UPDATE' });
    return originalPrepare(sql);
  };
  return DB;
}

function makeKV(events, { failDelete = false } = {}) {
  const store = new Map();
  const meta = new Map();
  const ops = { get: 0, put: 0, delete: 0 };
  return {
    store, meta, ops,
    async get(key, type) {
      ops.get++;
      const raw = store.get(key);
      if (raw === undefined) return null;
      return type === 'json' ? JSON.parse(raw) : raw;
    },
    async put(key, value, options) {
      ops.put++;
      events.push({ op: 'KV_PUT', key });
      store.set(key, String(value));
      meta.set(key, { expirationTtl: options?.expirationTtl ?? null });
    },
    async delete(key) {
      ops.delete++;
      events.push({ op: 'KV_DELETE', key });
      if (failDelete) throw new Error('KV.delete failed (probe-injected)');
      store.delete(key);
      meta.delete(key);
    },
    async list({ prefix = '', cursor, limit = 1000 } = {}) {
      const names = [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
      return { keys: names, list_complete: true, cursor: undefined };
    },
  };
}

function state(DB, id) {
  return DB.prepare(
    `SELECT id, status, deleted_at, expired_time, remain_quota,
       length(key_hash) AS key_hash_len, length(key_prefix) AS key_prefix_len
     FROM tokens WHERE id = ?`,
  ).bind(id).first();
}

function kvView(KV) {
  return {
    keys: [...KV.store.keys()],
    entries: [...KV.store.entries()].map(([key, raw]) => ({
      key,
      ttl: KV.meta.get(key)?.expirationTtl ?? null,
      raw_len: raw.length,
    })),
    ops: { ...KV.ops },
  };
}

async function run(id, name, fn) {
  log(`\n--- CASE ${id}: ${name} ---`);
  try {
    await fn();
    results.push([id, name, 'PASS']);
    log(`RESULT ${id} PASS`);
  } catch (e) {
    results.push([id, name, 'FAIL', e?.message || String(e)]);
    log(`RESULT ${id} FAIL :: ${e?.message || String(e)}`);
  }
}

function expect(what, actual, expected) {
  log(`ASSERT ${what}: actual=${j(actual)} expected=${j(expected)}`);
  assert.deepEqual(actual, expected, `${what}: actual=${j(actual)} expected=${j(expected)}`);
}

function expectTrue(what, actual, detail = '') {
  log(`ASSERT ${what}: actual=${j(actual)} ${detail}`);
  assert.ok(actual, `${what}: actual=${j(actual)} ${detail}`);
}

async function authCall(env, path, key, method = 'POST') {
  const headers = { 'content-type': 'application/json' };
  if (key) headers.authorization = `Bearer ${key}`;
  const body = method === 'POST'
    ? JSON.stringify({ model: 'probe-model', messages: [{ role: 'user', content: 'ping' }] })
    : undefined;
  const res = await worker.fetch(
    new Request(`http://localhost${path}`, { method, headers, body }), env, {},
  );
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* non-JSON response */ }
  return {
    status: res.status,
    message: parsed?.error?.message ?? parsed?.message ?? null,
    code: parsed?.error?.code ?? parsed?.code ?? null,
    raw: redact(text, key || '\u0000IMPOSSIBLE'),
  };
}

function showAuth(label, r) {
  log(`OBS ${label} = ${j({ status: r.status, message: r.message, code: r.code })}`);
  log(`RAW ${label} body = ${r.raw.slice(0, 240)}`);
}

async function seed(DB, KV, key) {
  const row = await db.getTokenByKey(DB, key, KV);
  expectTrue('precondition: key authenticates from D1', !!row?.id);
  return row;
}

function cacheKey(hash) { return hotpath.CACHE_KEYS.token(hash); }

// ---- source pointers (computed from the checked-out source, not guessed)
const fnLine = DB_SOURCE.findIndex((l) => l.includes('async function authoritativeTokenState')) + 1;
const callLines = DB_SOURCE
  .map((l, i) => (l.includes('authoritativeTokenState(DB, hash)') && !l.includes('async function') ? i + 1 : null))
  .filter(Boolean);
log('== GAP-034 D1/KV storage probe ==');
log(`OBS node=${process.version} sqlite_fixture=tests/fake_d1_node_sqlite.mjs schema=schema.sql kv_fixture_shape=tests/test_gap034_kv_invalidation.mjs::fakeKV`);
log(`OBS credential_policy=none (local bindings only; no secrets/variables read)`);
log(`OBS authoritative_logic=src/db.js:${fnLine} authoritativeTokenState(); call_sites=src/db.js:${callLines.join(',')}`);
log(`OBS authoritative_sql=SELECT id, deleted_at, status FROM tokens WHERE key_hash = ?`);
log(`OBS cache_ttl_expected=${TTL_EXPECTED}`);

let env;
{
  const events = [];
  const DB = makeDB(events);
  const KV = makeKV(events);
  env = { DB, KV, DATA_OPS_METRICS_ENABLED: 'false' };

  await run('C01', 'create: D1 row + KV key landing, envelope shape and TTL', async () => {
    const { record, key } = await db.createToken(DB, USER, {
      name: 'probe-create', remain_quota: 1000000, expired_time: -1,
    });
    log(`OBS key_plain=${masked(key)} id=${record.id} hash=${record.key_hash}`);
    log(`OBS D1 row after create = ${j(await state(DB, record.id))}`);
    log(`OBS KV after create (before any read) = ${j(kvView(KV))}`);
    expect('D1 status after create', (await state(DB, record.id)).status, 1);
    expect('D1 deleted_at after create', (await state(DB, record.id)).deleted_at, null);
    expect('D1 key_hash length', (await state(DB, record.id)).key_hash_len, 64);
    expect('KV keys after create', kvView(KV).keys, []);

    const hit = await db.getTokenByKey(DB, key, KV);
    expectTrue('lookup after create', !!hit?.id);
    const ck = cacheKey(record.key_hash);
    const raw = KV.store.get(ck);
    log(`OBS KV token key = ${ck}`);
    log(`OBS KV raw envelope = ${raw}`);
    log(`OBS KV envelope parsed shape = ${j({
      __g050: JSON.parse(raw).__g050,
      value_keys: Object.keys(JSON.parse(raw).v),
      value_id: JSON.parse(raw).v.id,
      value_status: JSON.parse(raw).v.status,
      value_deleted_at: JSON.parse(raw).v.deleted_at,
    })}`);
    log(`OBS KV view after first auth lookup = ${j(kvView(KV))}`);
    expectTrue('cache key is sha256-namespaced', ck === `g050:token:${record.key_hash}`);
    expect('token KV TTL seconds', KV.meta.get(ck)?.expirationTtl, TTL_EXPECTED);
    expectTrue('token KV envelope marker', JSON.parse(raw).__g050 === 1);
    expectTrue('no plaintext key in KV', !raw.includes(key));
    expect('index KV TTL seconds', KV.meta.get(hotpath.CACHE_KEYS.tokenIds(record.id))?.expirationTtl, TTL_EXPECTED);
  });

  await run('C02', 'delete: D1 soft-delete fields + KV invalidation + HTTP 401', async () => {
    const { record, key } = await db.createToken(DB, USER, {
      name: 'probe-delete', remain_quota: 1000000,
    });
    const before = await seed(DB, KV, key);
    const ck = cacheKey(before.key_hash);
    const snapshot = KV.store.get(ck);
    expectTrue('snapshot cached before delete', !!snapshot);
    // Kept only in process memory for C03's manual stale-injection step.
    globalThis.__gap034Stale = snapshot;
    globalThis.__gap034DeletedKey = key;
    globalThis.__gap034DeletedId = record.id;
    events.length = 0;
    await db.deleteToken(DB, USER, record.id, KV);
    const after = await state(DB, record.id);
    log(`OBS D1 row after delete = ${j(after)}`);
    log(`OBS KV after delete = ${j(kvView(KV))}`);
    log(`OBS ordered mutation events = ${j(events)}`);
    expectTrue('deleted_at is a positive unix second', Number(after.deleted_at) > 0);
    expect('status after delete', after.status, 2);
    expectTrue('D1 row retained (soft delete)', Number(after.key_hash_len) === 64);
    expect('token KV key removed', KV.store.has(ck), false);
    expect('tokenIds KV key removed', KV.store.has(hotpath.CACHE_KEYS.tokenIds(record.id)), false);
    const kvDeleteIdx = events.findIndex((e) => e.op === 'KV_DELETE' && e.key === ck);
    const d1Idx = events.findIndex((e) => e.op === 'D1_SOFT_DELETE_UPDATE');
    expectTrue('KV delete precedes D1 write', kvDeleteIdx >= 0 && d1Idx >= 0 && kvDeleteIdx < d1Idx);
    const relay = await authCall(env, '/v1/chat/completions', key);
    const readOnly = await authCall(env, '/api/usage/token', key, 'GET');
    showAuth('delete /v1/chat/completions', relay);
    showAuth('delete /api/usage/token', readOnly);
    expect('relay status after delete', relay.status, 401);
    expect('read-only status after delete', readOnly.status, 401);
  });

  await run('C03', 'CORE: manual stale-KV re-injection after D1 delete still 401', async () => {
    // Reuse a token already soft-deleted by C02 and its pre-delete snapshot.
    const id = globalThis.__gap034DeletedId;
    const key = globalThis.__gap034DeletedKey;
    const row = await DB.prepare('SELECT id, key_hash FROM tokens WHERE id = ?').bind(id).first();
    const ck = cacheKey(row.key_hash);
    const stale = globalThis.__gap034Stale;
    expectTrue('pre-delete snapshot available', !!stale);
    await KV.put(ck, stale, { expirationTtl: TTL_EXPECTED });
    log(`OBS injected stale KV key = ${ck}`);
    log(`OBS injected stale KV envelope = ${stale}`);
    log(`OBS D1 authoritative state = ${j(await state(DB, row.id))}`);
    log(`OBS KV contains injected snapshot = ${KV.store.has(ck)}`);
    // The plaintext key is never persisted to disk/reports; it is held only in
    // this process from C02 so the injection uses the real authoritative hash.
    expectTrue('deleted key held in memory for injection', !!key);
    const byKey = await db.getTokenByKey(DB, key, KV);
    const rawLookup = await db.getTokenByKeyRaw(DB, key, KV);
    log(`OBS getTokenByKey after injection = ${j(byKey)}`);
    log(`OBS getTokenByKeyRaw after injection = ${j(rawLookup)}`);
    expect('getTokenByKey after injection', byKey, null);
    expect('getTokenByKeyRaw after injection', rawLookup, null);
    const relay = await authCall(env, '/v1/chat/completions', key);
    const readOnly = await authCall(env, '/api/usage/token', key, 'GET');
    showAuth('stale-injected /v1/chat/completions', relay);
    showAuth('stale-injected /api/usage/token', readOnly);
    expect('stale-injected relay status', relay.status, 401);
    expect('stale-injected read-only status', readOnly.status, 401);
    log(`OBS KV state after revalidation = ${j(kvView(KV))}`);
    expect('stale entry purged by authoritative recheck', KV.store.has(ck), false);
  });

  await run('C04', 'disable: status=2 (deleted_at NULL), KV purge, stale injection, re-enable', async () => {
    const { record, key } = await db.createToken(DB, USER, {
      name: 'probe-disable', remain_quota: 1000000,
    });
    const before = await seed(DB, KV, key);
    const ck = cacheKey(before.key_hash);
    const snapshot = KV.store.get(ck);
    await db.toggleToken(DB, USER, record.id, 2, KV);
    const disabled = await state(DB, record.id);
    log(`OBS D1 row after disable = ${j(disabled)}`);
    log(`OBS KV after disable = ${j(kvView(KV))}`);
    expect('status after disable', disabled.status, 2);
    expect('deleted_at after disable', disabled.deleted_at, null);
    expect('KV token key after disable', KV.store.has(ck), false);
    let relay = await authCall(env, '/v1/chat/completions', key);
    let readOnly = await authCall(env, '/api/usage/token', key, 'GET');
    showAuth('disable /v1/chat/completions', relay);
    showAuth('disable /api/usage/token', readOnly);
    expect('relay status after disable', relay.status, 401);
    expect('read-only status after disable', readOnly.status, 401);

    await KV.put(ck, snapshot, { expirationTtl: TTL_EXPECTED });
    log(`OBS injected stale snapshot after disable = ${ck}`);
    log(`OBS D1 authoritative state = ${j(await state(DB, record.id))}`);
    const byKey = await db.getTokenByKey(DB, key, KV);
    const rawLookup = await db.getTokenByKeyRaw(DB, key, KV);
    log(`OBS getTokenByKey after disable+inject = ${j(byKey)}`);
    log(`OBS getTokenByKeyRaw after disable+inject = ${j(rawLookup && {
      id: rawLookup.id, status: rawLookup.status, deleted_at: rawLookup.deleted_at,
    })}`);
    expect('relay lookup after disable+inject', byKey, null);
    expect('raw lookup reports D1 status', Number(rawLookup?.status), 2);
    relay = await authCall(env, '/v1/chat/completions', key);
    readOnly = await authCall(env, '/api/usage/token', key, 'GET');
    showAuth('disable+stale /v1/chat/completions', relay);
    showAuth('disable+stale /api/usage/token', readOnly);
    expect('stale-injected relay after disable', relay.status, 401);
    expect('stale-injected read-only after disable', readOnly.status, 401);

    await db.toggleToken(DB, USER, record.id, 1, KV);
    const reenabled = await db.getTokenByKey(DB, key, KV);
    relay = await authCall(env, '/v1/chat/completions', key);
    showAuth('re-enabled /v1/chat/completions', relay);
    expect('re-enable resolves token', reenabled?.id, record.id);
    expectTrue('re-enable restores auth', relay.status !== 401, `actual=${relay.status}`);
  });

  await run('C05', 'batch delete: soft-delete rows, targeted KV purge, stale injection', async () => {
    const a = await db.createToken(DB, USER, { name: 'probe-batch-a', remain_quota: 1000000 });
    const b = await db.createToken(DB, USER, { name: 'probe-batch-b', remain_quota: 1000000 });
    const keep = await db.createToken(DB, USER, { name: 'probe-batch-keep', remain_quota: 1000000 });
    for (const t of [a, b, keep]) await seed(DB, KV, t.key);
    globalThis.__gap034StaleBatch = KV.store.get(cacheKey(a.record.key_hash));
    const r = await tokenGap034.deleteTokensBatch(DB, USER, [a.record.id, b.record.id], KV);
    log(`OBS deleteTokensBatch result = ${j(r)}`);
    for (const t of [a, b, keep]) log(`OBS D1 row ${t.record.id} = ${j(await state(DB, t.record.id))}`);
    log(`OBS KV after batch delete = ${j(kvView(KV))}`);
    expect('batch deleted count', r.count, 2);
    expect('a status', (await state(DB, a.record.id)).status, 2);
    expect('b status', (await state(DB, b.record.id)).status, 2);
    expectTrue('a deleted_at', Number((await state(DB, a.record.id)).deleted_at) > 0);
    expectTrue('b deleted_at', Number((await state(DB, b.record.id)).deleted_at) > 0);
    expect('untargeted status', (await state(DB, keep.record.id)).status, 1);
    expect('untargeted deleted_at', (await state(DB, keep.record.id)).deleted_at, null);
    expect('a KV purged', KV.store.has(cacheKey(a.record.key_hash)), false);
    expect('b KV purged', KV.store.has(cacheKey(b.record.key_hash)), false);
    expectTrue('bystander KV retained', KV.store.has(cacheKey(keep.record.key_hash)));
    for (const [label, t, want] of [['a', a, 401], ['b', b, 401], ['keep', keep, null]]) {
      const res = await authCall(env, '/v1/chat/completions', t.key);
      showAuth(`batch ${label} /v1/chat/completions`, res);
      if (want === null) expectTrue(`batch ${label} still authenticates`, res.status !== 401, `actual=${res.status}`);
      else expect(`batch ${label} status`, res.status, want);
    }
    // stale re-injection for a batch target
    expectTrue('batch pre-delete snapshot available', !!globalThis.__gap034StaleBatch);
    await KV.put(cacheKey(a.record.key_hash), globalThis.__gap034StaleBatch, { expirationTtl: TTL_EXPECTED });
    const res = await authCall(env, '/v1/chat/completions', a.key);
    showAuth('batch stale-injected /v1/chat/completions', res);
    expect('batch stale-injected status', res.status, 401);
  });

  await run('C06', 'bulk owner delete (deleteTokensForUser): D1 soft delete + KV purge', async () => {
    const a = await db.createToken(DB, USER, { name: 'probe-owner-a', remain_quota: 1000000 });
    const b = await db.createToken(DB, USER, { name: 'probe-owner-b', remain_quota: 1000000 });
    for (const t of [a, b]) await seed(DB, KV, t.key);
    await db.deleteTokensForUser(DB, USER, KV);
    for (const t of [a, b]) {
      log(`OBS D1 row ${t.record.id} = ${j(await state(DB, t.record.id))}`);
      expectTrue(`owner-bulk ${t.record.id} deleted_at`, Number((await state(DB, t.record.id)).deleted_at) > 0);
      expect(`owner-bulk ${t.record.id} status`, (await state(DB, t.record.id)).status, 2);
      expect(`owner-bulk ${t.record.id} KV purged`, KV.store.has(cacheKey(t.record.key_hash)), false);
      const res = await authCall(env, '/v1/chat/completions', t.key);
      showAuth(`owner-bulk ${t.record.id} /v1/chat/completions`, res);
      expect(`owner-bulk ${t.record.id} status`, res.status, 401);
    }
  });

  await run('C07', 'expired path: D1 expired_time in past, cache snapshot, relay 401 ACCESS_TOKEN_EXPIRED', async () => {
    const past = NOW - 60;
    const { record, key } = await db.createToken(DB, USER, {
      name: 'probe-expired', remain_quota: 1000000, expired_time: past,
    });
    const hit = await seed(DB, KV, key);
    const ck = cacheKey(hit.key_hash);
    log(`OBS now=${NOW} expired_time=${(await state(DB, record.id)).expired_time}`);
    log(`OBS D1 row = ${j(await state(DB, record.id))}`);
    log(`OBS KV entry = ${j(kvView(KV).entries.filter((e) => e.key === ck))}`);
    expectTrue('expired_time is in the past', Number((await state(DB, record.id)).expired_time) < NOW);
    expect('expired row status stays enabled', (await state(DB, record.id)).status, 1);
    expect('expired row is not soft-deleted', (await state(DB, record.id)).deleted_at, null);
    const relay = await authCall(env, '/v1/chat/completions', key);
    const readOnly = await authCall(env, '/api/usage/token', key, 'GET');
    showAuth('expired /v1/chat/completions', relay);
    showAuth('expired /api/usage/token', readOnly);
    expect('expired relay status', relay.status, 401);
    expect('expired relay code', relay.code, 'ACCESS_TOKEN_EXPIRED');
    // delete the expired token, then re-inject its old snapshot
    const snapshot = KV.store.get(ck);
    await db.deleteToken(DB, USER, record.id, KV);
    await KV.put(ck, snapshot, { expirationTtl: TTL_EXPECTED });
    const res = await authCall(env, '/v1/chat/completions', key);
    showAuth('expired+deleted+stale /v1/chat/completions', res);
    expect('expired+deleted+stale status', res.status, 401);
  });

  await run('C08', 'cross-isolate stale KV: fresh D1 handle sharing KV rejects retired row', async () => {
    const eventsA = [];
    const DB_A = makeDB(eventsA);
    const KV_shared = makeKV(eventsA);
    const envA = { DB: DB_A, KV: KV_shared, DATA_OPS_METRICS_ENABLED: 'false' };
    const { record, key } = await db.createToken(DB_A, USER, {
      name: 'probe-isolate-A', remain_quota: 1000000,
    });
    await seed(DB_A, KV_shared, key);
    const ck = cacheKey(record.key_hash);
    expectTrue('isolate A cached snapshot', KV_shared.store.has(ck));

    // Isolate B: a *different* D1 handle; the row is retired directly in D1
    // with no KV.delete at all (the original GAP-034 report repro).
    const DB_B = makeDB([]);
    const rowA = await DB_A.prepare('SELECT * FROM tokens WHERE id = ?').bind(record.id).first();
    const cols = Object.keys(rowA);
    await DB_B.prepare(
      `INSERT INTO tokens (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
    ).bind(...cols.map((c) => rowA[c])).run();
    await DB_B.prepare('UPDATE tokens SET deleted_at = ?, status = 2 WHERE id = ?')
      .bind(NOW, record.id).run();
    log(`OBS isolate B D1 row = ${j(await state(DB_B, record.id))}`);
    log(`OBS shared KV before auth = ${j(kvView(KV_shared))}`);
    expectTrue('stale snapshot still present before B auth', KV_shared.store.has(ck));
    const envB = { DB: DB_B, KV: KV_shared, DATA_OPS_METRICS_ENABLED: 'false' };
    const lookupB = await db.getTokenByKey(DB_B, key, KV_shared);
    log(`OBS isolate B getTokenByKey = ${j(lookupB)}`);
    expect('isolate B relay lookup', lookupB, null);
    const relay = await authCall(envB, '/v1/chat/completions', key);
    showAuth('cross-isolate stale /v1/chat/completions', relay);
    expect('cross-isolate stale relay status', relay.status, 401);
    expect('cross-isolate stale KV purged', KV_shared.store.has(ck), false);
    const stillA = await authCall(envA, '/v1/chat/completions', key);
    showAuth('isolate A (separate live row) /v1/chat/completions', stillA);
    expectTrue('isolate A unaffected by B D1 write', stillA.status !== 401, `actual=${stillA.status}`);
  });

  await run('C09', 'KV.delete failure fails closed (D1 row stays live)', async () => {
    const events2 = [];
    const DB2 = makeDB(events2);
    const KV2 = makeKV(events2, { failDelete: true });
    const env2 = { DB: DB2, KV: KV2, DATA_OPS_METRICS_ENABLED: 'false' };
    const { record, key } = await db.createToken(DB2, USER, { name: 'probe-kv-error', remain_quota: 1000000 });
    await seed(DB2, KV2, key);
    let error = null;
    try { await db.deleteToken(DB2, USER, record.id, KV2); } catch (e) { error = e; }
    log(`OBS thrown = ${j(error?.message ?? null)}`);
    log(`OBS D1 row after failed KV delete = ${j(await state(DB2, record.id))}`);
    expectTrue('strict invalidation error surfaced', /KV invalidation failed/.test(error?.message || ''));
    expect('D1 deleted_at after failure', (await state(DB2, record.id)).deleted_at, null);
    expect('D1 status after failure', (await state(DB2, record.id)).status, 1);
    const res = await authCall(env2, '/v1/chat/completions', key);
    showAuth('kv-delete-failure /v1/chat/completions', res);
    expectTrue('token still authenticates after failed revoke', res.status !== 401, `actual=${res.status}`);
  });
}

log('\n== SUMMARY ==');
for (const [id, name, status, detail] of results) {
  log(`${id} ${status} ${name}${detail ? ` :: ${detail}` : ''}`);
}
const failed = results.filter((r) => r[2] === 'FAIL').length;
log(`TOTAL ${results.length} cases, ${failed} FAIL`);
if (failed) process.exitCode = 1;
