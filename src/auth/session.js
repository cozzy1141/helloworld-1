// newapi · iteration G · server-side login sessions (upstream
// controller/auth_session.go + auth_session.go model).
//
// Local session cookie format:  newapi_session = <sid>.<sig>
//   sid = 64 hex chars (random), sig = HMAC-SHA256(JWT_SECRET, "auth-session\n"+sid)
// A cookie without the "." prefix is a *legacy* unsigned session
// (src/lib.js signSession: { uid, iat, exp }) and is still accepted by
// verifySessionCookie, so rolling this out does not log anyone out.
//
// Revocation has two levels:
//   * per session  — DELETE of the row / revoked_at (logout, "delete session",
//                    "revoke others");
//   * per user     — bumpAuthVersion() (password change, passkey/2FA change),
//                    which invalidates every session issued at an older version
//                    (the upstream `auth_version` fix; no ALTER on `users`).
//
// The cookie name is taken from lib.js SESSION_COOKIE so the two can never drift.

import { SESSION_COOKIE, verifySession, clearCookieHeader, readCookie } from '../lib.js';
import {
  b64urlEncode, b64urlDecodeStrict, dbAll, dbFirst, dbRun, nowSec, randomId, requireDb,
  toInt, utf8, userAgent, clientIp,
} from './shared.js';
import { AUTH_SCHEMA } from './schema.js';
import { CACHE_KEYS, cacheDelete, kvFor } from '../hotpath_cache.js';
import { jwtSecret } from '../jwt_secret.js';

export const SESSION_TTL_SEC = 30 * 86400;
export const SESSION_IDLE_TIMEOUT_SEC = 30 * 86400;
export const TOUCH_INTERVAL_SEC = 300;
export const DEFAULT_MAX_SESSIONS_PER_USER = 20;

// Env name, secret-vs-var expectation and the non-empty rule live in one place:
// src/jwt_secret.js (throws on a missing secret in production).
export function sessionSecret(env) { return jwtSecret(env); }

// HMAC key. Uses the JWT secret, namespaced by purpose so a session signature
// can never validate as any other HMAC token and vice versa.
async function hmacKey(env) {
  try {
    return await crypto.subtle.importKey('raw', utf8(sessionSecret(env)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  } catch (e) {
    // Unreachable via sessionSecret() (it never yields ''), kept as a last line
    // of defence if a caller ever passes a key straight through.
    throw new Error(`session: JWT_SECRET must be non-empty (${e && e.message})`);
  }
}

export async function signSid(env, sid) {
  const key = await hmacKey(env);
  const sig = await crypto.subtle.sign('HMAC', key, utf8(`auth-session\n${sid}`));
  return b64urlEncode(new Uint8Array(sig));
}

export async function verifySid(env, sid, sig) {
  if (!/^[0-9a-f]{64}$/.test(String(sid || ''))) return false;
  let raw;
  try { raw = b64urlDecodeStrict(sig); } catch { return false; }
  if (raw.length !== 32) return false;
  try {
    const key = await hmacKey(env);
    return await crypto.subtle.verify('HMAC', key, raw, utf8(`auth-session\n${sid}`));
  } catch { return false; }
}

function sameOriginCookie() {
  // SameSite=Lax + HttpOnly matches lib.js::cookieHeader. `Secure` is added by
  // the iteration-H cookie hardener on HTTPS requests (hardenSetCookies).
  return `Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SEC}`;
}

export async function sessionCookieValue(env, sid) {
  return `${sid}.${await signSid(env, sid)}`;
}

export function sessionSetCookie(value) {
  return `${SESSION_COOKIE}=${value}; ${sameOriginCookie()}`;
}

export function clearSessionCookie() { return clearCookieHeader(); }

// Parse the cookie value into { kind:'v2', sid } | { kind:'v1', token } | null.
export async function parseSessionCookie(env, request) {
  const raw = readCookie(request, SESSION_COOKIE);
  if (!raw) return null;
  const dot = raw.indexOf('.');
  if (dot === 64) {
    const sid = raw.slice(0, 64);
    const sig = raw.slice(65);
    if (/^[0-9a-f]{64}$/.test(sid)) {
      if (!(await verifySid(env, sid, sig))) return { kind: 'invalid' };
      return { kind: 'v2', sid };
    }
  }
  return { kind: 'v1', token: raw };
}

export async function ensureSessionSchema(env) {
  const DB = requireDb(env);
  // Only the two session tables and the sessions index are created here.
  await DB.batch(AUTH_SCHEMA.filter((s) => /auth_sessions|auth_user_versions/.test(s)).map((s) => DB.prepare(s)));
}

// ---- auth_version ----
export async function getAuthVersion(env, userId) {
  const DB = requireDb(env);
  const row = await dbFirst(DB, 'SELECT auth_version FROM auth_user_versions WHERE user_id = ?', userId);
  return row ? Number(row.auth_version) || 1 : 1;
}

// Atomic bump: concurrent password changes never lose a
// bump, and every existing session is left at a lower version.
export async function bumpAuthVersion(env, userId) {
  const DB = requireDb(env);
  // One statement, no RETURNING: the UPSERT increments an existing row and
  // creates a missing row at version 1; the read-back then yields n+1 or 1.
  const now = nowSec();
  await DB.prepare(
    `INSERT INTO auth_user_versions (user_id, auth_version, updated_at) VALUES (?, 1, ?)
     ON CONFLICT(user_id) DO UPDATE SET auth_version = auth_version + 1, updated_at = excluded.updated_at`,
  ).bind(userId, now).run();
  const version = await getAuthVersion(env, userId);
  // GAP-021(new-api): keep the authoritative users.auth_version in sync and
  // drop every server-backed session for the user (both the v2 auth_sessions
  // rows and the GAP-021 sessions rows). Cached identities must go as well.
  try { await dbRun(DB, 'UPDATE users SET auth_version = ? WHERE id = ?', version, userId); } catch { /* no users.auth_version column */ }
  try {
    const rows = await dbAll(DB, 'SELECT sid FROM sessions WHERE user_id = ? AND revoked = 0', userId);
    for (const row of rows) await cacheDelete(kvFor(DB, env.KV), CACHE_KEYS.session(row.sid));
    await dbRun(DB, 'UPDATE sessions SET revoked = 1 WHERE user_id = ? AND revoked = 0', userId);
  } catch { /* deployments without the new sessions table keep legacy behaviour */ }
  return version;
}

// ---- create / validate ----
export async function createSession(env, userId, request, opts = {}) {
  const DB = requireDb(env);
  const now = toInt(opts.now) || nowSec();
  const sid = randomId(32);
  const version = await getAuthVersion(env, userId);
  // GAP-021: materialise the version row at issuance so the *next* bump is
  // guaranteed to increment (the historical first-bump-at-1 quirk only applies
  // to users who never had a server-side session).
  try {
    await DB.prepare(
      'INSERT INTO auth_user_versions (user_id, auth_version, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO NOTHING'
    ).bind(userId, version, now).run();
  } catch { /* version table may be absent on legacy deployments */ }
  await DB.prepare(
    `INSERT INTO auth_sessions (sid, user_id, auth_version, ip, user_agent, created_at, last_active_at, expires_at, revoked_at, revoked_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, '')`
  ).bind(sid, userId, version, String(opts.ip ?? clientIp(request)).slice(0, 64), String(opts.userAgent ?? userAgent(request)).slice(0, 512),
    now, now, now + SESSION_TTL_SEC).run();
  await capSessions(env, userId, opts.maxSessions);
  return { sid, cookie: sessionSetCookie(await sessionCookieValue(env, sid)), authVersion: version, expiresAt: now + SESSION_TTL_SEC };
}

// Keep at most `max` active sessions per user (upstream counts active sessions
// against a cap); the *current* session is always kept by calling capSessions
// right after insert (newest first).
export async function capSessions(env, userId, max = DEFAULT_MAX_SESSIONS_PER_USER) {
  const limit = Math.max(1, Math.min(100, toInt(max) || DEFAULT_MAX_SESSIONS_PER_USER));
  const DB = requireDb(env);
  const now = nowSec();
  const active = await dbAll(DB,
    `SELECT sid FROM auth_sessions WHERE user_id = ? AND revoked_at = 0 AND expires_at > ?
     ORDER BY created_at DESC, rowid DESC`, userId, now);
  const extra = active.slice(limit).map((r) => r.sid);
  if (!extra.length) return 0;
  await DB.batch(extra.map((sid) => DB.prepare(
    'UPDATE auth_sessions SET revoked_at = ?, revoked_reason = ? WHERE sid = ? AND revoked_at = 0 AND user_id = ?'
  ).bind(now, 'session_limit', sid, userId)));
  return extra.length;
}

// Validates the session rows for a v2 cookie. Returns
// { ok:true, userId, sid, authVersion, created_at, last_active_at, expires_at }
// or { ok:false, code } with an upstream-style code.
// true when both session modules are pointed at the same D1 database. The
// passkey login flow uses this to decide whether a login follows upstream's
// session-registry model (SessionCookieOriginGuard) or the pre-session cookie
// model, without ever comparing SQLite file names between the two.
export async function sessionStoreAvailable(env) {
  if (!(env && env.DB)) return false;
  try {
    const s = env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'auth_sessions'");
    if (s && typeof s.first === 'function') {
      const r = await s.first();
      return !!r;
    }
  } catch { /* table not in this database */ }
  return false;
}

export async function validateSession(env, sid, now = nowSec()) {
  const DB = requireDb(env);
  const row = await dbFirst(DB, 'SELECT * FROM auth_sessions WHERE sid = ?', sid);
  if (!row) return { ok: false, code: 'AUTH_UNAUTHORIZED' };
  if (Number(row.revoked_at) !== 0) return { ok: false, code: 'AUTH_SESSION_REVOKED' };
  if (Number(row.expires_at) <= now) return { ok: false, code: 'AUTH_UNAUTHORIZED' };
  const current = await getAuthVersion(env, row.user_id);
  if (Number(row.auth_version) !== current) return { ok: false, code: 'AUTH_SESSION_STALE' };
  return {
    ok: true, userId: Number(row.user_id), sid: row.sid, authVersion: Number(row.auth_version),
    ip: row.ip, userAgent: row.user_agent, created_at: Number(row.created_at),
    last_active_at: Number(row.last_active_at), expires_at: Number(row.expires_at),
  };
}

// Sliding activity timestamp, written at most once per TOUCH_INTERVAL_SEC to
// keep read-heavy dashboard traffic off D1 writes.
export async function touchSession(env, sid, now = nowSec()) {
  const DB = requireDb(env);
  await DB.prepare('UPDATE auth_sessions SET last_active_at = ? WHERE sid = ? AND revoked_at = 0 AND last_active_at < ?')
    .bind(now, sid, now - TOUCH_INTERVAL_SEC).run();
}

// ---- resolution ----
// returns  { ok:true, mode:'session', userId, sid, session } | { ok:true, mode:'legacy', userId, payload }
//        | { ok:false, code, status } | null (no cookie at all)
export async function resolveSession(request, env, opts = {}) {
  const DB = requireDb(env);
  const parsed = await parseSessionCookie(env, request);
  if (!parsed) return null;
  if (parsed.kind === 'invalid') return { ok: false, code: 'AUTH_UNAUTHORIZED', status: 401 };
  if (parsed.kind === 'v1') {
    const payload = await verifySession(parsed.token, sessionSecret(env));
    if (!payload || !payload.uid) return { ok: false, code: 'AUTH_UNAUTHORIZED', status: 401 };
    // Legacy cookies carry no sid; they cannot be listed or individually
    // revoked, and honour auth_version the same way (any bump logs them out;
    // to allow that, the check is skipped when the user has no version row).
    const hasVersion = await dbFirst(DB, 'SELECT auth_version FROM auth_user_versions WHERE user_id = ?', payload.uid);
    if (hasVersion) return { ok: false, code: 'AUTH_SESSION_STALE', status: 401 };
    return { ok: true, mode: 'legacy', userId: Number(payload.uid), payload };
  }
  const v = await validateSession(env, parsed.sid, opts.now);
  if (!v.ok) return { ok: false, code: v.code, status: 401 };
  if (opts.touch !== false) await touchSession(env, parsed.sid, opts.now);
  return { ok: true, mode: 'session', userId: v.userId, sid: v.sid, session: v };
}

// ---- listing / revocation ----
export function sessionView(row, currentSid) {
  return {
    sid: row.sid,
    current: currentSid !== undefined && row.sid === currentSid,
    ip: row.ip || '',
    user_agent: row.user_agent || '',
    device: describeUserAgent(row.user_agent || ''),
    created_at: Number(row.created_at),
    last_active_at: Number(row.last_active_at),
    expires_at: Number(row.expires_at),
    revoked: Number(row.revoked_at) !== 0,
    revoked_at: Number(row.revoked_at) || null,
    revoked_reason: row.revoked_reason || '',
  };
}

export async function listSessions(env, userId, currentSid, now = nowSec()) {
  const DB = requireDb(env);
  const rows = await dbAll(DB,
    `SELECT * FROM auth_sessions WHERE user_id = ? AND revoked_at = 0 AND expires_at > ?
     ORDER BY created_at DESC, rowid DESC`, userId, now);
  return rows.map((r) => sessionView(r, currentSid));
}

// Revoke one session of `userId`. Returns { ok, current, already_revoked } or
// { ok:false, status:404 } — never touches another user's session.
export async function revokeSession(env, userId, sid, reason = 'user_revoked') {
  const DB = requireDb(env);
  if (!/^[0-9a-f]{64}$/.test(String(sid || ''))) return { ok: false, status: 404 };
  const row = await dbFirst(DB, 'SELECT user_id, revoked_at FROM auth_sessions WHERE sid = ?', sid);
  if (!row || Number(row.user_id) !== Number(userId)) return { ok: false, status: 404 };
  if (Number(row.revoked_at) !== 0) return { ok: true, already_revoked: true };
  await DB.prepare('UPDATE auth_sessions SET revoked_at = ?, revoked_reason = ? WHERE sid = ? AND user_id = ? AND revoked_at = 0')
    .bind(nowSec(), String(reason).slice(0, 64), sid, userId).run();
  return { ok: true, already_revoked: false };
}

export async function revokeOtherSessions(env, userId, keepSid, reason = 'user_revoked_others') {
  const DB = requireDb(env);
  const res = await DB.prepare(
    'UPDATE auth_sessions SET revoked_at = ?, revoked_reason = ? WHERE user_id = ? AND sid != ? AND revoked_at = 0'
  ).bind(nowSec(), reason, userId, String(keepSid || '')).run();
  return Number(res && res.meta && res.meta.changes) || 0;
}

export async function revokeAllSessions(env, userId, reason = 'all_revoked') {
  return revokeOtherSessions(env, userId, '', reason);
}

// Logout: revoke first, then clear the cookie. Idempotent (unknown sid is fine).
export async function logout(env, request) {
  const parsed = await parseSessionCookie(env, request);
  let revoked = false;
  if (parsed && parsed.kind === 'v2') {
    const owner = await dbFirst(requireDb(env), 'SELECT user_id FROM auth_sessions WHERE sid = ?', parsed.sid);
    const r = owner ? await revokeSession(env, owner.user_id, parsed.sid, 'logout') : { ok: false };
    revoked = !!(r && r.ok);
  }
  return { revoked, cookie: clearSessionCookie() };
}

// Rotation: replace the current session with a fresh sid (new cookie) while
// keeping its auth version. Used after privilege-changing operations (passkey
// registration) to make the old cookie useless even if leaked.
export async function rotateSession(env, request, reason = 'rotated') {
  const r = await resolveSession(request, env, { touch: false });
  if (!r || !r.ok || r.mode !== 'session') return { ok: false, code: (r && r.code) || 'AUTH_SESSION_REQUIRED' };
  const created = await createSession(env, r.userId, request, { now: nowSec() });
  await revokeSession(env, r.userId, r.sid, reason);
  return { ok: true, sid: created.sid, cookie: created.cookie };
}

// ---- route handlers (upstream GET /api/user/sessions, DELETE /:sid, POST revoke-others) ----
// `auth` = { ok:true, mode, userId, sid } from resolveSession (or session-handler auth).
export async function handleSessionRoutes(request, env, url, auth) {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method;
  if (!auth || !auth.ok || auth.mode !== 'session') {
    return {
      status: 403,
      body: { success: false, code: 'AUTH_SESSION_REQUIRED', message: 'a dashboard login session is required' },
    };
  }
  if (path === '/api/user/sessions' && method === 'GET') {
    const sessions = await listSessions(env, auth.userId, auth.sid);
    return { status: 200, body: { success: true, data: sessions } };
  }
  if (path === '/api/user/sessions/revoke-others' && method === 'POST') {
    const n = await revokeOtherSessions(env, auth.userId, auth.sid);
    return { status: 200, body: { success: true, data: { revoked_count: n } } };
  }
  const m = /^\/api\/user\/sessions\/([^/]+)$/.exec(path);
  if (m && method === 'DELETE') {
    const sid = decodeURIComponent(m[1]);
    if (!sid) return { status: 400, body: { success: false, code: 'AUTH_SESSION_ID_REQUIRED' } };
    const r = await revokeSession(env, auth.userId, sid, 'user_revoked');
    if (!r.ok) return { status: 404, body: { success: false, code: 'AUTH_SESSION_NOT_FOUND' } };
    const current = sid === auth.sid;
    const headers = current ? { 'set-cookie': clearSessionCookie() } : {};
    return { status: 200, body: { success: true, data: { revoked_sid: sid, current } }, headers };
  }
  return { status: 404, body: { success: false, message: 'not found' } };
}

// ---- helpers ----
export function describeUserAgent(ua) {
  const s = String(ua || '');
  const browser = /Edg\//.test(s) ? 'Edge' : /OPR\//.test(s) ? 'Opera' : /Firefox\//.test(s) ? 'Firefox'
    : /Chrome\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : /curl\//.test(s) ? 'curl'
      : /python|newapi-backtest/i.test(s) ? 'Script' : s ? 'Other' : 'Unknown';
  const os = /Windows/.test(s) ? 'Windows' : /Android/.test(s) ? 'Android' : /iPhone|iPad/.test(s) ? 'iOS'
    : /Mac OS X|Macintosh/.test(s) ? 'macOS' : /Linux/.test(s) ? 'Linux' : '';
  return os ? `${browser} · ${os}` : browser;
}
