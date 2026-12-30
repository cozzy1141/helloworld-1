// newapi · log search guards (iteration 17)
//
// Mirrors upstream New API's log-query rules so the Cloudflare build cannot be
// coerced into unbounded D1 scans by a crafted query string:
//   * common.GetPageQuery      -> page >= 1, page_size clamped
//   * operation_setting.LogSetting.MaxRangeDays (default 365) limits how far a
//     regular user's log search may reach; administrators are unbounded.
//     controller/log.go::limitLogTimeRange errors when an explicit range is
//     wider than the limit, and defaults a missing start to end-maxRange.
//   * model.applyExplicitLogTextFilter -> exact equality unless the value
//     contains '%', in which case it is a LIKE pattern.
//   * system_task log cleanup  -> target_timestamp = now - retention_days,
//     deletion is batched (DeleteOldLogBatch) so a Worker request stays inside
//     CPU/subrequest limits.
//
// Everything in this module is pure (no I/O, no Workers API), so the rules are
// unit-testable with plain node and shared by routes and the D1 layer.

export const DEFAULT_PAGE_SIZE = 10;
export const MAX_PAGE_SIZE = 100;
export const DEFAULT_MAX_RANGE_DAYS = 365;
export const MAX_RETENTION_DAYS = 3650;
export const MAX_CLEANUP_BATCH = 1000;
// Batches per cleanup request: 20 * 1000 = at most 20k rows per invocation,
// which keeps the D1 subrequest budget (50) and Worker CPU time comfortable.
export const MAX_CLEANUP_BATCHES = 20;

// Mirrors GetPageQuery: non-positive / non-numeric values fall back to the
// defaults and page_size is clamped to MAX_PAGE_SIZE.
export function normalizePaging({ page, page_size } = {}) {
  let p = Math.trunc(Number(page));
  if (!Number.isFinite(p) || p < 1) p = 1;
  let size = Math.trunc(Number(page_size));
  if (!Number.isFinite(size) || size < 1) size = DEFAULT_PAGE_SIZE;
  if (size > MAX_PAGE_SIZE) size = MAX_PAGE_SIZE;
  return { page: p, page_size: size };
}

// Unix seconds; anything that is not a positive integer becomes 0 ("unset"),
// matching upstream strconv.ParseInt error handling.
export function parseTimestamp(value) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// Mirrors limitLogTimeRange(). `enforce=false` keeps admin searches unbounded
// (upstream only applies the range limit to non-admin callers).
export function limitTimeRange({
  start = 0, end = 0, now, maxRangeDays = DEFAULT_MAX_RANGE_DAYS, enforce = true,
} = {}) {
  const s = parseTimestamp(start);
  const e = parseTimestamp(end);
  const nowTs = Number.isFinite(now) ? Math.trunc(now) : Math.floor(Date.now() / 1000);
  if (!enforce) return { start: s, end: e };

  const days = Math.trunc(Number(maxRangeDays));
  const rangeDays = Number.isFinite(days) && days > 0 ? days : DEFAULT_MAX_RANGE_DAYS;
  const maxRange = rangeDays * 86400;
  const endTs = e ? Math.min(e, nowTs) : nowTs;
  if (!s) return { start: Math.max(0, endTs - maxRange), end: e };
  if (endTs - s > maxRange) {
    return { error: `时间范围不能超过 ${rangeDays} 天` };
  }
  return { start: s, end: e };
}

// Upstream applyExplicitLogTextFilter. Appends the bound argument to `args`
// and returns a SQL fragment (leading " AND ").
export function textFilter(column, value, args) {
  if (value === undefined || value === null || value === '') return '';
  const v = String(value).slice(0, 200);
  args.push(v);
  return v.includes('%') ? ` AND ${column} LIKE ?` : ` AND ${column} = ?`;
}

// Resolve which timestamp the cleanup task should delete below. retention_days
// wins over target_timestamp (upstream log cleanup only exposes "older than N
// days"). A future target is rejected so a typo cannot wipe fresh logs.
export function resolveCleanupTarget({ target_timestamp, retention_days, now } = {}) {
  const nowTs = Number.isFinite(now) ? Math.trunc(now) : Math.floor(Date.now() / 1000);
  const days = Math.trunc(Number(retention_days));
  const hasDays = retention_days !== undefined && retention_days !== null && retention_days !== '';
  if (Number.isFinite(days) && days > 0) {
    if (days > MAX_RETENTION_DAYS) return { error: `保留天数不能超过 ${MAX_RETENTION_DAYS} 天` };
    return { target: nowTs - days * 86400, retention_days: days };
  }
  if (hasDays) return { error: '保留天数必须为正整数' };

  const ts = parseTimestamp(target_timestamp);
  if (!ts) return { error: '缺少 target_timestamp 或 retention_days' };
  if (ts > nowTs) return { error: 'target_timestamp 不能晚于当前时间' };
  return { target: ts };
}

export function normalizeBatchSize(value) {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n) || n < 1) return 500;
  return Math.min(n, MAX_CLEANUP_BATCH);
}
