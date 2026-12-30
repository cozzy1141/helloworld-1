// user_critical_limit.js — GAP-028a · D1-backed UserCriticalRateLimit store.
//
// Pure key/window logic lives in ./rate_limit.js so it can be unit tested
// without a database. This module owns the two lazily-created D1 tables and
// the audit trail. Nothing here imports the router, so it is safe to use from
// any entry point (login, register, reset, verification, access tokens).
//
// Fail-open policy: a storage error must never lock every user out of
// authentication. Rate limiting is defence in depth, not the primary gate.
import { dbAll, dbFirst, dbRun, nowSec } from './auth/shared.js';
import {
  userCriticalConfig, userCriticalKey, evaluateUserCritical, normalizeCriticalAccount,
} from './rate_limit.js';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS user_critical_limits (
     key          TEXT PRIMARY KEY,
     window_start INTEGER NOT NULL,
     count        INTEGER NOT NULL DEFAULT 0,
     updated_at   INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS user_critical_audit (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     scope       TEXT NOT NULL,
     ip          TEXT NOT NULL DEFAULT '',
     account     TEXT NOT NULL DEFAULT '',
     outcome     TEXT NOT NULL,
     count       INTEGER NOT NULL DEFAULT 0,
     retry_after INTEGER NOT NULL DEFAULT 0,
     created_at  INTEGER NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS idx_user_critical_audit_scope ON user_critical_audit(scope, created_at)',
];

const readyByDb = new WeakSet();

export async function ensureUserCriticalSchema(DB) {
  if (!DB || readyByDb.has(DB)) return;
  if (typeof DB.batch === 'function') {
    await DB.batch(SCHEMA.map((sql) => DB.prepare(sql)));
  } else {
    for (const sql of SCHEMA) await dbRun(DB, sql);
  }
  readyByDb.add(DB);
}

/**
 * Consume one slot in a (scope, client IP, account) fixed window.
 * Returns null when the limiter is disabled or storage failed (fail open),
 * otherwise { allowed, count, retry_after, key, scope, ip, account, config }.
 */
export async function takeUserCritical(env, { scope, ip, account }, now = nowSec()) {
  const config = userCriticalConfig(env);
  if (!config.enabled || !env?.DB) return null;
  try {
    await ensureUserCriticalSchema(env.DB);
    const key = userCriticalKey(scope, ip, account);
    const row = await dbFirst(
      env.DB, 'SELECT window_start, count FROM user_critical_limits WHERE key = ?', key
    );
    const verdict = evaluateUserCritical(row, now, config.max, config.duration);
    const result = {
      allowed: verdict.allowed, count: verdict.count, retry_after: verdict.retry_after,
      key, scope: String(scope || 'critical'), ip: String(ip || ''),
      account: normalizeCriticalAccount(account), config,
    };
    if (!verdict.allowed) {
      await auditUserCritical(env, { ...result, outcome: 'denied' });
      return result;
    }
    // One statement keeps increment + window rollover atomic inside D1.
    await dbRun(
      env.DB,
      `INSERT INTO user_critical_limits (key, window_start, count, updated_at) VALUES (?, ?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN excluded.window_start - user_critical_limits.window_start >= ?
                      THEN 1 ELSE user_critical_limits.count + 1 END,
         window_start = CASE WHEN excluded.window_start - user_critical_limits.window_start >= ?
                             THEN excluded.window_start ELSE user_critical_limits.window_start END,
         updated_at = excluded.updated_at`,
      key, now, now, config.duration, config.duration
    );
    return { ...result, count: verdict.count + 1 };
  } catch (e) {
    console.error('user_critical_limit failed open', e?.stack || e);
    return null;
  }
}

/** Best-effort security audit row (never throws into the request path). */
export async function auditUserCritical(env, entry) {
  if (!env?.DB) return;
  try {
    await ensureUserCriticalSchema(env.DB);
    await dbRun(
      env.DB,
      `INSERT INTO user_critical_audit
         (scope, ip, account, outcome, count, retry_after, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      String(entry.scope || 'critical').slice(0, 32),
      String(entry.ip || '').slice(0, 64),
      String(entry.account || '').slice(0, 80),
      String(entry.outcome || 'denied').slice(0, 24),
      Math.trunc(Number(entry.count) || 0),
      Math.trunc(Number(entry.retry_after) || 0),
      Math.trunc(Number(entry.created_at || nowSec()))
    );
  } catch (e) {
    console.error('user_critical_audit failed', e?.stack || e);
  }
}

/** Admin read surface for the audit trail (newest first). */
export async function listUserCriticalAudit(DB, { scope = '', limit = 50 } = {}) {
  await ensureUserCriticalSchema(DB);
  const n = Math.min(Math.max(Math.trunc(Number(limit) || 50), 1), 200);
  if (scope) {
    return dbAll(
      DB,
      `SELECT id, scope, ip, account, outcome, count, retry_after, created_at
       FROM user_critical_audit WHERE scope = ? ORDER BY id DESC LIMIT ?`,
      String(scope).slice(0, 32), n
    );
  }
  return dbAll(
    DB,
    `SELECT id, scope, ip, account, outcome, count, retry_after, created_at
     FROM user_critical_audit ORDER BY id DESC LIMIT ?`,
    n
  );
}
