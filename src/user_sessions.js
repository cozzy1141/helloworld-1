// src/user_sessions.js — GAP-021(new-api) server-side session management.
//
// Upstream reference: QuantumNous/new-api @185e1e5
//   router/api-router.go        (auth/refresh, auth/logout, user/sessions/*)
//   controller/auth_session.go  (RefreshToken / Logout / GetSessions ...)
//   service/auth_session.go     (session inventory + version checks)
//
// The v1 signed cookie (`newapi_session`) remains the wire format so older
// clients and tests/backtest.py keep working. For sessions created here it
// additionally carries `sid` + `av` (users.auth_version at issuance), which
// are verified against the D1 `sessions` row. Hot requests read the session
// from the GAP-050 KV cache; only a revocation/write touches D1.

import { cookieHeader, clearCookieHeader, readCookie, signSession, verifySession } from './lib.js';
import {
  dbAll, dbFirst, dbRun, requireDb, randomId, nowSec, toInt,
  clientIp, userAgent,
} from './auth/shared.js';
import {
  cacheGet, cachePut, cacheDelete, kvFor, invalidateUserForDB, CACHE_KEYS,
} from './hotpath_cache.js';
import { jwtSecret } from './jwt_secret.js';

export const SESSION_TTL = 30 * 86400;      // upstream SessionMaxAge
export const SESSION_IDLE_TTL = 30 * 86400; // idle expiry recorded in last_active
export const SESSION_TOUCH_INTERVAL = 300;  // at most one D1 write per 5 minutes
const CACHE_TTL = 300;

const V2_COOKIE = /^[0-9a-f]{64}\./;
const DENY = (code, status = 401, message = 'unauthorized') => ({
  ok: false, code, status, message,
});
const OK = (extra = {}) => ({ ok: true, ...extra });

function secret(env) { return jwtSecret(env); }
function cacheKey(sid) { return CACHE_KEYS.session(sid); }
function cache(env, DB) { return (env && env.KV) || kvFor(DB); }

// `users.auth_version` is the authoritative version (GAP-030 added the column).
// Older fixtures only have auth_user_versions, so fall back to that table.
export async function readAuthVersion(DB, userId) {
  const user = await dbFirst(DB, 'SELECT auth_version FROM users WHERE id = ?', userId);
  if (user && Number.isFinite(Number(user.auth_version))) return Number(user.auth_version) || 1;
  const legacy = await dbFirst(DB, 'SELECT auth_version FROM auth_user_versions WHERE user_id = ?', userId);
  return Number(legacy && legacy.auth_version) || 1;
}

// ---- create / cache --------------------------------------------------------

export async function createSession(env, userId, request, options = {}) {
  const DB = requireDb(env);
  const now = toInt(options.now) || nowSec();
  const sid = randomId(32);
  const av = toInt(options.authVersion) || await readAuthVersion(DB, userId);
  await dbRun(
    DB,
    `INSERT INTO sessions
       (sid, user_id, ip, ua, created_at, last_active, revoked, auth_version)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
    sid, Number(userId), clientIp(request), userAgent(request), now, now, av
  );
  const info = {
    sid, userId: Number(userId), av, currentAv: av, revoked: 0,
    createdAt: now, lastActive: now,
  };
  await cachePut(cache(env, DB), cacheKey(sid), info, CACHE_TTL);
  const token = await signSession(userId, secret(env), options.maxAge || SESSION_TTL, { sid, av });
  return { sid, av, token, cookie: cookieHeader(token, options.maxAge || SESSION_TTL) };
}

async function putCached(env, DB, info) {
  await cachePut(cache(env, DB), cacheKey(info.sid), info, CACHE_TTL);
}

async function dropCached(env, DB, sid) {
  await cacheDelete(cache(env, DB), cacheKey(sid));
}

// Best-effort bulk invalidation used by password/auth-version changes. It is
// a write path, so enumerating the user's session keys is acceptable here.
export async function invalidateUserSessionCache(DB, userId, KV) {
  const kv = KV || kvFor(DB);
  try {
    const rows = await dbAll(DB, 'SELECT sid FROM sessions WHERE user_id = ?', userId);
    for (const row of rows) await cacheDelete(kv, cacheKey(row.sid));
  } catch { /* sessions table not installed on this deployment */ }
}

// ---- verify ----------------------------------------------------------------

async function validateIdentity(env, payload, options = {}) {
  const DB = requireDb(env);
  const sid = String(payload.sid || '');
  const key = cacheKey(sid);
  const now = nowSec();
  let info = await cacheGet(cache(env, DB), key);
  if (!info || Number(info.userId) !== Number(payload.uid) || Number(info.revoked)) {
    info = null;
    if (!info) {
      let row = null;
      try {
        row = await dbFirst(
          DB,
          `SELECT sid, user_id, ip, ua, created_at, last_active, revoked, auth_version
             FROM sessions WHERE sid = ?`,
          sid
        );
      } catch { return DENY('AUTH_UNAUTHORIZED', 401, 'session store unavailable'); }
      if (!row) return DENY('AUTH_UNAUTHORIZED', 401, 'session not found');
      const currentAv = await readAuthVersion(DB, row.user_id);
      info = {
        sid, userId: Number(row.user_id), av: Number(row.auth_version) || currentAv,
        currentAv, revoked: Number(row.revoked) || 0,
        createdAt: Number(row.created_at) || 0, lastActive: Number(row.last_active) || 0,
        ip: row.ip || '', ua: row.ua || '',
      };
      await putCached(env, DB, info);
    }
  }
  if (info.revoked) return DENY('AUTH_SESSION_REVOKED', 401, 'session revoked');
  if (Number(payload.uid) !== info.userId) return DENY('AUTH_UNAUTHORIZED');
  // A password change advances the *current* session row in place (upstream
  // AdvanceCurrentSessionToUserVersion), so an older token for that same sid
  // is allowed only while its pinned version is not above the row/user.
  const pinned = Number(payload.av) || 1;
  if (pinned > Number(info.av || 1)) return DENY('AUTH_SESSION_STALE', 401, 'session version mismatch');
  if (Number(info.currentAv || info.av || 1) !== Number(info.av || 1)) {
    return DENY('AUTH_SESSION_STALE', 401, 'auth version mismatch');
  }
  if (info.createdAt && info.createdAt + SESSION_IDLE_TTL < now) return DENY('AUTH_SESSION_EXPIRED', 401, 'session expired');
  if (info.lastActive && info.lastActive + SESSION_IDLE_TTL < now) return DENY('AUTH_SESSION_EXPIRED', 401, 'session expired');
  if (options.touch !== false && now - info.lastActive >= SESSION_TOUCH_INTERVAL) {
    try {
      await dbRun(DB, 'UPDATE sessions SET last_active = ? WHERE sid = ? AND revoked = 0', now, sid);
      info.lastActive = now;
      await putCached(env, DB, info);
    } catch { /* best effort: activity timestamp is not security critical */ }
  }
  return OK({ kind: 'session', userId: info.userId, sid, av: Number(info.av), session: info });
}

// Returns null when the cookie isn't a sid-bearing JWT (v1/2FA/v2 cookies are
// handled by the legacy resolvers), otherwise a verdict object.
export async function identifySession(env, token, options = {}) {
  if (!token || V2_COOKIE.test(token)) return null;
  const payload = await verifySession(token, secret(env));
  if (!payload || !payload.uid) return null;
  if (!payload.sid) {
    // GAP-029: an unsigned v1 cookie carries only a second-resolution `iat`.
    // The same `<=` rule as index.js::resolveCurrentUser applies here: a
    // password / 2FA / passkey change invalidates every session issued before
    // (or in the same second as) the auth-version bump. Without this check the
    // legacy fast path returns `ok` before index.js can compare timestamps.
    try {
      const versionRow = await dbFirst(
        requireDb(env),
        'SELECT auth_version, updated_at FROM auth_user_versions WHERE user_id = ?',
        payload.uid
      );
      if (versionRow && Number(payload.iat || 0) <= Number(versionRow.updated_at || 0)) {
        return DENY('AUTH_SESSION_STALE', 401, 'auth version bumped');
      }
    } catch { /* pre-migration database: no version table yet */ }
    return OK({ kind: 'legacy', userId: Number(payload.uid), payload });
  }
  return await validateIdentity(env, payload, options);
}

export async function resolveFromRequest(env, request, options = {}) {
  const token = readCookie(request, 'newapi_session');
  return await identifySession(env, token, options);
}

// ---- write paths -----------------------------------------------------------

export async function revokeSessionById(env, userId, sid, reason = 'logout') {
  const DB = requireDb(env);
  const row = await dbFirst(DB, 'SELECT user_id, revoked FROM sessions WHERE sid = ?', sid);
  if (!row || Number(row.user_id) !== Number(userId)) return DENY('AUTH_UNAUTHORIZED', 404, 'session not found');
  if (!Number(row.revoked)) {
    await dbRun(DB, 'UPDATE sessions SET revoked = 1 WHERE sid = ? AND user_id = ?', sid, userId);
  }
  await dropCached(env, DB, sid);
  return OK({ sid, alreadyRevoked: !!Number(row.revoked), reason });
}

export async function revokeAllUserSessions(env, userId, reason = 'auth_version_changed', exceptSid = null) {
  const DB = requireDb(env);
  let rows = [];
  try {
    rows = exceptSid
      ? await dbAll(DB, 'SELECT sid FROM sessions WHERE user_id = ? AND revoked = 0 AND sid != ?', userId, exceptSid)
      : await dbAll(DB, 'SELECT sid FROM sessions WHERE user_id = ? AND revoked = 0', userId);
    if (exceptSid) {
      await dbRun(DB, 'UPDATE sessions SET revoked = 1 WHERE user_id = ? AND revoked = 0 AND sid != ?', userId, exceptSid);
    } else {
      await dbRun(DB, 'UPDATE sessions SET revoked = 1 WHERE user_id = ? AND revoked = 0', userId);
    }
    for (const row of rows) await dropCached(env, DB, row.sid);
  } catch { /* no sessions table on older deployments */ }
  // GAP-050 user cache also holds auth_version-derived permissions.
  try { await invalidateUserForDB(DB, userId); } catch { /* optional */ }
  return OK({ revoked: rows.length, reason });
}

export async function listUserSessions(env, userId, currentSid = '') {
  const DB = requireDb(env);
  const rows = await dbAll(
    DB,
    `SELECT sid, user_id, ip, ua, created_at, last_active, revoked, auth_version
       FROM sessions WHERE user_id = ? ORDER BY created_at DESC, sid DESC LIMIT 100`,
    userId
  );
  return rows.map((row) => ({
    sid: row.sid,
    user_id: Number(row.user_id),
    ip: row.ip || '',
    ua: row.ua || '',
    user_agent: row.ua || '',
    created_at: Number(row.created_at) || 0,
    last_active: Number(row.last_active) || 0,
    revoked: !!Number(row.revoked),
    auth_version: Number(row.auth_version) || 1,
    current: row.sid === currentSid,
  }));
}

// Password/security change. Caller bumps users.auth_version first; the
// session that performed the change is advanced (kept alive with the new
// version), all other sessions are revoked — matching upstream semantics.
export async function advanceCurrentSession(env, request, userId, options = {}) {
  const DB = requireDb(env);
  const resolved = await resolveFromRequest(env, request, { touch: false });
  const currentSid = resolved && resolved.ok && resolved.kind === 'session' ? resolved.sid : null;
  await revokeAllUserSessions(env, userId, options.reason || 'password_change', currentSid);
  const av = await readAuthVersion(DB, userId);
  if (!currentSid) return OK({ sid: null, av, cookie: null });
  await dbRun(DB, 'UPDATE sessions SET auth_version = ? WHERE sid = ? AND user_id = ? AND revoked = 0', av, currentSid, userId);
  const info = {
    sid: currentSid, userId: Number(userId), av, currentAv: av, revoked: 0,
    createdAt: resolved.session.createdAt, lastActive: resolved.session.lastActive,
    ip: resolved.session.ip || '', ua: resolved.session.ua || '',
  };
  await putCached(env, DB, info);
  const token = await signSession(userId, secret(env), SESSION_TTL, { sid: currentSid, av });
  return OK({ sid: currentSid, av, token, cookie: cookieHeader(token) });
}

// ---- token endpoints -------------------------------------------------------

export async function refreshSession(env, request) {
  const resolved = await resolveFromRequest(env, request, { touch: false });
  if (!resolved) return DENY('AUTH_UNAUTHORIZED', 401, 'session cookie required');
  if (!resolved.ok) return resolved;
  const userId = Number(resolved.userId);
  const user = await dbFirst(requireDb(env), 'SELECT id, status FROM users WHERE id = ?', userId);
  if (!user || Number(user.status) !== 1) return DENY('AUTH_UNAUTHORIZED', 401, 'user unavailable');
  const issued = await createSession(env, userId, request);
  if (resolved.kind === 'session') {
    await revokeSessionById(env, userId, resolved.sid, 'refresh');
  }
  return OK({
    userId, sid: issued.sid, av: issued.av, token: issued.token,
    cookie: issued.cookie, previousSid: resolved.sid || null,
  });
}

export async function logoutSession(env, request) {
  const resolved = await resolveFromRequest(env, request, { touch: false });
  if (resolved && resolved.ok && resolved.kind === 'session') {
    await revokeSessionById(env, resolved.userId, resolved.sid, 'logout');
    return OK({ sid: resolved.sid, cookie: clearCookieHeader() });
  }
  return OK({ sid: null, cookie: clearCookieHeader() });
}

// Router-facing handlers. `sub` is the path below /api/user/ (already
// stripPrefix'd by the caller). Returned objects are serialized by index.js.
export async function handleSessionRoute(request, env, sub, resolved = null) {
  const method = (request.method || 'GET').toUpperCase();
  const path = String(sub || '').replace(/\/+$/, '') || 'sessions';

  if (path === 'auth/refresh' && method === 'POST') {
    const result = await refreshSession(env, request);
    if (!result.ok) return { status: result.status, body: { success: false, message: result.message, error: result.code } };
    return {
      status: 200,
      headers: { 'set-cookie': result.cookie },
      body: {
        success: true, message: '',
        data: {
          access_token: result.token, token_type: 'Bearer',
          session: { sid: result.sid, av: result.av },
          user: { id: result.userId },
        },
      },
    };
  }

  if (path === 'auth/logout' && method === 'POST') {
    const result = await logoutSession(env, request);
    return {
      status: 200,
      headers: { 'set-cookie': result.cookie },
      body: { success: true, message: '', data: { sid: result.sid, revoked: !!result.sid } },
    };
  }

  // Session inventory endpoints only accept the server-backed session cookie;
  // PATs are rejected upstream with AUTH_SESSION_REQUIRED.
  const identity = resolved || await resolveFromRequest(env, request, { touch: false });
  if (!identity || !identity.ok || identity.kind !== 'session') {
    return { status: 403, body: { success: false, message: 'session cookie required', error: 'AUTH_SESSION_REQUIRED' } };
  }
  const userId = Number(identity.userId);

  if (path === 'sessions' && method === 'GET') {
    return {
      status: 200,
      body: { success: true, message: '', data: await listUserSessions(env, userId, identity.sid) },
    };
  }
  if (path === 'sessions/revoke-others' && method === 'POST') {
    const result = await revokeAllUserSessions(env, userId, 'revoke_others', identity.sid);
    return { status: 200, body: { success: true, message: '', data: { revoked: result.revoked, current_sid: identity.sid } } };
  }
  const match = path.match(/^sessions\/([^/]+)$/);
  if (match && method === 'DELETE') {
    const sid = decodeURIComponent(match[1]);
    const result = await revokeSessionById(env, userId, sid, 'user_revoke');
    if (!result.ok) return { status: result.status, body: { success: false, message: result.message, error: result.code } };
    const headers = sid === identity.sid ? { 'set-cookie': clearCookieHeader() } : undefined;
    return { status: 200, headers, body: { success: true, message: '', data: { sid, revoked: true } } };
  }
  return { status: 404, body: { success: false, message: 'not found', error: 'NOT_FOUND' } };
}
