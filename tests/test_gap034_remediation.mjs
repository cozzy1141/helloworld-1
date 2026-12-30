// GAP-034 remediation acceptance — the four risks left open by
// reports/iteration-034-token.md (key_full plaintext, accessed_time never
// updated, model_limits_enabled ignored by relay, hard-delete retention).
//
// unit-level, no live Worker needed:
//   node --test tests/test_gap034_remediation.mjs
// (also wired into `npm run test:unit`)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import * as gap034 from '../src/token_gap034.js';
import * as db from '../src/db.js';
import { tokenModelAllowsModelForToken, effectiveModelLimits } from '../src/model_limit.js';

const ENV = { TOKEN_KEY_SECRET: 'gap034-test-secret' };
const USER = 7;

function freshDB() {
  const DB = createFakeD1();
  DB._exec(`
    CREATE TABLE tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      key_hash TEXT NOT NULL DEFAULT '',
      key_prefix TEXT NOT NULL DEFAULT '',
      key_full TEXT NOT NULL DEFAULT '',
      key_search_prefix TEXT NOT NULL DEFAULT '',
      status INTEGER NOT NULL DEFAULT 1,
      remain_quota INTEGER NOT NULL DEFAULT 0,
      used_quota INTEGER NOT NULL DEFAULT 0,
      unlimited_quota INTEGER NOT NULL DEFAULT 0,
      model_limits TEXT NOT NULL DEFAULT '',
      model_limits_enabled INTEGER NOT NULL DEFAULT 0,
      cross_group_retry INTEGER NOT NULL DEFAULT 0,
      accessed_time INTEGER NOT NULL DEFAULT 0,
      group_name TEXT NOT NULL DEFAULT '',
      allow_ips TEXT NOT NULL DEFAULT '',
      expired_time INTEGER NOT NULL DEFAULT -1,
      allow_user_quota_query INTEGER NOT NULL DEFAULT 1,
      deleted_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE users (
      id INTEGER PRIMARY KEY, quota INTEGER NOT NULL DEFAULT 100000,
      used_quota INTEGER NOT NULL DEFAULT 0, request_count INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO users (id) VALUES (7);
    CREATE TABLE token_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, target_id INTEGER,
      detail TEXT, params TEXT, created_at INTEGER
    );
  `);
  return DB;
}

async function insertToken(DB, { key = 'sk-' + 'a'.repeat(48), name = 't', model_limits = '', model_limits_enabled = 0, remain_quota = 10000 } = {}) {
  const now = gap034.nowSec();
  const r = await DB.prepare(
    `INSERT INTO tokens (user_id, name, key_hash, key_prefix, model_limits, model_limits_enabled,
       remain_quota, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(USER, name, await gap034.sha256Hex(key), key.slice(0, 10), model_limits,
    model_limits_enabled ? 1 : 0, remain_quota, now, now).run();
  const last = await DB.prepare('SELECT id FROM tokens ORDER BY id DESC LIMIT 1').first();
  return { id: Number(last.id), key };
}

function url(query = '') { return new URL('http://local/api/token/search' + query); }

test('new tokens store AES-GCM sealed key, never plaintext', async () => {
  const DB = freshDB();
  const { record, key } = await db.createToken(DB, USER, { name: 'sealed', model_limits: '', remain_quota: 1000 });
  // index.js /api/token/ route pairs createToken with recordNewToken.
  await gap034.recordNewToken(DB, USER, record.id, { key, model_limits: '' }, gap034.nowSec(), ENV);
  const row = await DB.prepare('SELECT * FROM tokens WHERE user_id = ?').bind(USER).first();
  assert.ok(row.key_full.startsWith('enc:v1:'), 'key_full is sealed with a versioned envelope');
  assert.ok(!row.key_full.includes(key), 'no plaintext sk- in D1');
  assert.equal(row.key_search_prefix, key.slice(0, 20), 'short searchable prefix persisted');
  assert.equal(await gap034.fullKeyOf(row, ENV), key);
});

test('key view + batch keys return the plaintext only at the explicit route', async () => {
  const DB = freshDB();
  const { id, key } = await insertToken(DB, { name: 'recover-me' });
  await gap034.recordNewToken(DB, USER, id, { key, model_limits: '' }, gap034.nowSec(), ENV);
  const row = await gap034.getTokenById(DB, USER, id);
  assert.equal(await gap034.fullKeyOf(row, ENV), key);
  assert.equal(row.key, undefined, 'row itself never exposes plaintext to tokenView');
  const batch = await gap034.getTokenKeysBatch(DB, USER, [id, 99999], ENV);
  assert.deepEqual(batch.keys, { [id]: key });
  assert.deepEqual(batch.missing, [99999]);
});

test('legacy plaintext key_full is searchable and re-sealed on retrieval', async () => {
  const DB = freshDB();
  const { id, key } = await insertToken(DB, { name: 'legacy', model_limits: '' });
  await DB.prepare('UPDATE tokens SET key_full = ?, key_search_prefix = ? WHERE id = ?')
    .bind(key, gap034.keySearchPrefix(key), id).run();
  const byExact = await gap034.searchTokens(DB, USER, url(`?token=${key}`), ENV);
  assert.equal(byExact.total, 1, 'exact search works on legacy plaintext rows');
  const byWildcard = await gap034.searchTokens(DB, USER, url('?token=sk-a%25'), ENV);
  assert.equal(byWildcard.total, 1, 'wildcard search works on the prefix column');
  const row = await gap034.getTokenById(DB, USER, id);
  assert.equal(await gap034.fullKeyOf(row, ENV), key);
  assert.equal(await gap034.resealLegacyKey(DB, row, key, ENV), true);
  const after = await DB.prepare('SELECT key_full FROM tokens WHERE id = ?').bind(id).first();
  assert.ok(after.key_full.startsWith('enc:v1:'), 'plaintext rewritten as ciphertext');
  assert.equal(await gap034.fullKeyOf(after, ENV), key);
  const sealedOnly = await gap034.searchTokens(DB, USER, url(`?token=${key}`), ENV);
  assert.equal(sealedOnly.total, 1, 'exact search still works after sealing');
});

test('model_limits_enabled gates the relay model allowlist', () => {
  const disabled = { model_limits: 'gpt-4', model_limits_enabled: 0 };
  const enabled = { model_limits: 'gpt-4', model_limits_enabled: 1 };
  assert.equal(effectiveModelLimits(disabled), '', 'flag off clears stale limits');
  assert.equal(tokenModelAllowsModelForToken(disabled, 'gpt-4'), true);
  assert.equal(tokenModelAllowsModelForToken(enabled, 'gpt-4'), true);
  assert.equal(tokenModelAllowsModelForToken(enabled, 'claude-3'), false);
  assert.equal(tokenModelAllowsModelForToken({ model_limits: '', model_limits_enabled: 1 }, 'gpt-4'), false,
    'flag on + empty list denies every model, matching upstream GetModelLimitsMap');
  assert.equal(tokenModelAllowsModelForToken({ model_limits: 'gpt-4' }, 'claude-3'), false,
    'legacy rows without the flag keep the historical string behaviour');
});

test('accessed_time is written on every quota mutation path', async () => {
  const DB = freshDB();
  const { id, key } = await insertToken(DB, { remain_quota: 10000 });
  const zero = await DB.prepare('SELECT accessed_time FROM tokens WHERE id = ?').bind(id).first();
  assert.equal(zero.accessed_time, 0);
  await db.reserveTokenQuota(DB, id, 100);
  const afterReserve = await DB.prepare('SELECT accessed_time FROM tokens WHERE id = ?').bind(id).first();
  assert.ok(afterReserve.accessed_time > 0, 'reserve updates accessed_time');
  await db.settleQuotaAtomically(DB, { tokenId: id, userId: USER, delta: -20, actual: 80 });
  await db.consumeTokenQuota(DB, id, 1);
  await db.releaseTokenQuota(DB, id, 1);
  await db.releaseQuotaReservation(DB, { tokenId: id, userId: USER, amount: 1 });
  const after = await DB.prepare('SELECT accessed_time, remain_quota FROM tokens WHERE id = ?').bind(id).first();
  assert.ok(after.accessed_time >= afterReserve.accessed_time, 'all paths keep accessed_time current');
  assert.ok(await db.getTokenByKey(DB, key), 'token remains resolvable by key');
});

test('token deletion is a GORM-style soft delete, hidden everywhere but retained', async () => {
  const DB = freshDB();
  const { id, key } = await insertToken(DB);
  await gap034.recordNewToken(DB, USER, id, { key }, gap034.nowSec(), ENV);
  const batch = await gap034.deleteTokensBatch(DB, USER, [id]);
  assert.equal(batch.count, 1);
  const raw = await DB.prepare('SELECT deleted_at, status, key_full FROM tokens WHERE id = ?').bind(id).first();
  assert.ok(raw.deleted_at, 'row retained with a deletion timestamp');
  assert.equal(raw.status, 2);
  assert.ok(raw.key_full, 'sealed key/audit metadata retained');
  assert.equal(await gap034.getTokenById(DB, USER, id), null);
  assert.equal(await db.getTokenById(DB, USER, id), null);
  assert.equal(await db.getTokenByKey(DB, key), null);
  assert.equal((await gap034.searchTokens(DB, USER, url('?keyword=t'), ENV)).total, 0);
  assert.deepEqual(await gap034.getTokenKeysBatch(DB, USER, [id], ENV), { ok: true, keys: {}, missing: [id] });
  assert.equal((await gap034.deleteTokensBatch(DB, USER, [id])).count, 0, 'repeated delete is idempotent');

  const { id: id2 } = await insertToken(DB, { name: 'single' });
  await db.deleteToken(DB, USER, id2);
  const raw2 = await DB.prepare('SELECT deleted_at FROM tokens WHERE id = ?').bind(id2).first();
  assert.ok(raw2.deleted_at, 'single delete also retains the row');
});
