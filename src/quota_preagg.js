// GAP-056 · cron-driven hourly materialisation of quota data.
//
// The branch already carries a *write-time* `quota_data` table (src/quota_data.js)
// keyed by (day, hour, user, channel, model, token, group). Its PRIMARY KEY and
// column set cannot be redefined in place without breaking those readers, so
// this lane adds a second, cron-owned pair of tables instead:
//
//   quota_data_hourly  hour bucket + the upstream QuotaDataItem dimensions
//   quota_data_flow    hour bucket + token/group/channel flow dimensions
//
// Both are rebuilt from `logs` by ONE bounded tick in the existing minute cron.
// A tick only touches the single UTC hour that just closed (or the next
// un-materialised hour when catching up), never the whole table. Writes are
// `INSERT ... ON CONFLICT DO UPDATE`, so a repeated tick is a no-op value-wise.
//
// Readers combine "sealed hour -> pre-aggregated table" with "open hour -> live
// logs", using usageData.splitRangeByWatermark. No row is counted twice because
// the watermark is an inclusive hour boundary and the live range starts at the
// next second. If no tick has completed, the live range is the whole window,
// which is exactly the old direct-aggregation behaviour (no stale dashboard).
//
// This module never writes to logs; logs stay the source of truth.

import { HOUR_SECONDS, MAX_QUOTA_ROWS, MAX_FLOW_ROWS, bucketHour, splitRangeByWatermark } from './usage_data.js';
import * as quotaData from './quota_data.js';

export { HOUR_SECONDS };
export const MAX_TICK_ROWS = 500;
export const MAX_TICK_MS = 1200;
export const TICK_CHUNK_ROWS = 100;

const HOUR_COLS = `hour_bucket, model_name, user_id, username, channel_id, channel_name,
   token_id, token_name, group_name, node_name,
   count, quota, token_used, cache_read_tokens, cache_creation_tokens`;
const HOUR_VALUES = `?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?`;

export const PREAGG_SCHEMA = Object.freeze([
  `CREATE TABLE IF NOT EXISTS quota_data_hourly (
     hour_bucket           INTEGER NOT NULL,
     model_name            TEXT NOT NULL DEFAULT '',
     user_id               INTEGER NOT NULL DEFAULT 0,
     username              TEXT NOT NULL DEFAULT '',
     channel_id            INTEGER NOT NULL DEFAULT 0,
     channel_name          TEXT NOT NULL DEFAULT '',
     token_id              INTEGER NOT NULL DEFAULT 0,
     token_name            TEXT NOT NULL DEFAULT '',
     group_name            TEXT NOT NULL DEFAULT '',
     node_name             TEXT NOT NULL DEFAULT '',
     count                 INTEGER NOT NULL DEFAULT 0,
     quota                 INTEGER NOT NULL DEFAULT 0,
     token_used            INTEGER NOT NULL DEFAULT 0,
     cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
     cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
     updated_at            INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (hour_bucket, model_name, user_id, channel_id, token_id, group_name)
   )`,
  `CREATE TABLE IF NOT EXISTS quota_data_flow (
     hour_bucket INTEGER NOT NULL,
     user_id     INTEGER NOT NULL DEFAULT 0,
     username    TEXT NOT NULL DEFAULT '',
     token_id    INTEGER NOT NULL DEFAULT 0,
     token_name  TEXT NOT NULL DEFAULT '',
     use_group   TEXT NOT NULL DEFAULT '',
     channel_id  INTEGER NOT NULL DEFAULT 0,
     channel_name TEXT NOT NULL DEFAULT '',
     model_name  TEXT NOT NULL DEFAULT '',
     count       INTEGER NOT NULL DEFAULT 0,
     quota       INTEGER NOT NULL DEFAULT 0,
     token_used  INTEGER NOT NULL DEFAULT 0,
     updated_at  INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (hour_bucket, user_id, token_id, use_group, channel_id, model_name)
   )`,
  // Partial staging area for an hour that needs more than one tick.
  `CREATE TABLE IF NOT EXISTS quota_preagg_stage (
     hour_bucket           INTEGER NOT NULL,
     model_name            TEXT NOT NULL DEFAULT '',
     user_id               INTEGER NOT NULL DEFAULT 0,
     username              TEXT NOT NULL DEFAULT '',
     channel_id            INTEGER NOT NULL DEFAULT 0,
     channel_name          TEXT NOT NULL DEFAULT '',
     token_id              INTEGER NOT NULL DEFAULT 0,
     token_name            TEXT NOT NULL DEFAULT '',
     group_name            TEXT NOT NULL DEFAULT '',
     node_name             TEXT NOT NULL DEFAULT '',
     count                 INTEGER NOT NULL DEFAULT 0,
     quota                 INTEGER NOT NULL DEFAULT 0,
     token_used            INTEGER NOT NULL DEFAULT 0,
     cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
     cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
     updated_at            INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (hour_bucket, model_name, user_id, channel_id, token_id, group_name)
   )`,
  `CREATE TABLE IF NOT EXISTS quota_preagg_state (
     name       TEXT PRIMARY KEY,
     value      TEXT NOT NULL DEFAULT '',
     updated_at INTEGER NOT NULL DEFAULT 0
   )`,
  'CREATE INDEX IF NOT EXISTS idx_quota_data_hourly_hour ON quota_data_hourly(hour_bucket)',
  'CREATE INDEX IF NOT EXISTS idx_quota_data_hourly_model ON quota_data_hourly(model_name, hour_bucket)',
  'CREATE INDEX IF NOT EXISTS idx_quota_data_hourly_user ON quota_data_hourly(user_id, hour_bucket)',
  'CREATE INDEX IF NOT EXISTS idx_quota_data_flow_hour ON quota_data_flow(hour_bucket)',
  'CREATE INDEX IF NOT EXISTS idx_quota_data_flow_user ON quota_data_flow(user_id, hour_bucket)',
  'CREATE INDEX IF NOT EXISTS idx_quota_preagg_stage_hour ON quota_preagg_stage(hour_bucket)',
]);

const schemaByDb = new WeakSet();

export async function ensurePreaggSchema(DB) {
  if (!DB || typeof DB.prepare !== 'function') return;
  if (schemaByDb.has(DB)) return;
  for (const sql of PREAGG_SCHEMA) await DB.prepare(sql).run();
  schemaByDb.add(DB);
}

function toInt(value) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) ? n : 0;
}
function toCount(value) {
  return Math.max(0, toInt(value));
}
function text(value, max = 64) {
  return String(value ?? '').slice(0, max);
}

// `QUOTA_PREAGG_ENABLED` defaults to ON. Explicit false/0/off/no restores the
// old write-time `quota_data` read path byte-for-byte.
export function preaggEnabled(env) {
  const value = env?.QUOTA_PREAGG_ENABLED;
  if (value === undefined || value === null || value === '') return true;
  return !['false', '0', 'off', 'no'].includes(String(value).trim().toLowerCase());
}

async function stateValue(DB, name) {
  const row = await DB.prepare('SELECT value FROM quota_preagg_state WHERE name = ?').bind(name).first();
  if (!row) return null;
  if (name === 'cursor') {
    try { return JSON.parse(String(row.value)); } catch { return null; }
  }
  return toInt(row.value);
}

function stateStatement(DB, name, value, nowSec) {
  return DB.prepare(
    `INSERT INTO quota_preagg_state (name, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).bind(name, typeof value === 'object' ? JSON.stringify(value) : String(value), nowSec);
}

export async function preaggWatermark(DB) {
  if (!DB || typeof DB.prepare !== 'function') return 0;
  try {
    return toInt(await stateValue(DB, 'watermark'));
  } catch {
    return 0; // schema not installed yet => every hour is read live
  }
}

// Aggregate key must match both destination PRIMARY KEYs exactly.
function stageKey(entry) {
  return [entry.hour_bucket, entry.model_name, entry.user_id, entry.channel_id, entry.token_id, entry.group_name].join('\u0000');
}

function stageArgs(entry, nowSec) {
  return [
    entry.hour_bucket, text(entry.model_name), toInt(entry.user_id), text(entry.username),
    toCount(entry.channel_id), text(entry.channel_name), toCount(entry.token_id), text(entry.token_name),
    text(entry.group_name), text(entry.node_name), toInt(entry.count), toInt(entry.quota),
    toCount(entry.token_used), toCount(entry.cache_read_tokens), toCount(entry.cache_creation_tokens), nowSec,
  ];
}

function stageUpsert(DB, entry, nowSec) {
  return DB.prepare(
    `INSERT INTO quota_preagg_stage (${HOUR_COLS}, updated_at)
     VALUES (${HOUR_VALUES}, ?)
     ON CONFLICT(hour_bucket, model_name, user_id, channel_id, token_id, group_name) DO UPDATE SET
       username = excluded.username,
       channel_name = excluded.channel_name,
       token_name = excluded.token_name,
       node_name = excluded.node_name,
       count = count + excluded.count,
       quota = quota + excluded.quota,
       token_used = token_used + excluded.token_used,
       cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
       cache_creation_tokens = cache_creation_tokens + excluded.cache_creation_tokens,
       updated_at = excluded.updated_at`
  ).bind(...stageArgs(entry, nowSec));
}

// One bounded cron tick. Resumes an unfinished hour from its log-id cursor and
// promotes the hour into the two read tables only after every log has been
// consumed. Returns counters the cron ledger records in `detail`.
export async function materializeHour(DB, opts = {}) {
  await ensurePreaggSchema(DB);
  const nowSec = toInt(opts.nowSec ?? Math.floor(Date.now() / 1000));
  const maxRows = Math.max(1, toInt(opts.maxRows) || MAX_TICK_ROWS);
  const maxMs = Math.max(1, toInt(opts.maxMs) || MAX_TICK_MS);
  const chunkRows = Math.min(maxRows, Math.max(1, toInt(opts.chunkRows) || TICK_CHUNK_ROWS));
  const started = Date.now();
  const deadline = started + maxMs;
  const lastSealed = bucketHour(nowSec) - HOUR_SECONDS;
  const watermark = await preaggWatermark(DB);
  if (watermark >= lastSealed || lastSealed <= 0) {
    return { skipped: 'current', hour: lastSealed, watermark, rows: 0, duration_ms: Date.now() - started };
  }
  // Catch up at most one hour per tick; never scan backwards beyond that.
  const hour = watermark > 0 ? Math.min(lastSealed, watermark + HOUR_SECONDS) : lastSealed;
  const cursor = await stateValue(DB, 'cursor');
  let lastId = cursor?.hour === hour ? toInt(cursor.last_id) : 0;
  if (cursor?.hour !== hour) {
    await DB.batch([
      DB.prepare('DELETE FROM quota_preagg_stage WHERE hour_bucket < ?').bind(hour),
      DB.prepare('DELETE FROM quota_preagg_stage WHERE hour_bucket = ?').bind(hour),
      stateStatement(DB, 'cursor', { hour, last_id: 0 }, nowSec),
    ]);
  }

  let rows = 0;
  let completed = false;
  let batchRows = 0;
  let batch = [];
  const pending = new Map();
  while (rows < maxRows && Date.now() < deadline) {
    const res = await DB.prepare(
      `SELECT l.*, COALESCE((SELECT u.username FROM users u WHERE u.id = l.user_id), '') AS username
         FROM logs l
        WHERE l.id > ? AND l.created_at >= ? AND l.created_at < ? AND l.type IN (2, 3, 6)
        ORDER BY l.id ASC LIMIT ?`
    ).bind(lastId, hour, hour + HOUR_SECONDS, Math.min(chunkRows, maxRows - rows)).all();
    const found = res.results || [];
    for (const log of found) {
      lastId = toInt(log.id);
      const delta = quotaData.quotaEntryFromLog(log);
      const entry = { ...delta, hour_bucket: hour };
      const key = stageKey(entry);
      const prev = pending.get(key);
      if (prev) {
        prev.count += entry.count;
        prev.quota += entry.quota;
        prev.token_used += entry.token_used;
        prev.cache_read_tokens += entry.cache_read_tokens;
        prev.cache_creation_tokens += entry.cache_creation_tokens;
      } else {
        pending.set(key, entry);
      }
    }
    rows += found.length;
    batchRows += found.length;
    if (found.length < Math.min(chunkRows, maxRows - rows + found.length) || rows >= maxRows) {
      // No more rows in this hour (or the row budget is spent): flush.
      for (const entry of pending.values()) batch.push(stageUpsert(DB, entry, nowSec));
      pending.clear();
      batch.push(stateStatement(DB, 'cursor', { hour, last_id: lastId }, nowSec));
      await DB.batch(batch);
      batch = [];
      completed = found.length === 0 || (rows < maxRows && found.length < chunkRows);
      if (found.length === 0) break;
      if (!completed) break;
    } else if (batchRows >= chunkRows) {
      for (const entry of pending.values()) batch.push(stageUpsert(DB, entry, nowSec));
      pending.clear();
      batch.push(stateStatement(DB, 'cursor', { hour, last_id: lastId }, nowSec));
      await DB.batch(batch);
      batch = [];
      batchRows = 0;
    }
  }
  if (!completed) {
    if (batch.length || pending.size) {
      for (const entry of pending.values()) batch.push(stageUpsert(DB, entry, nowSec));
      pending.clear();
      batch.push(stateStatement(DB, 'cursor', { hour, last_id: lastId }, nowSec));
      await DB.batch(batch);
    }
    return { hour, watermark, rows, completed: false, cursor: lastId, duration_ms: Date.now() - started };
  }

  // Promote the finished hour atomically: readers see either the old live path
  // (watermark not advanced) or the complete pre-aggregated hour, never half.
  await DB.batch([
    DB.prepare('DELETE FROM quota_data_hourly WHERE hour_bucket = ?').bind(hour),
    DB.prepare(
      `INSERT INTO quota_data_hourly (${HOUR_COLS}, updated_at)
       SELECT ${HOUR_COLS}, ? FROM quota_preagg_stage WHERE hour_bucket = ?
       ON CONFLICT(hour_bucket, model_name, user_id, channel_id, token_id, group_name) DO UPDATE SET
         username = excluded.username, channel_name = excluded.channel_name,
         token_name = excluded.token_name, node_name = excluded.node_name,
         count = excluded.count, quota = excluded.quota, token_used = excluded.token_used,
         cache_read_tokens = excluded.cache_read_tokens,
         cache_creation_tokens = excluded.cache_creation_tokens,
         updated_at = excluded.updated_at`
    ).bind(nowSec, hour),
    DB.prepare('DELETE FROM quota_data_flow WHERE hour_bucket = ?').bind(hour),
    DB.prepare(
      `INSERT INTO quota_data_flow
         (hour_bucket, user_id, username, token_id, token_name, use_group,
          channel_id, channel_name, model_name, count, quota, token_used, updated_at)
       SELECT hour_bucket, user_id, MAX(username), token_id, MAX(token_name), group_name,
              channel_id, MAX(channel_name), model_name,
              SUM(count), SUM(quota), SUM(token_used), ?
         FROM quota_preagg_stage WHERE hour_bucket = ?
        GROUP BY hour_bucket, user_id, token_id, group_name, channel_id, model_name
       ON CONFLICT(hour_bucket, user_id, token_id, use_group, channel_id, model_name) DO UPDATE SET
         username = excluded.username, token_name = excluded.token_name,
         channel_name = excluded.channel_name, count = excluded.count,
         quota = excluded.quota, token_used = excluded.token_used,
         updated_at = excluded.updated_at`
    ).bind(nowSec, hour),
    DB.prepare('DELETE FROM quota_preagg_stage WHERE hour_bucket <= ?').bind(hour),
    DB.prepare('DELETE FROM quota_preagg_state WHERE name = ?').bind('cursor'),
    stateStatement(DB, 'watermark', hour, nowSec),
  ]);
  return { hour, watermark: hour, rows, completed: true, duration_ms: Date.now() - started };
}

// ---- read side -----------------------------------------------------------

const PRE_SUMS = `SUM(q.count) AS count, SUM(q.quota) AS quota,
   SUM(q.token_used) AS token_used,
   SUM(q.cache_read_tokens) AS cache_read_tokens,
   SUM(q.cache_creation_tokens) AS cache_creation_tokens`;
const LIVE_SUMS = `SUM(CASE WHEN l.type = 2 THEN 1 ELSE 0 END) AS count,
   SUM(CASE WHEN l.type = 6 THEN -ABS(l.quota) ELSE l.quota END) AS quota,
   SUM(CASE WHEN l.type = 2 THEN COALESCE(l.prompt_tokens, 0) + COALESCE(l.completion_tokens, 0) ELSE 0 END) AS token_used,
   SUM(CASE WHEN l.type = 2 THEN COALESCE(l.cache_read_tokens, 0) ELSE 0 END) AS cache_read_tokens,
   SUM(CASE WHEN l.type = 2 THEN COALESCE(l.cache_creation_tokens, 0) ELSE 0 END) AS cache_creation_tokens`;
const LIVE_HOUR = 'l.created_at - (l.created_at % 3600)';
const LIVE_WHERE = 'l.type IN (2, 3, 6) AND l.created_at >= ? AND l.created_at <= ?';

function liveFilter(opts, where, args) {
  let out = where;
  if (toInt(opts.user_id) > 0) { out += ' AND l.user_id = ?'; args.push(toInt(opts.user_id)); }
  if (opts.username) { out += ' AND l.user_id IN (SELECT id FROM users WHERE username = ?)'; args.push(text(opts.username)); }
  return out;
}
function preFilter(opts, where, args) {
  let out = where;
  if (toInt(opts.user_id) > 0) { out += ' AND q.user_id = ?'; args.push(toInt(opts.user_id)); }
  if (opts.username) { out += ' AND q.user_id IN (SELECT id FROM users WHERE username = ?)'; args.push(text(opts.username)); }
  return out;
}

async function readPreagg(DB, kind, opts) {
  const range = [toInt(opts.start_ts), toInt(opts.end_ts)];
  if (kind === 'model') {
    const args = [...range];
    const where = preFilter(opts, 'q.hour_bucket >= ? AND q.hour_bucket <= ?', args);
    const rows = await DB.prepare(
      `SELECT q.model_name AS model_name, q.hour_bucket AS created_at, ${PRE_SUMS}
         FROM quota_data_hourly q WHERE ${where}
        GROUP BY q.model_name, q.hour_bucket
        ORDER BY created_at ASC, quota DESC, model_name ASC LIMIT ${MAX_QUOTA_ROWS}`
    ).bind(...args).all();
    return rows.results || [];
  }
  if (kind === 'users') {
    const rows = await DB.prepare(
      `SELECT q.user_id AS user_id,
              COALESCE(NULLIF((SELECT username FROM users WHERE id = q.user_id), ''), MAX(q.username), '') AS username,
              q.hour_bucket AS created_at, ${PRE_SUMS}
         FROM quota_data_hourly q WHERE q.hour_bucket >= ? AND q.hour_bucket <= ?
        GROUP BY q.user_id, q.hour_bucket
        ORDER BY created_at ASC, quota DESC LIMIT ${MAX_QUOTA_ROWS}`
    ).bind(...range).all();
    return rows.results || [];
  }
  if (kind === 'self') {
    const rows = await DB.prepare(
      `SELECT q.user_id AS user_id,
              COALESCE(NULLIF((SELECT username FROM users WHERE id = q.user_id), ''), MAX(q.username), '') AS username,
              q.model_name AS model_name, q.hour_bucket AS created_at, ${PRE_SUMS}
         FROM quota_data_hourly q WHERE q.user_id = ? AND q.hour_bucket >= ? AND q.hour_bucket <= ?
        GROUP BY q.user_id, q.model_name, q.hour_bucket
        ORDER BY created_at ASC, quota DESC, model_name ASC LIMIT ${MAX_QUOTA_ROWS}`
    ).bind(toInt(opts.user_id), ...range).all();
    return rows.results || [];
  }
  const args = [...range];
  const where = preFilter(opts, 'q.hour_bucket >= ? AND q.hour_bucket <= ?', args);
  const rows = await DB.prepare(
    `SELECT q.user_id AS user_id,
            COALESCE(NULLIF((SELECT username FROM users WHERE id = q.user_id), ''), MAX(q.username), '') AS username,
            q.token_id AS token_id,
            COALESCE(NULLIF((SELECT name FROM tokens WHERE id = q.token_id), ''), MAX(q.token_name), '') AS token_name,
            q.use_group AS use_group, q.channel_id AS channel_id,
            COALESCE(NULLIF((SELECT name FROM channels WHERE id = q.channel_id), ''), MAX(q.channel_name), '') AS channel_name,
            q.model_name AS model_name,
            SUM(q.token_used) AS token_used, SUM(q.count) AS count, SUM(q.quota) AS quota
       FROM quota_data_flow q WHERE ${where}
      GROUP BY q.user_id, q.token_id, q.use_group, q.channel_id, q.model_name
      ORDER BY quota DESC, model_name ASC LIMIT ${MAX_FLOW_ROWS}`
  ).bind(...args).all();
  return rows.results || [];
}

async function readLive(DB, kind, opts) {
  const range = [toInt(opts.start_ts), toInt(opts.end_ts)];
  if (kind === 'model') {
    const args = [...range];
    const where = liveFilter(opts, LIVE_WHERE, args);
    const rows = await DB.prepare(
      `SELECT l.model_name AS model_name, ${LIVE_HOUR} AS created_at, ${LIVE_SUMS}
         FROM logs l WHERE ${where}
        GROUP BY l.model_name, ${LIVE_HOUR}
        ORDER BY created_at ASC, quota DESC, model_name ASC LIMIT ${MAX_QUOTA_ROWS}`
    ).bind(...args).all();
    return rows.results || [];
  }
  if (kind === 'users') {
    const rows = await DB.prepare(
      `SELECT l.user_id AS user_id, COALESCE(u.username, '') AS username,
              ${LIVE_HOUR} AS created_at, ${LIVE_SUMS}
         FROM logs l LEFT JOIN users u ON u.id = l.user_id
        WHERE ${LIVE_WHERE}
        GROUP BY l.user_id, u.username, ${LIVE_HOUR}
        ORDER BY created_at ASC, quota DESC LIMIT ${MAX_QUOTA_ROWS}`
    ).bind(...range).all();
    return rows.results || [];
  }
  if (kind === 'self') {
    const rows = await DB.prepare(
      `SELECT l.user_id AS user_id, COALESCE(u.username, '') AS username,
              l.model_name AS model_name, ${LIVE_HOUR} AS created_at, ${LIVE_SUMS}
         FROM logs l LEFT JOIN users u ON u.id = l.user_id
        WHERE l.user_id = ? AND ${LIVE_WHERE}
        GROUP BY l.user_id, u.username, l.model_name, ${LIVE_HOUR}
        ORDER BY created_at ASC, quota DESC, model_name ASC LIMIT ${MAX_QUOTA_ROWS}`
    ).bind(toInt(opts.user_id), ...range).all();
    return rows.results || [];
  }
  const args = [...range];
  const where = liveFilter(opts, LIVE_WHERE, args);
  const rows = await DB.prepare(
    `SELECT l.user_id AS user_id, COALESCE(u.username, '') AS username,
            COALESCE(l.token_id, 0) AS token_id,
            MAX(COALESCE(NULLIF(t.name, ''), l.token_name, '')) AS token_name,
            l.group_name AS use_group, l.channel_id AS channel_id,
            MAX(COALESCE(c.name, '')) AS channel_name, l.model_name AS model_name,
            ${LIVE_SUMS}
       FROM logs l
       LEFT JOIN users u ON u.id = l.user_id
       LEFT JOIN tokens t ON t.id = l.token_id
       LEFT JOIN channels c ON c.id = l.channel_id
      WHERE ${where}
      GROUP BY l.user_id, l.token_id, l.group_name, l.channel_id, l.model_name
      ORDER BY quota DESC, model_name ASC LIMIT ${MAX_FLOW_ROWS}`
  ).bind(...args).all();
  return rows.results || [];
}

async function readHybrid(DB, kind, opts, env) {
  if (!preaggEnabled(env)) {
    if (kind === 'model') return quotaData.quotaDataByModel(DB, opts);
    if (kind === 'users') return quotaData.quotaDataByUser(DB, opts);
    if (kind === 'self') return quotaData.quotaDataByUserId(DB, opts);
    return quotaData.quotaFlowData(DB, opts);
  }
  await ensurePreaggSchema(DB);
  const watermark = await preaggWatermark(DB);
  const { preagg, live } = splitRangeByWatermark({
    start_ts: toInt(opts.start_ts), end_ts: toInt(opts.end_ts), watermark_hour: watermark,
  });
  const [preRows, ...liveParts] = await Promise.all([
    preagg ? readPreagg(DB, kind, { ...opts, ...preagg }) : Promise.resolve([]),
    ...(Array.isArray(live) ? live : []).map((range) => readLive(DB, kind, { ...opts, ...range })),
  ]);
  const liveRows = liveParts.flat();
  const cap = kind === 'flow' ? MAX_FLOW_ROWS : MAX_QUOTA_ROWS;
  let merged = [...preRows, ...liveRows];
  if (kind === 'flow') {
    // Flow has no hour dimension: the sealed and open halves can share the
    // same (user, token, group, channel, model) key and must be summed,
    // otherwise the response would split one row into two.
    const groups = new Map();
    for (const row of merged) {
      const r = { ...row };
      const key = [r.user_id, r.token_id, r.use_group, r.channel_id, r.model_name].join('\u0000');
      const prev = groups.get(key);
      if (!prev) { groups.set(key, r); continue; }
      for (const field of ['count', 'quota', 'token_used']) {
        prev[field] = toInt(prev[field]) + toInt(r[field]);
      }
    }
    merged = [...groups.values()];
  }
  // Both halves are already ordered; a stable merge by the endpoint's own
  // ordering keeps the global LIMIT identical to a single (costlier) query.
  const sorter = kind === 'flow'
    ? (a, b) => (Number(b.quota) - Number(a.quota))
      || String(a.model_name).localeCompare(String(b.model_name))
    : (a, b) => (Number(a.created_at) - Number(b.created_at))
      || (Number(b.quota) - Number(a.quota))
      || String(a.model_name).localeCompare(String(b.model_name));
  return merged.sort(sorter).slice(0, cap);
}

export function quotaDataByModel(DB, opts = {}, env = {}) { return readHybrid(DB, 'model', opts, env); }
export function quotaDataByUser(DB, opts = {}, env = {}) { return readHybrid(DB, 'users', opts, env); }
export function quotaDataByUserId(DB, opts = {}, env = {}) { return readHybrid(DB, 'self', opts, env); }
export function quotaFlowData(DB, opts = {}, env = {}) { return readHybrid(DB, 'flow', opts, env); }
