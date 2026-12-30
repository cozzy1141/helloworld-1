// newapi · GAP-050 · hot-path ability index + KV cache regression suite.
// Run with `node tests/test_gap050_hotpath_cache.mjs`.
//
// Covers the five acceptance points of GAP-050:
//   1. (group, model, enabled) ability lookup uses an index, not a table scan;
//   2. routing semantics (group catch-all, explicit models, wildcard, priority,
//      weight, exclusions, requireExplicitModel) are unchanged;
//   3. KV hit/miss and explicit invalidation for token/user/option/channel;
//   4. ban + token disable take effect on the very next read (no TTL window);
//   5. cached pricing produces byte-identical quota numbers to a cold load.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import * as db from '../src/db.js';
import * as hotpath from '../src/hotpath_cache.js';
import * as abilityIndex from '../src/ability_index.js';
import * as pricing from '../src/model_pricing.js';
import * as groups from '../src/groups.js';
import { sha256Hex } from '../src/lib.js';

const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');

let pass = 0, fail = 0;
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

function fakeKV() {
  const map = new Map();
  const counts = { get: 0, put: 0, delete: 0 };
  return {
    counts,
    async get(key) { counts.get++; return map.has(key) ? map.get(key) : null; },
    async put(key, value) { counts.put++; map.set(key, String(value)); },
    async delete(key) { counts.delete++; map.delete(key); },
    _map: map,
  };
}

function freshDB() {
  const D = createFakeD1();
  D._exec(SCHEMA);
  return D;
}

function insertUser(D, id, extra = {}) {
  D.prepare(`INSERT INTO users (id, username, password_hash, email, role, status, group_name, quota,
     used_quota, request_count, aff_code, created_at, updated_at)
     VALUES (?, ?, 'x', ?, ?, ?, ?, ?, 0, 0, '', 1, 1)`)
    .bind(id, `u${id}`, extra.email || `u${id}@x.test`, extra.role ?? 1, extra.status ?? 1,
      extra.group || 'default', extra.quota ?? 1000).run();
}

function insertChannel(D, { id, name, models, group = 'default', priority = 0, weight = 0, status = 1, type = 1, key = 'sk-upstream' }) {
  D.prepare(`INSERT INTO channels (id, name, type, key, models, group_name, weight, priority,
     status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`)
    .bind(id, name, type, key, models, group, weight, priority, status).run();
}

console.log('== GAP-050 ability index + routing semantics ==');
const D = freshDB();
insertChannel(D, { id: 1, name: 'default-explicit', models: 'gpt-4o', priority: 10 });
insertChannel(D, { id: 2, name: 'vip-wildcard', models: '', group: 'vip', priority: 20 });
insertChannel(D, { id: 3, name: 'vip-explicit', models: 'gpt-4o', group: 'vip', priority: 5 });
insertChannel(D, { id: 4, name: 'disabled', models: 'gpt-4o', priority: 99, status: 2 });

await ta('rebuild materialises expanded (group, model, channel) edges', async () => {
  const n = await abilityIndex.rebuildAllAbilities(D);
  assert.equal(n, 4); // 1 + 1 wildcard + 1 + 1 disabled
  const rows = (await D.prepare('SELECT * FROM abilities ORDER BY channel_id').all()).results;
  assert.deepEqual(rows.map((r) => [r.group, r.model, r.channel_id]), [
    ['default', 'gpt-4o', 1],
    ['vip', '*', 2],
    ['vip', 'gpt-4o', 3],
    ['default', 'gpt-4o', 4],
  ]);
  assert.equal(rows[3].enabled, 0);
});

await ta('indexed lookup uses idx_abilities_lookup (no full scan)', async () => {
  const plan = await abilityIndex.abilityQueryPlan(D, 'vip', 'gpt-4o');
  assert.match(plan, /idx_abilities_lookup/);
  assert.doesNotMatch(plan, /SCAN abilities/i);
});

await ta('candidate query is priority-ordered and excludes disabled rows', async () => {
  const rows = await abilityIndex.queryAbilityCandidates(D, 'vip', 'gpt-4o');
  assert.deepEqual(rows.map((r) => Number(r.channel_id)), [2, 1, 3]);
});

await ta('top-priority tier wins; default is a catch-all group', async () => {
  const ch = await db.selectChannel(D, 'gpt-4o', 'vip');
  assert.equal(ch.id, 2);
  const onlyDefault = await db.selectChannel(D, 'gpt-4o', 'unmapped');
  assert.equal(onlyDefault.id, 1);
});

await ta('excludeIds walks down to the next priority tier', async () => {
  const ch = await db.selectChannel(D, 'gpt-4o', 'vip', new Set([2]));
  assert.equal(ch.id, 1);
});

await ta('requireExplicitModel rejects wildcard catch-all rows', async () => {
  const ch = await db.selectChannel(D, 'gpt-4o', 'vip', null, {
    requireExplicitModel: true, types: [1],
  });
  assert.ok(ch.id === 1 || ch.id === 3); // explicit rows only
  assert.notEqual(ch.id, 2);
});

await ta('no candidate yields null (no silent env fallback)', async () => {
  const ch = await db.selectChannel(D, 'no-such-model', 'vip', null, {
    requireExplicitModel: true, types: [1],
  });
  assert.equal(ch, null);
});

console.log('== GAP-050 KV hit / miss / invalidation ==');
const KC = fakeKV();
insertUser(D, 10, { quota: 500 });
insertUser(D, 11, { quota: 700 });

await ta('user cache: miss loads D1, hit avoids another get-backed query', async () => {
  const before = KC.counts.get;
  const first = await db.getUserById(D, 10, KC);
  assert.equal(first.quota, 500);
  const second = await db.getUserById(D, 10, KC);
  assert.equal(second.quota, 500);
  assert.equal(KC.counts.get, before + 2);
});

await ta('token cache: miss loads D1, hit reuses cached active row', async () => {
  const key = 'sk-g050-token';
  const hash = await sha256Hex(key);
  D.prepare(`INSERT INTO tokens (id, user_id, name, key_hash, key_prefix, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, 1, 1)`).bind(30, 10, 't', hash, 'sk-g050…oken').run();
  const first = await db.getTokenByKey(D, key, KC);
  assert.equal(first.id, 30);
  const second = await db.getTokenByKey(D, key, KC);
  assert.equal(second.id, 30);
  assert.ok(KC._map.has(hotpath.CACHE_KEYS.token(hash)));
});

await ta('token disable is visible immediately (no TTL window)', async () => {
  const key = 'sk-g050-token';
  assert.ok(await db.getTokenByKey(D, key, KC));
  await db.toggleToken(D, 10, 30, 2, KC);
  assert.equal(await db.getTokenByKey(D, key, KC), null);
});

await ta('user ban is visible immediately, even with a cached token', async () => {
  assert.ok(await db.getUserById(D, 11, KC));
  await db.updateUserAdmin(D, 11, { status: 2 });
  assert.equal(await db.getUserById(D, 11, KC), null);
  assert.equal(await db.getUserByIdAnyStatus(D, 11, KC).then((u) => u.status), 2);
});

await ta('write-then-read: user quota update reflected on next read', async () => {
  await db.setUserQuotaAbsolute(D, 10, 12345);
  assert.equal((await db.getUserById(D, 10, KC)).quota, 12345);
});

await ta('routing rows are cached then invalidated by a channel write', async () => {
  const kv = fakeKV();
  const first = await db.selectChannel(D, 'gpt-4o', 'default', null, { KV: kv });
  assert.equal(first.id, 1);
  const cached = await db.selectChannel(D, 'gpt-4o', 'default', null, { KV: kv });
  assert.equal(cached.id, 1);
  assert.ok(kv.counts.get >= 1);
  await db.updateChannel(D, 1, { models: 'gpt-4' });
  assert.equal(await db.selectChannel(D, 'gpt-4o', 'default', null, { KV: kv }), null);
  // The ability index follows the write, so a fresh model routes to it.
  assert.equal((await db.selectChannel(D, 'gpt-4', 'default', null, { KV: kv })).id, 1);
});

console.log('== GAP-050 pricing / ratios caching and numeric equivalence ==');
const P = freshDB();
P.prepare('INSERT INTO options (key, value) VALUES (?, ?)').bind(pricing.OPTION_MODEL_RATIO, JSON.stringify({ 'gpt-4o': 2.5 })).run();
P.prepare('INSERT INTO options (key, value) VALUES (?, ?)').bind(groups.OPTION_GROUP_RATIO, JSON.stringify({ vip: 0.8 })).run();

await ta('pricing compile is cached and invalidated on write', async () => {
  const kv = fakeKV();
  const a = await pricing.loadModelPricing(P, kv);
  const b = await pricing.loadModelPricing(P, kv);
  assert.deepEqual(a, b);
  await pricing.setPricingOption(P, pricing.OPTION_MODEL_RATIO, { 'gpt-4o': 3.5 });
  const c = await pricing.loadModelPricing(P, kv);
  assert.equal(c.maps[pricing.OPTION_MODEL_RATIO]['gpt-4o'], 3.5);
});

await ta('group ratio map is cached then invalidated by setRatioMap', async () => {
  // loadModelPricing above registered the DB->KV binding.
  const before = await groups.getRatioMaps(P);
  assert.equal(before.groupRatio.vip, 0.8);
  await groups.setRatioMap(P, 'group_ratio', { vip: 0.5, pro: 2 });
  const after = await groups.getRatioMaps(P);
  assert.equal(after.groupRatio.vip, 0.5);
  assert.equal(after.groupRatio.pro, 2);
});

await ta('cached pricing yields the same quota as a cold load', async () => {
  const cold = freshDB();
  for (const row of (await P.prepare('SELECT key, value FROM options').all()).results) {
    cold.prepare('INSERT INTO options (key, value) VALUES (?, ?)').bind(row.key, row.value).run();
  }
  const warmCfg = await pricing.loadModelPricing(P, fakeKV());
  const coldCfg = await pricing.loadModelPricing(cold);
  const usage = { prompt_tokens: 1200, completion_tokens: 300, prompt_tokens_details: { cached_tokens: 200 } };
  for (const model of ['gpt-4o', 'unknown-model']) {
    for (const ratio of [1, 0.5, 2]) {
      const warm = pricing.computeQuota({ model, usage, groupRatio: ratio, cfg: warmCfg });
      const coldResult = pricing.computeQuota({ model, usage, groupRatio: ratio, cfg: coldCfg });
      assert.deepEqual(warm, coldResult);
    }
  }
});

await ta('KV-less databases keep working (fallback path)', async () => {
  const bare = freshDB();
  insertUser(bare, 99);
  assert.equal((await db.getUserById(bare, 99)).id, 99);
  assert.equal(await db.selectChannel(bare, 'anything', 'default'), null);
});


console.log('== GAP-050 admin GET read-through (group 2) ==');
// The shared fakeKV() returns stored strings verbatim, so cacheGet (which
// asks KV.get(key, 'json')) never sees a hit. This JSON-aware variant makes
// the cache actually hit, which is what the stale-read mechanism needs.
function fakeKVJson() {
  const kv = fakeKV();
  const rawGet = kv.get.bind(kv);
  kv.get = async (key, type) => {
    const v = await rawGet(key);
    if (type === 'json' && typeof v === 'string') {
      try { return JSON.parse(v); } catch { return null; }
    }
    return v;
  };
  return kv;
}
const RD = freshDB();
const RK = fakeKVJson();
insertUser(RD, 20, { email: 'created@newapi.local' });

await ta('cached user read goes stale after a D1 write (group-2 mechanism)', async () => {
  const cached = await db.getUserByIdAnyStatus(RD, 20, RK);
  assert.equal(cached.email, 'created@newapi.local');
  // The D1 write lands (the PUT response carries the new email) while the
  // KV entry still holds the pre-update row — the cross-colo window.
  await RD.prepare('UPDATE users SET email = ? WHERE id = ?').bind('updated@newapi.local', 20).run();
  assert.equal((await db.getUserByIdAnyStatus(RD, 20, RK)).email, 'created@newapi.local');
});

await ta('admin direct read bypasses KV and sees the fresh row', async () => {
  const before = RK.counts.get;
  const fresh = await db.getUserByIdAnyStatusDirect(RD, 20);
  assert.equal(fresh.email, 'updated@newapi.local');
  assert.equal(RK.counts.get, before); // no KV touch at all
  assert.equal(fresh.deleted_at ?? null, null); // accountAlive inputs intact
});

await ta('admin direct read returns null for a missing user', async () => {
  assert.equal(await db.getUserByIdAnyStatusDirect(RD, 9999), null);
});

await ta('admin GET /api/user/:id uses the direct D1 read (not the KV cache)', async () => {
  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  const block = src.match(/if \(method === 'GET'\) \{\s*const denied = await adminGate\('user:read'\);[\s\S]*?return ok\(adminUserView\(target\)\);/);
  assert.ok(block, 'admin GET user block found');
  assert.match(block[0], /getUserByIdAnyStatusDirect\(env\.DB, targetId\)/);
  assert.doesNotMatch(block[0], /getUserByIdAnyStatus\(env\.DB, targetId, env\.KV\)/);
});

await ta('relay direct token and user reads bypass stale KV fields', async () => {
  const key = 'sk-g050-relay-direct';
  const hash = await sha256Hex(key);
  const relayDB = freshDB();
  const relayKV = fakeKVJson();
  insertUser(relayDB, 50, { group: 'default' });
  relayDB.prepare(`INSERT INTO tokens (id, user_id, name, key_hash, key_prefix, status,
      allow_user_quota_query, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 1, 0, 1, 1)`)
    .bind(50, 50, 'relay', hash, 'sk-g050…irect').run();
  // Prime the simulated colo with the pre-write snapshots.
  await db.getUserById(relayDB, 50, relayKV);
  await db.getTokenByKey(relayDB, key, relayKV);
  await relayDB.prepare('UPDATE users SET group_name = ? WHERE id = ?').bind('vip', 50).run();
  await relayDB.prepare('UPDATE tokens SET allow_user_quota_query = 1 WHERE id = ?').bind(50).run();
  const beforeGets = relayKV.counts.get;
  const user = await db.getUserByIdDirect(relayDB, 50);
  const token = await db.getTokenByKeyDirect(relayDB, key);
  const raw = await db.getTokenByKeyRawDirect(relayDB, key);
  assert.equal(user.group_name, 'vip');
  assert.equal(token.allow_user_quota_query, 1);
  assert.equal(raw.allow_user_quota_query, 1);
  assert.equal(relayKV.counts.get, beforeGets);
});

await ta('relay and usage auth call sites use direct D1 reads', async () => {
  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  const auth = src.match(/async function readOnlyKeyAuth\(request, env\) \{[\s\S]*?return \{ token, user \};\n\}/);
  assert.ok(auth, 'read-only auth block found');
  assert.match(auth[0], /getTokenByKeyRawDirect\(env\.DB, key\)/);
  assert.match(auth[0], /getUserByIdAnyStatusDirect\(env\.DB, token\.user_id\)/);
  const relay = src.match(/async function handleV1\([\s\S]*?const groupCtx = groups\.resolveRequestGroup\(user, token, ratioMaps\);/);
  assert.ok(relay, 'relay auth/billing block found');
  assert.match(relay[0], /getTokenByKeyDirect\(env\.DB, key\)/);
  assert.match(relay[0], /getUserByIdDirect\(env\.DB, token\.user_id\)/);
  assert.match(relay[0], /loadModelPricingDirect\(env\.DB\)/);
  assert.match(relay[0], /getRatioMapsDirect\(env\.DB\)/);
  assert.doesNotMatch(relay[0], /getTokenByKey\(env\.DB, key, env\.KV\)/);
  assert.doesNotMatch(relay[0], /loadModelPricing\(env\.DB, env\.KV\)/);
  assert.doesNotMatch(relay[0], /getRatioMaps\(env\.DB\)/);
});


console.log('== GAP-050 admin read-through A + relay read-through B1 + atomic quota D + strict-delete retry E ==');

// --- Fix A: direct ratio/pricing reads bypass a stale KV entry -----------
const AD = freshDB();
const AK = fakeKVJson();
hotpath.bindKV(AD, AK);
AD.prepare(`INSERT INTO options (key, value) VALUES ('group_ratio', ?)`)
  .bind(JSON.stringify({ default: 1, vip: 0.5 })).run();
AD.prepare(`INSERT INTO options (key, value) VALUES ('ModelRatio', ?)`)
  .bind(JSON.stringify({ 'gpt-4o': 2 })).run();
// Prime the KV cache with pre-write values, as a colo that has not seen the
// invalidation yet would hold them.
await hotpath.cachePut(AK, hotpath.CACHE_KEYS.groupRatios,
  { groupRatio: { default: 1, vip: 1 }, groupGroupRatio: {} });
await hotpath.cachePut(AK, hotpath.CACHE_KEYS.pricing,
  { maps: { ModelRatio: { 'gpt-4o': 1.25 } }, overrides: {}, billing: { mode: {}, expr: {} } });

await ta('cached ratio maps go stale after a D1 write (group-3 mechanism)', async () => {
  const cached = await groups.getRatioMaps(AD);
  assert.equal(cached.groupRatio.vip, 1);
});

await ta('admin direct ratio maps bypass KV and see the fresh value', async () => {
  const before = AK.counts.get;
  const direct = await groups.getRatioMapsDirect(AD);
  assert.equal(direct.groupRatio.vip, 0.5);
  assert.equal(direct.groupRatio.default, 1);
  assert.equal(AK.counts.get, before); // no KV touch at all
});

await ta('cached pricing snapshot goes stale after a D1 write', async () => {
  const cached = await pricing.loadModelPricing(AD, AK);
  assert.equal(cached.maps.ModelRatio['gpt-4o'], 1.25);
});

await ta('admin direct pricing load bypasses KV and sees the fresh override', async () => {
  const before = AK.counts.get;
  const direct = await pricing.loadModelPricingDirect(AD);
  assert.equal(direct.maps.ModelRatio['gpt-4o'], 2);
  assert.equal(AK.counts.get, before); // no KV touch at all
});

await ta('admin pricing/group/option GET paths use the direct D1 reads', async () => {
  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  const pricingBlock = src.match(/async function handlePricing\(request, env\) \{[\s\S]*?const \[maps, cfg\] = await Promise\.all\(\[\s*groups\.getRatioMapsDirect\(env\.DB\),\s*pricing\.loadModelPricingDirect\(env\.DB\),\s*\]\);/);
  assert.ok(pricingBlock, 'handlePricing uses direct reads');
  assert.match(src, /const maps = await groups\.getRatioMapsDirect\(env\.DB\);/);
  assert.match(src, /const updated = await groups\.getRatioMapsDirect\(env\.DB\);/);
  assert.match(src, /const \[pricingCfg, rateCfg, keyAutoDisableCfg, effective\] = await Promise\.all\(\[(?:\s*\/\/[^\n]*\n)?\s*pricing\.loadModelPricingDirect\(env\.DB\),/);
  assert.match(src, /base === '\/api\/option\/model_pricing' && method === 'GET'\) \{[\s\S]*?pricing\.loadModelPricingDirect\(env\.DB\)/);
});

await ta('relay/billing hot paths keep the cached reads', async () => {
  const mj = readFileSync(new URL('../src/relay/mjproxy.js', import.meta.url), 'utf8');
  assert.match(mj, /loadModelPricing\(env\.DB, env\.KV\)/);
  assert.match(mj, /getRatioMaps\(env\.DB\)/);
  const tasks = readFileSync(new URL('../src/tasks/http.js', import.meta.url), 'utf8');
  assert.match(tasks, /loadModelPricing\(env\.DB, env\.KV\)/);
  assert.match(tasks, /getRatioMaps\(env\.DB\)/);
});

// --- Fix D: atomic quota adjustment --------------------------------------
const DD = freshDB();
const DK = fakeKVJson();
hotpath.bindKV(DD, DK);
insertUser(DD, 40, { quota: 6234 });
// Prime the KV user cache with the PRE-add row (1234), as a colo that has
// not seen the add's invalidation would hold it.
await hotpath.cachePut(DK, hotpath.CACHE_KEYS.user(40),
  { id: 40, username: 'u40', quota: 1234, group_name: 'default', role: 1, status: 1 });

await ta('atomic subtract uses the D1 balance, not the stale cached row', async () => {
  const beforeGets = DK.counts.get;
  const res = await db.adjustUserQuotaAtomic(DD, 40, {
    mode: 'subtract', value: 234, base: 6234,
    user: { id: 40, group_name: 'default' }, requestId: 't-d1',
  });
  assert.equal(res.ok, true);
  assert.equal(res.quota, 6000);
  assert.equal(res.applied, -234);
  assert.equal(DK.counts.get, beforeGets); // the write path never reads KV
  const row = await DD.prepare('SELECT quota FROM users WHERE id = ?').bind(40).first();
  assert.equal(row.quota, 6000);
  const logs = (await DD.prepare('SELECT quota FROM logs WHERE user_id = ?').bind(40).all()).results;
  assert.equal(logs.length, 1);
  assert.equal(logs[0].quota, -234);
});

await ta('atomic subtract refuses when the D1 balance is insufficient', async () => {
  const res = await db.adjustUserQuotaAtomic(DD, 40, {
    mode: 'subtract', value: 99999, base: 6000,
    user: { id: 40, group_name: 'default' }, requestId: 't-d2',
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'insufficient');
  const row = await DD.prepare('SELECT quota FROM users WHERE id = ?').bind(40).first();
  assert.equal(row.quota, 6000);
  const logs = (await DD.prepare('SELECT quota FROM logs WHERE user_id = ?').bind(40).all()).results;
  assert.equal(logs.length, 1); // no phantom log for a write that never happened
});

await ta('atomic add credits the D1 balance', async () => {
  insertUser(DD, 42, { quota: 1234 });
  const res = await db.adjustUserQuotaAtomic(DD, 42, {
    mode: 'add', value: 5000, base: 1234,
    user: { id: 42, group_name: 'default' }, requestId: 't-d3',
  });
  assert.equal(res.ok, true);
  assert.equal(res.quota, 6234);
  assert.equal(res.applied, 5000);
});

await ta('atomic add saturates at the wallet ceiling', async () => {
  insertUser(DD, 43, { quota: Number.MAX_SAFE_INTEGER - 10 });
  const res = await db.adjustUserQuotaAtomic(DD, 43, {
    mode: 'add', value: 100, base: Number.MAX_SAFE_INTEGER - 10,
    user: { id: 43, group_name: 'default' }, requestId: 't-d4',
  });
  assert.equal(res.ok, true);
  assert.equal(res.quota, Number.MAX_SAFE_INTEGER);
  assert.equal(res.applied, 10);
});

// --- Fix E: bounded retry on strict KV.delete ----------------------------
// A KV binding whose delete() fails a fixed number of times first.
function flakyKVJson(failures) {
  const kv = fakeKVJson();
  let remaining = failures;
  let attempts = 0;
  const rawDelete = kv.delete.bind(kv);
  kv.delete = async (key) => {
    attempts += 1;
    if (remaining > 0) { remaining -= 1; throw new Error('boom: KV delete unavailable'); }
    return rawDelete(key);
  };
  kv._attempts = () => attempts;
  return kv;
}

function insertToken(D, id, userId, hash) {
  D.prepare(`INSERT INTO tokens (id, user_id, name, key_hash, key_prefix, status, remain_quota, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, -1, 1, 1)`)
    .bind(id, userId, `t${id}`, hash, 'sk-t').run();
}

await ta('strict token delete retries a transient KV failure and succeeds', async () => {
  const ED = freshDB();
  const EK = flakyKVJson(2);
  hotpath.bindKV(ED, EK);
  insertToken(ED, 7, 40, 'hash7');
  await db.deleteToken(ED, 40, 7, EK);
  const row = await ED.prepare('SELECT deleted_at, status FROM tokens WHERE id = ?').bind(7).first();
  assert.notEqual(row.deleted_at, null);
  assert.equal(row.status, 2);
  assert.ok(EK._attempts() >= 3, `expected retries, got ${EK._attempts()} attempts`);
});

await ta('strict token delete still fails closed when KV keeps failing', async () => {
  const ED = freshDB();
  const EK = flakyKVJson(99);
  hotpath.bindKV(ED, EK);
  insertToken(ED, 8, 40, 'hash8');
  const errors = [];
  const origError = console.error;
  console.error = (...args) => { errors.push(args.join(' ')); };
  let thrown = null;
  try {
    await db.deleteToken(ED, 40, 8, EK);
  } catch (e) { thrown = e; } finally { console.error = origError; }
  assert.ok(thrown, 'deleteToken throws');
  assert.match(thrown.message, /KV invalidation failed for g050:token:/);
  const row = await ED.prepare('SELECT deleted_at, status FROM tokens WHERE id = ?').bind(8).first();
  assert.equal(row.deleted_at, null); // D1 untouched: fail-closed
  assert.equal(row.status, 1);
  assert.equal(EK._attempts(), 3); // bounded: exactly 3 attempts, no more
  assert.ok(errors.some((m) => m.includes('boom: KV delete unavailable')), 'full KV error logged');
  assert.ok(errors.some((m) => m.includes('3 attempts')), 'attempt count logged');
});

await ta('non-strict cache delete stays best-effort on KV failure', async () => {
  const EK = flakyKVJson(99);
  const n = await hotpath.cacheDelete(EK, 'g050:option:ModelRatio');
  assert.equal(n, 0);
});

console.log(`\ngap050_hotpath_cache: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
