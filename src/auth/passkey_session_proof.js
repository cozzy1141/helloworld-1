// newapi · iteration G · session-bound security-verification proofs.
//
// Upstream binds a step-up proof (SecurityVerification) to
// {UserID, SessionID, UserAuthVersion, SessionVersion, Method, Scope,
// ContextHash} (model.AuthSessionIdentity in auth_token.go). The CF edition's
// session cookies are stateless `sid.sig` values, so SessionVersion is not in
// the cookie; instead each proof is bound to a *session basis*:
//
//   basis = sha256("passkey-proof-v1:" + sid + ":" + sessionCreatedAt + ":" + authVersion)
//
// `sessionCreatedAt` and `authVersion` come from the server-side auth_sessions
// row (validateSession), so a proof stops working if the session is revoked,
// rotated, or the user's auth_version changes — covering everything upstream's
// SessionVersion covered. `basis` is what `createSession` can pin into a row
// (the `proof` column in auth_passkey_session_proofs is keyed by it), so the
// index.js owner can obtain it at login time without a second lookup.
//
// Proofs are single-use: consumeProof() deletes the row and verifies its value
// in the same conditional statement, so two concurrent finishes cannot both
// succeed.

import { intArg, nowSec, randomId, sha256Hex, sqlArgs } from './shared.js';

const now = () => { const v = nowSec(); return typeof v === 'number' ? v : Math.floor(Date.now() / 1000); };

export const PROOF_TTL_SEC = 300;
export const PENDING_TTL_SEC = 600;
// Operations a passkey step-up may authorise (upstream scopes).
export const VERIFICATION_SCOPES = Object.freeze({
  register: 'passkey:register',
  delete: 'passkey:delete',
  view: 'passkey:view',
  adminReset: 'admin:user:reset_passkey',
});

export function parseSessionCookieValue(raw) {
  const v = String(raw || '');
  const dot = v.indexOf('.');
  if (dot !== 64) return null;
  const sid = v.slice(0, 64);
  if (!/^[0-9a-f]{64}$/.test(sid)) return null;
  return { sid, sig: v.slice(65) };
}

// Reads the session cookie straight from a Request (without signature checks —
// callers must already have validated it; the basis only needs the sid).
export function sidFromRequest(request) {
  const cookie = (request && request.headers && request.headers.get('cookie')) || '';
  for (const part of cookie.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === 'newapi_session') return parseSessionCookieValue(rest.join('='))?.sid || '';
  }
  return '';
}

function canonicalJson(value) {
  const sort = (v) => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object') {
      const o = {};
      for (const k of Object.keys(v).sort()) o[k] = sort(v[k]);
      return o;
    }
    return v;
  };
  return JSON.stringify(sort(value === undefined ? {} : value));
}

export async function contextHashOf(context) {
  return sha256Hex(`passkey-context-v1:${canonicalJson(context)}`);
}

// Sync counterpart for the DB layer; only `intArg`-style values are needed.
export { intArg };

export function proofBasis({ sid, sessionCreatedAt, authVersion }) {
  return sha256Hex(`passkey-proof-v1:${sid}:${Number(sessionCreatedAt)}:${Number(authVersion)}`);
}

export async function basisFromSession(session) {
  if (!session || !(session.sid || (session.session && session.session.sid))) return null;
  const sid = session.sid || session.session.sid;
  return proofBasis({ sid, sessionCreatedAt: session.created_at, authVersion: session.authVersion });
}

// Upstream: AdminResetPasskey requires the admin's proof for
// AdminUserPasskeyReset with the target user id as context, and the target must
// be manageable (role hierarchy). The role check stays in authz.canManageTarget;
// this function only binds and records the target.
export async function adminResetContext(targetUserId) {
  return { user_id: Number(targetUserId) };
}

// ---- pending verifications (analog of AuthFlowPurposeSecurityProof) ----
export async function createPendingVerification(DB, {
  userId, sessionBasis, scope, contextHash, ttl = PENDING_TTL_SEC, now: at = now(),
}) {
  if (!DB || typeof DB.prepare !== 'function') throw new Error('D1 binding "DB" is not configured');
  if (!userId || !sessionBasis || !scope || !contextHash) throw new Error('pending verification: missing binding');
  const now = at;
  if (!(ttl > 0)) throw new Error('pending verification: ttl must be positive');
  const id = randomId(24);
  await DB.prepare(
    `INSERT INTO auth_passkey_pending (id, user_id, session_basis, scope, context_hash, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(...sqlArgs([id, intArg(userId), String(sessionBasis), String(scope), String(contextHash), intArg(now), intArg(now + ttl)])).run();
  return { id, expires_at: now + ttl };
}

// Look up (no consume) — used to find the (scope, context) an assertion is
// being finished for before the ceremony verifies it.
export async function getPendingVerification(DB, id, at = now()) {
  if (!DB || typeof DB.prepare !== 'function') throw new Error('D1 binding "DB" is not configured');
  const now = at;
  return DB.prepare('SELECT * FROM auth_passkey_pending WHERE id = ? AND expires_at > ?')
    .bind(...sqlArgs([String(id || ''), intArg(now)])).first();
}

// Consume: returns the row only if it is unexpired and bound exactly.
export async function consumePendingVerification(DB, id, { userId, sessionBasis, scope, contextHash, at = now() }) {
  if (!DB || typeof DB.prepare !== 'function') throw new Error('D1 binding "DB" is not configured');
  const now = at;
  const row = await DB.prepare('DELETE FROM auth_passkey_pending WHERE id = ? AND expires_at > ? RETURNING *')
    .bind(...sqlArgs([String(id || ''), intArg(now)])).first();
  if (!row) return { ok: false, code: 'VERIFY_FLOW_INVALID' };
  if (Number(row.user_id) !== Number(userId) || row.session_basis !== sessionBasis
    || row.scope !== scope || row.context_hash !== contextHash) {
    return { ok: false, code: 'VERIFY_FLOW_MISMATCH' };
  }
  return { ok: true, scope: row.scope, contextHash: row.context_hash };
}

// ---- single-use proofs (analog of the completed SecurityVerification) ----
export async function recordProof(DB, {
  userId, sessionBasis, method, scope, contextHash, ttl = PROOF_TTL_SEC, now: at = now(),
}) {
  if (!DB || typeof DB.prepare !== 'function') throw new Error('D1 binding "DB" is not configured');
  if (!(ttl > 0)) throw new Error('proof: ttl must be positive');
  const now = at;
  const db = DB;
  const value = randomId(32);
  const valueHash = await sha256Hex(value);
  // Latest proof wins for a (session, scope, context) — a second step-up
  // supersedes the first rather than piling rows up.
  await db.prepare(
    `INSERT INTO auth_passkey_session_proofs (session_basis, user_id, method, scope, context_hash, proof_hash, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_basis, scope, context_hash) DO UPDATE SET
       method = excluded.method, proof_hash = excluded.proof_hash,
       created_at = excluded.created_at, expires_at = excluded.expires_at`,
  ).bind(...sqlArgs([sessionBasis, intArg(userId), method, scope, contextHash, valueHash, intArg(now), intArg(now + ttl)])).run();
  return { proof: value, expires_at: now + ttl };
}

// Verifies and consumes a proof. Returns { ok:true } once; a replay returns
// { ok:false, code:'VERIFY_PROOF_REPLAY' }.
export async function consumeProof(DB, proofValue, { userId, sessionBasis, scope, contextHash, now: at = now() }) {
  const now = at;
  const db = DB;
  if (!db || typeof db.prepare !== 'function') throw new Error('D1 binding "DB" is not configured');
  const proofHash = await sha256Hex(String(proofValue || ''));
  const row = await db.prepare('SELECT * FROM auth_passkey_session_proofs WHERE proof_hash = ?').bind(proofHash).first();
  if (!row) return { ok: false, code: 'VERIFY_PROOF_INVALID' };
  if (Number(row.expires_at) <= now) {
    await db.prepare('DELETE FROM auth_passkey_session_proofs WHERE proof_hash = ?').bind(proofHash).run();
    return { ok: false, code: 'VERIFY_PROOF_EXPIRED' };
  }
  if (Number(row.user_id) !== Number(userId) || row.session_basis !== sessionBasis) {
    return { ok: false, code: 'VERIFY_PROOF_INVALID' };
  }
  if (row.scope !== scope) return { ok: false, code: 'VERIFY_PROOF_SCOPE_MISMATCH' };
  if (row.context_hash !== contextHash) return { ok: false, code: 'VERIFY_PROOF_CONTEXT_MISMATCH' };
  // Consume atomically: only the request that deleted the row succeeds.
  const del = await db.prepare('DELETE FROM auth_passkey_session_proofs WHERE proof_hash = ? AND expires_at > ? RETURNING proof_hash')
    .bind(...sqlArgs([proofHash, intArg(now)])).first();
  if (!del) return { ok: false, code: 'VERIFY_PROOF_REPLAY' };
  return { ok: true, method: row.method, scope: row.scope };
}

// Bridges to the session module: validateSession() already checks revocation,
// expiry and auth_version; this wrapper reuses it and derives the basis from the
// refreshed row.
export async function sessionBasisForRequest(env, request, validateSession) {
  const cookie = (request && request.headers && request.headers.get('cookie')) || '';
  const raw = /(?:^|;\s*)newapi_session=([^;]+)/.exec(cookie)?.[1] || '';
  const parsed = parseSessionCookieValue(raw);
  if (!parsed) return { ok: false, code: 'AUTH_SESSION_REQUIRED' };
  const v = await validateSession(env, parsed.sid);
  if (!v || !v.ok) return { ok: false, code: (v && v.code) || 'AUTH_UNAUTHORIZED' };
  return { ok: true, session: v, basis: await basisFromSession(v) };
}

