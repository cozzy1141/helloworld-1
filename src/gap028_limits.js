// GAP-028 · fixed-window counters shared by email verification and search.
//
// Upstream (middleware/email-verification-rate-limit.go, middleware/rate-limit.go
// @185e1e5) uses Redis fixed windows: `EV:<ip>` 2/30s for verification codes
// and `SR:user:<id>` 10/60s for token/log search. Workers have no Redis, so
// counters are stored in the same KV binding as the GAP-050 hot-path cache:
// keyed entries with a namespaced envelope and a TTL backstop — never a
// SELECT COUNT over the verification_codes/logs tables.
//
// Fail-open policy mirrors the existing auth failure gate: an unavailable KV
// binding must not break local development, unit tests, or authentication.
// KV read-modify-write is not atomic; like upstream's in-memory fallback this
// is an abuse throttle, not a security boundary (see the iteration report).
import { fail, nowSec } from './lib.js';
import { clientIpFromRequest } from './ip_acl.js';
import { cacheGet, cachePut, CACHE_PREFIX } from './hotpath_cache.js';

export const EMAIL_RATE_MAX = 10; // local/backtest-compatible default (legacy 10/60s)
export const EMAIL_RATE_WINDOW = 60;
export const EMAIL_UPSTREAM_MAX = 2; // upstream EmailVerificationMaxRequests
export const EMAIL_UPSTREAM_WINDOW = 30; // upstream EmailVerificationDuration
export const SEARCH_RATE_MAX = 10; // upstream SearchRateLimit / _DURATION
export const SEARCH_RATE_WINDOW = 60;
export const EMAIL_RATE_PREFIX = 'EV';
export const SEARCH_RATE_PREFIX = 'SR';
// Workers KV rejects expirationTtl < 60, even when the logical window is
// shorter (e.g. upstream's 30s email window). The row is reset by comparing
// window_start, so the longer physical TTL is harmless.
const KV_MIN_TTL = 60;
const MAX_DURATION = 7 * 86400;
const MAX_COUNT = 10000;

function truthy(value) {
  return ['true', '1', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase());
}

function positiveInt(value, fallback, upper = MAX_COUNT) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n > 0 ? Math.min(n, upper) : fallback;
}

export function emailLimitConfig(env = {}) {
  return {
    enabled: truthy(env.EMAIL_RATE_LIMIT_ENABLED ?? true),
    max: positiveInt(env.EMAIL_RATE_LIMIT_MAX ?? env.EMAIL_VERIFICATION_RATE_LIMIT_MAX, EMAIL_RATE_MAX),
    duration: positiveInt(env.EMAIL_RATE_LIMIT_WINDOW ?? env.EMAIL_VERIFICATION_RATE_LIMIT_WINDOW, EMAIL_RATE_WINDOW, MAX_DURATION),
  };
}

// The CF edition keeps this opt-in: the existing black-box suites replay
// dozens of searches against one shared demo session, while upstream enables
// the limiter by default. Set SEARCH_RATE_LIMIT_ENABLED=true to get upstream
// semantics (10 searches / 60s / authenticated user).
export function searchLimitConfig(env = {}) {
  return {
    enabled: truthy(env.SEARCH_RATE_LIMIT_ENABLED ?? env.SEARCH_RATE_LIMIT_ENABLE ?? false),
    max: positiveInt(env.SEARCH_RATE_LIMIT_MAX ?? env.SEARCH_RATE_LIMIT, SEARCH_RATE_MAX),
    duration: positiveInt(env.SEARCH_RATE_LIMIT_DURATION, SEARCH_RATE_WINDOW, MAX_DURATION),
  };
}

/** Sanitised, bounded counter key. A stable prefix keeps unrelated limiters
 *  out of each other's buckets even when they share an IP or account. */
export function fixedWindowKey(mark, parts) {
  const clean = (v) => String(v ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim().toLowerCase().slice(0, 80) || 'unknown';
  return `${String(mark || 'RL').replace(/[^a-z0-9_-]/gi, '').slice(0, 24) || 'RL'}|${parts.map(clean).join('|')}`.slice(0, 240);
}

export const rateLimitCacheKey = (key) => `${CACHE_PREFIX}ratelimit:${key}`;

/** Pure fixed-window decision for the counter read BEFORE this request.
 *  A stale/absent row opens a fresh window; Retry-After ≥ 1 when denied. */
export function evaluateWindow(row, now, max, duration) {
  const limit = positiveInt(max, EMAIL_RATE_MAX);
  const window = positiveInt(duration, EMAIL_RATE_WINDOW, MAX_DURATION);
  const ts = Math.trunc(Number(now)) || 0;
  const start = Math.trunc(Number(row?.window_start)) || 0;
  const count = Math.trunc(Number(row?.count)) || 0;
  const age = ts - start;
  if (start <= 0 || age < 0 || age >= window) {
    return { allowed: true, count: 0, retry_after: 0, window_start: ts };
  }
  if (count >= limit) {
    return { allowed: false, count, retry_after: Math.max(1, Math.ceil(window - age)), window_start: start };
  }
  return { allowed: true, count, retry_after: 0, window_start: start };
}

/** Consume one slot in a KV fixed window. Returns null when disabled or when
 *  storage failed (fail open), otherwise the verdict including the new count. */
export async function takeFixedWindow(env, key, config, now = nowSec()) {
  if (!config?.enabled) return null;
  const KV = env?.KV;
  if (!KV || typeof KV.get !== 'function' || typeof KV.put !== 'function') return null;
  const cacheKey = rateLimitCacheKey(key);
  try {
    const row = await cacheGet(KV, cacheKey);
    const verdict = evaluateWindow(row, now, config.max, config.duration);
    if (!verdict.allowed) return { ...verdict, key };
    const placed = await cachePut(KV, cacheKey, {
      window_start: verdict.window_start, count: verdict.count + 1,
    }, Math.max(KV_MIN_TTL, config.duration));
    // If the read-modify-write could not be persisted, do not pretend the
    // slot was counted; next request starts from the last durable value.
    return { ...verdict, count: verdict.count + 1, key, persisted: placed };
  } catch (e) {
    console.error('gap028 fixed window failed open', e?.stack || e);
    return null;
  }
}

function denied(message, retryAfter) {
  const res = fail(message, 429);
  res.headers.set('retry-after', String(Math.max(1, retryAfter)));
  return res;
}

/** GET /api/verification + GET /api/reset_password (upstream mark "EV").
 *  Keyed by client IP + email so one shared NAT cannot exhaust another
 *  mailbox's budget; default 10/60s keeps the acceptance baseline intact and
 *  EMAIL_RATE_LIMIT_MAX=2/WINDOW=30 selects exact upstream numbers. */
export async function takeEmailVerificationLimit(env, request, email) {
  const config = emailLimitConfig(env);
  const key = fixedWindowKey(EMAIL_RATE_PREFIX, [clientIpFromRequest(request), email]);
  const verdict = await takeFixedWindow(env, key, config);
  return {
    key, config, verdict,
    denied: verdict && !verdict.allowed
      ? denied(`请 ${verdict.retry_after} 秒后再请求验证码`, verdict.retry_after) : null,
  };
}

/** GET /api/token/search and GET /api/log/{self/,}search (upstream mark "SR").
 *  Upstream keys on the authenticated user id only; no IP is mixed in, so a
 *  rotating proxy does not reset the budget. */
export async function takeSearchLimit(env, user) {
  const config = searchLimitConfig(env);
  if (!config.enabled || !user) return { key: '', config, verdict: null, denied: null };
  const key = fixedWindowKey(SEARCH_RATE_PREFIX, [`user:${user.id ?? user.username ?? 'unknown'}`]);
  const verdict = await takeFixedWindow(env, key, config);
  return {
    key, config, verdict,
    denied: verdict && !verdict.allowed
      ? denied(`搜索请求过于频繁，请 ${verdict.retry_after} 秒后再试`, verdict.retry_after) : null,
  };
}
