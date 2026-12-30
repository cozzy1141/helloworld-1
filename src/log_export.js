// newapi · log export (iteration 26)
//
// Mirrors upstream New API:
//   router/api-router.go  -> GET /api/log/export (admin) and
//                            GET /api/log/self/export (user)
//   controller/log.go     -> one JSON log per line (NDJSON), newest first,
//                            ending with an API envelope {"data":{"count":n}};
//                            one export per user at a time; every export stays
//                            inside LogSetting.MaxRangeDays
//   setting/operation_setting/log_setting.go -> user_export_enabled (default
//                            true), max_range_days (default 365)
//
// Cloudflare-specific constraints that shape this module:
//   * D1 has no server-side cursor streaming, so the router streams a keyset
//     paginated scan (id < lastId) through a ReadableStream. Memory stays at one
//     page and the client starts receiving lines immediately.
//   * A Worker invocation has a bounded subrequest/CPU budget, so the scan is
//     capped (MAX_EXPORT_ROWS). Truncation is reported in the trailer instead of
//     silently dropping rows.
//   * The "one export at a time" lock lives in D1 (see db.acquireLogExportLock)
//     because Workers isolates are ephemeral and KV has no compare-and-swap.
//
// Everything here is pure so node can unit-test it without D1 or the Worker.

import { DEFAULT_MAX_RANGE_DAYS, limitTimeRange } from './log_query.js';
import {
  normalizeLogIp, normalizeOther, normalizeUseTime, streamBoolean,
} from './log_fields.js';

export const NDJSON_CONTENT_TYPE = 'application/x-ndjson; charset=utf-8';
export const EXPORT_PAGE_SIZE = 1000;
// 20 pages * 1000 rows: bounded D1 queries and bounded stream buffering.
export const MAX_EXPORT_ROWS = 20000;
export const MAX_EXPORT_PAGES = Math.ceil(MAX_EXPORT_ROWS / EXPORT_PAGE_SIZE);
// Long enough for a slow client, short enough that a crashed isolate does not
// lock a user out for the rest of the day. Mirrors upstream's Redis lock TTL.
export const EXPORT_LOCK_TTL = 120;
export const MAX_FILTER_LEN = 200;
export const MAX_REQUEST_ID_LEN = 64;

// Upstream LogSetting.MaxRangeDays is admin-configurable (1..3650). Invalid or
// missing values fall back to the log-search default (365).
export function parseMaxRangeDays(value, fallback = DEFAULT_MAX_RANGE_DAYS) {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n) || n < 1 || n > 3650) {
    const f = Math.trunc(Number(fallback));
    return Number.isFinite(f) && f >= 1 && f <= 3650 ? f : DEFAULT_MAX_RANGE_DAYS;
  }
  return n;
}

// Export windows are always bounded, even for administrators: upstream applies
// limitLogTimeRange() to both export handlers (unlike free-form admin search).
export function resolveExportRange({ start = 0, end = 0, now, maxRangeDays } = {}) {
  return limitTimeRange({ start, end, now, maxRangeDays, enforce: true });
}

// Upstream: administrators can always export; regular users need the setting.
export function exportAllowed({ role, userExportEnabled } = {}) {
  return Number(role) >= 10 || !!userExportEnabled;
}

function str(value, max = MAX_FILTER_LEN) {
  return String(value ?? '').trim().slice(0, max);
}

function positiveInt(value) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// Normalize the query-string filters shared by the admin and self exports.
// Unknown keys are dropped, strings are trimmed/bounded, and empty values mean
// "no filter" so a legacy dashboard that always sends `?model_name=` keeps
// working. `request_id` is an exact-match correlation lookup (upstream
// model/log.go GetLogs filter), capped at the column width.
export function normalizeLogFilters(input = {}) {
  const out = {};
  const type = positiveInt(input.type);
  if (type) out.type = type;
  const userId = positiveInt(input.user_id);
  if (userId) out.user_id = userId;
  const channel = positiveInt(input.channel);
  if (channel) out.channel = channel;
  const username = str(input.username, 64);
  if (username) out.username = username;
  for (const key of ['model_name', 'token_name', 'group']) {
    const v = str(input[key], MAX_FILTER_LEN);
    if (v) out[key] = v;
  }
  const requestId = str(input.request_id, MAX_REQUEST_ID_LEN);
  if (requestId) out.request_id = requestId;
  return out;
}

// One NDJSON line per log row. Field set follows the upstream Log JSON that
// `common.Marshal(log)` emits, limited to what this schema stores, plus the
// `channel` alias the rest of the API already exposes. Keeping the shape stable
// matters: an operator greps/slices these files.
export function exportLine(row = {}) {
  const channelId = Math.trunc(Number(row.channel_id));
  const channel = Number.isFinite(channelId) && channelId > 0 ? channelId : 0;
  const tokenId = row.token_id === null || row.token_id === undefined || row.token_id === ''
    ? null
    : Math.trunc(Number(row.token_id)) || null;
  const payload = {
    id: Math.trunc(Number(row.id)) || 0,
    user_id: Math.trunc(Number(row.user_id)) || 0,
    username: str(row.username, 64),
    token_id: tokenId,
    token_name: str(row.token_name, MAX_FILTER_LEN),
    model_name: str(row.model_name, MAX_FILTER_LEN),
    type: Math.trunc(Number(row.type)) || 0,
    content: String(row.content ?? ''),
    quota: Math.trunc(Number(row.quota)) || 0,
    prompt_tokens: Math.trunc(Number(row.prompt_tokens)) || 0,
    completion_tokens: Math.trunc(Number(row.completion_tokens)) || 0,
    created_at: Math.trunc(Number(row.created_at)) || 0,
    group_name: str(row.group_name, 64),
    channel_id: channel,
    channel,
    request_id: str(row.request_id, MAX_REQUEST_ID_LEN),
    upstream_request_id: str(row.upstream_request_id, MAX_REQUEST_ID_LEN * 2),
    // GAP-031: upstream Log JSON fields. Old rows are exported with the same
    // zero/empty defaults the D1 migration gives them.
    use_time: normalizeUseTime(row.use_time),
    is_stream: streamBoolean(row.is_stream),
    ip: normalizeLogIp(row.ip),
    other: normalizeOther(row.other),
  };
  return JSON.stringify(payload) + '\n';
}

// Final NDJSON line: upstream writes the API envelope after the rows so a
// partially-consumed download is distinguishable from a finished one, and the
// row count is authoritative (the client may have stopped early).
export function exportTrailer({ count = 0, truncated = false, error = '' } = {}) {
  const n = Math.max(0, Math.trunc(Number(count)) || 0);
  return JSON.stringify({
    success: !error,
    message: error ? String(error).slice(0, MAX_FILTER_LEN) : '',
    data: { count: n, truncated: !!truncated },
  }) + '\n';
}

// A page is full => there may be another one. The router additionally stops at
// MAX_EXPORT_PAGES; this helper keeps that boundary explicit and testable.
export function nextPageCursor(rows, lastId) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return 0;
  const tail = Math.trunc(Number(list[list.length - 1].id));
  if (!Number.isFinite(tail) || tail <= 0) return 0;
  return tail;
}
