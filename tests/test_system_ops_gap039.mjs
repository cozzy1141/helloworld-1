// GAP-039: system task / instance / performance unit suite.
// Run with: node tests/test_system_ops_gap039.mjs
import assert from 'node:assert/strict';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import {
  ensureSystemSchema, createLogCleanupTask, runLogCleanupTask, getTask,
  getActiveTask, parseTaskFilters, listTasks, deleteTaskHistory,
  heartbeatInstance, listInstances, deleteStaleInstances, deleteStaleInstance,
  nodeSyncStatus, performanceStats, readPerformanceOptions,
  TASK_STATUS_PENDING, TASK_STATUS_RUNNING, TASK_STATUS_SUCCEEDED,
  TASK_STATUS_FAILED, SYSTEM_INSTANCE_STALE_AFTER_SECONDS,
  LOG_CLEANUP_BATCH_SIZE, MAX_TASK_LIMIT,
} from '../src/system_ops.js';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (err) { failed++; console.error(`FAIL ${name}\n     ${err.stack || err.message}`); }
}

function freshDb() {
  const db = createFakeD1();
  db._exec(`CREATE TABLE logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL
  )`);
  db._exec('CREATE TABLE options (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT \'\')');
  return db;
}

function insertLogs(db, timestamps) {
  for (const ts of timestamps) db._exec(`INSERT INTO logs (created_at) VALUES (${Number(ts)})`);
}

function insertTask(db, {
  taskId, type = 'log_cleanup', status = TASK_STATUS_SUCCEEDED, activeKey = null,
  payload = '{}', createdAt = 1000,
}) {
  db._exec(`INSERT INTO system_tasks
    (task_id, type, status, active_key, payload, state, result, error, locked_by, created_at, updated_at)
    VALUES ('${taskId}', '${type}', '${status}', ${activeKey ? `'${activeKey}'` : 'NULL'},
            '${payload}', '', '', '', '', ${createdAt}, ${createdAt})`);
}

await test('ensureSystemSchema is idempotent and creates both tables', async () => {
  const db = freshDb();
  await ensureSystemSchema(db);
  await ensureSystemSchema(db);
  const names = (await db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all())
    .results.map((r) => r.name);
  assert.ok(names.includes('system_tasks'));
  assert.ok(names.includes('system_instances'));
});

await test('createLogCleanupTask rejects missing target', async () => {
  const db = freshDb();
  assert.equal((await createLogCleanupTask(db, 0)).ok, false);
  assert.equal((await createLogCleanupTask(db, 'x')).ok, false);
  assert.equal((await createLogCleanupTask(db, -1)).ok, false);
});

await test('createLogCleanupTask stores pending row with upstream payload', async () => {
  const db = freshDb();
  const out = await createLogCleanupTask(db, 1234, 5000);
  assert.equal(out.ok, true);
  assert.equal(out.created, true);
  const t = out.task;
  assert.match(t.task_id, /^systask_[0-9a-f]{32}$/);
  assert.equal(t.type, 'log_cleanup');
  assert.equal(t.status, TASK_STATUS_PENDING);
  assert.equal(t.active_key, 'log_cleanup');
  assert.deepEqual(t.payload, { target_timestamp: 1234, batch_size: LOG_CLEANUP_BATCH_SIZE });
  assert.equal(t.created_at, 5000);
});

await test('createLogCleanupTask returns the active task instead of a second one', async () => {
  const db = freshDb();
  const first = await createLogCleanupTask(db, 1234, 5000);
  const second = await createLogCleanupTask(db, 9999, 5001);
  assert.equal(second.ok, true);
  assert.equal(second.created, false);
  assert.equal(second.task.task_id, first.task.task_id);
  assert.equal(Number((await db.prepare('SELECT COUNT(*) AS n FROM system_tasks').first()).n), 1);
});

await test('runLogCleanupTask deletes only rows older than target and succeeds', async () => {
  const db = freshDb();
  insertLogs(db, [10, 20, 30, 40, 50, 60]);
  const { task } = await createLogCleanupTask(db, 35, 100);
  const run = await runLogCleanupTask(db, task.task_id, { now: 200, runner: 'test' });
  assert.equal(run.ok, true);
  assert.equal(run.deleted, 3);
  const left = (await db.prepare('SELECT id, created_at FROM logs ORDER BY id').all())
    .results.map((r) => r.created_at);
  assert.deepEqual(left, [40, 50, 60]);
  const done = await getTask(db, task.task_id);
  assert.equal(done.status, TASK_STATUS_SUCCEEDED);
  assert.equal(done.active_key, undefined);
  assert.deepEqual(done.result, { deleted_count: 3 });
  assert.deepEqual(done.state, { total: 3, processed: 3, progress: 100, remaining: 0 });
  assert.equal(done.locked_by, 'test');
});

await test('runLogCleanupTask is single-claim: a finished task cannot run again', async () => {
  const db = freshDb();
  insertLogs(db, [1]);
  const { task } = await createLogCleanupTask(db, 2, 100);
  assert.equal((await runLogCleanupTask(db, task.task_id, { now: 200 })).ok, true);
  const second = await runLogCleanupTask(db, task.task_id, { now: 300 });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'not pending');
});

await test('runLogCleanupTask marks the task failed when the target is corrupt', async () => {
  const db = freshDb();
  const { task } = await createLogCleanupTask(db, 10, 100);
  db._exec(`UPDATE system_tasks SET payload = '{"target_timestamp":0}' WHERE task_id = '${task.task_id}'`);
  const run = await runLogCleanupTask(db, task.task_id, { now: 200 });
  assert.equal(run.ok, false);
  const done = await getTask(db, task.task_id);
  assert.equal(done.status, TASK_STATUS_FAILED);
  assert.match(done.error, /target timestamp/);
  assert.equal(done.active_key, undefined);
  assert.equal((await getActiveTask(db, 'log_cleanup')), null);
});

await test('a failed task releases active_key so a new task can start', async () => {
  const db = freshDb();
  const { task } = await createLogCleanupTask(db, 10, 100);
  db._exec(`UPDATE system_tasks SET payload = '{"target_timestamp":0}' WHERE task_id = '${task.task_id}'`);
  await runLogCleanupTask(db, task.task_id, { now: 200 });
  const again = await createLogCleanupTask(db, 20, 300);
  assert.equal(again.ok, true);
  assert.equal(again.created, true);
});

await test('parseTaskFilters accepts upstream query shapes', () => {
  const p = (qs) => parseTaskFilters(new URLSearchParams(qs));
  assert.deepEqual(p(''), { ok: true, filter: { scope: '', type: '', status: '' }, offset: 0, limit: 20 });
  assert.equal(p('scope=active&type=log_cleanup&status=running').filter.scope, 'active');
  assert.equal(p('limit=500').limit, MAX_TASK_LIMIT);
  assert.equal(p('limit=0').limit, 20);
  assert.equal(p('limit=-3').limit, 20);
  assert.equal(p('offset=7').offset, 7);
});

await test('parseTaskFilters rejects what upstream ShouldBindQuery rejects', () => {
  const p = (qs) => parseTaskFilters(new URLSearchParams(qs));
  assert.equal(p('scope=all').ok, false);
  assert.equal(p('status=done').ok, false);
  assert.equal(p('offset=-1').ok, false);
  assert.equal(p('offset=1.5').ok, false);
  assert.equal(p('limit=abc').ok, false);
  assert.equal(p(`type=${'x'.repeat(65)}`).ok, false);
});

await test('listTasks returns total plus newest-first pages', async () => {
  const db = freshDb();
  await ensureSystemSchema(db);
  insertTask(db, { taskId: 't1', status: TASK_STATUS_SUCCEEDED, createdAt: 1 });
  insertTask(db, { taskId: 't2', status: TASK_STATUS_FAILED, createdAt: 2 });
  insertTask(db, { taskId: 't3', status: TASK_STATUS_PENDING, activeKey: 'log_cleanup', createdAt: 3 });
  const active = await listTasks(db, { scope: 'active' }, 0, 20);
  assert.equal(active.total, 1);
  assert.equal(active.items[0].task_id, 't3');
  const history = await listTasks(db, { scope: 'history' }, 0, 20);
  assert.equal(history.total, 2);
  assert.deepEqual(history.items.map((t) => t.task_id), ['t2', 't1']);
  const page = await listTasks(db, {}, 1, 1);
  assert.equal(page.total, 3);
  assert.deepEqual(page.items.map((t) => t.task_id), ['t2']);
  const byStatus = await listTasks(db, { status: TASK_STATUS_FAILED }, 0, 20);
  assert.deepEqual(byStatus.items.map((t) => t.task_id), ['t2']);
});

await test('deleteTaskHistory keeps the newest row per type and never touches active rows', async () => {
  const db = freshDb();
  await ensureSystemSchema(db);
  insertTask(db, { taskId: 'a1', type: 'log_cleanup', status: TASK_STATUS_SUCCEEDED, createdAt: 1 });
  insertTask(db, { taskId: 'a2', type: 'log_cleanup', status: TASK_STATUS_FAILED, createdAt: 2 });
  insertTask(db, { taskId: 'a3', type: 'log_cleanup', status: TASK_STATUS_SUCCEEDED, createdAt: 3 });
  insertTask(db, { taskId: 'b1', type: 'other', status: TASK_STATUS_SUCCEEDED, createdAt: 4 });
  insertTask(db, { taskId: 'b2', type: 'other', status: TASK_STATUS_PENDING, activeKey: 'other', createdAt: 5 });
  // Upstream only preserves MAX(id) per type, so b1 (id 4) is older than the
  // newest 'other' row (b2, id 5) and is deleted even though b2 is active.
  const deleted = await deleteTaskHistory(db, {});
  assert.equal(deleted, 3);
  const ids = (await db.prepare('SELECT task_id FROM system_tasks ORDER BY id').all())
    .results.map((r) => r.task_id);
  assert.deepEqual(ids, ['a3', 'b2']);
});

await test('heartbeatInstance registers this worker and listInstances reports online', async () => {
  const db = freshDb();
  const env = { NODE_NAME: 'node-a' };
  await heartbeatInstance(db, { env, now: 1000, force: true });
  const rows = await listInstances(db, 1089);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].node_name, 'node-a');
  assert.equal(rows[0].status, 'online');
  assert.equal(rows[0].stale_after_seconds, SYSTEM_INSTANCE_STALE_AFTER_SECONDS);
  assert.equal(rows[0].info.engine, 'cloudflare-workers');
  assert.deepEqual(rows[0].info.sync, {});
});

await test('heartbeatInstance throttles to once per 30s unless forced', async () => {
  const db = freshDb();
  const env = { NODE_NAME: 'node-throttle' };
  await heartbeatInstance(db, { env, now: 1000, force: true });
  await heartbeatInstance(db, { env, now: 1010 });
  const seen = async () => Number((await db.prepare(
    "SELECT last_seen_at FROM system_instances WHERE node_name='node-throttle'").first()).last_seen_at);
  assert.equal(await seen(), 1000);
  await heartbeatInstance(db, { env, now: 1035 });
  assert.equal(await seen(), 1035);
  await heartbeatInstance(db, { env, now: 1036, force: true });
  assert.equal(await seen(), 1036);
});

await test('instances become stale after 90s and can be deleted selectively', async () => {
  const db = freshDb();
  await heartbeatInstance(db, { env: { NODE_NAME: 'old' }, now: 1000, force: true });
  await heartbeatInstance(db, { env: { NODE_NAME: 'new' }, now: 1100, force: true });
  const rows = await listInstances(db, 1100);
  assert.deepEqual(rows.map((r) => [r.node_name, r.status]), [['new', 'online'], ['old', 'stale']]);

  assert.equal(await deleteStaleInstance(db, 'new', 1100), false);
  assert.equal(await deleteStaleInstance(db, 'missing', 1100), false);
  assert.equal(await deleteStaleInstance(db, 'old', 1100), true);
  assert.equal(await deleteStaleInstance(db, 'old', 1100), false);
  await heartbeatInstance(db, { env: { NODE_NAME: 'old' }, now: 1200, force: true });
  const deleted = await deleteStaleInstances(db, 1200);
  assert.equal(deleted, 1);
  assert.deepEqual((await listInstances(db, 1200)).map((r) => r.node_name), ['old']);
});

await test('nodeSyncStatus reports no topics and online flags', async () => {
  const db = freshDb();
  await heartbeatInstance(db, { env: { NODE_NAME: 'b' }, now: 1000, force: true });
  await heartbeatInstance(db, { env: { NODE_NAME: 'a' }, now: 1000, force: true });
  const status = nodeSyncStatus(await listInstances(db, 1000), 1000);
  assert.deepEqual(status.topics, []);
  assert.deepEqual(status.nodes.map((n) => n.node_name), ['a', 'b']);
  assert.equal(status.nodes[0].online, true);
  assert.deepEqual(status.nodes[0].topics, {});
});

await test('performanceStats keeps the upstream shape with zeroed runtime', () => {
  const stats = performanceStats({
    'performance_setting.disk_cache_enabled': 'true',
    'performance_setting.disk_cache_max_size_mb': '512',
    'performance_setting.disk_cache_threshold_mb': '64',
    'performance_setting.disk_cache_path': '/cache',
    'performance_setting.monitor_enabled': 'true',
    'performance_setting.monitor_cpu_threshold': '80',
    'performance_setting.monitor_memory_threshold': '70',
    'performance_setting.monitor_disk_threshold': '60',
  }, { now: 1000 });
  assert.deepEqual(Object.keys(stats).sort(),
    ['cache_stats', 'config', 'disk_cache_info', 'disk_space_info', 'memory_stats', 'worker'].sort());
  assert.equal(stats.memory_stats.num_goroutine, 0);
  assert.equal(stats.disk_space_info.used_percent, 0);
  assert.equal(stats.config.disk_cache_enabled, false);
  assert.equal(stats.config.disk_cache_max_size_mb, 512);
  assert.equal(stats.cache_stats.disk_cache_max_bytes, 512 * 1024 * 1024);
  assert.equal(stats.disk_cache_info.exists, false);
  assert.equal(stats.worker.runtime, 'cloudflare-workers');
  assert.ok(stats.worker.uptime_seconds >= 0);
});

await test('readPerformanceOptions only reads the whitelisted keys', async () => {
  const db = freshDb();
  db._exec(`INSERT INTO options (key, value) VALUES
    ('performance_setting.disk_cache_path', '/x'),
    ('performance_setting.monitor_enabled', 'true'),
    ('unrelated', 'secret')`);
  const opts = await readPerformanceOptions(db);
  assert.equal(opts['performance_setting.disk_cache_path'], '/x');
  assert.equal(opts['performance_setting.monitor_enabled'], 'true');
  assert.equal(opts.unrelated, undefined);
  assert.equal(await readPerformanceOptions({ prepare() { throw new Error('no options'); } }).then(() => true), true);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);