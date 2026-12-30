// GAP-026 (批次 1) · 渠道运维 API 单元测试
//
// 纯逻辑 + 依赖注入的 D1 读取全部覆盖；`node tests/test_channel_ops_gap026.mjs`。
// HTTP 鉴权/审计在 index.js 的 handleChannel 内，属于 e2e 层（本环境无
// wrangler.toml，见报告）。
//
// 上游基线：QuantumNous/new-api @185e1e5
//   router/channel-router.go channelPermissionRoutes
//   controller/channel.go GetChannelOps / GetChannelDefaultBaseURLs / GetTagModels
//   controller/model.go ChannelListModels / EnabledListModels
//   controller/channel-billing.go GetChannelBalanceTask
//   constant/channel.go ChannelBaseURLs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import { PRICING } from '../src/catalog.js';
import {
  MODEL_CREATED_AT,
  CHANNEL_BASE_URLS,
  CHANNEL_BALANCE_TASK_TYPE,
  defaultBaseUrls,
  buildModelList,
  enabledModelsFromRows,
  loadEnabledModels,
  pickTagModels,
  loadTagModels,
  parseGoBool,
  buildChannelOpsPayload,
  balanceTaskPayload,
  loadBalanceTask,
  recordBalanceTask,
} from '../src/channel_ops_gap026.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

function channelsDb({ withGroup = false } = {}) {
  const DB = createFakeD1();
  const cols = 'id INTEGER PRIMARY KEY, models TEXT, status INTEGER DEFAULT 1'
    + (withGroup ? ', group_name TEXT' : '');
  DB._exec(`CREATE TABLE channels (${cols})`);
  return DB;
}

console.log('== default_base_urls (upstream constant.ChannelBaseURLs) ==');
t('table keeps upstream 64-slot indexing', () => assert.equal(CHANNEL_BASE_URLS.length, 64));
t('non-empty entries only are exposed', () => {
  const map = defaultBaseUrls();
  assert.equal(Object.keys(map).length, 45);
  for (const [k, v] of Object.entries(map)) {
    assert.notEqual(v, '', `type ${k} must be non-empty`);
    assert.equal(CHANNEL_BASE_URLS[Number(k)], v);
  }
});
t('well-known provider defaults match upstream', () => {
  const map = defaultBaseUrls();
  assert.equal(map[1], 'https://api.openai.com');
  assert.equal(map[14], 'https://api.anthropic.com');
  assert.equal(map[24], 'https://generativelanguage.googleapis.com');
  assert.equal(map[43], 'https://api.deepseek.com');
});
t('empty upstream slots are omitted', () => {
  const map = defaultBaseUrls();
  for (const k of ['0', '3', '8', '11', '18', '33', '41', '63']) {
    assert.equal(Object.prototype.hasOwnProperty.call(map, k), false, `type ${k} should be absent`);
  }
});

console.log('== models (upstream ChannelListModels) ==');
t('catalog models are emitted as OpenAI model objects', () => {
  const list = buildModelList(undefined);
  assert.ok(list.length >= PRICING.length);
  const gpt = list.find((m) => m.id === 'gpt-4o');
  assert.deepEqual(gpt, { id: 'gpt-4o', object: 'model', created: MODEL_CREATED_AT, owned_by: 'OpenAI' });
  assert.equal(list.find((m) => m.id === 'claude-sonnet-4-20250514').owned_by, 'Anthropic');
  assert.equal(list.find((m) => m.id === 'gemini-2.5-pro').owned_by, 'Google');
});
t('ids are unique and sorted (deterministic catalog)', () => {
  const ids = buildModelList(undefined).map((m) => m.id);
  const sorted = [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.deepEqual(ids, sorted);
  assert.equal(new Set(ids).size, ids.length);
});
t('configured non-wildcard model is included, wildcard dropped, owned_by openai', () => {
  const cfg = {
    maps: {
      ModelRatio: { 'custom-model-x': '1', 'wild-*': '2' },
      ModelPrice: {}, CompletionRatio: {}, CacheRatio: {}, CreateCacheRatio: {},
    },
  };
  const list = buildModelList(cfg);
  assert.ok(list.some((m) => m.id === 'custom-model-x' && m.owned_by === 'openai'));
  assert.equal(list.some((m) => m.id === 'wild-*'), false);
});

console.log('== models_enabled (upstream EnabledListModels -> GetEnabledModels) ==');
t('union of channel models is trimmed, deduped and sorted', () => {
  const got = enabledModelsFromRows([
    { models: 'a,b' }, { models: 'b,c' }, { models: '' }, { models: ' c , a ' }, { models: null },
  ]);
  assert.deepEqual(got, ['a', 'b', 'c']);
});
await ta('loadEnabledModels only counts enabled (status=1) channels', async () => {
  const DB = channelsDb();
  DB._exec("INSERT INTO channels (id, models, status) VALUES (1, 'x,y', 1)");
  DB._exec("INSERT INTO channels (id, models, status) VALUES (2, 'z', 2)");
  DB._exec("INSERT INTO channels (id, models, status) VALUES (3, '', 1)");
  assert.deepEqual(await loadEnabledModels(DB), ['x', 'y']);
  DB._close();
});

console.log('== tag/models (upstream GetTagModels) ==');
t('picks the longest models string (by comma segment count)', () => {
  const got = pickTagModels([
    { models: 'a,b,c' }, { models: 'x' }, { models: 'd,e' },
  ], 'vip');
  assert.deepEqual(got, { models: 'a,b,c' });
});
t('ties keep the earliest (strictly-greater comparison)', () => {
  assert.deepEqual(pickTagModels([{ models: 'a,b' }, { models: 'c,d' }], 'vip'), { models: 'a,b' });
});
t('empty tag rejected; no matching models yields empty string', () => {
  assert.equal(pickTagModels([{ models: 'a' }], '   ').error, 'EMPTY_TAG');
  assert.deepEqual(pickTagModels([{ models: '' }, { models: null }], 'vip'), { models: '' });
});
await ta('loadTagModels matches group_name (local tag equivalent), id order', async () => {
  const DB = channelsDb({ withGroup: true });
  DB._exec("INSERT INTO channels (id, models, status, group_name) VALUES (1, 'a', 1, 'vip')");
  DB._exec("INSERT INTO channels (id, models, status, group_name) VALUES (2, 'a,b,c', 1, 'vip')");
  DB._exec("INSERT INTO channels (id, models, status, group_name) VALUES (3, 'x,y,z,w', 2, 'default')");
  assert.deepEqual(await loadTagModels(DB, 'vip'), { models: 'a,b,c' });
  assert.equal((await loadTagModels(DB, '')).error, 'EMPTY_TAG');
  assert.deepEqual(await loadTagModels(DB, 'nobody'), { models: '' });
  DB._close();
});

console.log('== ops (upstream GetChannelOps) ==');
t('parseGoBool mirrors strconv.ParseBool accepted literals', () => {
  for (const v of ['1', 't', 'T', 'TRUE', 'true', 'True']) assert.equal(parseGoBool(v), true, v);
  for (const v of ['0', 'f', 'F', 'FALSE', 'false', 'False']) assert.equal(parseGoBool(v), false, v);
  for (const v of ['yes', '', '2', 'true ']) assert.equal(parseGoBool(v), undefined, v);
});
t('no auto_ban -> global snapshot', () => {
  const r = buildChannelOpsPayload({ automaticDisable: true, retryTimes: 3 }, null);
  assert.deepEqual(r.data, { retry_times: 3, request_policy: { automatic_disable: true, source: 'global' } });
});
t('auto_ban=false with global on -> channel-only, disabled', () => {
  const r = buildChannelOpsPayload({ automaticDisable: true, retryTimes: 2 }, 'false');
  assert.deepEqual(r.data.request_policy, { automatic_disable: false, source: 'channel' });
});
t('auto_ban=true with global on -> global_and_channel, enabled', () => {
  const r = buildChannelOpsPayload({ automaticDisable: true, retryTimes: 2 }, '1');
  assert.deepEqual(r.data.request_policy, { automatic_disable: true, source: 'global_and_channel' });
});
t('auto_ban present while global off stays global and disabled', () => {
  const r = buildChannelOpsPayload({ automaticDisable: false, retryTimes: 0 }, 'true');
  assert.deepEqual(r.data.request_policy, { automatic_disable: false, source: 'global' });
});
t('invalid auto_ban rejected', () => {
  assert.equal(buildChannelOpsPayload({ automaticDisable: true, retryTimes: 1 }, 'yes').error, 'INVALID_AUTO_BAN');
});
t('retry_times coerced to a non-negative-safe integer', () => {
  assert.equal(buildChannelOpsPayload({ automaticDisable: false, retryTimes: 'x' }, null).data.retry_times, 0);
});

console.log('== update_balance task (upstream GetChannelBalanceTask) ==');
t('balanceTaskPayload ignores non-balance tasks', () => {
  assert.equal(balanceTaskPayload(null), null);
  assert.equal(balanceTaskPayload({ type: 'log_cleanup', task_id: 't' }), null);
  assert.deepEqual(
    balanceTaskPayload({ type: CHANNEL_BALANCE_TASK_TYPE, task_id: 't1', status: 'succeeded', state: { updated: 1 }, error: '' }),
    { task_id: 't1', status: 'succeeded', state: { updated: 1 }, error: '' },
  );
});
await ta('record then load a successful balance task', async () => {
  const DB = createFakeD1();
  const taskId = await recordBalanceTask(DB, {
    updated: 2, succeeded: 1, failed: 1, truncated: false, limit: 10,
    results: [{ id: 1, ok: true }, { id: 2, ok: false }],
  }, 1700000000);
  assert.match(taskId, /^systask_[0-9a-f]{32}$/);
  const got = await loadBalanceTask(DB, taskId);
  assert.equal(got.task_id, taskId);
  assert.equal(got.status, 'succeeded');
  assert.deepEqual(got.state, { updated: 2, succeeded: 1, failed: 1, truncated: false, limit: 10 });
  assert.equal(got.error, '');
  DB._close();
});
await ta('all-failed run records status failed with error text', async () => {
  const DB = createFakeD1();
  const taskId = await recordBalanceTask(DB, {
    updated: 1, succeeded: 0, failed: 1, truncated: false, limit: 10, results: [{ id: 9, ok: false }],
  });
  const got = await loadBalanceTask(DB, taskId);
  assert.equal(got.status, 'failed');
  assert.ok(got.error.length > 0);
  DB._close();
});
await ta('unknown task id or wrong type -> null (404 upstream)', async () => {
  const DB = createFakeD1();
  assert.equal(await loadBalanceTask(DB, 'systask_missing'), null);
  // Seed a task of an unrelated type through the same store.
  const { ensureSystemSchema, newTaskId } = await import('../src/system_ops.js');
  await ensureSystemSchema(DB);
  const other = newTaskId();
  await DB.prepare(
    `INSERT INTO system_tasks (task_id, type, status, active_key, payload, state, result, error, locked_by, created_at, updated_at)
     VALUES (?, 'log_cleanup', 'succeeded', NULL, '', '', '', '', '', 0, 0)`
  ).bind(other).run();
  assert.equal(await loadBalanceTask(DB, other), null);
  DB._close();
});

console.log('== static wiring (index.js router) ==');
const routerSrc = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
t('all six GET routes are wired', () => {
  for (const p of [
    '/api/channel/ops',
    '/api/channel/models',
    '/api/channel/models_enabled',
    '/api/channel/default_base_urls',
    '/api/channel/tag/models',
  ]) {
    assert.ok(routerSrc.includes(`'${p}'`), `missing route ${p}`);
  }
  assert.ok(/update_balance\\\/task\\\/\(\[\^\/\]\+\)/.test(routerSrc), 'missing update_balance/task route');
});
t('every batch-1 endpoint writes admin_audit', () => {
  for (const action of [
    'channel_priority_order',
    'channel_ops_read',
    'channel_models_read',
    'channel_models_enabled_read',
    'channel_default_base_urls_read',
    'channel_tag_models_read',
    'channel_balance_task_read',
  ]) {
    assert.ok(routerSrc.includes(`action: '${action}'`), `missing audit action ${action}`);
  }
});
t('batch balance refresh produces a channel_balance task', () => {
  assert.ok(routerSrc.includes('channelOps.recordBalanceTask(env.DB, summary)'));
});

console.log('');
console.log(`channel_ops_gap026: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);