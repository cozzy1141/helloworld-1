// newapi · GAP-029 · administrator 2FA statistics and forced disable.
//
// Upstream reference: QuantumNous/new-api @185e1e5
//   controller/twofa.go      Admin2FAStats / AdminDisable2FA
//   model/twofa.go           GetTwoFAStats / DisableTwoFAWithAuthVersion
//   service/security_verification.go
//                            VerificationScopeAdminUserTwoFADisable
//
// Routing, role gates and the step-up proof live in src/index.js; this module
// owns only the D1 effects (stat counts, factor removal, version/session
// invalidation and the management audit row).

import { nowSec } from './shared.js';
import { addAdminAudit } from '../db.js';

// Upstream GetTwoFAStats counts users (gorm's default scope hides soft-deleted
// rows) and enabled TwoFA rows, then formats the rate with "%.1f%%".
export async function getTwoFAStats(env) {
  const DB = env?.DB;
  if (!DB || typeof DB.prepare !== 'function') throw new Error('D1 binding "DB" is not configured');
  const totalRow = await DB.prepare('SELECT COUNT(*) AS n FROM users WHERE deleted_at IS NULL').first();
  const enabledRow = await DB.prepare(
    `SELECT COUNT(*) AS n FROM twofa AS t
       JOIN users AS u ON u.id = t.user_id
      WHERE t.is_enabled = 1 AND u.deleted_at IS NULL`
  ).first();
  const total = Number(totalRow?.n) || 0;
  const enabled = Number(enabledRow?.n) || 0;
  const rate = total > 0 ? (enabled / total) * 100 : 0;
  return {
    total_users: total,
    enabled_users: enabled,
    enabled_rate: `${rate.toFixed(1)}%`,
  };
}

// Upstream DisableTwoFAWithAuthVersion: require an *enabled* factor, remove it
// (and its backup codes), bump the user's auth version and revoke every issued
// session. Locally backup codes are a JSON column on the same row, so deleting
// the row removes them. The conditional DELETE + version UPSERT run in one D1
// batch, keeping the factor removal and invalidation together.
export async function disableUserTwoFA(env, userId) {
  const DB = env?.DB;
  if (!DB || typeof DB.prepare !== 'function') throw new Error('D1 binding "DB" is not configured');
  const id = Number(userId);
  if (!Number.isInteger(id) || id <= 0) return { ok: false, reason: 'invalid_user' };
  const active = await DB.prepare('SELECT user_id FROM twofa WHERE user_id = ? AND is_enabled = 1').bind(id).first();
  if (!active) return { ok: false, reason: 'not_enabled' };
  const results = await DB.batch([
    DB.prepare('DELETE FROM twofa WHERE user_id = ? AND is_enabled = 1').bind(id),
    DB.prepare(
      `INSERT INTO auth_user_versions (user_id, auth_version, updated_at) VALUES (?, 1, ?)
       ON CONFLICT(user_id) DO UPDATE SET auth_version = auth_version + 1, updated_at = excluded.updated_at`,
    ).bind(id, nowSec()),
  ]);
  if (!Number(results?.[0]?.meta?.changes || 0)) return { ok: false, reason: 'not_enabled' };
  const versionRow = await DB.prepare('SELECT auth_version FROM auth_user_versions WHERE user_id = ?').bind(id).first();
  // `auth_version` on sessions is compared by src/auth/session.js; explicit
  // revocation matches upstream RevokeAllUserSessions(userId,
  // "admin_twofa_disabled") and takes effect without waiting for a cookie TTL.
  const res = await DB.prepare(
    `UPDATE auth_sessions SET revoked_at = ?, revoked_reason = 'admin_twofa_disabled'
      WHERE user_id = ? AND revoked_at = 0`
  ).bind(nowSec(), id).run();
  return {
    ok: true,
    authVersion: Number(versionRow?.auth_version) || 1,
    revoked: Number(res?.meta?.changes) || 0,
  };
}

// Upstream recordManageAuditFor(c, userId, "user.2fa_disable", {...}) writes
// the operator, target and the step-up method into the admin audit trail.
export async function recordAdmin2FADisable(env, operator, target, method) {
  await addAdminAudit(env.DB, {
    operator_id: Number(operator?.id) || 0,
    operator_role: Number(operator?.role) || 0,
    action: 'user.2fa_disable',
    target_id: Number(target?.id) || 0,
    detail: `username=${target?.username || ''} verification_method=${method || 'unknown'}`,
  });
}
