// newapi · GAP-034 KVFIX · explicit revocation / stale-KV regression suite.
// Standalone lane test (deliberately NOT wired into package.json:11):
//   node tests/test_gap034_kv_invalidation.mjs
//
// Reproduces reports/iteration-gap034-035-20261130.md §3: isolate A caches a
// live token snapshot in shared KV, isolate B retires the row in D1. Before
// the fix B's relay/raw auth still accepted the deleted key until KV TTL.

import assert from 'node:assert/strict';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import * as db from '../src/db.js';
import * as tokenGap034 from '../src/token_gap034.js';
import * as hotpath from '../src/hotpath_cache.js';

const DDL = `
  CREATE TABLE tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    key_hash TEXT NOT NULL DEFAULT '',
    key_prefix TEXT NOT NULL DEFAULT '',
    status INTEGER NOT NULL DEFAULT 1,
    remain_quota INTEGER NOT NULL DEFAULT 100,
    used_quota INTEGER NOT NULL DEFAULT 0,
    unlimited_quota INTEGER NOT NULL DEFAULT 1,
    model_limits TEXT NOT NULL DEFAULT '',
    model_limits_enabled INTEGER NOT NULL DEFAULT 0,
    allow_ips TEXT NOT NULL DEFAULT '',
    group_name TEXT NOT NULL DEFAULT '',
    expired_time INTEGER NOT NULL DEFAULT -1,
    allow_user_quota_query INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
  );
`;

function freshDB() {
  const DB = createFakeD1();
  DB._exec(DDL);
  return DB;
}

function fakeKV({ failDelete = false } = {}) {
  const store = new Map();
  const counts = { get: 0, put: 0, delete: 0 };
  return {
    counts,
    store,
    async get(key, type) {
      counts.get++;
      if (!store.has(key)) return null;
      const raw = store.get(key);
      return type === 'json' ? JSON.parse(raw) : raw;
    },
    async put(key, value) { counts.put++; store.set(key, String(value)); },
    async delete(key) {
      counts.delete++;
      if (failDelete) throw new Error('KV.delete failed');
      store.delete(key);
    },
  };
}

let pass = 0, fail = 0;
async function t(name, fn) {
  try {
    await fn();
    pass++;
    console.log('  ok  - ' + name);
  } catch (e) {
    fail++;
    console.log('  NOT OK - ' + name + ' :: ' + (e?.stack || e?.message || e));
  }
}

console.log('== GAP-034 KV invalidation / revoked-token regression ==');

await t('delete with explicit KV rejects the old key on both auth lookups', async () => {
  const DB = freshDB();
  const KV = fakeKV();
  const { record, key } = await db.createToken(DB, 1, { name: 'victim', remain_quota: 100 });
  assert.ok(await db.getTokenByKey(DB, key, KV), 'key authenticates before deletion');
  assert.ok(KV.store.has(hotpath.CACHE_KEYS.token(record.key_hash)), 'live snapshot was cached');

  await db.deleteToken(DB, 1, record.id, KV);

  assert.equal(await db.getTokenByKey(DB, key, KV), null, 'relay auth rejects deleted key');
  assert.equal(await db.getTokenByKeyRaw(DB, key, KV), null, 'read-only auth rejects deleted key');
  assert.equal(KV.store.has(hotpath.CACHE_KEYS.token(record.key_hash)), false, 'stale entry removed');
  const row = await DB.prepare('SELECT deleted_at, status FROM tokens WHERE id = ?').bind(record.id).first();
  assert.ok(row.deleted_at > 0, 'D1 row retained as a soft delete');
  assert.equal(row.status, 2, 'row disabled');
});

await t('stale snapshot from another isolate cannot revive a deleted token', async () => {
  // Isolate A: only a read request, so the WeakMap binding exists here alone.
  const A = freshDB();
  const { record, key } = await db.createToken(A, 1, { name: 'shared-victim', remain_quota: 100 });
  const KV = fakeKV();
  assert.ok(await db.getTokenByKey(A, key, KV));
  assert.ok(KV.store.has(hotpath.CACHE_KEYS.token(record.key_hash)));

  // Isolate B: fresh D1 handle (= fresh WeakMap) sharing only KV. The row was
  // retired directly in D1, with no KV delete at all (report §3 repro).
  const B = freshDB();
  await B.prepare(
    `INSERT INTO tokens (id, user_id, name, key_hash, key_prefix, status, remain_quota,
       unlimited_quota, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, 2, 100, 1, ?, ?, ?)`
  ).bind(record.id, 1, 'shared-victim', record.key_hash, record.key_prefix, 1, 1, 1).run();

  assert.equal(await db.getTokenByKey(B, key, KV), null, 'B relay auth must not trust A snapshot');
  assert.equal(await db.getTokenByKeyRaw(B, key, KV), null, 'B raw auth must not trust A snapshot');
  assert.equal(KV.store.has(hotpath.CACHE_KEYS.token(record.key_hash)), false, 'stale snapshot purged');
});

await t('stale snapshot cannot hide a D1 disable (status 2)', async () => {
  const A = freshDB();
  const { record, key } = await db.createToken(A, 1, { name: 'disabled-later', remain_quota: 100 });
  const KV = fakeKV();
  assert.ok(await db.getTokenByKey(A, key, KV));

  const B = freshDB();
  await B.prepare(
    `INSERT INTO tokens (id, user_id, name, key_hash, key_prefix, status, remain_quota,
       unlimited_quota, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, 2, 100, 1, ?, ?, NULL)`
  ).bind(record.id, 1, 'disabled-later', record.key_hash, record.key_prefix, 1, 1).run();

  assert.equal(await db.getTokenByKey(B, key, KV), null, 'disabled key cannot relay');
  const raw = await db.getTokenByKeyRaw(B, key, KV);
  assert.equal(raw?.status, 2, 'raw lookup reports authoritative disabled state');
});

await t('batch delete with explicit KV revokes every targeted key', async () => {
  const DB = freshDB();
  const KV = fakeKV();
  const a = await db.createToken(DB, 1, { name: 'batch-a', remain_quota: 100 });
  const b = await db.createToken(DB, 1, { name: 'batch-b', remain_quota: 100 });
  const bystander = await db.createToken(DB, 1, { name: 'keep-me', remain_quota: 100 });
  assert.ok(await db.getTokenByKey(DB, a.key, KV));
  assert.ok(await db.getTokenByKey(DB, b.key, KV));
  assert.ok(await db.getTokenByKey(DB, bystander.key, KV));

  const r = await tokenGap034.deleteTokensBatch(DB, 1, [a.record.id, b.record.id], KV);
  assert.equal(r.count, 2);
  assert.equal(await db.getTokenByKey(DB, a.key, KV), null);
  assert.equal(await db.getTokenByKey(DB, b.key, KV), null);
  assert.ok(await db.getTokenByKey(DB, bystander.key, KV), 'untargeted token stays live');
});

await t('normal cached token is unaffected by authoritative revalidation', async () => {
  const DB = freshDB();
  const KV = fakeKV();
  const { record, key } = await db.createToken(DB, 1, { name: 'healthy', remain_quota: 100 });
  const first = await db.getTokenByKey(DB, key, KV);
  const second = await db.getTokenByKey(DB, key, KV);
  assert.equal(first.id, record.id);
  assert.equal(second.id, record.id, 'cache hit still resolves the live row');
  assert.ok(KV.store.has(hotpath.CACHE_KEYS.token(record.key_hash)), 'cache entry retained');
  assert.ok(await db.getTokenByKeyRaw(DB, key, KV), 'read-only lookup also stays valid');

  await db.toggleToken(DB, 1, record.id, 2, KV);
  assert.equal(await db.getTokenByKey(DB, key, KV), null, 'disable takes effect immediately');
  await db.toggleToken(DB, 1, record.id, 1, KV);
  assert.ok(await db.getTokenByKey(DB, key, KV), 're-enable restores normal auth');
});

await t('KV.delete failure aborts deletion instead of reporting success', async () => {
  const DB = freshDB();
  const KV = fakeKV({ failDelete: true });
  const { record, key } = await db.createToken(DB, 1, { name: 'kv-error', remain_quota: 100 });
  await assert.rejects(() => db.deleteToken(DB, 1, record.id, KV), /KV invalidation failed/);
  const row = await DB.prepare('SELECT deleted_at, status FROM tokens WHERE id = ?').bind(record.id).first();
  assert.equal(row.deleted_at, null, 'D1 row was not retired without invalidation');
  assert.equal(row.status, 1);
  assert.ok(await db.getTokenByKey(DB, key, fakeKV()), 'token still resolvable from D1');
});

console.log(`== GAP-034 KV invalidation: ${pass} passed, ${fail} failed ==`);
if (fail) process.exitCode = 1;
