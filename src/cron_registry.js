// GAP-053 · cron task registry, dispatcher and execution ledger.
//
// Upstream reference: QuantumNous/new-api @185e1e5
//   service/system_task.go            handler registry + scheduler + claims
//   model/system_task.go              one persisted row per run, leases, errors
//   controller/system_task_handlers.go registered periodic handlers
//   controller/system_task.go         admin list / manual trigger endpoints
//
// Workers differences (deliberate, see reports/iteration-053-cron.md):
//   * there is no in-process ticker. Cloudflare fires `scheduled(event)` for
//     each expression in wrangler.toml; the registry only dispatches the
//     expression carried by the event.
//   * upstream's per-type DB lease is replaced by one unique partial index on
//     running rows, so two overlapping Worker invocations cannot execute the
//     same task twice.
//   * each run is finalized with status/duration/affected rows/error and a
//     per-task AbortController; a timed-out task never blocks the next one.

const FIELD_SPECS = Object.freeze([
  { key: 'minute', min: 0, max: 59 },
  { key: 'hour', min: 0, max: 23 },
  { key: 'dom', min: 1, max: 31 },
  { key: 'month', min: 1, max: 12 },
  { key: 'dow', min: 0, max: 7 },
]);

const parseCache = new Map();

function parseField(raw, spec) {
  const values = new Set();
  for (const term of String(raw).split(',')) {
    if (!term) throw new Error(`empty ${spec.key} field`);
    const slash = term.split('/');
    if (slash.length > 2) throw new Error(`invalid ${spec.key} step: ${term}`);
    const range = slash[0];
    let step = 1;
    if (slash.length === 2) {
      if (!/^\d+$/.test(slash[1])) throw new Error(`invalid ${spec.key} step: ${term}`);
      step = Number(slash[1]);
      if (!Number.isSafeInteger(step) || step < 1) throw new Error(`invalid ${spec.key} step: ${term}`);
    }
    let start;
    let end;
    if (range === '*') {
      start = spec.min;
      end = spec.max;
    } else if (/^\d+$/.test(range)) {
      start = Number(range);
      end = start;
    } else {
      const m = /^(\d+)-(\d+)$/.exec(range);
      if (!m) throw new Error(`invalid ${spec.key} field: ${term}`);
      start = Number(m[1]);
      end = Number(m[2]);
    }
    if (start < spec.min || end > spec.max || start > end) {
      throw new Error(`${spec.key} out of range: ${term}`);
    }
    for (let v = start; v <= end; v += step) values.add(v);
  }
  if (!values.size) throw new Error(`empty ${spec.key} field`);
  return values;
}

// Standard 5-field crontab expression, all times UTC (Cloudflare's cron
// semantics). `?`, month names and seconds are intentionally unsupported.
export function parseCron(expr) {
  const key = String(expr ?? '').trim();
  if (parseCache.has(key)) return parseCache.get(key);
  const parts = key.split(/\s+/);
  if (parts.length !== 5) throw new Error('cron expression must have 5 fields');
  const parsed = { source: key };
  FIELD_SPECS.forEach((spec, i) => {
    parsed[spec.key] = parseField(parts[i], spec);
  });
  // Standard crontab rule: when both day-of-month and day-of-week are
  // restricted, a day matching either one fires.
  parsed.domRestricted = parts[2] !== '*';
  parsed.dowRestricted = parts[4] !== '*';
  parseCache.set(key, parsed);
  return parsed;
}

export function validateCron(expr) {
  try { parseCron(expr); return true; } catch { return false; }
}

function nextUtcDay(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1));
}

// Next wall-clock instant matching `expr`, strictly after `fromSec`. Used only
// for the admin listing: the actual firing is owned by the Workers trigger.
export function nextRunAt(expr, fromSec = Math.floor(Date.now() / 1000)) {
  const parsed = parseCron(expr);
  const from = Math.trunc(Number(fromSec));
  const base = Number.isFinite(from) ? new Date((Math.floor(from / 60) + 1) * 60000) : new Date();
  const firstHour = base.getUTCHours();
  const firstMinute = base.getUTCMinutes();
  let cursor = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate()));
  const minutes = [...parsed.minute].sort((a, b) => a - b);
  const hours = [...parsed.hour].sort((a, b) => a - b);
  for (let day = 0; day < 366 * 8; day++) {
    const floorHour = day === 0 ? firstHour : 0;
    const floorMinute = day === 0 ? firstMinute : 0;
    if (parsed.month.has(cursor.getUTCMonth() + 1)) {
      const dom = cursor.getUTCDate();
      const dow = cursor.getUTCDay();
      const domMatch = parsed.dom.has(dom);
      const dowMatch = parsed.dow.has(dow) || parsed.dow.has(dow === 0 ? 7 : dow);
      const dayMatch = parsed.domRestricted && parsed.dowRestricted
        ? (domMatch || dowMatch)
        : parsed.domRestricted ? domMatch : parsed.dowRestricted ? dowMatch : true;
      if (dayMatch) {
        for (const hour of hours) {
          if (hour < floorHour) continue;
          for (const minute of minutes) {
            if (hour === floorHour && minute < floorMinute) continue;
            return Date.UTC(
              cursor.getUTCFullYear(), cursor.getUTCMonth(), cursor.getUTCDate(), hour, minute,
            ) / 1000;
          }
        }
      }
    }
    cursor = nextUtcDay(cursor);
  }
  return null;
}

export const DEFAULT_TIMEOUT_MS = 60000;
export const MIN_TIMEOUT_MS = 100;
export const MAX_TIMEOUT_MS = 600000;

export function validateTaskDefinition(def) {
  if (!def || typeof def !== 'object') throw new Error('cron task definition must be an object');
  const name = String(def.name || '');
  if (!/^[a-z0-9][a-z0-9_.-]{1,63}$/.test(name)) throw new Error(`invalid cron task name: ${name}`);
  if (!validateCron(def.cron)) throw new Error(`invalid cron expression for ${name}: ${def.cron}`);
  const timeoutMs = def.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : Number(def.timeoutMs);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`invalid timeoutMs for ${name}: ${def.timeoutMs}`);
  }
  if (def.allowOverlap !== undefined && typeof def.allowOverlap !== 'boolean') {
    throw new Error(`allowOverlap must be boolean for ${name}`);
  }
  if (typeof def.handler !== 'function') throw new Error(`cron task ${name} has no handler`);
  return {
    ...def,
    name,
    cron: String(def.cron).trim(),
    timeoutMs,
    allowOverlap: def.allowOverlap === true,
    enabled: def.enabled !== false,
    description: String(def.description || ''),
  };
}

export function createCronRegistry(definitions = []) {
  const registry = new Map();
  for (const def of definitions) registry.set(validateTaskDefinition(def).name, def);
  return registry;
}

export const defaultCronRegistry = createCronRegistry();

export function registerCronTask(def, registry = defaultCronRegistry) {
  const normalized = validateTaskDefinition(def);
  registry.set(normalized.name, normalized);
  return normalized;
}

export function listRegisteredTasks(registry = defaultCronRegistry) {
  return [...registry.values()];
}

export function getRegisteredTask(name, registry = defaultCronRegistry) {
  return registry.get(String(name || '')) || null;
}

export const CRON_SCHEMA = Object.freeze([
  `CREATE TABLE IF NOT EXISTS cron_task_state (
     name        TEXT PRIMARY KEY,
     enabled     INTEGER NOT NULL DEFAULT 1,
     last_run_at INTEGER NOT NULL DEFAULT 0,
     last_status TEXT NOT NULL DEFAULT '',
     updated_at  INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS cron_task_runs (
     id            INTEGER PRIMARY KEY AUTOINCREMENT,
     run_id        TEXT NOT NULL UNIQUE,
     name          TEXT NOT NULL,
     cron          TEXT NOT NULL DEFAULT '',
     trigger       TEXT NOT NULL DEFAULT 'cron',
     status        TEXT NOT NULL,
     started_at    INTEGER NOT NULL,
     ended_at      INTEGER NOT NULL DEFAULT 0,
     duration_ms   INTEGER NOT NULL DEFAULT 0,
     affected_rows INTEGER NOT NULL DEFAULT 0,
     error         TEXT NOT NULL DEFAULT '',
     detail        TEXT NOT NULL DEFAULT ''
   )`,
  // At most one running row per task. This is the Workers equivalent of
  // upstream's system_task_locks; a crashed isolate is reaped as timeout by
  // executeCronTask before the next run inserts its running row.
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_cron_task_runs_running
     ON cron_task_runs(name) WHERE status = 'running'`,
  `CREATE INDEX IF NOT EXISTS idx_cron_task_runs_name_time
     ON cron_task_runs(name, started_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_cron_task_runs_status
     ON cron_task_runs(status, started_at DESC)`,
]);

const schemaByDb = new WeakMap();

export function ensureCronSchema(DB) {
  let pending = schemaByDb.get(DB);
  if (!pending) {
    pending = (async () => {
      for (const sql of CRON_SCHEMA) await DB.prepare(sql).run();
    })().catch((e) => {
      schemaByDb.delete(DB);
      throw e;
    });
    schemaByDb.set(DB, pending);
  }
  return pending;
}

function nowOf(value) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n > 0 ? n : Math.floor(Date.now() / 1000);
}

function newRunId() {
  if (globalThis.crypto?.randomUUID) return `cronrun_${globalThis.crypto.randomUUID()}`;
  const bytes = globalThis.crypto?.getRandomValues(new Uint8Array(16)) || new Uint8Array(16);
  return 'cronrun_' + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function isUniqueError(e) {
  const text = String(e?.message || e).toLowerCase();
  return text.includes('unique') || text.includes('constraint failed');
}

function safeDetail(value) {
  if (value === undefined || value === null) return '';
  try {
    const text = JSON.stringify(value);
    if (typeof text !== 'string') return '';
    return text.length > 4000 ? `${text.slice(0, 4000)}…` : text;
  } catch { return ''; }
}

function affectedRowsOf(result) {
  if (typeof result === 'number') return Number.isFinite(result) ? Math.trunc(result) : 0;
  if (!result || typeof result !== 'object') return 0;
  for (const key of ['affected_rows', 'deleted_count', 'rows_affected', 'changes', 'deleted']) {
    const value = Number(result[key]);
    if (Number.isFinite(value)) return Math.trunc(value);
  }
  return 0;
}

export async function getCronState(DB, name) {
  await ensureCronSchema(DB);
  const row = await DB.prepare('SELECT * FROM cron_task_state WHERE name = ? LIMIT 1').bind(String(name)).first();
  return row || null;
}

export async function getAllCronStates(DB) {
  await ensureCronSchema(DB);
  const rows = await DB.prepare('SELECT * FROM cron_task_state').all();
  const out = new Map();
  for (const row of rows.results || []) out.set(String(row.name), row);
  return out;
}

export async function setCronTaskEnabled(DB, name, enabled, registry = defaultCronRegistry) {
  const def = getRegisteredTask(name, registry);
  if (!def) return { ok: false, error: 'unknown cron task' };
  await ensureCronSchema(DB);
  const ts = nowOf();
  await DB.prepare(
    `INSERT INTO cron_task_state (name, enabled, last_run_at, last_status, updated_at)
     VALUES (?, ?, 0, '', ?)
     ON CONFLICT(name) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`
  ).bind(def.name, enabled ? 1 : 0, ts).run();
  return { ok: true, name: def.name, enabled: !!enabled };
}

function isEnabled(def, state) {
  if (state && state.enabled !== undefined && state.enabled !== null) return Number(state.enabled) !== 0;
  return def.enabled !== false;
}

// One execution. Every exit path (success, handler failure, timeout, overlap)
// writes a terminal ledger row; a timeout aborts the handler's signal and is
// reported immediately so the dispatcher can start the next task.
export async function executeCronTask(defInput, env, {
  trigger = 'manual', event = null, ctx = null, nowSec: nowInput,
  registry = defaultCronRegistry, deps = {},
} = {}) {
  const def = validateTaskDefinition(defInput);
  const DB = env?.DB;
  if (!DB) throw new Error('cron task requires env.DB');
  await ensureCronSchema(DB);

  const now = nowOf(nowInput);
  const startMs = Date.now();
  const runId = newRunId();
  const graceSec = Math.max(60, Math.ceil(def.timeoutMs / 1000) + 60);
  // An isolate that died mid-run leaves a running row. Reap it before taking
  // the unique slot so one crash can never block a task forever.
  await DB.prepare(
    `UPDATE cron_task_runs
        SET status = 'timeout', ended_at = ?, duration_ms = ?, error = 'stale run interrupted (worker lost)'
      WHERE name = ? AND status = 'running' AND started_at < ?`
  ).bind(now, graceSec * 1000, def.name, now - graceSec).run();

  const insertRun = (status, error = '') => DB.prepare(
    `INSERT INTO cron_task_runs
       (run_id, name, cron, trigger, status, started_at, ended_at, duration_ms, affected_rows, error, detail)
     VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?, '')`
  ).bind(runId, def.name, def.cron, String(trigger), status, now, String(error));

  try {
    await insertRun('running').run();
  } catch (e) {
    if (!isUniqueError(e)) throw e;
    // allowOverlap=false: another invocation owns this task. Record the
    // rejected attempt so operators can see it, then return without running.
    try {
      await insertRun('skipped', 'overlap').run();
    } catch (ignored) { /* a concurrent observer already recorded it */ }
    return { name: def.name, run_id: runId, status: 'skipped', skipped: 'overlap', error: 'overlap' };
  }

  const controller = new AbortController();
  let timer = null;
  let status = 'succeeded';
  let error = '';
  let result = null;
  let timedOut = false;
  const work = Promise.resolve().then(() => def.handler({
    env, ctx, event, deps, signal: controller.signal,
    nowSec: now, task: def, runId,
  }));
  // A handler that ignores AbortController may settle after the timeout. Its
  // late rejection must not become an unhandled promise rejection.
  work.catch(() => {});
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(Object.assign(new Error(`cron task ${def.name} timed out after ${def.timeoutMs}ms`), {
        code: 'CRON_TIMEOUT',
      }));
    }, def.timeoutMs);
  });

  try {
    result = await Promise.race([work, guard]);
  } catch (e) {
    status = e?.code === 'CRON_TIMEOUT' ? 'timeout' : 'failed';
    error = String(e?.message || e);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }

  const endedAt = nowOf();
  const durationMs = Math.max(0, Date.now() - startMs);
  const affectedRows = status === 'succeeded' ? affectedRowsOf(result) : 0;
  try {
    await DB.prepare(
      `UPDATE cron_task_runs
          SET status = ?, ended_at = ?, duration_ms = ?, affected_rows = ?, error = ?, detail = ?
        WHERE run_id = ?`
    ).bind(status, endedAt, durationMs, affectedRows, error, safeDetail(result), runId).run();
    await DB.prepare(
      `INSERT INTO cron_task_state (name, enabled, last_run_at, last_status, updated_at)
       VALUES (?, 1, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         last_run_at = excluded.last_run_at, last_status = excluded.last_status,
         updated_at = excluded.updated_at`
    ).bind(def.name, endedAt, status, endedAt).run();
  } catch (e) {
    console.error(`[cron] failed to persist run ledger for ${def.name}`, e);
  }
  if (status === 'failed' || status === 'timeout') {
    console.error(`[cron] task ${def.name} ${status}: ${error}`);
  }
  return {
    name: def.name, run_id: runId, status, trigger,
    started_at: now, ended_at: endedAt, duration_ms: durationMs,
    affected_rows: affectedRows, error, result, timed_out: timedOut,
  };
}

export async function runCronTaskByName(name, env, options = {}) {
  const registry = options.registry || defaultCronRegistry;
  const def = getRegisteredTask(name, registry);
  if (!def) return null;
  return executeCronTask(def, env, options);
}

// The single Worker `scheduled` entry point. `handlers` lets the router inject
// handlers that need request-router context while keeping one registry and
// one execution path for cron fires and manual triggers.
export async function dispatchScheduled(event, env, ctx, {
  handlers = {}, registry = defaultCronRegistry, nowSec: nowInput,
} = {}) {
  const DB = env?.DB;
  if (!DB) return [];
  const fired = String(event?.cron ?? '').trim();
  const states = await getAllCronStates(DB);
  const summary = [];
  for (const base of listRegisteredTasks(registry)) {
    if (fired && base.cron !== fired) continue;
    const state = states.get(base.name);
    if (!isEnabled(base, state)) {
      summary.push({ name: base.name, status: 'skipped', skipped: 'disabled' });
      continue;
    }
    const def = handlers[base.name] ? { ...base, handler: handlers[base.name] } : base;
    const run = executeCronTask(def, env, {
      trigger: 'cron', event, ctx, nowSec: nowInput, registry,
    });
    // Legacy handlers register their own waitUntil; binding the same promise
    // here keeps the invocation alive until the registry has finalized it.
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(run.then(() => undefined, () => undefined));
    }
    try {
      summary.push(await run);
    } catch (e) {
      console.error(`[cron] dispatcher failed for ${base.name}`, e);
      summary.push({ name: base.name, status: 'failed', error: String(e?.message || e) });
    }
  }
  return summary;
}

export async function listCronTasks(env, {
  registry = defaultCronRegistry, nowSec: nowInput,
} = {}) {
  const DB = env?.DB;
  const now = nowOf(nowInput);
  const states = DB ? await getAllCronStates(DB) : new Map();
  return listRegisteredTasks(registry).map((def) => {
    const state = states.get(def.name);
    return {
      name: def.name,
      cron: def.cron,
      description: def.description,
      timeout_ms: def.timeoutMs,
      allow_overlap: def.allowOverlap,
      enabled: isEnabled(def, state),
      next_run_at: nextRunAt(def.cron, now),
      last_run_at: Number(state?.last_run_at || 0),
      last_status: String(state?.last_status || ''),
    };
  });
}

export async function listCronRuns(DB, {
  name = '', status = '', failedOnly = false, limit = 50, offset = 0,
} = {}) {
  await ensureCronSchema(DB);
  const where = [];
  const args = [];
  if (name) { where.push('name = ?'); args.push(String(name)); }
  if (failedOnly) where.push("status IN ('failed', 'timeout')");
  else if (status) { where.push('status = ?'); args.push(String(status)); }
  const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
  const n = Math.min(200, Math.max(1, Math.trunc(Number(limit)) || 50));
  const off = Math.max(0, Math.trunc(Number(offset)) || 0);
  const rows = await DB.prepare(
    `SELECT * FROM cron_task_runs${clause} ORDER BY id DESC LIMIT ? OFFSET ?`
  ).bind(...args, n, off).all();
  const total = await DB.prepare(
    `SELECT COUNT(*) AS n FROM cron_task_runs${clause}`
  ).bind(...args).first();
  return {
    total: Number(total?.n || 0),
    items: (rows.results || []).map((row) => ({
      id: Number(row.id || 0),
      run_id: String(row.run_id || ''),
      name: String(row.name || ''),
      cron: String(row.cron || ''),
      trigger: String(row.trigger || ''),
      status: String(row.status || ''),
      started_at: Number(row.started_at || 0),
      ended_at: Number(row.ended_at || 0),
      duration_ms: Number(row.duration_ms || 0),
      affected_rows: Number(row.affected_rows || 0),
      error: String(row.error || ''),
      detail: String(row.detail || ''),
      result: (() => { try { return JSON.parse(row.detail); } catch { return null; } })(),
    })),
  };
}
