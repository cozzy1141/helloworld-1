// GAP-051 · channel affinity unit suite.
// Run with: node tests/test_gap051_channel_affinity.mjs
//
// Upstream reference: QuantumNous/new-api @185e1e5
//   setting/operation_setting/channel_affinity_setting.go
//   service/channel_affinity.go, service/channel_select.go
//   controller/channel_affinity_cache.go
//
// Self-contained (no running Worker): fake D1 + fake KV exercise the real
// config validator, KV pin writer, db.selectChannel preference layer and the
// affinity usage/cache/permission surfaces.
import assert from 'node:assert/strict';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import * as affinity from '../src/channel_affinity.js';
import * as hotpath from '../src/hotpath_cache.js';
import * as db from '../src/db.js';
import * as abilityIndex from '../src/ability_index.js';
import * as gap032 from '../src/gap032.js';
import { optionPermissionFor } from '../src/auth/authz_guard.js';

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok ${passed + failed} - ${name}`); }
  catch (e) { failed++; console.error(`not ok ${passed + failed} - ${name}\n  ${e.stack || e}`); }
}

const CHANNEL_COLUMNS = `id INTEGER PRIMARY KEY, name TEXT DEFAULT '', type INTEGER DEFAULT 1,
  key TEXT DEFAULT '', base_url TEXT DEFAULT '', models TEXT DEFAULT '', group_name TEXT DEFAULT 'default',
  weight INTEGER DEFAULT 0, priority INTEGER DEFAULT 0, status INTEGER DEFAULT 1,
  model_mapping TEXT DEFAULT '', remark TEXT DEFAULT '', test_model TEXT DEFAULT '',
  tested_at INTEGER DEFAULT 0, response_time INTEGER DEFAULT 0, balance REAL DEFAULT 0,
  balance_updated_at INTEGER DEFAULT 0, balance_error TEXT DEFAULT '', multi_key_mode TEXT DEFAULT 'random',
  multi_key_status TEXT DEFAULT '{}', multi_key_polling_index INTEGER DEFAULT 0,
  created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0, tag TEXT DEFAULT '',
  setting TEXT DEFAULT '{}', settings TEXT DEFAULT '{}', other TEXT DEFAULT '', auto_ban INTEGER DEFAULT 1,
  status_code_mapping TEXT DEFAULT '', param_override TEXT DEFAULT '', header_override TEXT DEFAULT '',
  other_info TEXT DEFAULT '', channel_info TEXT DEFAULT '{}', used_quota REAL DEFAULT 0,
  openai_organization TEXT DEFAULT '', test_time INTEGER DEFAULT 0`;

function fresh() {
  const DB = createFakeD1();
  DB._exec('CREATE TABLE options (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT "")');
  DB._exec(`CREATE TABLE channels (${CHANNEL_COLUMNS})`);
  DB._exec('CREATE TABLE abilities ("group" TEXT NOT NULL, model TEXT NOT NULL, channel_id INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, priority INTEGER DEFAULT 0, weight INTEGER DEFAULT 0, PRIMARY KEY ("group",model,channel_id))');
  const map = new Map();
  const KV = {
    _map: map,
    async get(key, type) {
      const value = map.has(key) ? map.get(key) : null;
      if (value !== null && type === 'json' && typeof value === 'string') {
        try { return JSON.parse(value); } catch { return null; }
      }
      return value;
    },
    async put(key, value) { map.set(key, String(value)); },
    async delete(key) { map.delete(key); },
    async list({ prefix = '', cursor, limit = 1000 } = {}) {
      const names = [...map.keys()].filter((k) => k.startsWith(prefix));
      return { keys: names.slice(0, limit).map((name) => ({ name })), list_complete: true };
    },
  };
  hotpath.bindKV(DB, KV);
  return { DB, KV, map };
}

function channel(DB, id, { priority = 0, status = 1, group = 'vip', models = 'gpt-4o' } = {}) {
  DB.prepare(`INSERT INTO channels (id,name,type,key,base_url,models,group_name,priority,status,created_at,updated_at)
              VALUES (?,?,1,'sk-test','',?,?,?,?,1,1)`)
    .bind(id, `ch-${id}`, models, group, priority, status).run();
}

const RULE = {
  rule_name: 'vip-pin', source: 'request_path', path_regex: '/v1/chat/completions',
  model_regex: 'gpt-4o', group: 'vip', channel_id: 7,
  key_sources: [{ type: 'gjson', path: 'user_id' }],
  include_group_in_request_key: true, include_model_in_request_key: true,
  ttl_seconds: 300,
};
function context(userId = 42) {
  return {
    userId,
    headers: {},
    path: '/v1/chat/completions',
    body: { model: 'gpt-4o', messages: [], user_id: userId },
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}
const STATS = { ruleName: 'vip-pin', usingGroup: 'vip', keyFp: null };

console.log('== GAP-051 channel affinity ==');
const { DB, KV, map } = fresh();
channel(DB, 7, { priority: 0 });   // affinity target
channel(DB, 8, { priority: 0 });   // equal-priority peer
channel(DB, 9, { priority: 0 });   // peers used to test priority semantics
await abilityIndex.rebuildAllAbilities(DB);

await t('config: admin patch persists, compiles and rejects invalid rules', async () => {
  const applied = await affinity.applyAffinityConfig(DB, KV, {
    enabled: true, session_mode: 'prefer', rules: [RULE],
  });
  assert.equal(applied.ok, true, applied.error);
  assert.equal(applied.config.enabled, true);
  assert.equal(applied.config.session_mode, 'prefer');
  assert.equal(applied.config.rules.length, 1);
  const policy = await affinity.loadAffinityPolicy(DB, KV);
  assert.equal(policy.affinity.rules[0].channel_id, 7);
  const bad = await affinity.applyAffinityConfig(DB, KV, {
    rules: [{ rule_name: 'bad', source: 'not-a-source' }],
  });
  assert.equal(bad.ok, false);
});

await t('config: KV policy cache is explicit-delete, not TTL-dependent', async () => {
  await affinity.loadAffinityPolicy(DB, KV);
  assert.equal(map.has(hotpath.CACHE_KEYS.affinityPolicy), true);
  const changed = await affinity.applyAffinityConfig(DB, KV, {
    rules: [{ ...RULE, channel_id: 8 }],
  });
  assert.equal(changed.ok, true);
  const policy = await affinity.loadAffinityPolicy(DB, KV);
  assert.equal(policy.affinity.rules[0].channel_id, 8);
  await affinity.applyAffinityConfig(DB, KV, { rules: [RULE] });
});

await t('affinity hit: pin wins inside the top-priority tier', async () => {
  const ctx = context();
  // Without affinity the weighted tier may pick either peer; force the
  // deterministic case by excluding the other candidate.
  const plain = await db.selectChannel(DB, 'gpt-4o', 'vip', new Set([7, 9]), { KV });
  assert.equal(Number(plain?.id), 8);
  const pinned = await db.selectChannel(DB, 'gpt-4o', 'vip', null, { KV, affinity: ctx });
  assert.equal(Number(pinned?.id), 7, 'affinity channel must be preferred');
  assert.equal(ctx.__g051Affinity.outcome.used, true);
  const pins = await hotpath.listAffinityCacheKeys(KV);
  assert.equal(pins.length, 1);
  assert.ok(pins[0].startsWith('affinity:cache:vip-pin:gpt-4o:vip:'));

  const second = await db.selectChannel(DB, 'gpt-4o', 'vip', null, { KV, affinity: context() });
  assert.equal(Number(second?.id), 7);
  const stats = await gap032.getAffinityUsageStats(KV, {
    ruleName: 'vip-pin', usingGroup: 'vip', keyFp: STATS.keyFp || ctx.__g051Affinity.fingerprint,
  });
  assert.equal(stats.total, 2);
  assert.equal(stats.hit, 2);
  assert.equal(stats.cache_hits, 1, 'second request reused the KV pin');
  assert.equal(stats.prompt_tokens, 20);

  // User dimension lives in the key-source fingerprint for static rules, so
  // two users never share a pin even when group/model/rule are identical.
  const other = context(43);
  await db.selectChannel(DB, 'gpt-4o', 'vip', null, { KV, affinity: other });
  assert.equal((await hotpath.listAffinityCacheKeys(KV)).length, 2);
  assert.notEqual(other.__g051Affinity.key, ctx.__g051Affinity.key);
  await KV.delete(other.__g051Affinity.key);
});

await t('priority semantics: a lower-priority pin never outranks a higher tier', async () => {
  const ctx = context();
  await db.updateChannel(DB, 7, { priority: -5 });
  await db.updateChannel(DB, 9, { priority: 100 });
  const ch = await db.selectChannel(DB, 'gpt-4o', 'vip', null, { KV, affinity: ctx });
  assert.equal(Number(ch?.id), 9, 'priority 100 tier wins over the pinned channel');
  assert.equal(ctx.__g051Affinity.outcome.fallback, true);
  await db.updateChannel(DB, 7, { priority: 0 });
  await db.updateChannel(DB, 9, { priority: 0 });
});

await t('unavailable channel: disabled pin is deleted and routing falls back', async () => {
  const ctx = context();
  assert.equal((await db.selectChannel(DB, 'gpt-4o', 'vip', null, { KV, affinity: ctx }))?.id, 7);
  assert.ok((await hotpath.listAffinityCacheKeys(KV)).length > 0);
  await db.setChannelStatus(DB, 7, 2);
  assert.equal((await hotpath.listAffinityCacheKeys(KV)).length, 0, 'disable invalidates pins immediately');
  const after = context();
  const ch = await db.selectChannel(DB, 'gpt-4o', 'vip', null, { KV, affinity: after });
  assert.notEqual(Number(ch?.id), 7);
  assert.ok(Number(ch?.id) > 0, 'normal ability routing still returns a channel');
  assert.equal(after.__g051Affinity.outcome.fallback, true);
  const fp = after.__g051Affinity.fingerprint;
  const stats = await gap032.getAffinityUsageStats(KV, { ruleName: 'vip-pin', usingGroup: 'vip', keyFp: fp });
  assert.ok(stats.fallback >= 1);
  await db.setChannelStatus(DB, 7, 1);
  await abilityIndex.syncChannelAbilities(DB, await db.getChannelById(DB, 7));
});

await t('cache view/clear: scoped clear forces recomputation; no dirty pin survives', async () => {
  const first = context();
  await db.selectChannel(DB, 'gpt-4o', 'vip', null, { KV, affinity: first });
  assert.ok((await affinity.affinityCacheStats(DB, KV)).stats.total >= 1);
  const cleared = await affinity.clearAffinityCache(DB, KV, { rule_name: 'vip-pin' });
  assert.equal(cleared.ok, true);
  assert.equal((await hotpath.listAffinityCacheKeys(KV)).length, 0);
  const recomputed = context();
  const picked = await db.selectChannel(DB, 'gpt-4o', 'vip', null, { KV, affinity: recomputed });
  assert.equal(Number(picked?.id), 7, 'next request recomputes the preference');
  assert.equal(recomputed.__g051Affinity.hit, false);
  const all = await affinity.clearAffinityCache(DB, KV, { all: 'true' });
  assert.equal(all.ok, true);
  assert.equal((await hotpath.listAffinityCacheKeys(KV)).length, 0);
  assert.equal((await affinity.clearAffinityCache(DB, KV, {})).ok, false);
});

await t('permissions: config admin-only, usage read follows log:read rules', async () => {
  assert.equal(affinity.isAffinityAdmin({ id: 1, role: 100 }), true);
  assert.equal(affinity.isAffinityAdmin({ id: 2, role: 1 }), false);
  assert.equal(affinity.isAffinityAdmin(null), false);
  assert.equal(optionPermissionFor('GET', '/api/option/channel_affinity'), 'option:read');
  assert.equal(optionPermissionFor('PATCH', '/api/option/channel_affinity'), 'option:write');

  const env = { DB, KV };
  const url = new URL('http://local/api/log/channel_affinity_usage_cache?rule_name=vip-pin&key_fp=abc');
  const req = (user) => new Request(url, { method: 'GET' });
  const anon = await gap032.handleGap032(req(null), env, url.pathname, url, {
    currentUser: async () => null, isAdmin: (u) => !!u && Number(u.role) >= 10,
  });
  assert.equal(anon.status, 401);
  const demo = await gap032.handleGap032(req({ id: 2 }), env, url.pathname, url, {
    currentUser: async () => ({ id: 2, role: 1 }), isAdmin: (u) => Number(u?.role) >= 10,
  });
  assert.equal(demo.status, 403);
  const admin = await gap032.handleGap032(req({ id: 1 }), env, url.pathname, url, {
    currentUser: async () => ({ id: 1, role: 100 }), isAdmin: (u) => Number(u?.role) >= 10,
  });
  assert.equal(admin.status, 200);
  const body = await admin.json();
  assert.equal(body.data.rule_name, 'vip-pin');
  assert.equal(typeof body.data.fallback, 'number');
});

await t('no KV binding: affinity degrades to ordinary routing without deadlock', async () => {
  const bare = fresh();
  channel(bare.DB, 11, { group: 'default' });
  await abilityIndex.rebuildAllAbilities(bare.DB);
  await affinity.applyAffinityConfig(bare.DB, bare.KV, { rules: [RULE] });
  const ctx = context();
  const ch = await db.selectChannel(bare.DB, 'gpt-4o', 'vip', null, { affinity: ctx });
  assert.ok(ch, 'routing works even when opts.KV is absent');
});

console.log(`GAP-051 tests: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
