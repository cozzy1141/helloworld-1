// GAP-056 · write-time quota pre-aggregation (upstream `quota_data`).
//
// Upstream reference: QuantumNous/new-api @185e1e5
//   model/usedata.go       QuotaData rows, hour buckets, in-process cache flush
//   model/usedata_flow.go  token/group/channel flow views over quota_data
//   controller/usedata.go  /api/data/* readers
//
// A Worker has no long-lived goroutine, so the in-process cache/flush pair is
// replaced by one atomic D1 upsert in the *same batch* as the source write.
// That removes the upstream flush lag and, unlike a periodic batch job, cannot
// lose the last minutes of spend when an isolate is evicted. Every aggregate
// row is keyed by (day, hour, user, channel, model, token, group) and carries
// signed deltas: type 2 consume rows add count/tokens/quota, type 6 refunds
// subtract quota only, and type 3 manual adjustments add signed quota only.
//
// Range queries read only this table. `quotaConsistency` is the observable
// guard rail: it recomputes the same totals from the detail logs and reports
// any drift; `reconcileQuotaData` rebuilds affected days atomically from logs.

export const DAY_SECONDS = 86400;
export const HOUR_SECONDS = 3600;
export const LOG_TYPE_MANAGE = 3;
export const LOG_TYPE_CONSUME = 2;
export const LOG_TYPE_REFUND = 6;

export const QUOTA_DATA_SCHEMA = Object.freeze([
  `CREATE TABLE IF NOT EXISTS quota_data (
     day                  INTEGER NOT NULL,
     created_at           INTEGER NOT NULL,
     user_id              INTEGER NOT NULL DEFAULT 0,
     username             TEXT NOT NULL DEFAULT '',
     channel_id           INTEGER NOT NULL DEFAULT 0,
     channel_name         TEXT NOT NULL DEFAULT '',
     model_name           TEXT NOT NULL DEFAULT '',
     token_id             INTEGER NOT NULL DEFAULT 0,
     token_name           TEXT NOT NULL DEFAULT '',
     group_name           TEXT NOT NULL DEFAULT '',
     node_name            TEXT NOT NULL DEFAULT '',
     count                INTEGER NOT NULL DEFAULT 0,
     quota                INTEGER NOT NULL DEFAULT 0,
     token_used           INTEGER NOT NULL DEFAULT 0,
     cache_read_tokens    INTEGER NOT NULL DEFAULT 0,
     cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (day, created_at, user_id, channel_id, model_name, token_id, group_name)
   )`,
  'CREATE INDEX IF NOT EXISTS idx_quota_data_day ON quota_data(day)',
  'CREATE INDEX IF NOT EXISTS idx_quota_data_hour ON quota_data(created_at)',
  'CREATE INDEX IF NOT EXISTS idx_quota_data_user ON quota_data(user_id)',
  'CREATE INDEX IF NOT EXISTS idx_quota_data_model ON quota_data(model_name)',
]);

const schemaByDb = new WeakSet();

export async function ensureQuotaDataSchema(DB) {
  if (!DB || typeof DB.prepare !== 'function') return;
  if (schemaByDb.has(DB)) return;
  try {
    for (const sql of QUOTA_DATA_SCHEMA) await DB.prepare(sql).run();
    schemaByDb.add(DB);
  } catch (e) {
    // Do not memoize a failed install: a later request may have a repaired DB.
    throw e;
  }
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
export function dayBucket(ts) {
  const n = toInt(ts);
  return n - (((n % DAY_SECONDS) + DAY_SECONDS) % DAY_SECONDS);
}
export function hourBucket(ts) {
  const n = toInt(ts);
  return n - (((n % HOUR_SECONDS) + HOUR_SECONDS) % HOUR_SECONDS);
}

// Pure projection from a detail log row to its aggregate delta. Exposed for
// unit tests and for the reconcile SQL's JS oracle.
export function quotaEntryFromLog(log = {}, createdAt) {
  const ts = toInt(createdAt ?? log.created_at);
  const type = toInt(log.type);
  const cost = toInt(log.quota);
  const isConsume = type === LOG_TYPE_CONSUME;
  const isRefund = type === LOG_TYPE_REFUND;
  const isManage = type === LOG_TYPE_MANAGE;
  return {
    day: dayBucket(ts),
    created_at: hourBucket(ts),
    user_id: toInt(log.user_id),
    username: text(log.username),
    channel_id: toCount(log.channel_id),
    channel_name: text(log.channel_name),
    model_name: text(log.model_name),
    token_id: toCount(log.token_id),
    token_name: text(log.token_name),
    group_name: text(log.group_name || 'default'),
    node_name: text(log.node_name),
    count: isConsume ? 1 : 0,
    quota: isRefund ? -Math.abs(cost) : (isManage ? cost : (isConsume ? cost : 0)),
    token_used: isConsume ? toCount(log.prompt_tokens) + toCount(log.completion_tokens) : 0,
    cache_read_tokens: isConsume ? toCount(log.cache_read_tokens) : 0,
    cache_creation_tokens: isConsume ? toCount(log.cache_creation_tokens) : 0,
  };
}

export function quotaAppliesToLog(log = {}) {
  return [LOG_TYPE_CONSUME, LOG_TYPE_REFUND, LOG_TYPE_MANAGE].includes(toInt(log.type));
}

const UPSERT_SQL = `INSERT INTO quota_data
  (day, created_at, user_id, username, channel_id, channel_name, model_name,
   token_id, token_name, group_name, node_name,
   count, quota, token_used, cache_read_tokens, cache_creation_tokens)
 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
 ON CONFLICT(day, created_at, user_id, channel_id, model_name, token_id, group_name) DO UPDATE SET
   username = excluded.username,
   channel_name = excluded.channel_name,
   token_name = excluded.token_name,
   node_name = excluded.node_name,
   count = count + excluded.count,
   quota = quota + excluded.quota,
   token_used = token_used + excluded.token_used,
   cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
   cache_creation_tokens = cache_creation_tokens + excluded.cache_creation_tokens`;

export function quotaUpsertArgs(entry = {}) {
  return [
    toInt(entry.day), toInt(entry.created_at), toInt(entry.user_id), text(entry.username),
    toCount(entry.channel_id), text(entry.channel_name), text(entry.model_name),
    toCount(entry.token_id), text(entry.token_name), text(entry.group_name || 'default'),
    text(entry.node_name), toInt(entry.count), toInt(entry.quota), toCount(entry.token_used),
    toCount(entry.cache_read_tokens), toCount(entry.cache_creation_tokens),
  ];
}

// Return a *statement* so callers can put it in the same DB.batch as the log /
// wallet write (atomic across detail and aggregate).
export function quotaUpsertStatement(DB, entry) {
  return DB.prepare(UPSERT_SQL).bind(...quotaUpsertArgs(entry));
}

export async function upsertQuotaData(DB, entry) {
  await ensureQuotaDataSchema(DB);
  return quotaUpsertStatement(DB, entry).run();
}

// ---- read side: the /api/data/* endpoints query this table only ----------

function rangeWhere({ start_ts, end_ts }, prefix = 'q') {
  return {
    where: `${prefix}.created_at >= ? AND ${prefix}.created_at <= ?`,
    args: [toInt(start_ts), toInt(end_ts)],
  };
}

function usernameFilter(username, where, args) {
  if (!username) return where;
  args.push(text(username));
  return `${where} AND q.user_id IN (SELECT id FROM users WHERE username = ?)`;
}

const QUOTA_SUMS = `SUM(q.count) AS count, SUM(q.quota) AS quota,
   SUM(q.token_used) AS token_used,
   SUM(q.cache_read_tokens) AS cache_read_tokens,
   SUM(q.cache_creation_tokens) AS cache_creation_tokens`;

export async function quotaDataByModel(DB, opts = {}) {
  await ensureQuotaDataSchema(DB);
  const base = rangeWhere(opts);
  const args = [...base.args];
  const where = usernameFilter(opts.username, base.where, args);
  const rows = await DB.prepare(
    `SELECT q.model_name AS model_name, q.created_at AS created_at, ${QUOTA_SUMS}
       FROM quota_data q WHERE ${where}
      GROUP BY q.model_name, q.created_at
      ORDER BY created_at ASC, quota DESC, model_name ASC LIMIT 5000`
  ).bind(...args).all();
  return rows.results || [];
}

export async function quotaDataByUser(DB, opts = {}) {
  await ensureQuotaDataSchema(DB);
  const base = rangeWhere(opts);
  const rows = await DB.prepare(
    `SELECT q.user_id AS user_id,
            COALESCE(NULLIF((SELECT username FROM users WHERE id = q.user_id), ''), MAX(q.username), '') AS username,
            q.created_at AS created_at, ${QUOTA_SUMS}
       FROM quota_data q WHERE ${base.where}
      GROUP BY q.user_id, q.created_at
      ORDER BY created_at ASC, quota DESC LIMIT 5000`
  ).bind(...base.args).all();
  return rows.results || [];
}

export async function quotaDataByUserId(DB, opts = {}) {
  await ensureQuotaDataSchema(DB);
  const base = rangeWhere(opts);
  const rows = await DB.prepare(
    `SELECT q.user_id AS user_id,
            COALESCE(NULLIF((SELECT username FROM users WHERE id = q.user_id), ''), MAX(q.username), '') AS username,
            q.model_name AS model_name, q.created_at AS created_at, ${QUOTA_SUMS}
       FROM quota_data q WHERE q.user_id = ? AND ${base.where}
      GROUP BY q.user_id, q.model_name, q.created_at
      ORDER BY created_at ASC, quota DESC, model_name ASC LIMIT 5000`
  ).bind(...[toInt(opts.user_id), ...base.args]).all();
  return rows.results || [];
}

export async function quotaFlowData(DB, opts = {}) {
  await ensureQuotaDataSchema(DB);
  const base = rangeWhere(opts);
  const args = [...base.args];
  let where = base.where;
  if (toInt(opts.user_id) > 0) { where += ' AND q.user_id = ?'; args.push(toInt(opts.user_id)); }
  where = usernameFilter(opts.username, where, args);
  const rows = await DB.prepare(
    `SELECT q.user_id AS user_id,
            COALESCE(NULLIF((SELECT username FROM users WHERE id = q.user_id), ''), MAX(q.username), '') AS username,
            q.token_id AS token_id,
            COALESCE(NULLIF((SELECT name FROM tokens WHERE id = q.token_id), ''), MAX(q.token_name), '') AS token_name,
            q.group_name AS use_group, q.channel_id AS channel_id,
            COALESCE(NULLIF((SELECT name FROM channels WHERE id = q.channel_id), ''), MAX(q.channel_name), '') AS channel_name,
            q.model_name AS model_name,
            SUM(q.token_used) AS token_used, SUM(q.count) AS count, SUM(q.quota) AS quota
       FROM quota_data q WHERE ${where}
      GROUP BY q.user_id, q.token_id, q.group_name, q.channel_id, q.model_name
      ORDER BY quota DESC, model_name ASC LIMIT 1000`
  ).bind(...args).all();
  return rows.results || [];
}

// ---- consistency guard rail --------------------------------------------

// Expected totals are derived from the detail logs with exactly the same sign
// rules as quotaEntryFromLog. Returns signed quota plus request/token totals.
export async function logConsistencyTotals(DB, { start_ts, end_ts } = {}) {
  const row = await DB.prepare(
    `SELECT
       SUM(CASE WHEN type = 2 THEN 1 ELSE 0 END) AS count,
       SUM(CASE WHEN type = 6 THEN -ABS(quota) ELSE quota END) AS quota,
       SUM(CASE WHEN type = 2 THEN prompt_tokens + completion_tokens ELSE 0 END) AS token_used,
       SUM(CASE WHEN type = 2 THEN cache_read_tokens ELSE 0 END) AS cache_read_tokens,
       SUM(CASE WHEN type = 2 THEN cache_creation_tokens ELSE 0 END) AS cache_creation_tokens
      FROM logs
     WHERE type IN (2, 3, 6) AND created_at >= ? AND created_at <= ?`
  ).bind(toInt(start_ts), toInt(end_ts)).first();
  return {
    count: toInt(row?.count),
    quota: toInt(row?.quota),
    token_used: toInt(row?.token_used),
    cache_read_tokens: toInt(row?.cache_read_tokens),
    cache_creation_tokens: toInt(row?.cache_creation_tokens),
  };
}

export async function aggregateConsistencyTotals(DB, { start_ts, end_ts } = {}) {
  await ensureQuotaDataSchema(DB);
  const row = await DB.prepare(
    `SELECT COALESCE(SUM(count), 0) AS count, COALESCE(SUM(quota), 0) AS quota,
            COALESCE(SUM(token_used), 0) AS token_used,
            COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
            COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens
       FROM quota_data WHERE created_at >= ? AND created_at <= ?`
  ).bind(toInt(start_ts), toInt(end_ts)).first();
  return {
    count: toInt(row?.count),
    quota: toInt(row?.quota),
    token_used: toInt(row?.token_used),
    cache_read_tokens: toInt(row?.cache_read_tokens),
    cache_creation_tokens: toInt(row?.cache_creation_tokens),
  };
}

export async function quotaConsistency(DB, range) {
  const [logs, aggregates] = await Promise.all([
    logConsistencyTotals(DB, range), aggregateConsistencyTotals(DB, range),
  ]);
  const fields = ['count', 'quota', 'token_used', 'cache_read_tokens', 'cache_creation_tokens'];
  const diff = {};
  for (const key of fields) diff[key] = aggregates[key] - logs[key];
  return {
    ok: fields.every((key) => diff[key] === 0),
    start_ts: toInt(range?.start_ts),
    end_ts: toInt(range?.end_ts),
    logs,
    quota_data: aggregates,
    diff,
  };
}

// Rebuild whole UTC days touched by [start, end] from the detail logs. DELETE
// + INSERT are one D1 batch, so readers never observe a half-rebuilt day.
export function reconcileStatements(DB, { start_ts, end_ts } = {}) {
  const fromDay = dayBucket(start_ts);
  const toDay = dayBucket(end_ts);
  const from = Math.min(fromDay, toDay);
  const to = Math.max(fromDay, toDay) + DAY_SECONDS;
  return [
    DB.prepare('DELETE FROM quota_data WHERE day >= ? AND day < ?').bind(from, to),
    DB.prepare(
      `INSERT INTO quota_data
        (day, created_at, user_id, username, channel_id, channel_name, model_name,
         token_id, token_name, group_name, node_name,
         count, quota, token_used, cache_read_tokens, cache_creation_tokens)
       SELECT created_at - (created_at % 86400), created_at - (created_at % 3600),
              user_id,
              COALESCE((SELECT username FROM users WHERE id = logs.user_id), ''),
              channel_id, '', model_name, COALESCE(token_id, 0), COALESCE(token_name, ''),
              COALESCE(group_name, 'default'), '',
              SUM(CASE WHEN type = 2 THEN 1 ELSE 0 END),
              SUM(CASE WHEN type = 6 THEN -ABS(quota) ELSE quota END),
              SUM(CASE WHEN type = 2 THEN prompt_tokens + completion_tokens ELSE 0 END),
              SUM(CASE WHEN type = 2 THEN cache_read_tokens ELSE 0 END),
              SUM(CASE WHEN type = 2 THEN cache_creation_tokens ELSE 0 END)
         FROM logs
        WHERE type IN (2, 3, 6) AND created_at >= ? AND created_at < ?
        GROUP BY (created_at - (created_at % 86400)), (created_at - (created_at % 3600)),
                 user_id, channel_id, model_name, token_id, group_name`
    ).bind(from, to),
  ];
}

export async function reconcileQuotaData(DB, range) {
  await ensureQuotaDataSchema(DB);
  await DB.batch(reconcileStatements(DB, range));
  return quotaConsistency(DB, range);
}
