// newapi · dashboard usage aggregation (iteration 25)
//
// Mirrors upstream New API's dashboard data plane:
//   router/api-router.go      -> /api/data/, /api/data/users, /api/data/self,
//                                /api/data/flow, /api/data/flow/self
//   controller/usedata.go     -> time-range parsing + JSON envelope
//   model/usedata.go          -> QuotaData rows (hour buckets, per model/user)
//   model/usedata_flow.go     -> FlowQuotaData rows (per token/group/model/channel)
//   web/src/features/dashboard -> expects `created_at` at hour granularity and
//                                sums it into hour/day/week client-side.
//
// Upstream materialises a separate `quota_data` table from an in-process cache
// that is flushed every DataExportInterval minutes. A Worker has no background
// goroutine, so the CF edition aggregates the `logs` table directly. That is
// strictly fresher (no flush lag) and needs no extra D1 write amplification on
// the hot relay path; the cost is that queries scan the requested time window,
// hence the bounded range/row limits below.
//
// Every helper here is pure (no I/O, no Workers API) so the range rules and row
// shaping can be unit-tested with plain node (tests/test_usage_data.mjs).

export const HOUR_SECONDS = 3600;
export const DAY_SECONDS = 86400;

// Upstream's dashboard defaults to a 1-day rolling window and its presets top
// out at 29 days (web/src/features/dashboard/constants.ts). Aggregating the
// logs table is far more expensive than reading a pre-aggregated quota_data
// table, so the Worker caps the window at 31 days by default; operators can
// raise it up to 365 days with DATA_MAX_RANGE_DAYS.
export const DEFAULT_DATA_RANGE_DAYS = 1;
export const MAX_DATA_RANGE_DAYS = 31;
export const HARD_MAX_DATA_RANGE_DAYS = 365;

// Result caps keep a busy instance from returning megabytes of JSON (and from
// burning Worker memory/CPU serialising it). Upstream has no limit because it
// reads a small pre-aggregated table; these are CF-specific guard rails.
export const MAX_QUOTA_ROWS = 5000;
export const MAX_FLOW_ROWS = 1000;

// Unix seconds; non-positive / non-numeric values mean "unset" (upstream uses
// strconv.ParseInt and ignores the error, leaving the zero value).
export function toTimestamp(value) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// Clamp the configured maximum window into a sane interval. Anything invalid
// falls back to the default cap instead of accidentally disabling the guard.
export function normalizeMaxRangeDays(value) {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n) || n < 1) return MAX_DATA_RANGE_DAYS;
  return Math.min(n, HARD_MAX_DATA_RANGE_DAYS);
}

// Resolve an inbound start/end pair into a closed [start, end] window.
//   * missing start -> end - defaultRangeDays
//   * missing end   -> now (a future end is clamped to now)
//   * explicitly inverted range -> error (mirrors parseFlowQuotaTimeRange)
//   * wider than maxRangeDays -> error (protects D1 from full-table scans)
// The error strings are user-facing and match the log endpoints' wording.
export function resolveDataRange({
  start_timestamp, end_timestamp, now,
  max_range_days, default_range_days = DEFAULT_DATA_RANGE_DAYS,
} = {}) {
  const nowTs = Number.isFinite(now) ? Math.trunc(now) : Math.floor(Date.now() / 1000);
  const startIn = toTimestamp(start_timestamp);
  const endIn = toTimestamp(end_timestamp);
  const maxDays = normalizeMaxRangeDays(max_range_days);
  const defaultDays = (() => {
    const n = Math.trunc(Number(default_range_days));
    return Number.isFinite(n) && n > 0 ? Math.min(n, maxDays) : DEFAULT_DATA_RANGE_DAYS;
  })();

  if (startIn && endIn && endIn < startIn) return { error: '无效的时间范围' };
  const end = endIn ? Math.min(endIn, nowTs) : nowTs;
  const start = startIn || Math.max(0, end - defaultDays * DAY_SECONDS);
  if (start > end) return { error: '无效的时间范围' };
  if (end - start > maxDays * DAY_SECONDS) {
    return { error: `时间范围不能超过 ${maxDays} 天` };
  }
  return { start, end };
}

// Upstream LogQuotaData stores `created_at = ts - ts % 3600`, so every data
// point is an hour bucket (in UTC epoch terms). Keep the exact same alignment
// so upstream dashboards can sum buckets into hours/days/weeks unchanged.
export function bucketHour(timestamp) {
  const ts = Math.trunc(Number(timestamp));
  if (!Number.isFinite(ts)) return 0;
  return ts - (((ts % HOUR_SECONDS) + HOUR_SECONDS) % HOUR_SECONDS);
}

// GAP-056: split a requested [start, end] window into fully-sealed hourly
// buckets (servable from quota_data_hourly) and whatever is left over. A
// bucket may only be served from the pre-aggregation when the request covers
// all of [bucket, bucket + HOUR_SECONDS - 1]; otherwise a partial hour would
// over-count. The watermark is the hour bucket of the last materialised hour.
// `live` is an array because a window can start mid-hour *and* end mid-hour.
// watermark_hour = 0 (no tick yet) keeps the entire window live, i.e. exactly
// the old direct-aggregation behaviour.
export function splitRangeByWatermark({ start_ts, end_ts, watermark_hour } = {}) {
  const start = toTimestamp(start_ts);
  const end = toTimestamp(end_ts);
  const watermark = bucketHour(watermark_hour);
  if (!watermark || end < start) return { preagg: null, live: [{ start_ts: start, end_ts: end }] };
  const startBucket = bucketHour(start);
  const endBucket = bucketHour(end);
  const firstFull = start === startBucket ? startBucket : startBucket + HOUR_SECONDS;
  const lastFull = end >= endBucket + HOUR_SECONDS - 1 ? endBucket : endBucket - HOUR_SECONDS;
  const preEnd = Math.min(lastFull, watermark);
  if (preEnd < firstFull) return { preagg: null, live: [{ start_ts: start, end_ts: end }] };
  const live = [];
  if (start < firstFull) live.push({ start_ts: start, end_ts: firstFull - 1 });
  if (preEnd + HOUR_SECONDS <= end) live.push({ start_ts: preEnd + HOUR_SECONDS, end_ts: end });
  return { preagg: { start_ts: firstFull, end_ts: preEnd }, live };
}

function toInt(value) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) ? n : 0;
}

function toCount(value) {
  return Math.max(0, toInt(value));
}

// Shape one aggregated D1 row into upstream QuotaDataItem. The Cloudflare build
// stores cache-read / cache-write tokens on the log row (upstream keeps them in
// `other.cache_tokens`), so the dashboard exposes them under the same JSON
// names upstream's quota_data table uses.
export function normalizeQuotaRow(row = {}) {
  const out = {
    model_name: String(row.model_name ?? ''),
    created_at: toInt(row.created_at),
    count: toCount(row.count),
    quota: toInt(row.quota),
    token_used: toCount(row.token_used),
    cache_read_tokens: toCount(row.cache_read_tokens),
    cache_creation_tokens: toCount(row.cache_creation_tokens),
  };
  if (row.user_id !== undefined && row.user_id !== null) out.user_id = toInt(row.user_id);
  if (row.username !== undefined && row.username !== null) out.username = String(row.username);
  return out;
}

// Shape one aggregated D1 row into upstream FlowQuotaData. Upstream resolves
// token/channel display names with follow-up queries; the CF build resolves
// them in the aggregation query itself (LEFT JOIN), so deleted tokens/channels
// surface as "" exactly like upstream leaves them blank.
export function normalizeFlowRow(row = {}) {
  return {
    user_id: toInt(row.user_id),
    username: String(row.username ?? ''),
    token_id: toInt(row.token_id),
    token_name: String(row.token_name ?? ''),
    use_group: String(row.use_group ?? ''),
    channel_id: toInt(row.channel_id),
    channel_name: String(row.channel_name ?? ''),
    model_name: String(row.model_name ?? ''),
    token_used: toCount(row.token_used),
    count: toCount(row.count),
    quota: toInt(row.quota),
  };
}

export function normalizeQuotaRows(rows) {
  return (Array.isArray(rows) ? rows : []).map(normalizeQuotaRow);
}

export function normalizeFlowRows(rows) {
  return (Array.isArray(rows) ? rows : []).map(normalizeFlowRow);
}

// Deterministic ordering: oldest bucket first, then biggest model in the
// bucket. D1 does not guarantee tie order, so sort explicitly for stable API
// output and reproducible backtests.
export function sortQuotaRows(rows) {
  return [...rows].sort((a, b) => {
    if (a.created_at !== b.created_at) return a.created_at - b.created_at;
    if (a.quota !== b.quota) return b.quota - a.quota;
    const am = a.model_name || '';
    const bm = b.model_name || '';
    if (am !== bm) return am < bm ? -1 : 1;
    return (a.username || '') < (b.username || '') ? -1 : (a.username || '') > (b.username || '') ? 1 : 0;
  });
}

// Flow charts rank consumers, so upstream orders by quota DESC. Ties fall back
// to model/channel/token so repeated calls return byte-identical payloads.
export function sortFlowRows(rows) {
  return [...rows].sort((a, b) => {
    if (a.quota !== b.quota) return b.quota - a.quota;
    if ((a.model_name || '') !== (b.model_name || '')) {
      return (a.model_name || '') < (b.model_name || '') ? -1 : 1;
    }
    if ((a.username || '') !== (b.username || '')) {
      return (a.username || '') < (b.username || '') ? -1 : 1;
    }
    if (a.channel_id !== b.channel_id) return a.channel_id - b.channel_id;
    return a.token_id - b.token_id;
  });
}

// Fold the hour-bucket rows into one bucket per day for a requested UTC offset
// (seconds east of UTC, e.g. +8h = 28800). Upstream lets the browser group the
// hourly series; the CF dashboard renders server-side so it needs the same
// grouping on the server. Kept pure so the UI contract is unit-testable.
export function groupQuotaRowsByDay(rows, tzOffsetSeconds = 0) {
  const offset = Math.trunc(Number(tzOffsetSeconds)) || 0;
  const buckets = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const ts = toInt(row.created_at);
    if (!ts) continue;
    const local = ts + offset;
    const dayTs = local - (((local % DAY_SECONDS) + DAY_SECONDS) % DAY_SECONDS) - offset;
    const model = String(row.model_name ?? '');
    const key = `${dayTs}\u0000${model}`;
    const cur = buckets.get(key);
    if (cur) {
      cur.count += toCount(row.count);
      cur.quota += toInt(row.quota);
      cur.token_used += toCount(row.token_used);
      cur.cache_read_tokens += toCount(row.cache_read_tokens);
      cur.cache_creation_tokens += toCount(row.cache_creation_tokens);
    } else {
      buckets.set(key, {
        model_name: model,
        created_at: dayTs,
        count: toCount(row.count),
        quota: toInt(row.quota),
        token_used: toCount(row.token_used),
        cache_read_tokens: toCount(row.cache_read_tokens),
        cache_creation_tokens: toCount(row.cache_creation_tokens),
      });
    }
  }
  return sortQuotaRows([...buckets.values()]);
}

// Totals for the dashboard summary cards (upstream computes these client-side
// from the same rows; exposing the pure reducer keeps the oracle simple).
export function summarizeQuotaRows(rows) {
  const totals = {
    count: 0, quota: 0, token_used: 0, cache_read_tokens: 0, cache_creation_tokens: 0, models: 0,
  };
  const models = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    totals.count += toCount(row.count);
    totals.quota += toInt(row.quota);
    totals.token_used += toCount(row.token_used);
    totals.cache_read_tokens += toCount(row.cache_read_tokens);
    totals.cache_creation_tokens += toCount(row.cache_creation_tokens);
    if (row.model_name) models.add(String(row.model_name));
  }
  totals.models = models.size;
  return totals;
}
