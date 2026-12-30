// newapi · per-group model request rate limiting (iteration 22)
//
// Mirrors upstream New API's setting/rate_limit.go + middleware/model-rate-limit.go:
//   ModelRequestRateLimitEnabled        global on/off switch
//   ModelRequestRateLimitDurationMinutes fixed window length in minutes
//   ModelRequestRateLimitCount          max requests per subject per window
//   ModelRequestRateLimitSuccessCount   max *successful* requests per subject
//   ModelRequestRateLimitGroup          per-group overrides {group: [count, success]}
//
// Upstream keeps the counters in Redis (fixed window lists). Workers have no
// Redis, so this build stores one D1 row per (subject, window) and performs an
// atomic UPSERT ... RETURNING admission. `total_count` is incremented when the
// request is admitted; `success_count` is reserved at admission too so
// concurrent requests cannot all slip under the success limit. A request that
// later fails calls lease.fail(), which decrements the success reservation.
//
// Subject = the user id (upstream rate-limits per user, not per token). When a
// group override applies, the subject is scoped to that group. This keeps a
// user who switches groups from sharing a bucket with unrelated groups.
//
// The module is deliberately pure/DI-friendly (DB passed in) so the parsing and
// decision rules are unit-testable without a Worker or D1.

import { nowSec } from './lib.js';
import * as hotpath from './hotpath_cache.js';

export const OPTION_MODEL_RATE_LIMIT_ENABLED = 'ModelRequestRateLimitEnabled';
export const OPTION_MODEL_RATE_LIMIT_DURATION_MINUTES = 'ModelRequestRateLimitDurationMinutes';
export const OPTION_MODEL_RATE_LIMIT_COUNT = 'ModelRequestRateLimitCount';
export const OPTION_MODEL_RATE_LIMIT_SUCCESS_COUNT = 'ModelRequestRateLimitSuccessCount';
export const OPTION_MODEL_RATE_LIMIT_GROUP = 'ModelRequestRateLimitGroup';

export const MODEL_RATE_LIMIT_OPTION_KEYS = Object.freeze([
  OPTION_MODEL_RATE_LIMIT_ENABLED,
  OPTION_MODEL_RATE_LIMIT_DURATION_MINUTES,
  OPTION_MODEL_RATE_LIMIT_COUNT,
  OPTION_MODEL_RATE_LIMIT_SUCCESS_COUNT,
  OPTION_MODEL_RATE_LIMIT_GROUP,
]);

// Upstream caps the window at maxRateLimitDurationSeconds (24h) and rejects
// counts above maxModelRequestRateLimitCount (1e9). Keep the same bounds so an
// accidental huge value can neither overflow D1 integers nor create a
// practically permanent ban.
export const MAX_DURATION_MINUTES = 1440;
export const MAX_RATE_LIMIT_COUNT = 1_000_000_000;
export const MAX_RATE_LIMIT_GROUPS = 100;
export const MAX_GROUP_NAME_LENGTH = 64;

export const DEFAULT_MODEL_RATE_LIMIT = Object.freeze({
  enabled: false,
  duration_minutes: 1,
  total_count: 0,          // 0 = unlimited (upstream Count=0 disables)
  success_count: 1000,     // upstream default success limit
  group: Object.freeze({}),
});

const UPSERT_SQL = `
  INSERT INTO model_rate_limits (key, window_start, total_count, success_count)
  VALUES (?1, ?2, 1, 1)
  ON CONFLICT(key) DO UPDATE SET
    window_start = CASE WHEN model_rate_limits.window_start <= ?3 THEN ?2 ELSE model_rate_limits.window_start END,
    total_count = CASE WHEN model_rate_limits.window_start <= ?3 THEN 1 ELSE model_rate_limits.total_count + 1 END,
    success_count = CASE WHEN model_rate_limits.window_start <= ?3 THEN 1 ELSE model_rate_limits.success_count + 1 END
  WHERE model_rate_limits.window_start <= ?3
     OR ((?4 = 0 OR model_rate_limits.total_count < ?4)
         AND (?5 = 0 OR model_rate_limits.success_count < ?5))
  RETURNING window_start, total_count, success_count`;

const SELECT_SQL =
  'SELECT window_start, total_count, success_count FROM model_rate_limits WHERE key = ?';

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Accept both JSON-encoded option strings (upstream stores JSON text) and
// already-decoded objects/numbers/booleans from the dashboard.
function decodeValue(raw) {
  if (typeof raw !== 'string') return raw;
  const text = raw.trim();
  if (!text) return raw;
  try { return JSON.parse(text); } catch { return raw; }
}

function parseBoolean(raw) {
  const value = decodeValue(raw);
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return null;
  }
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (['true', '1', 'on', 'yes'].includes(text)) return true;
    if (['false', '0', 'off', 'no'].includes(text)) return false;
  }
  return null;
}

function parseInteger(raw, min, max) {
  const value = decodeValue(raw);
  let n;
  if (typeof value === 'number') {
    n = value;
  } else if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    n = Number(value.trim());
  } else {
    return null;
  }
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

function clampInteger(raw, min, max, fallback) {
  const value = decodeValue(raw);
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function defaultModelRateLimitConfig() {
  return {
    enabled: DEFAULT_MODEL_RATE_LIMIT.enabled,
    duration_minutes: DEFAULT_MODEL_RATE_LIMIT.duration_minutes,
    total_count: DEFAULT_MODEL_RATE_LIMIT.total_count,
    success_count: DEFAULT_MODEL_RATE_LIMIT.success_count,
    group: {},
  };
}

// Validate a per-group [count, successCount] map. Upstream stores group limits
// as [int, int] with successCount >= 1; count 0 means "unlimited requests" for
// that group. Any malformed entry rejects the whole map, matching
// setting/rate_limit.go's strict decode.
export function validateModelRateLimitGroup(raw) {
  const value = decodeValue(raw);
  if (!isPlainObject(value)) {
    return { ok: false, error: '分组请求限流配置必须是对象' };
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_RATE_LIMIT_GROUPS) {
    return { ok: false, error: `分组请求限流配置最多 ${MAX_RATE_LIMIT_GROUPS} 项` };
  }
  const out = {};
  for (const [name, pair] of entries) {
    const key = String(name).trim();
    if (!key || key.length > MAX_GROUP_NAME_LENGTH) {
      return { ok: false, error: '分组名长度需为 1-64 个字符' };
    }
    if (/[\u0000-\u001f]/.test(key)) {
      return { ok: false, error: `分组 ${key} 的名称包含非法字符` };
    }
    if (!Array.isArray(pair) || pair.length !== 2) {
      return { ok: false, error: `分组 ${key} 的限流配置必须是 [请求数, 成功数]` };
    }
    const total = parseInteger(pair[0], 0, MAX_RATE_LIMIT_COUNT);
    const success = parseInteger(pair[1], 1, MAX_RATE_LIMIT_COUNT);
    if (total === null) {
      return { ok: false, error: `分组 ${key} 的请求数必须是 0-${MAX_RATE_LIMIT_COUNT} 的整数` };
    }
    if (success === null) {
      return { ok: false, error: `分组 ${key} 的成功数必须是 1-${MAX_RATE_LIMIT_COUNT} 的整数` };
    }
    out[key] = [total, success];
  }
  return { ok: true, value: out };
}

// Validate one admin-supplied option value. Returns {ok, value} with the typed
// value (boolean/integer/object), or {ok:false, error}.
export function parseModelRateLimitOption(key, raw) {
  switch (key) {
    case OPTION_MODEL_RATE_LIMIT_ENABLED: {
      const value = parseBoolean(raw);
      if (value === null) return { ok: false, error: '请求限流开关必须是 true 或 false' };
      return { ok: true, value };
    }
    case OPTION_MODEL_RATE_LIMIT_DURATION_MINUTES: {
      const value = parseInteger(raw, 1, MAX_DURATION_MINUTES);
      if (value === null) {
        return { ok: false, error: `请求限流窗口必须是 1-${MAX_DURATION_MINUTES} 分钟的整数` };
      }
      return { ok: true, value };
    }
    case OPTION_MODEL_RATE_LIMIT_COUNT: {
      const value = parseInteger(raw, 0, MAX_RATE_LIMIT_COUNT);
      if (value === null) {
        return { ok: false, error: `请求数限制必须是 0-${MAX_RATE_LIMIT_COUNT} 的整数` };
      }
      return { ok: true, value };
    }
    case OPTION_MODEL_RATE_LIMIT_SUCCESS_COUNT: {
      const value = parseInteger(raw, 0, MAX_RATE_LIMIT_COUNT);
      if (value === null) {
        return { ok: false, error: `成功数限制必须是 0-${MAX_RATE_LIMIT_COUNT} 的整数` };
      }
      return { ok: true, value };
    }
    case OPTION_MODEL_RATE_LIMIT_GROUP:
      return validateModelRateLimitGroup(raw);
    default:
      return { ok: false, error: `不支持的请求限流配置项: ${key || '(empty)'}` };
  }
}

// Serialize a typed value back to the upstream option-string shape.
export function serializeModelRateLimitOption(key, value) {
  switch (key) {
    case OPTION_MODEL_RATE_LIMIT_ENABLED:
      return value ? 'true' : 'false';
    case OPTION_MODEL_RATE_LIMIT_DURATION_MINUTES:
    case OPTION_MODEL_RATE_LIMIT_COUNT:
    case OPTION_MODEL_RATE_LIMIT_SUCCESS_COUNT:
      return String(value);
    case OPTION_MODEL_RATE_LIMIT_GROUP:
      return JSON.stringify(value || {});
    default:
      return String(value);
  }
}

export function modelRateLimitOptionValue(key, config) {
  const cfg = normalizeModelRateLimitConfig(config);
  switch (key) {
    case OPTION_MODEL_RATE_LIMIT_ENABLED: return serializeModelRateLimitOption(key, cfg.enabled);
    case OPTION_MODEL_RATE_LIMIT_DURATION_MINUTES: return serializeModelRateLimitOption(key, cfg.duration_minutes);
    case OPTION_MODEL_RATE_LIMIT_COUNT: return serializeModelRateLimitOption(key, cfg.total_count);
    case OPTION_MODEL_RATE_LIMIT_SUCCESS_COUNT: return serializeModelRateLimitOption(key, cfg.success_count);
    case OPTION_MODEL_RATE_LIMIT_GROUP: return serializeModelRateLimitOption(key, cfg.group);
    default: return '';
  }
}

// Upstream-shaped /api/option/ rows for all five rate-limit settings.
export function modelRateLimitOptionRows(config) {
  const cfg = normalizeModelRateLimitConfig(config);
  return MODEL_RATE_LIMIT_OPTION_KEYS.map((key) => ({
    key, value: modelRateLimitOptionValue(key, cfg),
  }));
}

export function normalizeModelRateLimitConfig(input = {}) {
  const cfg = defaultModelRateLimitConfig();
  const src = isPlainObject(input) ? input : {};
  const enabled = parseBoolean(src.enabled);
  if (enabled !== null) cfg.enabled = enabled;
  cfg.duration_minutes = clampInteger(
    src.duration_minutes, 1, MAX_DURATION_MINUTES, cfg.duration_minutes
  );
  cfg.total_count = clampInteger(src.total_count, 0, MAX_RATE_LIMIT_COUNT, cfg.total_count);
  cfg.success_count = clampInteger(src.success_count, 0, MAX_RATE_LIMIT_COUNT, cfg.success_count);
  const group = validateModelRateLimitGroup(src.group);
  if (group.ok) cfg.group = group.value;
  return cfg;
}

// Env fallback for deployments that want rate limiting before any D1 option has
// been written. D1 options always win (see applyModelRateLimitRows).
export function modelRateLimitConfigFromEnv(env = {}) {
  return normalizeModelRateLimitConfig({
    enabled: env.MODEL_RATE_LIMIT_ENABLED,
    duration_minutes: env.MODEL_RATE_LIMIT_DURATION_MINUTES,
    total_count: env.MODEL_RATE_LIMIT_COUNT,
    success_count: env.MODEL_RATE_LIMIT_SUCCESS_COUNT,
    group: env.MODEL_RATE_LIMIT_GROUP,
  });
}

// Merge persisted options over a base config. Invalid rows are ignored
// (fail safe to the env/default value) rather than breaking every relay call.
export function applyModelRateLimitRows(base, rows) {
  const cfg = normalizeModelRateLimitConfig(base);
  for (const row of rows || []) {
    const key = String(row?.key || '');
    const parsed = parseModelRateLimitOption(key, row?.value);
    if (!parsed.ok) continue;
    switch (key) {
      case OPTION_MODEL_RATE_LIMIT_ENABLED: cfg.enabled = parsed.value; break;
      case OPTION_MODEL_RATE_LIMIT_DURATION_MINUTES: cfg.duration_minutes = parsed.value; break;
      case OPTION_MODEL_RATE_LIMIT_COUNT: cfg.total_count = parsed.value; break;
      case OPTION_MODEL_RATE_LIMIT_SUCCESS_COUNT: cfg.success_count = parsed.value; break;
      case OPTION_MODEL_RATE_LIMIT_GROUP: cfg.group = parsed.value; break;
      default: break;
    }
  }
  return cfg;
}

export async function loadModelRateLimitConfig(DB, env = {}) {
  const base = modelRateLimitConfigFromEnv(env);
  if (!DB) return base;
  try {
    const rows = await DB.prepare(
      'SELECT key, value FROM options WHERE key IN (?, ?, ?, ?, ?)'
    ).bind(...MODEL_RATE_LIMIT_OPTION_KEYS).all();
    return applyModelRateLimitRows(base, rows.results || []);
  } catch (e) {
    console.error('model rate limit config load failed', e);
    return base;
  }
}

export async function setModelRateLimitOption(DB, key, value) {
  const serialized = serializeModelRateLimitOption(key, value);
  await DB.prepare(
    'INSERT INTO options (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).bind(key, serialized).run();
  await hotpath.invalidateOptionForDB(DB, key);
  return serialized;
}

// Resolve the effective limits for a request group. An explicit group override
// wins; otherwise global Count/SuccessCount apply. Mirrors upstream
// GetGroupRateLimit + setting.ModelRequestRateLimitGroup.
export function resolveModelRateLimitLimits(config, group) {
  const cfg = normalizeModelRateLimitConfig(config);
  const name = String(group || 'default').trim() || 'default';
  if (Object.prototype.hasOwnProperty.call(cfg.group, name)) {
    const [total, success] = cfg.group[name];
    return { total, success, scoped: true, group: name };
  }
  return { total: cfg.total_count, success: cfg.success_count, scoped: false, group: name };
}

export function modelRateLimitKey(userId, group, scoped) {
  const uid = Number.isFinite(Number(userId)) ? String(Math.trunc(Number(userId))) : String(userId || '');
  const name = String(group || 'default').trim().replace(/[\u0000-\u001f]/g, '').slice(0, MAX_GROUP_NAME_LENGTH) || 'default';
  return (scoped ? `mrl|${uid}|${name}` : `mrl|${uid}`).slice(0, 200);
}

// Pure decision rule used when the atomic upsert refuses a row. Kept separate
// so the window/limit boundary conditions are directly unit-testable.
export function evaluateModelRateLimit(row, now, { duration_minutes, total, success } = {}) {
  const duration = Math.max(1, Math.trunc(Number(duration_minutes) || 1)) * 60;
  const windowStart = Number(row?.window_start);
  if (!Number.isFinite(windowStart) || windowStart <= 0) {
    return { allowed: true, reason: null, retry_after: 0 };
  }
  const elapsed = Number(now) - windowStart;
  if (elapsed < 0 || elapsed >= duration) {
    return { allowed: true, reason: null, retry_after: 0 };
  }
  const totalCount = Number(row?.total_count) || 0;
  const successCount = Number(row?.success_count) || 0;
  const totalLimit = Math.max(0, Math.trunc(Number(total) || 0));
  const successLimit = Math.max(0, Math.trunc(Number(success) || 0));
  const totalHit = totalLimit > 0 && totalCount >= totalLimit;
  const successHit = successLimit > 0 && successCount >= successLimit;
  if (!totalHit && !successHit) {
    return { allowed: true, reason: null, retry_after: 0 };
  }
  return {
    allowed: false,
    reason: totalHit ? 'total' : 'success',
    retry_after: Math.max(1, windowStart + duration - Number(now)),
    remaining_total: totalLimit > 0 ? Math.max(0, totalLimit - totalCount) : null,
    remaining_success: successLimit > 0 ? Math.max(0, successLimit - successCount) : null,
  };
}

function makeLease(DB, key, windowStart) {
  let settled = false;
  return {
    key,
    window_start: windowStart,
    isSettled() { return settled; },
    // Mark the request successful. The success slot was already reserved by the
    // upsert, so nothing else to write; this only blocks a later fail().
    commit() { settled = true; },
    // The request did not produce a billable success (quota rejection, upstream
    // error, ...). Release the reserved success slot so transient failures do
    // not consume the user's success quota. Idempotent and window-guarded.
    async fail() {
      if (settled) return;
      settled = true;
      try {
        await DB.prepare(
          `UPDATE model_rate_limits
              SET success_count = CASE WHEN success_count > 0 THEN success_count - 1 ELSE 0 END
            WHERE key = ? AND window_start = ?`
        ).bind(key, windowStart).run();
      } catch (e) {
        console.error('model rate limit success release failed', e);
      }
    },
  };
}

// Atomic admission. Returns:
//   {allowed:true, lease, config, limits, remaining}
//   {allowed:false, reason:'total'|'success', retry_after, config, limits}
// A D1 failure fails open (relay availability wins over rate limiting) but is
// logged; operators can still enforce limits via env even if D1 is degraded.
export async function admitModelRequest(DB, { userId, group, config, env, now = nowSec() } = {}) {
  const cfg = config ? normalizeModelRateLimitConfig(config) : await loadModelRateLimitConfig(DB, env || {});
  if (!cfg.enabled) return { allowed: true, lease: null, config: cfg };
  const limits = resolveModelRateLimitLimits(cfg, group);
  if (limits.total === 0 && limits.success === 0) {
    return { allowed: true, lease: null, config: cfg, limits };
  }
  if (!DB) return { allowed: true, lease: null, config: cfg, limits };

  const key = modelRateLimitKey(userId, limits.group, limits.scoped);
  const cutoff = now - cfg.duration_minutes * 60;
  try {
    // Two attempts cover the benign race where a window expires (or a success
    // reservation is released) between the failed upsert and the fallback read.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const row = await DB.prepare(UPSERT_SQL)
        .bind(key, now, cutoff, limits.total, limits.success).first();
      if (row) {
        return {
          allowed: true,
          lease: makeLease(DB, key, Number(row.window_start)),
          config: cfg,
          limits,
          remaining: {
            total: limits.total > 0 ? Math.max(0, limits.total - Number(row.total_count)) : null,
            success: limits.success > 0 ? Math.max(0, limits.success - Number(row.success_count)) : null,
          },
        };
      }
      const current = await DB.prepare(SELECT_SQL).bind(key).first();
      const verdict = evaluateModelRateLimit(current, now, {
        duration_minutes: cfg.duration_minutes, total: limits.total, success: limits.success,
      });
      if (!verdict.allowed) {
        return {
          allowed: false,
          reason: verdict.reason,
          retry_after: verdict.retry_after,
          remaining: {
            total: verdict.remaining_total,
            success: verdict.remaining_success,
          },
          config: cfg,
          limits,
          key,
        };
      }
      // The row was missing/expired or a slot was released concurrently.
    }
    return { allowed: true, lease: null, config: cfg, limits, degraded: true };
  } catch (e) {
    console.error('model rate limit admission failed', e);
    return { allowed: true, lease: null, config: cfg, limits, error: String(e?.message || e) };
  }
}

// Daily cron maintenance: purge windows older than the longest supported
// window (24h) plus a day of slack. The active-window guard in every query
// means an accidental late delete can never resurrect a stale counter.
export async function cleanupModelRateLimits(DB, before) {
  if (!DB) return { deleted: 0 };
  const cutoff = Number.isFinite(Number(before)) ? Number(before) : nowSec() - 172800;
  const res = await DB.prepare('DELETE FROM model_rate_limits WHERE window_start < ?').bind(cutoff).run();
  return { deleted: Number(res?.meta?.changes || 0) };
}
