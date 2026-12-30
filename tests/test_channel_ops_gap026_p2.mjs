// GAP-026 (批次 2) · 渠道运维写 API 单元测试
//
// 纯逻辑 + 依赖注入的 D1 全部覆盖；`node tests/test_channel_ops_gap026_p2.mjs`。
// HTTP 鉴权/审计接线在 index.js 的 handleChannel 内，用源码级静态断言核对。
//
// 上游基线：QuantumNous/new-api @185e1e5
//   router/channel-router.go channelPermissionRoutes
//   controller/channel_upstream_update.go detect/apply(+all)
//   controller/channel.go DeleteDisabledChannel / DeleteChannelBatch / FixChannelsAbilities /
//                        DisableTagChannels / EnableTagChannels / EditTagChannels /
//                        BatchSetChannelTag
//   model/ability.go FixAbility, model/channel.go tag/delete helpers
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import * as systemOps from '../src/system_ops.js';
import {
  STATUS_ENABLED, STATUS_MANUALLY_DISABLED, STATUS_AUTO_DISABLED,
  normalizeModelNames, mergeModelNames, subtractModelNames, intersectModelNames,
  applySelectedModelChanges, modelsFromChannel, parseModelMapping, collectPendingChanges,
  buildModelsUrl, extractModelIds, fetchUpstreamModelIds,
  ensureUpstreamSchema, getUpstreamState, saveUpstreamState,
  detectChannelUpdates, applyChannelUpdates, detectAllChannels, applyAllChannels,
  recordModelUpdateTask, listEnabledChannels, listChannelById,
  normalizeIds, deleteChannelsByIds, deleteDisabledChannels, listDisabledChannelIds,
  listChannelsByTag, setStatusByTag, buildTagEditPatch, TAG_EDIT_ERROR_MESSAGES,
  updateChannelsByTag, setTagByIds, loadAllChannelsForFix, summarizeAbilityFix,
} from '../src/channel_ops_gap026_p2.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

const CHANNELS_DDL = `CREATE TABLE channels (
  id INTEGER PRIMARY KEY, name TEXT DEFAULT '', models TEXT DEFAULT '',
  group_name TEXT DEFAULT 'default', status INTEGER DEFAULT 1,
  model_mapping TEXT DEFAULT '', priority INTEGER DEFAULT 0, weight INTEGER DEFAULT 0,
  base_url TEXT DEFAULT '', key TEXT DEFAULT '', updated_at INTEGER DEFAULT 0)`;

function db() {
  const DB = createFakeD1();
  DB._exec(CHANNELS_DDL);
  return DB;
}
function insertChannel(DB, row) {
  DB.prepare(
    `INSERT INTO channels (id, name, models, group_name, status, model_mapping, priority, weight, base_url, key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    row.id, row.name ?? `ch${row.id}`, row.models ?? '', row.group_name ?? 'default',
    row.status ?? 1, row.model_mapping ?? '', row.priority ?? 0, row.weight ?? 0,
    row.base_url ?? '', row.key ?? '',
  ).run();
}
function stubFetch(payload, { ok = true, status = 200 } = {}) {
  return async () => ({ ok, status, json: async () => payload });
}

console.log('== model-name set helpers (controller/channel_upstream_update.go) ==');
t('normalize trims, drops empties, preserves order and dedupes', () => {
  assert.deepEqual(normalizeModelNames([' a ', 'b', '', 'a', 'c ', null]), ['a', 'b', 'c']);
});
t('merge keeps base order then appends new', () => {
  assert.deepEqual(mergeModelNames(['a', 'b'], ['b', 'c', 'a', 'd']), ['a', 'b', 'c', 'd']);
});
t('subtract removes present entries', () => {
  assert.deepEqual(subtractModelNames(['a', 'b', 'c'], ['b', 'x']), ['a', 'c']);
});
t('intersect keeps base order, only allowed', () => {
  assert.deepEqual(intersectModelNames(['a', 'b', 'c'], ['c', 'a']), ['a', 'c']);
});
t('applySelectedModelChanges: add wins over remove', () => {
  assert.deepEqual(applySelectedModelChanges(['a', 'b'], ['b', 'c'], ['a', 'b']), ['b', 'c']);
});

console.log('== model_mapping + pending diff ==');
t('parseModelMapping tolerates empty/{} / invalid', () => {
  assert.deepEqual(parseModelMapping(''), {});
  assert.deepEqual(parseModelMapping('{}'), {});
  assert.deepEqual(parseModelMapping('not json'), {});
  assert.deepEqual(parseModelMapping('{" alias ":" real ","":"x"}'), { alias: 'real' });
});
t('modelsFromChannel splits comma string', () => {
  assert.deepEqual(modelsFromChannel({ models: ' a, b ,,c ' }), ['a', 'b', 'c']);
  assert.deepEqual(modelsFromChannel({ models: '' }), []);
});
t('pending: add upstream-only, remove local-only', () => {
  const p = collectPendingChanges({
    localModels: ['a', 'b'], upstreamModels: ['a', 'c'], ignoredModels: [], modelMapping: {},
  });
  assert.deepEqual(p.addModels, ['c']);
  assert.deepEqual(p.removeModels, ['b']);
});
t('pending: mapping redirect target counts as covered; source is protected', () => {
  const p = collectPendingChanges({
    localModels: ['alias', 'gone'], upstreamModels: ['real'], ignoredModels: [],
    modelMapping: { alias: 'real' },
  });
  assert.deepEqual(p.addModels, []);       // real covered by redirect target
  assert.deepEqual(p.removeModels, ['gone']); // alias (source) never removed
});
t('pending: exact + regex ignore suppress additions', () => {
  const p = collectPendingChanges({
    localModels: [], upstreamModels: ['gpt-4', 'gpt-4o-mini', 'o1'],
    ignoredModels: ['gpt-4', 'regex:^o'], modelMapping: {},
  });
  assert.deepEqual(p.addModels, ['gpt-4o-mini']);
});
t('pending: invalid regex is ignored, not thrown', () => {
  const p = collectPendingChanges({
    localModels: [], upstreamModels: ['x'], ignoredModels: ['regex:['], modelMapping: {},
  });
  assert.deepEqual(p.addModels, ['x']);
});

console.log('== upstream model fetch ==');
t('buildModelsUrl appends /v1/models unless base already /v1', () => {
  assert.equal(buildModelsUrl('https://api.openai.com'), 'https://api.openai.com/v1/models');
  assert.equal(buildModelsUrl('https://api.openai.com/'), 'https://api.openai.com/v1/models');
  assert.equal(buildModelsUrl('https://host/v1'), 'https://host/v1/models');
  assert.equal(buildModelsUrl(''), null);
});
t('extractModelIds handles OpenAI/Ollama/array shapes', () => {
  assert.deepEqual(extractModelIds({ data: [{ id: 'a' }, { id: 'b' }] }), ['a', 'b']);
  assert.deepEqual(extractModelIds({ models: [{ name: 'm1' }, { model: 'm2' }] }), ['m1', 'm2']);
  assert.deepEqual(extractModelIds(['x', { id: 'y' }, 'x']), ['x', 'y']);
});
await ta('fetchUpstreamModelIds success sends bearer + parses', async () => {
  let seen = null;
  const fetchImpl = async (url, opts) => { seen = { url, opts }; return { ok: true, json: async () => ({ data: [{ id: 'z' }] }) }; };
  const r = await fetchUpstreamModelIds({ base_url: 'https://h', key: 'k1\nk2' }, { fetchImpl });
  assert.deepEqual(r.models, ['z']);
  assert.equal(seen.url, 'https://h/v1/models');
  assert.equal(seen.opts.headers.authorization, 'Bearer k1');
});
await ta('fetchUpstreamModelIds: no base_url / http error / throw', async () => {
  assert.equal((await fetchUpstreamModelIds({ base_url: '' }, { fetchImpl: stubFetch({}) })).error, 'NO_BASE_URL');
  assert.equal((await fetchUpstreamModelIds({ base_url: 'https://h' }, { fetchImpl: stubFetch({}, { ok: false, status: 401 }) })).error, 'UPSTREAM_HTTP_401');
  const boom = async () => { throw new Error('net'); };
  assert.equal((await fetchUpstreamModelIds({ base_url: 'https://h' }, { fetchImpl: boom })).error, 'UPSTREAM_FETCH_FAILED');
});

console.log('== upstream state persistence (channel_upstream_updates) ==');
await ta('getUpstreamState defaults empty; save then read round-trips', async () => {
  const D = db();
  assert.deepEqual(await getUpstreamState(D, 1), { lastDetected: [], lastRemoved: [], ignored: [], lastCheckTime: 0 });
  await saveUpstreamState(D, 1, { lastDetected: ['a', 'b'], lastRemoved: ['c'], ignored: ['d'], lastCheckTime: 111 }, 111);
  assert.deepEqual(await getUpstreamState(D, 1), { lastDetected: ['a', 'b'], lastRemoved: ['c'], ignored: ['d'], lastCheckTime: 111 });
  // upsert overwrites
  await saveUpstreamState(D, 1, { lastDetected: ['e'], lastRemoved: [], ignored: [], lastCheckTime: 222 }, 222);
  assert.deepEqual((await getUpstreamState(D, 1)).lastDetected, ['e']);
  D._close();
});

console.log('== detect single channel ==');
await ta('detect persists pending add/remove and reports shape', async () => {
  const D = db();
  insertChannel(D, { id: 1, name: 'c1', models: 'a,b', base_url: 'https://h', key: 'k' });
  const ch = await listChannelById(D, 1);
  const r = await detectChannelUpdates(D, ch, { fetchImpl: stubFetch({ data: [{ id: 'a' }, { id: 'c' }] }), now: 500 });
  assert.deepEqual(r, {
    channel_id: 1, channel_name: 'c1', add_models: ['c'], remove_models: ['b'],
    last_check_time: 500, auto_added_models: 0,
  });
  const st = await getUpstreamState(D, 1);
  assert.deepEqual(st.lastDetected, ['c']);
  assert.deepEqual(st.lastRemoved, ['b']);
  assert.equal(st.lastCheckTime, 500);
  D._close();
});
await ta('detect on fetch error persists last_check_time and returns error', async () => {
  const D = db();
  insertChannel(D, { id: 1, models: 'a', base_url: 'https://h' });
  const ch = await listChannelById(D, 1);
  const boom = async () => { throw new Error('x'); };
  const r = await detectChannelUpdates(D, ch, { fetchImpl: boom, now: 700 });
  assert.equal(r.error, 'UPSTREAM_FETCH_FAILED');
  assert.equal((await getUpstreamState(D, 1)).lastCheckTime, 700);
  D._close();
});

console.log('== apply single channel ==');
await ta('apply intersects pending, applies add/remove, updates models', async () => {
  const D = db();
  insertChannel(D, { id: 1, name: 'c1', models: 'a,b' });
  await saveUpstreamState(D, 1, { lastDetected: ['c', 'd'], lastRemoved: ['b'], ignored: [], lastCheckTime: 1 });
  const ch = await listChannelById(D, 1);
  const r = await applyChannelUpdates(D, ch, { add_models: ['c', 'z'], remove_models: ['b'], ignore_models: [] }, { now: 600 });
  assert.deepEqual(r.added_models, ['c']);      // z not pending
  assert.deepEqual(r.removed_models, ['b']);
  assert.equal(r.models, 'a,c');
  assert.deepEqual(r.remaining_models, ['d']);  // d still pending
  assert.deepEqual(r.remaining_remove_models, []);
  const fresh = await listChannelById(D, 1);
  assert.equal(fresh.models, 'a,c');
  D._close();
});
await ta('apply ignore moves pending to ignored and keeps models', async () => {
  const D = db();
  insertChannel(D, { id: 1, models: 'a' });
  await saveUpstreamState(D, 1, { lastDetected: ['c', 'd'], lastRemoved: [], ignored: [], lastCheckTime: 1 });
  const ch = await listChannelById(D, 1);
  const r = await applyChannelUpdates(D, ch, { ignore_models: ['c'] }, { now: 610 });
  assert.deepEqual(r.added_models, []);
  assert.deepEqual(r.ignored_models, ['c']);
  assert.deepEqual(r.remaining_models, ['d']);
  assert.equal(r.models, 'a');
  assert.deepEqual((await getUpstreamState(D, 1)).ignored, ['c']);
  D._close();
});
await ta('apply: add wins when same model in add and remove', async () => {
  const D = db();
  insertChannel(D, { id: 1, models: 'a' });
  await saveUpstreamState(D, 1, { lastDetected: ['x'], lastRemoved: ['x'], ignored: [], lastCheckTime: 1 });
  const ch = await listChannelById(D, 1);
  const r = await applyChannelUpdates(D, ch, { add_models: ['x'], remove_models: ['x'] }, { now: 620 });
  assert.deepEqual(r.added_models, ['x']);
  assert.deepEqual(r.removed_models, []);
  assert.equal(r.models, 'a,x');
  D._close();
});

console.log('== detect_all / apply_all / task ==');
await ta('detectAllChannels aggregates and isolates failures', async () => {
  const D = db();
  insertChannel(D, { id: 1, models: 'a', base_url: 'https://h1' });
  insertChannel(D, { id: 2, models: 'b', base_url: 'https://h2' });
  const channels = await listEnabledChannels(D);
  const fetchImpl = async (url) => {
    if (url.startsWith('https://h2')) throw new Error('down');
    return { ok: true, json: async () => ({ data: [{ id: 'a' }, { id: 'c' }] }) };
  };
  const s = await detectAllChannels(D, channels, { fetchImpl, now: 800 });
  assert.equal(s.processed_channels, 1);
  assert.deepEqual(s.failed_channel_ids, [2]);
  assert.equal(s.added_models, 1);
  assert.equal(s.changed_channels, 1);
  D._close();
});
await ta('applyAllChannels applies pending state for enabled channels only', async () => {
  const D = db();
  insertChannel(D, { id: 1, models: 'a', status: STATUS_ENABLED });
  insertChannel(D, { id: 2, models: 'b', status: STATUS_MANUALLY_DISABLED });
  await saveUpstreamState(D, 1, { lastDetected: ['c'], lastRemoved: [], ignored: [], lastCheckTime: 1 });
  await saveUpstreamState(D, 2, { lastDetected: ['d'], lastRemoved: [], ignored: [], lastCheckTime: 1 });
  const channels = await listEnabledChannels(D);
  const r = await applyAllChannels(D, channels, { now: 900 });
  assert.equal(r.processed_channels, 1);
  assert.equal(r.added_models, 1);
  assert.equal((await listChannelById(D, 1)).models, 'a,c');
  assert.equal((await listChannelById(D, 2)).models, 'b'); // disabled untouched
  D._close();
});
await ta('recordModelUpdateTask writes a completed model_update task', async () => {
  const D = db();
  const task = await recordModelUpdateTask(D, { processed_channels: 2, changed_channels: 1, added_models: 1, removed_models: 0, failed_channels: 0, results: [{ channel_id: 1 }] }, 1000);
  assert.match(task.task_id, /^systask_[0-9a-f]{32}$/);
  assert.equal(task.status, systemOps.TASK_STATUS_SUCCEEDED);
  const got = await systemOps.getTask(D, task.task_id);
  assert.equal(got.type, 'model_update');
  // systemOps.getTask decodes the JSON columns back into objects/arrays.
  assert.deepEqual(got.state, { processed_channels: 2, changed_channels: 1, added_models: 1, removed_models: 0, failed_channels: 0 });
  assert.deepEqual(got.result, [{ channel_id: 1 }]);
  D._close();
});
await ta('recordModelUpdateTask: all failed -> failed status', async () => {
  const D = db();
  const task = await recordModelUpdateTask(D, { processed_channels: 0, changed_channels: 0, added_models: 0, removed_models: 0, failed_channels: 2 }, 1000);
  assert.equal(task.status, systemOps.TASK_STATUS_FAILED);
  D._close();
});

console.log('== batch delete / disabled delete ==');
t('normalizeIds dedupes and drops non-positive', () => {
  assert.deepEqual(normalizeIds([1, '2', 2, 0, -3, 'x', 3]), [1, 2, 3]);
});
await ta('deleteChannelsByIds deletes only requested ids', async () => {
  const D = db();
  [1, 2, 3].forEach((id) => insertChannel(D, { id }));
  assert.equal(await deleteChannelsByIds(D, [1, 3]), 2);
  const left = await D.prepare('SELECT id FROM channels ORDER BY id').all();
  assert.deepEqual(left.results.map((r) => r.id), [2]);
  D._close();
});
await ta('listDisabledChannelIds + deleteDisabledChannels cover status 2 and 3', async () => {
  const D = db();
  insertChannel(D, { id: 1, status: STATUS_ENABLED });
  insertChannel(D, { id: 2, status: STATUS_MANUALLY_DISABLED });
  insertChannel(D, { id: 3, status: STATUS_AUTO_DISABLED });
  assert.deepEqual(await listDisabledChannelIds(D), [2, 3]);
  assert.equal(await deleteDisabledChannels(D), 2);
  const left = await D.prepare('SELECT id FROM channels').all();
  assert.deepEqual(left.results.map((r) => r.id), [1]);
  D._close();
});

console.log('== tag operations ==');
await ta('listChannelsByTag matches group_name', async () => {
  const D = db();
  insertChannel(D, { id: 1, group_name: 'vip' });
  insertChannel(D, { id: 2, group_name: 'default' });
  const rows = await listChannelsByTag(D, 'vip');
  assert.deepEqual(rows.map((r) => r.id), [1]);
  D._close();
});
await ta('setStatusByTag disables/enables all matching channels', async () => {
  const D = db();
  insertChannel(D, { id: 1, group_name: 'vip', status: STATUS_ENABLED });
  insertChannel(D, { id: 2, group_name: 'vip', status: STATUS_ENABLED });
  insertChannel(D, { id: 3, group_name: 'other', status: STATUS_ENABLED });
  assert.equal(await setStatusByTag(D, 'vip', STATUS_MANUALLY_DISABLED, 50), 2);
  assert.deepEqual(await listDisabledChannelIds(D), [1, 2]);
  assert.equal(await setStatusByTag(D, 'vip', STATUS_ENABLED, 60), 2);
  assert.deepEqual(await listDisabledChannelIds(D), []);
  D._close();
});
t('buildTagEditPatch maps upstream ChannelTag -> local columns', () => {
  assert.deepEqual(buildTagEditPatch({ new_tag: 'v2', models: 'a,b', priority: 5, weight: 3 }).patch,
    { group_name: 'v2', models: 'a,b', priority: 5, weight: 3 });
  assert.deepEqual(buildTagEditPatch({ groups: 'g' }).patch, { group_name: 'g' });
  assert.deepEqual(buildTagEditPatch({ models: '' }).patch, {}); // empty models ignored
  assert.deepEqual(buildTagEditPatch({ model_mapping: '{"a":"b"}' }).patch, { model_mapping: '{"a":"b"}' });
});
t('buildTagEditPatch rejects invalid/unsupported fields', () => {
  assert.equal(buildTagEditPatch({ new_tag: '' }).error, 'EMPTY_NEW_TAG');
  assert.equal(buildTagEditPatch({ groups: '  ' }).error, 'EMPTY_GROUPS');
  assert.equal(buildTagEditPatch({ priority: 'x' }).error, 'INVALID_PRIORITY');
  assert.equal(buildTagEditPatch({ weight: -1 }).error, 'INVALID_WEIGHT');
  assert.equal(buildTagEditPatch({ param_override: '{}' }).error, 'OVERRIDE_UNSUPPORTED');
  assert.equal(buildTagEditPatch(null).error, 'INVALID_BODY');
  assert.ok(TAG_EDIT_ERROR_MESSAGES.OVERRIDE_UNSUPPORTED.length > 0);
});
await ta('updateChannelsByTag applies whitelisted patch to matching rows', async () => {
  const D = db();
  insertChannel(D, { id: 1, group_name: 'vip', models: 'old', priority: 0 });
  insertChannel(D, { id: 2, group_name: 'default', models: 'keep', priority: 0 });
  const r = await updateChannelsByTag(D, 'vip', { models: 'x,y', priority: 7 }, 70);
  assert.equal(r.updated, 1);
  const row = await listChannelById(D, 1);
  assert.equal(row.models, 'x,y');
  assert.equal(row.priority, 7);
  const other = await listChannelById(D, 2);
  assert.equal(other.models, 'keep');
  D._close();
});
await ta('setTagByIds sets group_name for ids (null clears to empty)', async () => {
  const D = db();
  insertChannel(D, { id: 1, group_name: 'a' });
  insertChannel(D, { id: 2, group_name: 'b' });
  assert.equal(await setTagByIds(D, [1, 2], 'vip', 80), 2);
  assert.equal((await listChannelById(D, 1)).group_name, 'vip');
  assert.equal(await setTagByIds(D, [1], '', 81), 1);
  assert.equal((await listChannelById(D, 1)).group_name, '');
  D._close();
});

console.log('== fix abilities ==');
t('summarizeAbilityFix counts valid rows as success, malformed as fails', () => {
  assert.deepEqual(summarizeAbilityFix([{ id: 1 }, { id: 2 }, { id: 0 }, null]), { success: 2, fails: 2 });
  assert.deepEqual(summarizeAbilityFix([]), { success: 0, fails: 0 });
});
await ta('loadAllChannelsForFix reads all channels', async () => {
  const D = db();
  insertChannel(D, { id: 1 });
  insertChannel(D, { id: 2, status: STATUS_MANUALLY_DISABLED });
  const rows = await loadAllChannelsForFix(D);
  assert.deepEqual(summarizeAbilityFix(rows), { success: 2, fails: 0 });
  D._close();
});

console.log('== static wiring (index.js router + admin_audit) ==');
const routerSrc = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
t('all eleven routes are wired', () => {
  for (const p of [
    '/api/channel/upstream_updates/detect',
    '/api/channel/upstream_updates/detect_all',
    '/api/channel/upstream_updates/apply',
    '/api/channel/upstream_updates/apply_all',
    '/api/channel/disabled',
    '/api/channel/batch',
    '/api/channel/fix',
    '/api/channel/tag/disabled',
    '/api/channel/tag/enabled',
    '/api/channel/tag',
    '/api/channel/batch/tag',
  ]) {
    assert.ok(routerSrc.includes(`'${p}'`), `missing route ${p}`);
  }
});
t('every batch-2 endpoint writes admin_audit', () => {
  for (const action of [
    'channel_upstream_detect', 'channel_upstream_detect_all',
    'channel_upstream_apply', 'channel_upstream_apply_all',
    'channel_delete_disabled', 'channel_delete_batch', 'channel_fix_abilities',
    'channel_tag_disable', 'channel_tag_enable', 'channel_tag_edit', 'channel_tag_batch_set',
  ]) {
    // Tag disable/enable pick the action via a ternary; the others are literal
    // `action: '...'` fields. Both forms pass the action string to addAdminAudit.
    assert.ok(routerSrc.includes(`'${action}'`), `missing audit action ${action}`);
  }
});
t('batch-2 import is present', () => {
  assert.ok(routerSrc.includes("import * as channelOpsP2 from './channel_ops_gap026_p2.js';"));
});

console.log('');
console.log(`channel_ops_gap026_p2: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);