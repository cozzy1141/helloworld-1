// System task / system info / performance surface (GAP-039).
//
// Upstream reference: QuantumNous/new-api @185e1e5
//   router/api-router.go        /api/system-task, /api/system-info, /api/performance
//   controller/system_task.go   create/list/current/get/delete-history
//   controller/system_info.go   instances / node-sync / stale cleanup
//   controller/performance.go   stats / disk-cache / gc / log files
//   model/system_task.go        system_tasks + lease locking
//   model/system_instance.go    system_instances heartbeat
//
// Workers equivalents (see reports/iteration-039-040-milestone1.md):
//   * system_tasks: D1 rows, claimed with a single UPDATE ... WHERE status=
//     'pending' CAS. There is no multi-node lease table; one Worker isolate
//     wins the claim and runs the cleanup under ctx.waitUntil().
//   * system_instances: the Worker registers itself (NODE_NAME or colo) and
//     refreshes last_seen_at at most once per 30 seconds per isolate.
//   * node sync: Workers have no multi-node option-sync topics, so /sync
//     returns an empty topic list plus the instance table.
//   * performance: Go runtime, disk cache and log directories do not exist in
//     the Workers runtime; the stats endpoint keeps the upstream JSON shape
//     (zeroed runtime/disk sections, configured thresholds) and the mutating
//     endpoints are harmless no-ops.
//
// Everything here is dependency-free and pure except the D1 helpers, so the
// rules can be exercised with tests/fake_d1_node_sqlite.mjs.

export const TASK_STATUS_PENDING = 'pending';
export const TASK_STATUS_RUNNING = 'running';
export const TASK_STATUS_SUCCEEDED = 'succeeded';
export const TASK_STATUS_FAILED = 'failed';
export const TASK_STATUSES = Object.freeze([
  TASK_STATUS_PENDING, TASK_STATUS_RUNNING, TASK_STATUS_SUCCEEDED, TASK_STATUS_FAILED,
]);
export const ACTIVE_STATUSES = Object.freeze([TASK_STATUS_PENDING, TASK_STATUS_RUNNING]);
export const FINISHED_STATUSES = Object.freeze([TASK_STATUS_SUCCEEDED, TASK_STATUS_FAILED]);

export const SYSTEM_TASK_TYPE_LOG_CLEANUP = 'log_cleanup';
export const LOG_CLEANUP_BATCH_SIZE = 100;
// A Workers invocation cannot loop forever. 1,000 batches = 100k log rows per
// task, far above upstream's default OLTP volume; anything larger should be
// split by target_timestamp.
export const LOG_CLEANUP_MAX_BATCHES = 1000;

export const SYSTEM_INSTANCE_STALE_AFTER_SECONDS = 90;
export const INSTANCE_HEARTBEAT_THROTTLE_SECONDS = 30;
export const DEFAULT_TASK_LIMIT = 20;
export const MAX_TASK_LIMIT = 100;
export const MAX_TASK_TYPE_LENGTH = 64;

export const WORKER_VERSION = '1.41.0-cloudflare';
// Cloudflare zeroes Date.now() in the global scope (timing side-channel
// protection), so the isolate start time must be captured lazily on the first
// request that needs it.
let workerStartedAtCache = 0;
export function workerStartedAt() {
  if (!workerStartedAtCache) workerStartedAtCache = Math.floor(Date.now() / 1000);
  return workerStartedAtCache;
}

export const SYSTEM_SCHEMA = Object.freeze([
  `CREATE TABLE IF NOT EXISTS system_tasks (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     task_id     TEXT NOT NULL UNIQUE,
     type        TEXT NOT NULL,
     status      TEXT NOT NULL,
     active_key  TEXT,
     payload     TEXT NOT NULL DEFAULT '',
     state       TEXT NOT NULL DEFAULT '',
     result      TEXT NOT NULL DEFAULT '',
     error       TEXT NOT NULL DEFAULT '',
     locked_by   TEXT NOT NULL DEFAULT '',
     created_at  INTEGER NOT NULL,
     updated_at  INTEGER NOT NULL
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_system_tasks_active_key
     ON system_tasks(active_key) WHERE active_key IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_system_tasks_type_id ON system_tasks(type, id)`,
  `CREATE INDEX IF NOT EXISTS idx_system_tasks_status ON system_tasks(status)`,
  `CREATE TABLE IF NOT EXISTS system_instances (
     node_name    TEXT PRIMARY KEY,
     info         TEXT NOT NULL DEFAULT '',
     started_at   INTEGER NOT NULL DEFAULT 0,
     last_seen_at INTEGER NOT NULL DEFAULT 0,
     created_at   INTEGER NOT NULL DEFAULT 0,
     updated_at   INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE INDEX IF NOT EXISTS idx_system_instances_seen ON system_instances(last_seen_at)`,
]);

const schemaByDb = new WeakMap();

export function ensureSystemSchema(DB) {
  let pending = schemaByDb.get(DB);
  if (!pending) {
    pending = (async () => {
      for (const sql of SYSTEM_SCHEMA) {
        await DB.prepare(sql).run();
      }
    })().catch((e) => {
      schemaByDb.delete(DB);
      throw e;
    });
    schemaByDb.set(DB, pending);
  }
  return pending;
}

function nowOr(value, fallback) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function newTaskId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return 'systask_' + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function decodeJsonValue(text) {
  if (text === null || text === undefined || text === '') return null;
  try { return JSON.parse(text); } catch { return String(text); }
}

function encodeJson(value) {
  return value === null || value === undefined ? '' : JSON.stringify(value);
}

export function taskResponse(row) {
  if (!row) return null;
  return {
    id: Number(row.id || 0),
    task_id: String(row.task_id || ''),
    type: String(row.type || ''),
    status: String(row.status || ''),
    ...(row.active_key ? { active_key: String(row.active_key) } : {}),
    payload: decodeJsonValue(row.payload),
    state: decodeJsonValue(row.state),
    result: decodeJsonValue(row.result),
    error: String(row.error || ''),
    locked_by: String(row.locked_by || ''),
    created_at: Number(row.created_at || 0),
    updated_at: Number(row.updated_at || 0),
  };
}

export async function getTask(DB, taskId) {
  const id = String(taskId || '').trim();
  if (!id) return null;
  const row = await DB.prepare('SELECT * FROM system_tasks WHERE task_id = ? LIMIT 1').bind(id).first();
  return row ? taskResponse(row) : null;
}

export async function getActiveTask(DB, type) {
  const t = String(type || '').trim();
  if (!t) return null;
  const row = await DB.prepare(
    `SELECT * FROM system_tasks WHERE type = ? AND status IN (?, ?) ORDER BY id DESC LIMIT 1`
  ).bind(t, TASK_STATUS_PENDING, TASK_STATUS_RUNNING).first();
  return row ? taskResponse(row) : null;
}

// StartLogCleanupTask: return the active task when one exists; otherwise
// create a pending row. The partial unique index on active_key closes the
// create-then-read race upstream handles with a duplicate-key retry.
export async function createLogCleanupTask(DB, targetTimestamp, now = Math.floor(Date.now() / 1000)) {
  const target = Math.trunc(Number(targetTimestamp));
  if (!Number.isFinite(target) || target <= 0) {
    return { ok: false, error: 'target timestamp is required' };
  }
  await ensureSystemSchema(DB);
  const active = await getActiveTask(DB, SYSTEM_TASK_TYPE_LOG_CLEANUP);
  if (active) return { ok: true, task: active, created: false };

  const taskId = newTaskId();
  const ts = nowOr(now, Math.floor(Date.now() / 1000));
  const payload = { target_timestamp: target, batch_size: LOG_CLEANUP_BATCH_SIZE };
  try {
    await DB.prepare(
      `INSERT INTO system_tasks
         (task_id, type, status, active_key, payload, state, result, error, locked_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '', '', '', '', ?, ?)`
    ).bind(
      taskId, SYSTEM_TASK_TYPE_LOG_CLEANUP, TASK_STATUS_PENDING, SYSTEM_TASK_TYPE_LOG_CLEANUP,
      JSON.stringify(payload), ts, ts,
    ).run();
  } catch (e) {
    const raced = await getActiveTask(DB, SYSTEM_TASK_TYPE_LOG_CLEANUP);
    if (raced) return { ok: true, task: raced, created: false };
    return { ok: false, error: String(e?.message || e) };
  }
  const task = await getTask(DB, taskId);
  return { ok: true, task, created: true };
}

async function finishTask(DB, taskId, status, result, error, now) {
  await DB.prepare(
    `UPDATE system_tasks
        SET status = ?, active_key = NULL, result = ?, error = ?, updated_at = ?
      WHERE task_id = ? AND status = ?`
  ).bind(status, encodeJson(result), String(error || ''), now, taskId, TASK_STATUS_RUNNING).run();
}

// One cleanup run: claim, then delete logs older than target in bounded
// batches. D1's DELETE ... WHERE id IN (SELECT ... LIMIT) keeps each statement
// bounded; the loop stops as soon as a batch is short.
export async function runLogCleanupTask(DB, taskId, {
  now = Math.floor(Date.now() / 1000), runner = 'cf-worker', maxBatches = LOG_CLEANUP_MAX_BATCHES,
} = {}) {
  await ensureSystemSchema(DB);
  const row = await DB.prepare('SELECT * FROM system_tasks WHERE task_id = ? LIMIT 1').bind(taskId).first();
  if (!row || row.status !== TASK_STATUS_PENDING) return { ok: false, reason: 'not pending' };
  const ts = nowOr(now, Math.floor(Date.now() / 1000));
  const claim = await DB.prepare(
    `UPDATE system_tasks SET status = ?, locked_by = ?, updated_at = ?
      WHERE task_id = ? AND status = ?`
  ).bind(TASK_STATUS_RUNNING, String(runner).slice(0, 128), ts, taskId, TASK_STATUS_PENDING).run();
  if (!(Number(claim?.meta?.changes) > 0)) return { ok: false, reason: 'claim lost' };

  try {
    const payload = decodeJsonValue(row.payload) || {};
    const target = Math.trunc(Number(payload.target_timestamp));
    if (!Number.isFinite(target) || target <= 0) throw new Error('target timestamp is required');
    const batchSize = Math.max(1, Math.min(Math.trunc(Number(payload.batch_size)) || LOG_CLEANUP_BATCH_SIZE, 500));
    let deleted = 0;
    let batches = 0;
    for (; batches < maxBatches; batches++) {
      const r = await DB.prepare(
        `DELETE FROM logs WHERE id IN (
           SELECT id FROM logs WHERE created_at < ? ORDER BY id LIMIT ?
         )`
      ).bind(target, batchSize).run();
      const changes = Number(r?.meta?.changes) || 0;
      deleted += changes;
      if (changes < batchSize) break;
      if (batches > 0 && batches % 10 === 0) {
        const state = { total: deleted, processed: deleted, progress: 0, remaining: -1 };
        await DB.prepare('UPDATE system_tasks SET state = ?, updated_at = ? WHERE task_id = ?')
          .bind(JSON.stringify(state), nowOr(now, Math.floor(Date.now() / 1000)), taskId).run();
      }
    }
    const result = { deleted_count: deleted };
    const state = { total: deleted, processed: deleted, progress: 100, remaining: 0 };
    await DB.prepare('UPDATE system_tasks SET state = ? WHERE task_id = ?')
      .bind(JSON.stringify(state), taskId).run();
    await finishTask(DB, taskId, TASK_STATUS_SUCCEEDED, result, '', nowOr(now, Math.floor(Date.now() / 1000)));
    return { ok: true, deleted };
  } catch (e) {
    await finishTask(DB, taskId, TASK_STATUS_FAILED, null, String(e?.message || e),
      nowOr(now, Math.floor(Date.now() / 1000)));
    return { ok: false, error: String(e?.message || e) };
  }
}

// Query-string validation mirrors upstream ShouldBindQuery: anything
// non-numeric, an unknown enum, or a negative offset is a 400.
export function parseTaskFilters(searchParams) {
  const get = (key) => {
    if (!searchParams || typeof searchParams.get !== 'function') return '';
    return String(searchParams.get(key) ?? '');
  };
  const scope = get('scope');
  if (scope && scope !== 'active' && scope !== 'history') return { ok: false };
  const type = get('type');
  if (type.length > MAX_TASK_TYPE_LENGTH) return { ok: false };
  const status = get('status');
  if (status && !TASK_STATUSES.includes(status)) return { ok: false };

  const offsetRaw = get('offset');
  let offset = 0;
  if (offsetRaw !== '') {
    const n = Number(offsetRaw);
    if (!Number.isInteger(n) || n < 0) return { ok: false };
    offset = n;
  }
  const limitRaw = get('limit');
  let limit = DEFAULT_TASK_LIMIT;
  if (limitRaw !== '') {
    const n = Number(limitRaw);
    if (!Number.isInteger(n)) return { ok: false };
    limit = n <= 0 ? DEFAULT_TASK_LIMIT : Math.min(n, MAX_TASK_LIMIT);
  }
  return { ok: true, filter: { scope, type, status }, offset, limit };
}

function taskWhere(filter = {}) {
  const where = [];
  const args = [];
  if (filter.scope === 'active') {
    where.push('status IN (?, ?)');
    args.push(TASK_STATUS_PENDING, TASK_STATUS_RUNNING);
  } else if (filter.scope === 'history') {
    where.push('status IN (?, ?)');
    args.push(TASK_STATUS_SUCCEEDED, TASK_STATUS_FAILED);
  }
  if (filter.type) { where.push('type = ?'); args.push(filter.type); }
  if (filter.status) { where.push('status = ?'); args.push(filter.status); }
  return { clause: where.length ? ` WHERE ${where.join(' AND ')}` : '', args };
}

export async function listTasks(DB, filter, offset, limit) {
  await ensureSystemSchema(DB);
  const { clause, args } = taskWhere(filter);
  const total = Number((await DB.prepare(`SELECT COUNT(*) AS n FROM system_tasks${clause}`)
    .bind(...args).first())?.n || 0);
  const rows = await DB.prepare(
    `SELECT * FROM system_tasks${clause} ORDER BY id DESC LIMIT ? OFFSET ?`
  ).bind(...args, limit, offset).all();
  return { total, items: (rows.results || []).map(taskResponse) };
}

// Preserve the newest row of every type: the scheduler uses it as the anchor
// for "when is this due next". Filters apply on top of scope=history.
export async function deleteTaskHistory(DB, filter) {
  await ensureSystemSchema(DB);
  const latest = await DB.prepare(
    'SELECT type, MAX(id) AS id FROM system_tasks GROUP BY type'
  ).all();
  const latestIds = (latest.results || []).map((r) => Number(r.id)).filter((n) => Number.isInteger(n) && n > 0);
  if (!latestIds.length) return 0;
  const newest = Math.max(...latestIds);
  const { clause, args } = taskWhere({ ...filter, scope: 'history' });
  const where = clause ? `${clause} AND id < ?` : ' WHERE id < ?';
  const marks = latestIds.map(() => '?').join(',');
  const r = await DB.prepare(
    `DELETE FROM system_tasks${where} AND id NOT IN (${marks})`
  ).bind(...args, newest, ...latestIds).run();
  return Number(r?.meta?.changes) || 0;
}

// ---------------- system instances ----------------

function nodeNameFor(env, colo) {
  const configured = String(env?.NODE_NAME || '').trim();
  if (configured) return configured.slice(0, 128);
  const suffix = String(colo || 'dev').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 16) || 'dev';
  return `cf-worker-${suffix}`;
}

const lastHeartbeatByDb = new WeakMap();

function heartbeatClock(DB) {
  let clock = lastHeartbeatByDb.get(DB);
  if (!clock) {
    clock = new Map();
    lastHeartbeatByDb.set(DB, clock);
  }
  return clock;
}

export async function heartbeatInstance(DB, {
  env = {}, colo = '', now = Math.floor(Date.now() / 1000), force = false,
} = {}) {
  await ensureSystemSchema(DB);
  const nodeName = nodeNameFor(env, colo);
  const ts = nowOr(now, Math.floor(Date.now() / 1000));
  const clock = heartbeatClock(DB);
  const previous = clock.get(nodeName) || 0;
  if (!force && previous && ts - previous < INSTANCE_HEARTBEAT_THROTTLE_SECONDS) {
    return nodeName;
  }
  const info = {
    version: WORKER_VERSION,
    engine: 'cloudflare-workers',
    ...(colo ? { colo: String(colo) } : {}),
    sync: {},
  };
  await DB.prepare(
    `INSERT INTO system_instances (node_name, info, started_at, last_seen_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(node_name) DO UPDATE SET
       info = excluded.info,
       started_at = excluded.started_at,
       last_seen_at = excluded.last_seen_at,
       updated_at = excluded.updated_at`
  ).bind(nodeName, JSON.stringify(info), workerStartedAt(), ts, ts, ts).run();
  clock.set(nodeName, ts);
  return nodeName;
}

export function instanceResponse(row, now = Math.floor(Date.now() / 1000)) {
  const ts = nowOr(now, Math.floor(Date.now() / 1000));
  const lastSeen = Number(row?.last_seen_at || 0);
  return {
    node_name: String(row?.node_name || ''),
    status: ts - lastSeen > SYSTEM_INSTANCE_STALE_AFTER_SECONDS ? 'stale' : 'online',
    stale_after_seconds: SYSTEM_INSTANCE_STALE_AFTER_SECONDS,
    started_at: Number(row?.started_at || 0),
    last_seen_at: lastSeen,
    info: decodeJsonValue(row?.info),
  };
}

export async function listInstances(DB, now = Math.floor(Date.now() / 1000)) {
  await ensureSystemSchema(DB);
  const rows = await DB.prepare(
    'SELECT * FROM system_instances ORDER BY last_seen_at DESC'
  ).all();
  return (rows.results || []).map((r) => instanceResponse(r, now));
}

export async function deleteStaleInstances(DB, now = Math.floor(Date.now() / 1000)) {
  await ensureSystemSchema(DB);
  const ts = nowOr(now, Math.floor(Date.now() / 1000));
  const r = await DB.prepare('DELETE FROM system_instances WHERE last_seen_at < ?')
    .bind(ts - SYSTEM_INSTANCE_STALE_AFTER_SECONDS).run();
  return Number(r?.meta?.changes) || 0;
}

export async function deleteStaleInstance(DB, nodeName, now = Math.floor(Date.now() / 1000)) {
  await ensureSystemSchema(DB);
  const name = String(nodeName || '').trim();
  if (!name) return false;
  const ts = nowOr(now, Math.floor(Date.now() / 1000));
  const r = await DB.prepare(
    'DELETE FROM system_instances WHERE node_name = ? AND last_seen_at < ?'
  ).bind(name, ts - SYSTEM_INSTANCE_STALE_AFTER_SECONDS).run();
  return Number(r?.meta?.changes) > 0;
}

// Workers have no node-sync topics; keep the upstream response shape so the
// dashboard can render the instance table without a special case.
export function nodeSyncStatus(instances, now = Math.floor(Date.now() / 1000)) {
  const ts = nowOr(now, Math.floor(Date.now() / 1000));
  const nodes = (instances || [])
    .map((i) => ({
      node_name: i.node_name,
      online: ts - Number(i.last_seen_at || 0) <= SYSTEM_INSTANCE_STALE_AFTER_SECONDS,
      topics: {},
    }))
    .sort((a, b) => (a.node_name < b.node_name ? -1 : a.node_name > b.node_name ? 1 : 0));
  return { topics: [], nodes };
}

// ---------------- performance ----------------

function intOpt(options, key, fallback) {
  const n = Math.trunc(Number(options?.[key]));
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
function boolOpt(options, key, fallback) {
  const raw = options?.[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  return String(raw) === 'true' || String(raw) === '1';
}

export function performanceStats(options = {}, {
  now = Math.floor(Date.now() / 1000),
} = {}) {
  const ts = nowOr(now, Math.floor(Date.now() / 1000));
  const disabled = { hits: 0, bytes: 0 };
  return {
    cache_stats: {
      active_disk_files: 0,
      current_disk_usage_bytes: disabled.bytes,
      active_memory_buffers: 0,
      current_memory_usage_bytes: disabled.bytes,
      disk_cache_hits: disabled.hits,
      memory_cache_hits: disabled.hits,
      disk_cache_max_bytes: intOpt(options, 'performance_setting.disk_cache_max_size_mb', 0) * 1024 * 1024,
      disk_cache_threshold_bytes: intOpt(options, 'performance_setting.disk_cache_threshold_mb', 0) * 1024 * 1024,
    },
    memory_stats: { alloc: 0, total_alloc: 0, sys: 0, num_gc: 0, num_goroutine: 0 },
    disk_cache_info: {
      path: String(options['performance_setting.disk_cache_path'] || ''),
      exists: false,
      file_count: 0,
      total_size: 0,
    },
    disk_space_info: { total: 0, free: 0, used: 0, used_percent: 0 },
    config: {
      disk_cache_enabled: false,
      disk_cache_threshold_mb: intOpt(options, 'performance_setting.disk_cache_threshold_mb', 0),
      disk_cache_max_size_mb: intOpt(options, 'performance_setting.disk_cache_max_size_mb', 0),
      disk_cache_path: String(options['performance_setting.disk_cache_path'] || ''),
      is_running_in_container: true,
      monitor_enabled: boolOpt(options, 'performance_setting.monitor_enabled', false),
      monitor_cpu_threshold: intOpt(options, 'performance_setting.monitor_cpu_threshold', 0),
      monitor_memory_threshold: intOpt(options, 'performance_setting.monitor_memory_threshold', 0),
      monitor_disk_threshold: intOpt(options, 'performance_setting.monitor_disk_threshold', 0),
    },
    worker: {
      runtime: 'cloudflare-workers',
      version: WORKER_VERSION,
      uptime_seconds: Math.max(0, ts - workerStartedAt()),
    },
  };
}

export const LOG_FILES_RESPONSE = Object.freeze({
  log_dir: '',
  enabled: false,
  file_count: 0,
  total_size: 0,
  files: [],
});

export const PERFORMANCE_SELECTED_OPTION_KEYS = Object.freeze([
  'performance_setting.disk_cache_enabled',
  'performance_setting.disk_cache_max_size_mb',
  'performance_setting.disk_cache_path',
  'performance_setting.disk_cache_threshold_mb',
  'performance_setting.monitor_cpu_threshold',
  'performance_setting.monitor_disk_threshold',
  'performance_setting.monitor_enabled',
  'performance_setting.monitor_memory_threshold',
]);

export async function readPerformanceOptions(DB) {
  const keys = PERFORMANCE_SELECTED_OPTION_KEYS;
  const marks = keys.map(() => '?').join(',');
  try {
    const rows = await DB.prepare(`SELECT key, value FROM options WHERE key IN (${marks})`)
      .bind(...keys).all();
    const out = {};
    for (const row of rows.results || []) out[String(row.key)] = String(row.value ?? '');
    return out;
  } catch {
    return {};
  }
}