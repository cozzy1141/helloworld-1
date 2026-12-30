// newapi · iteration 022 · Passkey security audit events
// (upstream controller/audit.go: recordUserSecurityAudit / recordManageAuditFor,
// called from controller/passkey.go).
//
// Upstream writes every security-sensitive Passkey operation to the operation
// audit log:
//   user.passkey_register     self-service enrollment
//   user.passkey_delete       self-service removal
//   user.security_verify      step-up assertion
//   user.reset_passkey        administrator reset (manage audit)
//
// The local project has one append-only audit table (`admin_audit`) with the
// same core columns, so these events are written there. For self-service events
// operator_id is the user themselves (upstream records the affected user when
// there is no administrator); for the admin reset it is the operator and
// target_id is the affected user.
//
// Audit failures are swallowed by design: an audit write must never make a
// successful Passkey ceremony fail (upstream records after the mutation and
// ignores the error). Callers get { ok, id? } for tests and metrics.

import { intArg, nowSec, requireDb, sqlArgs } from './shared.js';

export const PASSKEY_AUDIT_ACTIONS = Object.freeze({
  register: 'user.passkey_register',
  delete: 'user.passkey_delete',
  securityVerify: 'user.security_verify',
  reset: 'user.reset_passkey',
});

const ALLOWED_ACTIONS = new Set(Object.values(PASSKEY_AUDIT_ACTIONS));
const DETAIL_MAX = 2000;

// JSON detail made of primitives only: no credential material, no objects.
export function auditDetail(fields = {}) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) {
    if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) {
      out[String(k).slice(0, 64)] = typeof v === 'string' ? v.slice(0, 200) : v;
    }
  }
  let text;
  try { text = JSON.stringify(out); } catch { text = '{}'; }
  return text.slice(0, DETAIL_MAX);
}

export async function recordPasskeyAudit(env, {
  userId, action, detail = {}, operatorId = null, operatorRole = null, targetId = null,
}) {
  if (!ALLOWED_ACTIONS.has(action)) return { ok: false, code: 'AUDIT_ACTION_INVALID' };
  if (!Number.isFinite(Number(userId)) || Number(userId) <= 0) return { ok: false, code: 'AUDIT_USER_REQUIRED' };
  let DB;
  try { DB = requireDb(env); } catch { return { ok: false, code: 'DB_UNAVAILABLE' }; }
  const actorId = operatorId !== null && operatorId !== undefined ? Number(operatorId) : Number(userId);
  const role = operatorRole !== null && operatorRole !== undefined ? Number(operatorRole) : 1;
  const target = targetId !== null && targetId !== undefined ? Number(targetId) : Number(userId);
  try {
    const res = await DB.prepare(
      `INSERT INTO admin_audit (operator_id, operator_role, action, target_id, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(...sqlArgs([intArg(actorId), intArg(role), action, intArg(target), auditDetail(detail), intArg(nowSec())])).run();
    const id = res && res.meta && res.meta.last_row_id;
    return { ok: true, id: id === undefined ? null : Number(id) };
  } catch (e) {
    // admin_audit may predate the migration in a half-provisioned database.
    return { ok: false, code: 'AUDIT_WRITE_FAILED', message: String((e && e.message) || e).slice(0, 200) };
  }
}

export function recordPasskeyRegister(env, userId, detail = {}) {
  return recordPasskeyAudit(env, { userId, action: PASSKEY_AUDIT_ACTIONS.register, detail });
}

export function recordPasskeyDelete(env, userId, detail = {}) {
  return recordPasskeyAudit(env, { userId, action: PASSKEY_AUDIT_ACTIONS.delete, detail });
}

export function recordPasskeyVerify(env, userId, detail = {}) {
  return recordPasskeyAudit(env, { userId, action: PASSKEY_AUDIT_ACTIONS.securityVerify, detail });
}

export function recordAdminPasskeyReset(env, operator, targetUserId, detail = {}) {
  return recordPasskeyAudit(env, {
    userId: targetUserId,
    action: PASSKEY_AUDIT_ACTIONS.reset,
    detail: { ...detail, username: detail.username, id: Number(targetUserId) },
    operatorId: operator && operator.id,
    operatorRole: operator && operator.role,
    targetId: targetUserId,
  });
}

export async function listPasskeyAudit(env, { userId = null, action = null, limit = 50 } = {}) {
  const DB = requireDb(env);
  const n = Math.max(1, Math.min(200, intArg(limit) || 50));
  const where = [];
  const args = [];
  if (userId !== null && userId !== undefined) { where.push('target_id = ?'); args.push(intArg(userId)); }
  if (action) { where.push('action = ?'); args.push(String(action)); }
  const sql = `SELECT * FROM admin_audit${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ${n}`;
  const res = await DB.prepare(sql).bind(...sqlArgs(args)).all();
  return (res && res.results) || [];
}
