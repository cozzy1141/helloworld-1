// newapi · authentication failure rate limiting (iteration 19)
//
// Upstream new-api protects login/register/reset with middleware.CriticalRateLimit
// (common/constants.go: 20 requests per 20 minutes per client IP, backed by a
// Redis fixed-window counter). The Cloudflare edition has no Redis, and until
// now a password could be guessed against POST /api/user/login without any
// throttle.
//
// Cloudflare adaptation:
//   - counters live in D1 (single primary => the increment is atomic);
//   - only *failures* are counted, keyed by (scope, client IP, identifier).
//     Counting every request would let one noisy user behind a shared NAT lock
//     out everyone else; a successful authentication clears the counter;
//   - fixed window semantics match upstream: the window opens on the first
//     failure and expires `duration` seconds later.
//
// This module is pure logic (no I/O, no Worker globals) so it can be unit
// tested with `node tests/test_rate_limit.mjs`.

export const AUTH_FAILURE_LIMIT = 20; // upstream CriticalRateLimitNum
export const AUTH_FAILURE_WINDOW = 20 * 60; // upstream CriticalRateLimitDuration

const MAX_IDENTIFIER = 64;
const MAX_KEY = 200;

function nonNegativeInt(value, fallback) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Resolve env overrides into a validated limiter configuration.
 *  Defaults mirror upstream (20 failures / 20 min). Disable with
 *  AUTH_RATE_LIMIT_ENABLED=false (alias "0", "off", "no"). */
export function authRateLimitConfig(env = {}) {
  env = env || {};
  const rawEnabled = String(env.AUTH_RATE_LIMIT_ENABLED ?? 'true').trim().toLowerCase();
  const enabled = !['false', '0', 'off', 'no'].includes(rawEnabled);
  let max = nonNegativeInt(env.AUTH_RATE_LIMIT_MAX, AUTH_FAILURE_LIMIT);
  let duration = nonNegativeInt(env.AUTH_RATE_LIMIT_WINDOW, AUTH_FAILURE_WINDOW);
  if (max < 1) max = AUTH_FAILURE_LIMIT;
  if (duration < 1) duration = AUTH_FAILURE_WINDOW;
  // Workers guardrail: keep a single window bounded (max 7 days).
  max = Math.min(max, 10000);
  duration = Math.min(duration, 7 * 86400);
  return { enabled, max, duration };
}

/** Normalize the identifier part of a limiter key. Login is case-sensitive in
 *  the database, but "Admin" and "admin" share a limiter budget so an attacker
 *  cannot dodge the counter by changing case. Control characters are stripped
 *  and the length is bounded to keep D1 keys small. */
export function normalizeAuthIdentifier(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .toLowerCase()
    .slice(0, MAX_IDENTIFIER);
}

/** Build the D1 primary key for one (scope, IP, identifier) limiter. Scopes are
 *  sanitized so callers can only create the keys they intend to. */
export function authFailureKey(scope, clientIp, identifier) {
  const s = String(scope || 'auth').replace(/[^a-z0-9_-]/gi, '').slice(0, 24) || 'auth';
  const ip = String(clientIp || '').trim().toLowerCase().slice(0, 64) || 'unknown';
  const id = normalizeAuthIdentifier(identifier) || 'unknown';
  return `${s}|${ip}|${id}`.slice(0, MAX_KEY);
}

/** Decide whether a stored counter row still blocks this request.
 *  Returns {allowed, count, retry_after} where retry_after is seconds until the
 *  current window expires (>= 1 when blocked, matching HTTP Retry-After). */
export function evaluateAuthFailure(row, now, max, duration) {
  let limit = nonNegativeInt(max, AUTH_FAILURE_LIMIT);
  let window = nonNegativeInt(duration, AUTH_FAILURE_WINDOW);
  if (limit < 1) limit = AUTH_FAILURE_LIMIT;
  if (window < 1) window = AUTH_FAILURE_WINDOW;
  const ts = nonNegativeInt(now, 0);
  if (!row) return { allowed: true, count: 0, retry_after: 0 };
  const start = nonNegativeInt(row.window_start, 0);
  const count = nonNegativeInt(row.count, 0);
  const age = ts - start;
  // No window, stale window, or server clock moved backwards => allow.
  if (start <= 0 || age < 0 || age >= window) {
    return { allowed: true, count: 0, retry_after: 0 };
  }
  if (count < limit) return { allowed: true, count, retry_after: 0 };
  return {
    allowed: false,
    count,
    retry_after: Math.max(1, Math.ceil(window - age)),
  };
}

// ---------------------------------------------------------------------------
// GAP-028a · UserCriticalRateLimit
//
// Upstream (middleware/rate-limit.go @185e1e5) exposes two critical limiters:
//   CriticalRateLimit()          -> fixed window per client IP, 20 / 20 min
//   UserCriticalRateLimit(scope) -> fixed window per authenticated user ID,
//                                  only on security-sensitive routes
// The CF edition has no Redis. This section keeps the fixed-window semantics
// but keys on BOTH dimensions (client IP + account identifier) so neither a
// single NAT behind one account nor one account rotating IPs gets a free
// pass. It counts every attempt (successes included, matching upstream),
// unlike the NAT-friendly failure-only gate above.
//
// The default of 30/20min deliberately sits above the existing 20-failure
// gate: legacy authentication acceptance tests keep their exact behaviour,
// while a caller hammering many identities/routes still trips this second,
// independent budget and produces an audit row.

export const USER_CRITICAL_LIMIT = 30;
export const USER_CRITICAL_WINDOW = 20 * 60;
const CRITICAL_MAX_KEY = 240;

/** Validate env overrides; zero/negative values fall back to the defaults. */
export function userCriticalConfig(env = {}) {
  env = env || {};
  const rawEnabled = String(env.USER_CRITICAL_RATE_LIMIT_ENABLED ?? 'true').trim().toLowerCase();
  const enabled = !['false', '0', 'off', 'no'].includes(rawEnabled);
  let max = nonNegativeInt(env.USER_CRITICAL_RATE_LIMIT_MAX, USER_CRITICAL_LIMIT);
  let duration = nonNegativeInt(env.USER_CRITICAL_RATE_LIMIT_WINDOW, USER_CRITICAL_WINDOW);
  if (max < 1) max = USER_CRITICAL_LIMIT;
  if (duration < 1) duration = USER_CRITICAL_WINDOW;
  max = Math.min(max, 10000);
  duration = Math.min(duration, 7 * 86400);
  return { enabled, max, duration };
}

/** Stable account part of the dual-dimension key. */
export function normalizeCriticalAccount(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .toLowerCase()
    .slice(0, 80) || 'unknown';
}

export function userCriticalKey(scope, clientIp, account) {
  const s = String(scope || 'critical').replace(/[^a-z0-9_-]/gi, '').slice(0, 32) || 'critical';
  const ip = String(clientIp || '').trim().toLowerCase().slice(0, 64) || 'unknown';
  const id = normalizeCriticalAccount(account);
  return `UC|${s}|${ip}|${id}`.slice(0, CRITICAL_MAX_KEY);
}

/** Fixed-window verdict for a stored counter row (count BEFORE this take). */
export function evaluateUserCritical(row, now, max, duration) {
  const limit = nonNegativeInt(max, USER_CRITICAL_LIMIT) || USER_CRITICAL_LIMIT;
  const window = nonNegativeInt(duration, USER_CRITICAL_WINDOW) || USER_CRITICAL_WINDOW;
  const ts = nonNegativeInt(now, 0);
  if (!row) return { allowed: true, count: 0, retry_after: 0 };
  const start = nonNegativeInt(row.window_start, 0);
  const count = nonNegativeInt(row.count, 0);
  const age = ts - start;
  if (start <= 0 || age < 0 || age >= window) return { allowed: true, count: 0, retry_after: 0 };
  if (count < limit) return { allowed: true, count, retry_after: 0 };
  return { allowed: false, count, retry_after: Math.max(1, Math.ceil(window - age)) };
}
