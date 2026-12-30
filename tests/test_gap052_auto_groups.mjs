// GAP-052 · token auto groups + cross-group retry unit suite.
// Run with: node tests/test_gap052_auto_groups.mjs
//
// Upstream reference: QuantumNous/new-api @185e1e5
//   setting/auto_group.go, service/group.go, middleware/auth.go,
//   service/channel_select.go, service/relay_error.go.
//
// Self-contained: fake D1 + fake KV, no Worker required. Exercises the real
// resolver, retry classifier, failover loop and billing primitives.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import * as auto from '../src/token_auto_groups.js';
import * as abilityIndex from '../src/ability_index.js';
import * as db from '../src/db.js';
import * as billing from '../src/billing.js';
import * as relayRetry from '../src/relay_retry.js';
import * as hotpath from '../src/hotpath_cache.js';
import * as groups from '../src/groups.js';
import * as tokenGap034 from '../src/token_gap034.js';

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
  DB._exec(`CREATE TABLE tokens (
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, name TEXT DEFAULT '', key_hash TEXT DEFAULT '',
    key_prefix TEXT DEFAULT '', status INTEGER DEFAULT 1, remain_quota INTEGER DEFAULT -1,
    used_quota INTEGER DEFAULT 0, unlimited_quota INTEGER DEFAULT 1, model_limits TEXT DEFAULT '',
    allow_ips TEXT DEFAULT '', group_name TEXT DEFAULT '', expired_time INTEGER DEFAULT -1,
    allow_user_quota_query INTEGER DEFAULT 1, cross_group_retry INTEGER DEFAULT 0,
    created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0)`);
  DB._exec(`CREATE TABLE users (
    id INTEGER PRIMARY KEY, username TEXT DEFAULT '', email TEXT DEFAULT '', role INTEGER DEFAULT 1,
    status INTEGER DEFAULT 1, group_name TEXT DEFAULT 'default', quota INTEGER DEFAULT 1000000,
    used_quota INTEGER DEFAULT 0, request_count INTEGER DEFAULT 0,
    created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0)`);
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

const USER = { id: 1, group_name: 'default', role: 1 };
const TOKEN = { id: 1, name: 'auto-token', group_name: '', cross_group_retry: false };

function addChannel(DB, id, group, priority = 0) {
  DB.prepare(`INSERT INTO channels (id,name,type,key,base_url,models,group_name,priority,status,created_at,updated_at)
              VALUES (?,?,'openai','sk-test','','gpt-4o',?,?,1,1,1)`)
    .bind(id, `ch-${id}`, group, priority).run();
}

function usable() { return { default: 1, vip: 0.5, svip: 0.3 }; }

console.log('== GAP-052 auto groups ==');

await t('validation: rules/whitelist/bounds and reject malformed input', async () => {
  const bad = auto.validateConfig({ rules: [{ source: 'bogus' }] });
  assert.equal(bad.ok, false);
  assert.equal(auto.validateConfig({ rules: [{ source: 'model', pattern: '[' }] }).ok, false);
  const checked = auto.validateConfig({
    enabled: true, groups: ['vip', 'vip', 'auto', ''], max_count: 99,
    rules: [{ source: 'token', field: 'name', pattern: '^pay', groups: ['svip'], priority: 3 }],
  });
  assert.equal(checked.ok, true);
  assert.deepEqual(checked.value.groups, ['vip']);
  assert.equal(checked.value.max_count, 50);
  assert.equal(checked.value.rules[0].source, 'token');
  const tok = auto.validateTokenConfig({ enabled: false, groups: ['vip'] });
  assert.equal(tok.value.enabled, false);
  assert.equal(auto.validateTokenConfig({ enabled: null }).value.enabled, null);
  assert.equal(auto.normalizeGroupList('auto').length, 0);
});

await t('global config persists in D1 options and is cache-invalidated', async () => {
  const { DB, KV } = fresh();
  const initial = await auto.loadGlobalConfig(DB, KV);
  assert.equal(initial.enabled, false);
  assert.deepEqual(initial.groups, ['default']);
  const saved = await auto.saveGlobalConfig(DB, KV, {
    enabled: true, groups: ['vip', 'svip'], max_count: 3,
    cross_group_retry: true, cross_retries: 2, backoff_ms: 5,
    rules: [{ source: 'model', pattern: '^gpt-4o$', groups: ['vip'] }],
  });
  assert.equal(saved.ok, true);
  const loaded = await auto.loadGlobalConfig(DB, KV);
  assert.equal(loaded.enabled, true);
  assert.deepEqual(loaded.groups, ['vip', 'svip']);
  assert.equal(loaded.max_count, 3);
  assert.equal(loaded.cross_retry ?? loaded.cross_group_retry, true);
  assert.equal(loaded.rules.length, 1);
  const row = await DB.prepare("SELECT value FROM options WHERE key = 'TokenAutoGroupsEnabled'").first();
  assert.equal(row.value, 'true');
  await auto.saveGlobalConfig(DB, KV, { ...loaded, enabled: false });
  assert.equal((await auto.loadGlobalConfig(DB, KV)).enabled, false);
});

await t('switch OFF keeps the inherited group (baseline behaviour)', async () => {
  const { DB, KV } = fresh();
  const plan = await auto.resolveAutoPlan({
    DB, KV, user: USER, token: TOKEN, model: 'gpt-4o', usable: usable(), fallbackGroup: 'default',
  });
  assert.equal(plan.enabled, false);
  assert.equal(plan.reason, 'disabled');
  assert.deepEqual(plan.groups, []);
  assert.equal(plan.selected, 'default');
  assert.equal(auto.groupForAttempt(plan, 1), '');
});

await t('rules: token/model/channel sources order groups and whitelist bounds them', async () => {
  const { DB, KV } = fresh();
  addChannel(DB, 11, 'vip', 0);
  addChannel(DB, 12, 'svip', 5);
  await abilityIndex.rebuildAllAbilities(DB);
  const config = await auto.saveGlobalConfig(DB, KV, {
    enabled: true, groups: ['default', 'vip', 'svip'], max_count: 2,
    rules: [
      { name: 'model-match', source: 'model', field: 'model', pattern: '^gpt-4o$', groups: ['vip'], priority: 1 },
      { name: 'capability', source: 'channel', min_priority: 5, priority: 5 },
    ],
  });
  const plan = await auto.resolveAutoPlan({
    DB, KV, user: USER, token: TOKEN, model: 'gpt-4o', usable: usable(),
    fallbackGroup: 'default', config: config.config,
  });
  assert.equal(plan.enabled, true);
  assert.deepEqual(plan.groups, ['svip', 'vip']);
  assert.equal(plan.selected, 'svip');
  assert.equal(plan.reasons[0].source, 'channel', 'channel capability rules rank first');
  assert.ok(plan.reasons.some((r) => r.source === 'model' && r.group === 'vip'));
  assert.ok(plan.reasons.some((r) => r.group === 'vip'), 'whitelist/capability fallback kept');
  const tokenPlan = await auto.resolveAutoPlan({
    DB, KV, user: USER, token: { ...TOKEN, name: 'payments' }, model: 'gpt-4o', usable: usable(),
    fallbackGroup: 'default', config: auto.validateConfig({
      ...config.config,
      rules: [{ name: 'token-match', source: 'token', field: 'name', pattern: '^pay', groups: ['vip'], priority: 20 }],
    }).value,
  });
  assert.equal(tokenPlan.selected, 'vip');
  assert.ok(tokenPlan.reasons.some((r) => r.source === 'token'));
});

await t('rules: channel ability filters out groups that cannot serve the model', async () => {
  const { DB, KV } = fresh();
  addChannel(DB, 11, 'vip');
  addChannel(DB, 12, 'svip');
  await abilityIndex.rebuildAllAbilities(DB);
  const saved = await auto.saveGlobalConfig(DB, KV, {
    enabled: true, groups: ['vip', 'svip'], max_count: 5,
  });
  const before = await auto.resolveAutoPlan({
    DB, KV, user: USER, token: TOKEN, model: 'gpt-4o', usable: usable(), config: saved.config,
  });
  assert.deepEqual(before.groups, ['vip', 'svip']);
  await db.setChannelStatus(DB, 12, 2);
  await abilityIndex.syncChannelAbilities(DB, await db.getChannelById(DB, 12));
  const after = await auto.resolveAutoPlan({
    DB, KV, user: USER, token: TOKEN, model: 'gpt-4o', usable: usable(), config: saved.config,
  });
  assert.deepEqual(after.groups, ['vip']);
  assert.equal(after.scores.svip.count, 0);
  // GAP-051 affinity is only an ordering hint, never a capability bypass.
  const affinity = await auto.resolveAutoPlan({
    DB, KV, user: USER, token: TOKEN, model: 'gpt-4o', usable: usable(),
    config: saved.config, affinityState: { channelId: 12 },
  });
  assert.deepEqual(affinity.groups, ['vip']);
});

await t('per-token config: kill switch, whitelist and inherited disabled state', async () => {
  const { DB, KV } = fresh();
  addChannel(DB, 11, 'vip');
  addChannel(DB, 12, 'svip');
  await abilityIndex.rebuildAllAbilities(DB);
  const saved = await auto.saveGlobalConfig(DB, KV, {
    enabled: true, groups: ['vip', 'svip'], max_count: 5, cross_group_retry: true,
  });
  const set = await auto.setTokenConfig(DB, 1, {
    enabled: false, groups: ['svip'], rules: [], cross_group_retry: true,
  });
  assert.equal(set.ok, true);
  const config = await auto.getTokenConfig(DB, 1);
  assert.equal(config.enabled, false);
  assert.deepEqual(config.groups, ['svip']);
  const off = await auto.resolveAutoPlan({
    DB, KV, user: USER, token: TOKEN, model: 'gpt-4o', usable: usable(), config: saved.config,
  });
  assert.equal(off.enabled, false, 'token-level off wins over global on');
  assert.equal(off.groups.length, 0);
  await auto.setTokenConfig(DB, 1, { enabled: null, groups: ['vip', 'svip'] });
  const inherit = await auto.getTokenConfig(DB, 1);
  assert.equal(inherit.enabled, null);
  const plan = await auto.resolveAutoPlan({
    DB, KV, user: USER, token: TOKEN, model: 'gpt-4o', usable: usable(), config: saved.config,
  });
  assert.equal(plan.enabled, true);
  assert.deepEqual(plan.groups, ['vip', 'svip']);
  assert.equal(plan.cross_group_retry, true, 'global cross-group switch applies when the token flag is unset');
  // A pinned token always keeps its explicit group.
  const pinned = await auto.resolveAutoPlan({
    DB, KV, user: USER, token: { ...TOKEN, group_name: 'vip' }, model: 'gpt-4o',
    usable: usable(), config: saved.config,
  });
  assert.equal(pinned.enabled, false);
  assert.equal(pinned.reason, 'pinned_group');
});

await t('retry classifier: 429/5xx/timeout retry; auth 4xx and budget stop', async () => {
  assert.deepEqual(auto.decideGroupRetry({ status: 429, attempt: 0, maxRetries: 2 }),
    { retry: true, reason: 'retryable_status' });
  assert.equal(auto.decideGroupRetry({ status: 503, attempt: 0, maxRetries: 2 }).retry, true);
  assert.equal(auto.decideGroupRetry({ isException: true, attempt: 0, maxRetries: 2 }).retry, true);
  assert.equal(auto.decideGroupRetry({ status: 401, attempt: 0, maxRetries: 2 }).retry, false);
  assert.equal(auto.decideGroupRetry({ status: 400, attempt: 0, maxRetries: 2 }).reason,
    'non_retryable_client_error');
  assert.equal(auto.decideGroupRetry({ status: 500, attempt: 2, maxRetries: 2 }).reason,
    'attempt_budget_exhausted');
  const plan = {
    enabled: true, groups: ['vip', 'svip'], cross_group_retry: true,
    cross_retries: 2, backoff_ms: 3, backoff_cap_ms: 8,
  };
  assert.equal(auto.groupForAttempt(plan, 0), 'vip');
  assert.equal(auto.groupForAttempt(plan, 1), 'svip');
  assert.equal(auto.groupForAttempt(plan, 9), 'svip');
  assert.equal(auto.groupForAttempt({ ...plan, cross_group_retry: false }, 2), 'vip');
  assert.equal(auto.backoffForAttempt(plan, 0), 0);
  assert.equal(auto.backoffForAttempt(plan, 1), 3);
  assert.equal(auto.backoffForAttempt(plan, 4), 8);
});

await t('cross-group retry: order, limit and auth-4xx immediate stop', async () => {
  const { DB, KV } = fresh();
  addChannel(DB, 11, 'vip');
  addChannel(DB, 12, 'svip');
  await abilityIndex.rebuildAllAbilities(DB);
  const env = { DB, KV };
  const basePlan = {
    enabled: true, groups: ['vip', 'svip'], selected: 'vip',
    cross_group_retry: true, cross_retries: 1, backoff_ms: 0, backoff_cap_ms: 0,
    reasons: [], scores: {},
  };
  const seen = [];
  let n = 0;
  const rr = await relayRetry.runRelay({
    env, model: 'gpt-4o', group: 'vip', fallbackKey: '',
    autoPlan: basePlan,
    settings: { maxRetries: 0, autoDisable: false, cooldownSec: 60, autoDisableKey: false },
    attempt: (ch) => {
      seen.push({ id: Number(ch.id), i: n });
      n++;
      return Promise.resolve(n === 1 ? { status: 500, errorText: 'upstream 500' }
        : { status: 200, reply: { ok: true } });
    },
  });
  assert.equal(rr.ok, true);
  assert.equal(rr.attempts, 2);
  assert.deepEqual(seen.map((x) => x.id), [11, 12]);
  assert.deepEqual(rr.attemptGroups.slice(0, 2), ['vip', 'svip']);
  assert.equal(rr.finalGroup, 'svip');

  n = 0;
  const denied = await relayRetry.runRelay({
    env, model: 'gpt-4o', group: 'vip', fallbackKey: '',
    autoPlan: basePlan,
    settings: { maxRetries: 0, autoDisable: false, cooldownSec: 60, autoDisableKey: false },
    attempt: () => {
      n++;
      return Promise.resolve({ status: 401, errorText: 'invalid api key' });
    },
  });
  assert.equal(denied.attempts, 1, 'auth error must not cross groups');
  assert.equal(denied.decision.reason, 'non_retryable_client_error');

  n = 0;
  const capped = await relayRetry.runRelay({
    env, model: 'gpt-4o', group: 'vip', fallbackKey: '',
    autoPlan: { ...basePlan, groups: ['vip', 'svip'], cross_retries: 2 },
    settings: { maxRetries: 0, autoDisable: false, cooldownSec: 60, autoDisableKey: false },
    attempt: () => { n++; return Promise.resolve({ status: 503, errorText: 'busy' }); },
  });
  assert.equal(capped.attempts, 3);
  assert.ok(capped.failed);
});

await t('billing: one reservation + one settlement across failed attempts', async () => {
  const { DB, KV } = fresh();
  addChannel(DB, 11, 'vip');
  addChannel(DB, 12, 'svip');
  await abilityIndex.rebuildAllAbilities(DB);
  DB.prepare("INSERT INTO tokens (id,user_id,name,remain_quota,used_quota,unlimited_quota,group_name,created_at,updated_at) VALUES (1,1,'t',1000,0,0,'',1,1)").run();
  DB.prepare("INSERT INTO users (id,username,group_name,quota,used_quota,request_count,created_at,updated_at) VALUES (1,'u','default',5000,0,0,1,1)").run();
  const token = await db.getTokenById(DB, 1, 1);
  const user = await db.getUserById(DB, 1, KV);
  const reserved = await billing.reserveForRelay(DB, {
    token, user, model: 'gpt-4o', body: {}, groupRatio: 0.5, cfg: {}, quota: 100,
  });
  assert.equal(reserved.ok, true);
  assert.equal(reserved.reserved, 100);
  let n = 0;
  const rr = await relayRetry.runRelay({
    env: { DB, KV }, model: 'gpt-4o', group: 'vip', fallbackKey: '',
    autoPlan: {
      enabled: true, groups: ['vip', 'svip'], selected: 'vip', cross_group_retry: true,
      cross_retries: 1, backoff_ms: 0, backoff_cap_ms: 0, reasons: [], scores: {},
    },
    settings: { maxRetries: 0, autoDisable: false, cooldownSec: 60, autoDisableKey: false },
    attempt: () => {
      n++;
      return Promise.resolve(n === 1 ? { status: 500, errorText: 'oops' }
        : { status: 200, reply: { ok: true } });
    },
  });
  assert.equal(rr.attempts, 2);
  const settled = await billing.settleForRelay(DB, {
    tokenId: 1, userId: 1, reserved: reserved.reserved, actual: 100,
  });
  assert.equal(settled.delta, 0);
  const afterToken = await db.getTokenById(DB, 1, 1);
  const afterUser = await db.getUserById(DB, 1, KV);
  assert.equal(afterToken.used_quota, 100, 'the failed attempt added no charge');
  assert.equal(afterUser.request_count, 1, 'exactly one billable request');
  assert.equal(afterUser.quota, 4900);

  // Failed request: release once, no settlement, no log/usage increment.
  const r2 = await billing.reserveForRelay(DB, {
    token: afterToken, user: afterUser, model: 'gpt-4o', body: {},
    groupRatio: 0.5, cfg: {}, quota: 100,
  });
  await billing.releaseForRelay(DB, { tokenId: 1, userId: 1, reserved: r2.reserved });
  const released = await db.getTokenById(DB, 1, 1);
  const releasedUser = await db.getUserById(DB, 1, KV);
  assert.equal(released.used_quota, 100);
  assert.equal(releasedUser.quota, 4900);
  assert.equal(releasedUser.request_count, 1);
});

await t('special usable groups: parse tolerates bad input and drops empty-after-prefix keys', async () => {
  assert.equal(groups.OPTION_GROUP_SPECIAL_USABLE_GROUP, 'group_ratio_setting.group_special_usable_group');
  assert.deepEqual(groups.parseGroupSpecialUsableGroup(null), {});
  assert.deepEqual(groups.parseGroupSpecialUsableGroup('{broken'), {});
  assert.deepEqual(groups.parseGroupSpecialUsableGroup('[1,2]'), {});
  assert.deepEqual(groups.parseGroupSpecialUsableGroup('{"vip":42}'), {});
  const parsed = groups.parseGroupSpecialUsableGroup(JSON.stringify({
    vip: {
      '-:default': '', '+:team-x': 'Team X', partner: 'Partner',
      '-:': 'drop-me', '+:': 'drop-me', '': 'drop-me',
      '*:default': 'Star', '-x': 'DashX', '+x': 'PlusX',
      num: 42, nil: null,
    },
    '': { '+:ghost': 'Ghost' },
    svc: 'not-an-object',
    empty: {},
  }));
  assert.deepEqual(parsed, {
    vip: {
      '-:default': '', '+:team-x': 'Team X', partner: 'Partner',
      '*:default': 'Star', '-x': 'DashX', '+x': 'PlusX', num: '42', nil: '',
    },
  });
});

await t('special usable groups: getRatioMaps really reads the registered D1 key; bad JSON fails open', async () => {
  const { DB } = fresh();
  const put = (k, v) => DB.prepare('INSERT INTO options (key, value) VALUES (?, ?)').bind(k, v).run();
  put('group_ratio', JSON.stringify({ default: 1, vip: 0.5 }));
  put('group_group_ratio', JSON.stringify({ vip: { 'team-x': 2 } }));
  put(groups.OPTION_GROUP_SPECIAL_USABLE_GROUP, JSON.stringify({ vip: { '-:default': '', '+:team-x': 'Team X' } }));
  const maps = await groups.getRatioMaps(DB);
  assert.deepEqual(maps.groupSpecialUsableGroup, { vip: { '-:default': '', '+:team-x': 'Team X' } });
  const usable = groups.usableGroups('vip', maps);
  assert.equal(Object.prototype.hasOwnProperty.call(usable, 'default'), false, '-:default removed via D1-loaded maps');
  assert.deepEqual(usable['team-x'], { ratio: 2, desc: 'Team X' }, 'group_group_ratio override wins for +: group');
  // Fail-open: malformed special JSON behaves exactly like no special config.
  const bad = fresh();
  bad.DB.prepare('INSERT INTO options (key, value) VALUES (?, ?)').bind('group_ratio', JSON.stringify({ default: 1, vip: 0.5 })).run();
  bad.DB.prepare('INSERT INTO options (key, value) VALUES (?, ?)').bind(groups.OPTION_GROUP_SPECIAL_USABLE_GROUP, '{broken').run();
  const badMaps = await groups.getRatioMaps(bad.DB);
  assert.deepEqual(badMaps.groupSpecialUsableGroup, {});
  assert.deepEqual(Object.keys(groups.usableGroups('vip', badMaps)).sort(), ['default', 'svip', 'vip']);
});

await t('special usable groups: -:/+: /bare semantics per user group, validateTokenGroup consumes them', async () => {
  const maps = {
    groupRatio: { default: 1, vip: 0.5, svip: 0.3 },
    groupGroupRatio: { vip: { 'team-x': 2 } },
    groupSpecialUsableGroup: {
      vip: { '-:default': 'ignored-desc', '+:team-x': 'Team X', partner: 'Partner' },
      default: { '-:vip': 'x' },
    },
  };
  const vip = groups.usableGroups('vip', maps);
  assert.equal(Object.prototype.hasOwnProperty.call(vip, 'default'), false, '-:default deleted for vip');
  assert.deepEqual(vip['team-x'], { ratio: 2, desc: 'Team X' });
  assert.deepEqual(vip.partner, { ratio: 1, desc: 'Partner' }, 'bare name added, ratio falls back to 1');
  assert.ok(vip.svip, 'unmentioned groups untouched');
  assert.equal(groups.validateTokenGroup('default', 'vip', maps).ok, false, '-: group rejected at token validation');
  assert.equal(groups.validateTokenGroup('team-x', 'vip', maps).ok, true, '+: group selectable once usable');
  assert.equal(groups.validateTokenGroup('partner', 'vip', maps).ok, true, 'bare group selectable');
  assert.equal(groups.resolveRequestGroup({ group_name: 'vip' }, { group_name: 'default' }, maps).ok, false);
  // Per-user isolation: default's special config does not leak into vip's view.
  const def = groups.usableGroups('default', maps);
  assert.equal(Object.prototype.hasOwnProperty.call(def, 'vip'), false);
  assert.ok(def.default);
  assert.equal(Object.prototype.hasOwnProperty.call(def, 'team-x'), false);
});

await t('special usable groups: mixed order (delete-then-add, add-then-delete, +: overwrite)', async () => {
  const base = { groupRatio: { default: 1, vip: 0.5, svip: 0.3 }, groupGroupRatio: {} };
  const delThenAdd = groups.usableGroups('vip', { ...base, groupSpecialUsableGroup: { vip: { '-:default': '', default: 'Back', '+:temp': 'T', '-:temp': '' } } });
  assert.deepEqual(delThenAdd.default, { ratio: 1, desc: 'Back' }, 'later bare entry re-adds a deleted group with its desc');
  assert.equal(Object.prototype.hasOwnProperty.call(delThenAdd, 'temp'), false, 'add-then-delete leaves the group absent');
  const addThenDel = groups.usableGroups('vip', { ...base, groupSpecialUsableGroup: { vip: { default: 'Back', '-:default': '' } } });
  assert.equal(Object.prototype.hasOwnProperty.call(addThenDel, 'default'), false, 'later -: entry wins over earlier bare add');
  const overwrite = groups.usableGroups('vip', { ...base, groupSpecialUsableGroup: { vip: { '+:default': 'Root' } } });
  assert.deepEqual(overwrite.default, { ratio: 1, desc: 'Root' }, '+: overwrites desc of an existing group');
});

await t('special usable groups: empty group, own-group fallback and anonymous isolation', async () => {
  const base = { groupRatio: { default: 1, vip: 0.5, svip: 0.3 }, groupGroupRatio: {} };
  // Own group specially deleted -> upstream fallback re-adds it as 'User group'.
  const selfDeleted = groups.usableGroups('vip', { ...base, groupSpecialUsableGroup: { vip: { '-:vip': 'x' } } });
  assert.deepEqual(selfDeleted.vip, { ratio: 0.5, desc: 'User group' });
  // Unconfigured own group also falls back (upstream unconditional for non-empty userGroup),
  // including for legacy hand-built maps without the new field.
  const custom = groups.usableGroups('acme', base);
  assert.deepEqual(custom.acme, { ratio: 1, desc: 'User group' });
  // Anonymous '': special settings never apply, no fallback, no ghost group.
  const withSpecial = { ...base, groupSpecialUsableGroup: { '': { '-:default': '', '+:ghost': 'G' }, vip: { '-:default': '' } } };
  assert.deepEqual(groups.usableGroups('', withSpecial), groups.usableGroups('', base));
  assert.equal(Object.prototype.hasOwnProperty.call(groups.usableGroups('', withSpecial), 'ghost'), false);
  assert.ok(groups.usableGroups('', withSpecial).default, 'anonymous view keeps default');
  // Unset userGroup adds no empty-named group either.
  const unset = groups.usableGroups(undefined, withSpecial);
  assert.equal(Object.prototype.hasOwnProperty.call(unset, ''), false);
  assert.equal(Object.prototype.hasOwnProperty.call(unset, 'ghost'), false);
});

await t('special usable groups: illegal prefixes are bare names, empty-after-prefix is a no-op', async () => {
  const maps = {
    groupRatio: { default: 1, vip: 0.5 }, groupGroupRatio: {},
    groupSpecialUsableGroup: {
      vip: { '-:': 'x', '+:': 'y', '': 'z', '*:default': 'Star', '-x': 'Dash', '+x': 'Plus' },
    },
  };
  const usable = groups.usableGroups('vip', maps);
  assert.equal(Object.prototype.hasOwnProperty.call(usable, ''), false, 'empty-after-prefix never creates an empty group');
  assert.ok(usable.default, "'*:default' is NOT an operator: default survives");
  assert.deepEqual(usable['*:default'], { ratio: 1, desc: 'Star' });
  assert.deepEqual(usable['-x'], { ratio: 1, desc: 'Dash' });
  assert.deepEqual(usable['+x'], { ratio: 1, desc: 'Plus' });
});

await t('special usable groups: token auto-groups usable injection inherits the special view', async () => {
  const { DB } = fresh();
  DB.prepare('INSERT INTO options (key, value) VALUES (?, ?)').bind('AutoGroups', JSON.stringify(['default', 'vip', 'team-x'])).run();
  const maps = {
    groupRatio: { default: 1, vip: 0.5 }, groupGroupRatio: {},
    groupSpecialUsableGroup: { vip: { '-:default': '', '+:team-x': 'Team X' } },
  };
  const r = await tokenGap034.tokenAutoGroups(DB, 'vip', maps, groups.usableGroups);
  assert.deepEqual(r.groups, ['vip', 'team-x'], 'deleted default filtered out, +: team-x kept, order preserved');
});

await t('wiring: admin-only route and real relay/billing call sites', async () => {
  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(src, /path\.startsWith\('\/api\/auto-groups'\)/);
  assert.match(src, /async function handleAutoGroupsAdmin[\s\S]*?legacyAdminDenied\(viewer\)/);
  // R2/GAP-024 A1 (ADD-KEEP): legacy gate is conjoined with the catalog
  // group:read/group:write permission, mirroring handleGroup (:4515).
  assert.match(src, /async function handleAutoGroupsAdmin[\s\S]*?requirePermission\(env, viewer, method === 'GET' \? 'group:read' : 'group:write'\)/);
  assert.match(src, /autoPlan,\s*\n\s*\/\/ Native OpenAI-speaking channels first/);
  assert.match(src, /billing\.settleForRelay\([^)]*reserved: reservation\.reserved/);
  const relaySrc = readFileSync(new URL('../src/relay_retry.js', import.meta.url), 'utf8');
  assert.match(relaySrc, /decideRetry: plan \? autoGroups\.decideGroupRetry/);
});

console.log(`GAP-052: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
