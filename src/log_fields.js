// GAP-031 · upstream model/log.go log-field extension.
//
// Upstream QuantumNous/new-api @185e1e5 stores four extra consume-log fields:
//   UseTime  int    `json:"use_time"`   — elapsed seconds of the relay
//   IsStream bool   `json:"is_stream"`
//   Ip       string `json:"ip"`         — only when UserSetting.RecordIpLog
//   Other    string `json:"other"`      — JSON object with scoped metadata
//
// This module keeps the normalization in one pure place so every bill()/addLog
// call site (src/relay/*, src/index.js, src/tasks/*) writes the same shape.
// It deliberately imports no DB/network code, so plain node can unit-test it.
// The IP source is the existing Cloudflare-aware helper in src/ip_acl.js, and
// the opt-in flag is the existing upstream-shaped User.setting parser.

import { clientIpFromRequest } from './ip_acl.js';
import { parseUserSetting } from './users/fields.js';

// Column definitions shared by schema.sql and scripts/migrate.py. D1/SQLite has
// no native BOOLEAN, so is_stream is stored as 0/1 and projected as a JSON
// boolean by logView(), exactly like upstream's GORM bool column.
export const LOG_EXTENDED_DDL = Object.freeze({
  use_time: 'use_time INTEGER NOT NULL DEFAULT 0',
  is_stream: 'is_stream INTEGER NOT NULL DEFAULT 0',
  ip: "ip TEXT NOT NULL DEFAULT ''",
  other: "other TEXT NOT NULL DEFAULT '{}'",
});

export const LOG_EXTENDED_FIELDS = Object.freeze(Object.keys(LOG_EXTENDED_DDL));
export const MAX_LOG_IP_LENGTH = 64;
export const MAX_LOG_OTHER_LENGTH = 8192;
const MAX_USE_TIME = 2147483647;

export function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

// Upstream service/text_quota.go: int(time.Now().Unix() - relayInfo.StartTime.Unix()).
// A missing/invalid start (legacy call sites, synchronous tasks) is 0 seconds.
export function elapsedSeconds(startedAt, now = nowSeconds()) {
  const start = Number(startedAt);
  const end = Number(now);
  if (!Number.isFinite(start) || start <= 0 || !Number.isFinite(end)) return 0;
  return Math.max(0, Math.min(Math.floor(end - start), MAX_USE_TIME));
}

// Normalize a duration that has already been computed (as opposed to a start
// timestamp). Used by addLog and by the read projection.
export function normalizeUseTime(value) {
  return Math.min(Math.max(0, Math.trunc(Number(value)) || 0), MAX_USE_TIME);
}

export function normalizeLogIp(value) {
  return String(value ?? '').trim().slice(0, MAX_LOG_IP_LENGTH);
}

export function streamFlag(value) {
  if (value === true || value === 1) return 1;
  if (typeof value === 'string' && value.trim().toLowerCase() === 'true') return 1;
  return 0;
}

export function streamBoolean(value) {
  if (value === true || value === 1 || value === '1') return true;
  if (typeof value === 'string' && value.trim().toLowerCase() === 'true') return true;
  return false;
}

// Request (Worker API) or a plain headers object (relay pipeline) are both
// accepted. Only the trusted Cloudflare hop is consulted; no remote address is
// ever inferred from an unauthenticated arbitrary header.
function ipFromHeaders(headers) {
  if (!headers) return '';
  const get = typeof headers.get === 'function'
    ? (key) => headers.get(key)
    : (key) => headers[key] ?? headers[key.toLowerCase()];
  const cf = get('cf-connecting-ip');
  if (cf && String(cf).trim()) return String(cf).trim();
  const xff = get('x-forwarded-for');
  if (xff && String(xff).trim()) return String(xff).split(',')[0].trim();
  return '';
}

// Upstream model/log.go only writes Log.Ip when the user opted in via
// UserSetting.RecordIpLog. Keep that privacy contract: no opt-in => empty ip.
export function ipForLog({ request, headers, ip, user } = {}) {
  if (!parseUserSetting(user?.setting).record_ip_log) return '';
  const raw = ip !== undefined && ip !== null
    ? ip
    : (typeof request?.headers?.get === 'function' ? clientIpFromRequest(request) : ipFromHeaders(headers));
  return normalizeLogIp(raw);
}

// Upstream Log.Other is a JSON string. Keep it a JSON object here (never a
// bare string) so read-side formatters can parse it without special cases.
export function normalizeOther(other) {
  if (other === undefined || other === null) return '{}';
  let raw = other;
  if (typeof other !== 'string') {
    try { raw = JSON.stringify(other); } catch { return '{}'; }
  }
  if (!raw || raw.length > MAX_LOG_OTHER_LENGTH) return '{}';
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '{}';
  } catch {
    return '{}';
  }
  return raw;
}

/** Build the four GAP-031 fields for one bill()/addLog() call site. */
export function logExtraFields({
  request, headers, user, startedAt, isStream = false, ip, other = {}, now,
} = {}) {
  return {
    use_time: elapsedSeconds(startedAt, now === undefined ? nowSeconds() : now),
    is_stream: streamFlag(isStream),
    ip: ipForLog({ request, headers, user, ip }),
    other: normalizeOther(other),
  };
}

// Read side: log rows written before the migration simply had no columns.
// D1 returns the new DEFAULTs for them, but a test fixture (or an old export)
// may omit the keys entirely; never throw and always expose upstream's shape.
export function logView(row) {
  if (!row || typeof row !== 'object') return row;
  return {
    ...row,
    use_time: normalizeUseTime(row.use_time),
    is_stream: streamBoolean(row.is_stream),
    ip: normalizeLogIp(row.ip),
    other: normalizeOther(row.other),
  };
}
