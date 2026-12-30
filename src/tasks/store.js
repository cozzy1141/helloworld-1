// newapi · iteration D: D1 access for the `task` / `task_artifact` tables
//
// Kept out of src/db.js on purpose (this iteration only adds new files). The
// schema lives in src/tasks/schema.sql for `wrangler d1 execute`; the same
// statements are embedded below and applied lazily, so the endpoints also work
// on a database that has not been migrated yet. tests/test_tasks_video.mjs
// asserts that the two copies stay identical.

import { nowSec } from '../lib.js';
import {
  TASK_STATUS, BILLING_STATE, cleanReason, boundedJson,
} from './protocol.js';
import { refundSettledTaskQuota } from './refund_gap002.js';

export const TASK_SCHEMA_STATEMENTS = Object.freeze([
  `CREATE TABLE IF NOT EXISTS task (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id          TEXT NOT NULL UNIQUE,
  platform         TEXT NOT NULL DEFAULT '',
  action           TEXT NOT NULL DEFAULT 'generate',
  user_id          INTEGER NOT NULL,
  token_id         INTEGER NOT NULL DEFAULT 0,
  token_name       TEXT NOT NULL DEFAULT '',
  group_name       TEXT NOT NULL DEFAULT 'default',
  group_ratio      REAL NOT NULL DEFAULT 1,
  channel_id       INTEGER NOT NULL DEFAULT 0,
  key_index        INTEGER NOT NULL DEFAULT -1,
  model_name       TEXT NOT NULL DEFAULT '',
  upstream_model   TEXT NOT NULL DEFAULT '',
  upstream_wire    TEXT NOT NULL DEFAULT '',
  upstream_task_id TEXT NOT NULL DEFAULT '',
  parent_task_id   TEXT NOT NULL DEFAULT '',
  status           TEXT NOT NULL DEFAULT 'NOT_START',
  progress         INTEGER NOT NULL DEFAULT 0,
  fail_reason      TEXT NOT NULL DEFAULT '',
  quota            INTEGER NOT NULL DEFAULT 0,
  refunded_quota   INTEGER NOT NULL DEFAULT 0,
  billing_state    TEXT NOT NULL DEFAULT 'none',
  request_id       TEXT NOT NULL DEFAULT '',
  properties       TEXT NOT NULL DEFAULT '{}',
  data             TEXT NOT NULL DEFAULT '{}',
  submit_time      INTEGER NOT NULL DEFAULT 0,
  start_time       INTEGER NOT NULL DEFAULT 0,
  finish_time      INTEGER NOT NULL DEFAULT 0,
  next_poll_at     INTEGER NOT NULL DEFAULT 0,
  poll_count       INTEGER NOT NULL DEFAULT 0,
  timeout_at       INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
)`,
  'CREATE INDEX IF NOT EXISTS idx_task_user ON task(user_id, id)',
  'CREATE INDEX IF NOT EXISTS idx_task_poll ON task(status, next_poll_at)',
  'CREATE INDEX IF NOT EXISTS idx_task_upstream ON task(upstream_task_id)',
  `CREATE TABLE IF NOT EXISTS task_artifact (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  artifact_id      TEXT NOT NULL UNIQUE,
  task_id          TEXT NOT NULL,
  user_id          INTEGER NOT NULL,
  kind             TEXT NOT NULL DEFAULT 'video',
  content_type     TEXT NOT NULL DEFAULT 'application/octet-stream',
  filename         TEXT NOT NULL DEFAULT '',
  url              TEXT NOT NULL DEFAULT '',
  auth_required    INTEGER NOT NULL DEFAULT 0,
  inline_data      TEXT NOT NULL DEFAULT '',
  size_bytes       INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL
)`,
  'CREATE INDEX IF NOT EXISTS idx_task_artifact_task ON task_artifact(task_id, id)',
]);

// GAP-002: columns added after the table shipped. Applied one statement at a
// time (ALTER TABLE is not re-runnable); "duplicate column name" is the
// expected, benign error on every subsequent isolate. Any other error is
// rethrown so a broken migration is not masked.
const TASK_SCHEMA_ADDITIONS = Object.freeze([
  'ALTER TABLE task ADD COLUMN poll_failures INTEGER NOT NULL DEFAULT 0',
]);

async function applyAdditions(DB) {
  for (const sql of TASK_SCHEMA_ADDITIONS) {
    try {
      await DB.prepare(sql).run();
    } catch (e) {
      if (!/duplicate column name/i.test(String(e?.message || e))) throw e;
    }
  }
}

// One schema check per isolate and per database binding. CREATE ... IF NOT
// EXISTS is idempotent, so concurrent isolates racing here is harmless.
const ensured = new WeakSet();

export async function ensureTaskSchema(DB) {
  if (!DB) throw new Error('D1 binding DB is not configured');
  if (ensured.has(DB)) return;
  await DB.batch(TASK_SCHEMA_STATEMENTS.map((sql) => DB.prepare(sql)));
  await applyAdditions(DB);
  ensured.add(DB);
}

const ACTIVE_SQL = `('${TASK_STATUS.NOT_START}','${TASK_STATUS.SUBMITTED}','${TASK_STATUS.QUEUED}','${TASK_STATUS.IN_PROGRESS}')`;

const changes = (res) => Number(res?.meta?.changes ?? 0);
const int = (v, fallback = 0) => {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) ? n : fallback;
};

// ---------- tasks ----------

// Column list and placeholders are generated together so they cannot drift.
const TASK_INSERT_COLUMNS = Object.freeze([
  'task_id', 'platform', 'action', 'user_id', 'token_id', 'token_name', 'group_name', 'group_ratio',
  'channel_id', 'key_index', 'model_name', 'upstream_model', 'upstream_wire', 'parent_task_id',
  'status', 'quota', 'billing_state', 'request_id', 'properties', 'next_poll_at', 'timeout_at',
  'created_at', 'updated_at',
]);
const ARTIFACT_INSERT_COLUMNS = Object.freeze([
  'artifact_id', 'task_id', 'user_id', 'kind', 'content_type', 'filename', 'url', 'auth_required',
  'inline_data', 'size_bytes', 'created_at',
]);

export async function insertTask(DB, t) {
  const now = int(t.now, nowSec());
  await DB.prepare(
    `INSERT INTO task (${TASK_INSERT_COLUMNS.join(', ')})
     VALUES (${TASK_INSERT_COLUMNS.map(() => '?').join(', ')})`
  ).bind(
    t.task_id, t.platform || '', t.action || 'generate', int(t.user_id), int(t.token_id),
    String(t.token_name || ''), String(t.group_name || 'default'),
    Number.isFinite(Number(t.group_ratio)) ? Number(t.group_ratio) : 1,
    int(t.channel_id), int(t.key_index, -1), String(t.model_name || ''), String(t.upstream_model || ''),
    String(t.upstream_wire || ''), String(t.parent_task_id || ''), TASK_STATUS.NOT_START, int(t.quota),
    t.billing_state || BILLING_STATE.NONE, String(t.request_id || '').slice(0, 64),
    boundedJson(t.properties, 8000), int(t.next_poll_at), int(t.timeout_at), now, now
  ).run();
  return getTask(DB, t.task_id);
}

export async function getTask(DB, taskId) {
  return DB.prepare('SELECT * FROM task WHERE task_id = ?').bind(String(taskId)).first();
}

// Owner-scoped lookup: a task id is not a capability, the caller must own it.
export async function getTaskForUser(DB, userId, taskId) {
  return DB.prepare('SELECT * FROM task WHERE task_id = ? AND user_id = ?')
    .bind(String(taskId), int(userId)).first();
}

// NOT_START -> SUBMITTED/QUEUED/IN_PROGRESS once the provider accepted the job.
// The status guard keeps a duplicate/late call from resurrecting a failed row.
export async function markSubmitted(DB, taskId, {
  status, upstreamTaskId = '', progress = 0, data, billingState, nextPollAt, timeoutAt, now = nowSec(),
} = {}) {
  const res = await DB.prepare(
    `UPDATE task SET status = ?, upstream_task_id = ?, progress = ?, data = ?, billing_state = ?,
       submit_time = ?, start_time = CASE WHEN ? = '${TASK_STATUS.IN_PROGRESS}' THEN ? ELSE start_time END,
       next_poll_at = ?, timeout_at = ?, updated_at = ?
     WHERE task_id = ? AND status = '${TASK_STATUS.NOT_START}'`
  ).bind(
    status, String(upstreamTaskId || ''), int(progress), boundedJson(data), billingState,
    int(now), status, int(now), int(nextPollAt), int(timeoutAt), int(now), String(taskId)
  ).run();
  return changes(res) >= 1;
}

export async function setBillingState(DB, taskId, billingState, { quota } = {}) {
  if (quota === undefined) {
    await DB.prepare('UPDATE task SET billing_state = ?, updated_at = ? WHERE task_id = ?')
      .bind(billingState, nowSec(), String(taskId)).run();
    return;
  }
  await DB.prepare('UPDATE task SET billing_state = ?, quota = ?, updated_at = ? WHERE task_id = ?')
    .bind(billingState, int(quota), nowSec(), String(taskId)).run();
}

// GAP-004 part 2: claim the one-time charge for a reserved task. The status +
// billing_state guards mean a cron tick and an on-demand refresh racing on the
// same row can never settle (or log) the reservation twice. The winner owns the
// settlement; a loser simply leaves the money to the winner.
export async function claimCharge(DB, taskId, { now = nowSec() } = {}) {
  const res = await DB.prepare(
    `UPDATE task SET billing_state = '${BILLING_STATE.CHARGED}', updated_at = ?
     WHERE task_id = ? AND status IN ${ACTIVE_SQL} AND billing_state = '${BILLING_STATE.RESERVED}'`
  ).bind(int(now), String(taskId)).run();
  return changes(res) >= 1;
}

// One poll round that did not finish the task. Progress never moves backwards
// (providers occasionally report a lower value after a retry). `pollFailures`
// is the new consecutive-failure count (upstream PrivateData.PollFailures):
// reset to 0 by every readable answer, incremented on transport/auth/5xx.
export async function recordPoll(DB, taskId, {
  status, progress, data, nextPollAt, pollFailures, now = nowSec(),
} = {}) {
  const hasStatus = typeof status === 'string' && status !== '';
  const res = await DB.prepare(
    `UPDATE task SET
       status = CASE WHEN ? = 1 THEN ? ELSE status END,
       progress = CASE WHEN ? > progress THEN ? ELSE progress END,
       start_time = CASE WHEN ? = '${TASK_STATUS.IN_PROGRESS}' AND start_time = 0 THEN ? ELSE start_time END,
       data = CASE WHEN ? = 1 THEN ? ELSE data END,
       poll_failures = ?,
       poll_count = poll_count + 1, next_poll_at = ?, updated_at = ?
     WHERE task_id = ? AND status IN ${ACTIVE_SQL}`
  ).bind(
    hasStatus ? 1 : 0, hasStatus ? status : '',
    int(progress, -1), int(progress, 0),
    hasStatus ? status : '', int(now),
    data === undefined ? 0 : 1, data === undefined ? '' : boundedJson(data),
    Math.max(0, int(pollFailures, 0)),
    int(nextPollAt), int(now), String(taskId)
  ).run();
  return changes(res) >= 1;
}

// Terminal transition to SUCCESS. Only one caller wins (conditional UPDATE).
export async function claimSuccess(DB, taskId, { data, now = nowSec() } = {}) {
  const res = await DB.prepare(
    `UPDATE task SET status = '${TASK_STATUS.SUCCESS}', progress = 100, fail_reason = '',
       data = CASE WHEN ? = 1 THEN ? ELSE data END,
       start_time = CASE WHEN start_time = 0 THEN ? ELSE start_time END,
       finish_time = ?, updated_at = ?
     WHERE task_id = ? AND status IN ${ACTIVE_SQL}`
  ).bind(
    data === undefined ? 0 : 1, data === undefined ? '' : boundedJson(data),
    int(now), int(now), int(now), String(taskId)
  ).run();
  return changes(res) >= 1;
}

// Terminal transition to FAILURE that also claims the money movement. The
// `billing_state = ?` guard makes the claim exact: whoever flips the row owns
// the refund/release for precisely the state it saw, so cron and an on-demand
// refresh racing can never refund twice.
export async function claimFailure(DB, taskId, {
  reason, expectBillingState, nextBillingState, refundedQuota = 0, now = nowSec(),
} = {}) {
  const res = await DB.prepare(
    `UPDATE task SET status = '${TASK_STATUS.FAILURE}', fail_reason = ?, billing_state = ?,
       refunded_quota = ?, finish_time = ?, updated_at = ?
     WHERE task_id = ? AND status IN ${ACTIVE_SQL} AND billing_state = ?`
  ).bind(
    cleanReason(reason), nextBillingState, int(refundedQuota), int(now), int(now),
    String(taskId), expectBillingState
  ).run();
  return changes(res) >= 1;
}

// The refund/release write failed after the row was already claimed. Record it
// so an operator can find and repair the task instead of it looking refunded.
export async function markRefundFailed(DB, taskId) {
  await DB.prepare(
    'UPDATE task SET billing_state = ?, refunded_quota = 0, updated_at = ? WHERE task_id = ?'
  ).bind(BILLING_STATE.REFUND_FAILED, nowSec(), String(taskId)).run();
}

// Tasks the poller should look at now. NOT_START rows are included once their
// submit grace expired (next_poll_at is set to created_at + grace on insert).
export async function listDueTasks(DB, { now = nowSec(), limit = 20 } = {}) {
  const n = Math.min(Math.max(int(limit, 20), 1), 100);
  const rows = await DB.prepare(
    `SELECT * FROM task WHERE status IN ${ACTIVE_SQL} AND next_poll_at <= ?
      ORDER BY next_poll_at ASC, id ASC LIMIT ?`
  ).bind(int(now), n).all();
  return rows.results || [];
}

export async function countActiveTasks(DB) {
  const row = await DB.prepare(`SELECT COUNT(*) AS n FROM task WHERE status IN ${ACTIVE_SQL}`).first();
  return Number(row?.n ?? 0);
}

// ---------- artifacts ----------

// INSERT OR IGNORE on the deterministic artifact_id: idempotent by design.
export async function insertArtifacts(DB, task, artifacts, now = nowSec()) {
  const list = (artifacts || []).filter(Boolean);
  if (!list.length) return 0;
  const stmts = list.map((a) => DB.prepare(
    `INSERT OR IGNORE INTO task_artifact (${ARTIFACT_INSERT_COLUMNS.join(', ')})
     VALUES (${ARTIFACT_INSERT_COLUMNS.map(() => '?').join(', ')})`
  ).bind(
    a.artifact_id, task.task_id, int(task.user_id), String(a.kind || 'file'),
    String(a.content_type || 'application/octet-stream'), String(a.filename || ''),
    String(a.url || ''), a.auth_required ? 1 : 0, String(a.inline_data || ''),
    int(a.size_bytes), int(now)
  ));
  await DB.batch(stmts);
  return list.length;
}

export async function listArtifacts(DB, taskId) {
  const rows = await DB.prepare(
    'SELECT * FROM task_artifact WHERE task_id = ? ORDER BY id ASC LIMIT 100'
  ).bind(String(taskId)).all();
  return rows.results || [];
}

export async function getArtifact(DB, taskId, artifactId) {
  return DB.prepare('SELECT * FROM task_artifact WHERE task_id = ? AND artifact_id = ?')
    .bind(String(taskId), String(artifactId)).first();
}

// ---------- refund ----------

// Reverse a settled task charge. GAP-002 routes this through the shared
// billing settlement path (negative delta) in refund_gap002.js instead of a
// second hand-written quota accounting; the conditional claimFailure() that
// precedes this call keeps repeated cron ticks from refunding twice.
export function refundTaskQuota(DB, task, opts = {}) {
  return refundSettledTaskQuota(DB, task, opts);
}
