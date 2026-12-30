// newapi · iteration G · Passkey / WebAuthn routes (upstream controller/passkey.go).
//
// Flow model (upstream auth_flow equivalent):
//   begin  -> validate rate limit + enabled -> create one-time flow (challenge,
//             rpId, purpose, user binding) -> return { flow_token, expires_at,
//             options, rp_ids }
//   finish -> consume flow (single-use conditional DELETE) -> verify with
//             webauthn.js against the *stored* challenge -> mutate DB.
//
// Routes (names align with upstream; the handlers also accept the
// GET/PUT style of the CF dashboard's existing /api/user/* surface):
//   POST   /api/user/passkey/login/begin        (anonymous)  -> { publicKey, flow_token }
//   POST   /api/user/passkey/login/finish       (anonymous)  -> login cookie
//   POST   /api/user/login/passkey/begin        alias of the above (upstream name)
//   POST   /api/user/login/passkey/finish       alias
//   GET    /api/user/passkey                    (session)    -> { enabled, last_used_at, name }
//   POST   /api/user/passkey/register/begin     (session)    -> { publicKey, flow_token }
//   POST   /api/user/passkey/register/finish    (session)    -> rotated session cookie
//   DELETE /api/user/passkey                    (session)    -> removed + auth_version bump
//   POST   /api/user/passkey/verify/begin|finish (session)   -> step-up proof (optional)
// The module returns plain { status, body, headers } objects so the caller (or
// index.js later) decides how to serialise them; nothing here writes a Response.

import { b64urlEncode, dbFirst, nowSec as libNowSec, randomBytes, randomId, requireDb, sha256Hex, utf8, sqlArgs } from './shared.js';

// Time is always a sync integer here; libNowSec is sync, the guard only keeps a
// mistaken async replacement from binding a Promise into SQL.
function nowSec() { const v = libNowSec(); return typeof v === 'number' ? v : Math.floor(Date.now() / 1000); }
import { AUTH_SCHEMA } from './schema.js';
import { verifyRegistrationResponse, verifyAuthenticationResponse } from './webauthn.js';
import { expandDomainSettings } from './passkey_domains.js';
import {
  createSession, rotateSession, bumpAuthVersion, revokeAllSessions, resolveSession, sessionStoreAvailable,
} from './session.js';
import { jwtSecret } from '../jwt_secret.js';

export const FLOW_TTL_SEC = 300;
export const LOGIN_FLOW_TTL_SEC = 300;
export const MAX_FLOWS_PER_USER = 5;
export const ROUTE_PREFIX = '/api/user/passkey';

// ---- settings ----
export function parsePasskeyDomains(value) {
  const items = Array.isArray(value) ? value : String(value ?? '').split(/[\s,]+/);
  const out = [];
  for (const raw of items) {
    const s = String(raw || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(s)) continue;
    if (s.length > 253) continue;
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

export function loadPasskeyConfig(env, request) {
  // PasskeySettings.Enabled (upstream option). Default: enabled.
  const enabled = String(env.PASSKEY_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
  let host = '';
  try { host = new URL(request.url).hostname.toLowerCase(); } catch { /* ignore */ }
  const domains = parsePasskeyDomains(env.PASSKEY_DOMAINS || env.PASSKEY_RP_DOMAINS || '');
  const rpIds = domains.length ? domains : (host ? [host] : []);
  // The default relying party is the request host when it is covered, else the
  // first configured domain (and the client must ask for one in rp_ids).
  const rpId = rpIds.includes(host) ? host : (rpIds[0] || '');
  const rpName = String(env.APP_NAME || env.PASSKEY_RP_NAME || 'NewAPI');
  const origins = String(env.PASSKEY_ORIGINS || '').split(/[\s,]+/).filter(Boolean);
  return { enabled, rpId, rpIds, rpName, origins };
}

function rpAllowed(cfg, rpId) {
  const id = String(rpId || '').toLowerCase();
  return !!id && (cfg.rpIds.includes(id) || cfg.rpIds.some((d) => id.endsWith(`.${d}`)));
}

export function passkeySettingsSnapshot(env = {}) {
  return { enabled: String(env.PASSKEY_ENABLED ?? 'true').trim().toLowerCase() !== 'false' };
}

// ---- storage ----
export async function ensurePasskeySchema(env) {
  const DB = requireDb(env);
  await DB.batch(AUTH_SCHEMA.filter((s) => s.includes('auth_passkeys') || s.includes('auth_flows')).map((s) => DB.prepare(s)));
}

export async function getPasskeyByUser(env, userId) {
  return dbFirst(requireDb(env), 'SELECT * FROM auth_passkeys WHERE user_id = ?', userId);
}

export async function getPasskeyByCredentialId(env, credentialId) {
  return dbFirst(requireDb(env), 'SELECT * FROM auth_passkeys WHERE credential_id = ?', String(credentialId));
}

export async function countPasskeys(env) {
  const row = await dbFirst(requireDb(env), 'SELECT COUNT(*) AS n FROM auth_passkeys');
  return Number(row && row.n) || 0;
}

// Single-use flow: the conditional DELETE returning the row is the cross-request
// lock. A second finish with the same token sees no row and fails.
async function consumeFlow(DB, tokenHash, now) {
  // An EXACT consume: one row, matched by hash and not yet expired.
  return DB.prepare('DELETE FROM auth_flows WHERE token_hash = ? AND expires_at > ? RETURNING *')
    .bind(...sqlArgs([tokenHash, Math.trunc(now)])).first();
}

async function createFlow(env, purpose, req, { ttl = FLOW_TTL_SEC } = {}) {
  const DB = requireDb(env);
  const token = randomId(32);
  const now = nowSec();
  const tokenHash = await sha256Hex(token);
  // Cap outstanding flows per user / per credential to bound table growth.
  if (req.userId) {
    await DB.prepare('DELETE FROM auth_flows WHERE user_id = ? AND purpose = ? AND created_at < ?')
      .bind(...sqlArgs([Number(req.userId), purpose, Math.trunc(now - ttl)])).run();
    await DB.prepare(
      `DELETE FROM auth_flows WHERE token_hash IN (
         SELECT token_hash FROM auth_flows WHERE user_id = ? AND purpose = ?
         ORDER BY created_at DESC LIMIT -1 OFFSET ?)`,
    ).bind(...sqlArgs([Number(req.userId), purpose, Math.max(0, MAX_FLOWS_PER_USER - 1)])).run();
  }
  const tail = [
    req.userHandle || '', JSON.stringify(req.allowedCreds || []), req.rpId, req.challenge,
    req.scope || '', JSON.stringify(req.context || {}), Math.trunc(now), Math.trunc(now + ttl),
  ];
  if (req.userId != null) {
    await DB.prepare(
      `INSERT INTO auth_flows (token_hash, purpose, user_id, user_handle, allowed_creds, rp_id, challenge, scope, context_json, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(...sqlArgs([tokenHash, purpose, Number(req.userId), ...tail])).run();
  } else {
    await DB.prepare(
      `INSERT INTO auth_flows (token_hash, purpose, user_id, user_handle, allowed_creds, rp_id, challenge, scope, context_json, created_at, expires_at)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(...sqlArgs([tokenHash, purpose, ...tail])).run();
  }
  return { token, expires_at: now + ttl };
}

function userHandleFor(userId) { return b64urlEncode(utf8(String(userId))); }

// ---- routes ----
// ctx = { user?: row|null }  the session-resolved user (null for anonymous).
export async function handlePasskeyRoutes(request, env, url, ctx = {}) {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  // Callers may pass only a URL; fall back to it for the method.
  const method = String(request.method || (url && url.method) || 'GET').toUpperCase();
  // The HTTP adapter loads PasskeySettings from the D1 options table once per
  // request; direct callers keep the legacy env-derived config.
  let cfg = ctx.passkeyConfig || loadPasskeyConfig(env, request);
  // Option-table settings (/api/option/passkey/domains) take effect when
  // the caller provides them; the adapter loads them once per request.
  if (ctx.domains) cfg = expandDomainSettings(cfg, { ...ctx.domains, serverAddress: ctx.serverAddress || '' });
  const user = ctx.user || null;
  const route = `${method} ${path}`;

  if (route === 'POST /api/user/passkey/login/begin' || route === 'POST /api/user/login/passkey/begin') {
    return loginBegin(env, request, cfg);
  }
  if (route === 'POST /api/user/passkey/login/finish' || route === 'POST /api/user/login/passkey/finish') {
    return loginFinish(env, request, cfg);
  }
  // Upstream: GET /api/user/passkey/login/begin -> { rp_ids } for the client to
  // choose which configured domain to use.
  if (route === 'GET /api/user/passkey/login/begin') {
    return { status: 200, body: { success: true, data: { rp_ids: cfg.rpIds, enabled: cfg.enabled } } };
  }
  if (route === 'GET /api/user/passkey') {
    if (!user) return { status: 401, body: { success: false, code: 'AUTH_UNAUTHORIZED' } };
    const pk = await getPasskeyByUser(env, user.id);
    return { status: 200, body: { success: true, data: { enabled: !!pk, last_used_at: pk ? Number(pk.last_used_at) || null : null, name: pk ? pk.name : '', created_at: pk ? Number(pk.created_at) : null } } };
  }
  if (route === 'POST /api/user/passkey/register/begin') {
    // Upstream requires a step-up proof here. Without a session store there is
    // nothing to bind a proof to yet (legacy cookie model); with one, the route
    // adapter in passkey_http.js has already consumed the proof.
    return registerBegin(env, request, cfg, user);
  }
  if (route === 'POST /api/user/passkey/register/finish') {
    const body = await readJson(request);
    return registerFinish(env, request, cfg, user, body);
  }
  if (route === 'DELETE /api/user/passkey') return removePasskey(env, user);
  if (route === 'POST /api/user/passkey/verify/begin') return stepUpBegin(env, request, cfg, user);
  if (route === 'POST /api/user/passkey/verify/finish') {
    const body = await readJson(request);
    return stepUpFinish(env, request, cfg, user, body);
  }
  return { status: 404, body: { success: false, message: 'not found' } };
}

async function loginBegin(env, request, cfg) {
  if (!cfg.enabled) return { status: 403, body: { success: false, code: 'PASSKEY_DISABLED', message: 'Passkey login is disabled' } };
  const body = await readJson(request);
  const requested = String(body.rp_id || '').trim().toLowerCase();
  const rpId = requested || cfg.rpId;
  if (!rpAllowed(cfg, rpId)) return { status: 400, body: { success: false, code: 'PASSKEY_RP_ID_INVALID', message: 'rp_id is not configured' } };
  const challenge = b64urlEncode(randomBytes(32));
  // Passkey login is enabled only after any user has registered; a discoverable
  // login with no credentials would otherwise always fail with a confusing 401.
  const anyRegistered = (await countPasskeys(env)) > 0;
  if (!anyRegistered) return { status: 400, body: { success: false, code: 'PASSKEY_NOT_REGISTERED', message: 'No passkey has been registered' } };
  const flow = await createFlow(env, 'passkey_login', { rpId, challenge }, { ttl: LOGIN_FLOW_TTL_SEC });
  return {
    status: 200,
    body: {
      success: true,
      data: {
        flow_token: flow.token,
        expires_at: flow.expires_at,
        rp_ids: cfg.rpIds,
        publicKey: {
          rpId,
          challenge,
          timeout: LOGIN_FLOW_TTL_SEC * 1000,
          userVerification: 'required',
          // Empty allowCredentials = discoverable / resident key mediation.
          allowCredentials: [],
        },
      },
    },
  };
}

async function loginFinish(env, request, cfg) {
  if (!cfg.enabled) return { status: 403, body: { success: false, code: 'PASSKEY_DISABLED' } };
  const body = await readJson(request);
  const flowToken = String(body.flow_token || '');
  if (!/^[0-9a-f]{64}$/.test(flowToken)) return { status: 400, body: { success: false, code: 'AUTH_FLOW_INVALID' } };
  const DB = requireDb(env);
  const flow = await consumeFlow(DB, await sha256Hex(flowToken), nowSec());
  if (!flow || flow.purpose !== 'passkey_login') return { status: 400, body: { success: false, code: 'AUTH_FLOW_INVALID', message: 'login flow is invalid or expired' } };
  // Upstream finish bodies carry { credential: { id } }; the raw id is the
  // same base64url string as the stored credential_id.
  const credId = String(body.credential_id || body.rawId || body.id || '');
  if (!credId || credId.length > 1366) return { status: 400, body: { success: false, code: 'PASSKEY_CREDENTIAL_INVALID' } };
  const pk = await getPasskeyByCredentialId(env, credId);
  if (!pk) return { status: 401, body: { success: false, code: 'PASSKEY_NOT_REGISTERED' } };
  if (pk.rp_id !== flow.rp_id) return { status: 401, body: { success: false, code: 'PASSKEY_RP_MISMATCH' } };
  const result = await verifyAuthenticationResponse(
    { authenticatorData: body.authenticatorData, clientDataJSON: body.clientDataJSON, signature: body.signature, userHandle: body.userHandle },
    { credentialId: pk.credential_id, publicKey: pk.public_key, alg: pk.alg, signCount: pk.sign_count },
    { expectedChallenge: flow.challenge, rpId: flow.rp_id, origins: cfg.origins, requireUV: true, allowedHandle: userHandleFor(pk.user_id) },
  );
  if (!result.ok) return { status: 401, body: { success: false, code: 'PASSKEY_ASSERTION_FAILED', message: result.error } };

  const userRow = await DB.prepare('SELECT id, status, username FROM users WHERE id = ?').bind(pk.user_id).first();
  if (!userRow || Number(userRow.status) !== 1) return { status: 403, body: { success: false, code: 'USER_DISABLED' } };
  await DB.batch([
    DB.prepare('UPDATE auth_passkeys SET sign_count = ?, last_used_at = ? WHERE credential_id = ? AND sign_count <= ?')
      .bind(result.newSignCount, nowSec(), pk.credential_id, pk.sign_count),
    // Detect a concurrent assertion that already advanced the counter: the
    // conditional update above would change 0 rows. Re-check and refuse.
  ]);
  const after = await getPasskeyByCredentialId(env, credId);
  if (Number(after.sign_count) !== result.newSignCount) {
    return { status: 401, body: { success: false, code: 'PASSKEY_COUNTER_RACE' } };
  }
  // Session cookie: upstream issues its registry session (sid.sig); when the
  // store is not deployed we issue the project's pre-session cookie, which the
  // existing currentUser() already understands.
  const issued = await issueLoginCookie(env, request, userRow);
  return {
    status: 200,
    headers: { 'set-cookie': issued.cookie },
    body: { success: true, message: '登录成功', data: { id: userRow.id, username: userRow.username, sid: issued.sid || undefined } },
  };
}

async function issueLoginCookie(env, request, user) {
  if (await sessionStoreAvailable(env)) {
    const session = await createSession(env, user.id, request);
    return { cookie: session.cookie, sid: session.sid };
  }
  const { signSession, cookieHeader } = await import('../lib.js');
  const token = await signSession(user.id, jwtSecret(env));
  return { cookie: cookieHeader(token), sid: null };
}

async function registerBegin(env, request, cfg, user) {
  if (!user) return { status: 401, body: { success: false, code: 'AUTH_UNAUTHORIZED' } };
  if (!cfg.enabled) return { status: 403, body: { success: false, code: 'PASSKEY_DISABLED' } };
  const body = await readJson(request);
  const requested = String(body.rp_id || '').trim().toLowerCase();
  const rpId = requested || cfg.rpId;
  if (!rpAllowed(cfg, rpId)) return { status: 400, body: { success: false, code: 'PASSKEY_RP_ID_INVALID' } };
  const existing = await getPasskeyByUser(env, user.id);
  const challenge = b64urlEncode(randomBytes(32));
  const handle = userHandleFor(user.id);
  const flow = await createFlow(env, 'passkey_register', {
    userId: user.id, rpId, challenge, userHandle: handle,
    allowedCreds: existing ? [existing.credential_id] : [],
  });
  return {
    status: 200,
    body: {
      success: true,
      data: {
        flow_token: flow.token,
        expires_at: flow.expires_at,
        // Upstream rotates the session after a new passkey; the client echoes
        // this token on finish and receives the rotated cookie.
        publicKey: {
          rp: { id: rpId, name: cfg.rpName },
          user: { id: handle, name: String(user.username || String(user.id)), displayName: String(user.username || String(user.id)) },
          challenge,
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
          timeout: FLOW_TTL_SEC * 1000,
          attestation: 'none',
          authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
          excludeCredentials: existing ? [{ type: 'public-key', id: existing.credential_id }] : [],
        },
      },
    },
  };
}

async function registerFinish(env, request, cfg, user, body) {
  if (!user) return { status: 401, body: { success: false, code: 'AUTH_UNAUTHORIZED' } };
  const flowToken = String(body.flow_token || '');
  if (!/^[0-9a-f]{64}$/.test(flowToken)) return { status: 400, body: { success: false, code: 'AUTH_FLOW_INVALID' } };
  const DB = requireDb(env);
  const flow = await consumeFlow(DB, await sha256Hex(flowToken), nowSec());
  if (!flow || flow.purpose !== 'passkey_register' || Number(flow.user_id) !== Number(user.id)) {
    return { status: 400, body: { success: false, code: 'AUTH_FLOW_INVALID', message: 'registration flow is invalid or expired' } };
  }
  const result = await verifyRegistrationResponse(
    { attestationObject: body.attestationObject, clientDataJSON: body.clientDataJSON },
    { expectedChallenge: flow.challenge, rpId: flow.rp_id, origins: cfg.origins, requireUV: true, allowedAlgs: [-7, -257] },
  );
  if (!result.ok) return { status: 400, body: { success: false, code: 'PASSKEY_REGISTRATION_FAILED', message: result.error } };
  const cred = result.credential;
  const now = nowSec();
  const transports = Array.isArray(body.transports) ? body.transports.filter((t) => typeof t === 'string').slice(0, 8).join(',') : '';
  const name = String(body.name || '').slice(0, 64);
  // Replace an existing passkey only after the new one verified (upstream keeps
  // at most one credential per user).
  await DB.batch([
    DB.prepare('DELETE FROM auth_passkeys WHERE user_id = ?').bind(...sqlArgs([user.id])),
    DB.prepare(
      `INSERT INTO auth_passkeys (user_id, credential_id, public_key, alg, sign_count, user_handle, rp_id, transports, backup_eligible, backup_state, aaguid, name, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(...sqlArgs([user.id, cred.credentialId, cred.publicKey, cred.alg, cred.signCount === undefined ? 0 : cred.signCount, flow.user_handle, flow.rp_id,
      transports, cred.backupEligible, cred.backupState, cred.aaguid, name, now, 0])),
  ]);
  // Upstream: AdvanceCurrentSessionToUserVersion("passkey_registered") — every
  // other session is invalidated and this one is rotated.
  await bumpAuthVersion(env, user.id);
  const hasStore = await sessionStoreAvailable(env);
  if (!hasStore) {
    // Legacy cookie model: the cookie is unchanged, so nothing is logged out.
    return { status: 200, body: { success: true, message: 'Passkey 已注册', data: { enabled: true, attestation: cred.attestationType } } };
  }
  const rotated = await rotateSession(env, request, 'passkey_registered');
  return {
    status: 200,
    headers: rotated.ok ? { 'set-cookie': rotated.cookie } : {},
    body: { success: true, message: 'Passkey 已注册', data: { enabled: true, attestation: cred.attestationType } },
  };
}

async function removePasskey(env, user) {
  if (!user) return { status: 401, body: { success: false, code: 'AUTH_UNAUTHORIZED' } };
  const DB = requireDb(env);
  const pk = await getPasskeyByUser(env, user.id);
  if (!pk) return { status: 404, body: { success: false, code: 'PASSKEY_NOT_FOUND' } };
  await DB.prepare('DELETE FROM auth_passkeys WHERE user_id = ?').bind(user.id).run();
  // Removing a login factor is a security change: log out everywhere (only
  // meaningful when the session store is deployed; the legacy cookie model
  // already validates auth_version on every request).
  await bumpAuthVersion(env, user.id);
  if (await sessionStoreAvailable(env)) await revokeAllSessions(env, user.id, 'passkey_deleted');
  return { status: 200, body: { success: true, message: 'Passkey 已删除', data: { enabled: false } } };
}

// Admin: upstream DELETE /api/user/:id/reset_passkey. `operator` must pass
// authz.canManageTarget; the caller (index.js) enforces that before calling.
export async function resetUserPasskey(env, userId) {
  const DB = requireDb(env);
  const pk = await getPasskeyByUser(env, userId);
  if (!pk) return { ok: false, status: 404, code: 'PASSKEY_NOT_REGISTERED', message: 'No Passkey is registered.' };
  await DB.prepare('DELETE FROM auth_passkeys WHERE user_id = ?').bind(userId).run();
  const version = await bumpAuthVersion(env, userId);
  const revoked = await revokeAllSessions(env, userId, 'admin_passkey_reset');
  return { ok: true, authVersion: version, revoked };
}

// Step-up: a fresh passkey assertion that proves presence of the account holder
// for an operation bound to (scope, context). The caller stores the proof
// (e.g. in the session row's context) and consumes it once.
async function stepUpBegin(env, request, cfg, user) {
  if (!user) return { status: 401, body: { success: false, code: 'AUTH_UNAUTHORIZED' } };
  const body = await readJson(request);
  const scope = String(body.scope || '').slice(0, 64);
  if (!scope) return { status: 400, body: { success: false, code: 'VERIFY_SCOPE_REQUIRED' } };
  const pk = await getPasskeyByUser(env, user.id);
  if (!pk) return { status: 400, body: { success: false, code: 'PASSKEY_NOT_REGISTERED' } };
  const challenge = b64urlEncode(randomBytes(32));
  const context = body.context && typeof body.context === 'object' ? body.context : {};
  const contextHash = await sha256Hex(JSON.stringify(sortKeys(context)));
  const flow = await createFlow(env, 'passkey_stepup', { userId: user.id, rpId: pk.rp_id, challenge, scope, context: { hash: contextHash } });
  return {
    status: 200,
    body: {
      success: true,
      data: {
        flow_token: flow.token,
        publicKey: {
          rpId: pk.rp_id, challenge, timeout: FLOW_TTL_SEC * 1000, userVerification: 'required',
          allowCredentials: [{ type: 'public-key', id: pk.credential_id }],
        },
      },
    },
  };
}

async function stepUpFinish(env, request, cfg, user, body) {
  if (!user) return { status: 401, body: { success: false, code: 'AUTH_UNAUTHORIZED' } };
  const flowToken = String(body.flow_token || '');
  if (!/^[0-9a-f]{64}$/.test(flowToken)) return { status: 400, body: { success: false, code: 'AUTH_FLOW_INVALID' } };
  const DB = requireDb(env);
  const flow = await consumeFlow(DB, await sha256Hex(flowToken), nowSec());
  if (!flow || flow.purpose !== 'passkey_stepup' || Number(flow.user_id) !== Number(user.id)) {
    return { status: 400, body: { success: false, code: 'AUTH_FLOW_INVALID' } };
  }
  const pk = await getPasskeyByUser(env, user.id);
  if (!pk || pk.rp_id !== flow.rp_id) return { status: 400, body: { success: false, code: 'PASSKEY_NOT_REGISTERED' } };
  const result = await verifyAuthenticationResponse(
    { authenticatorData: body.authenticatorData, clientDataJSON: body.clientDataJSON, signature: body.signature, userHandle: body.userHandle },
    { publicKey: pk.public_key, alg: pk.alg, signCount: pk.sign_count },
    { expectedChallenge: flow.challenge, rpId: flow.rp_id, origins: cfg.origins, requireUV: true, allowedHandle: userHandleFor(user.id) },
  );
  if (!result.ok) return { status: 401, body: { success: false, code: 'PASSKEY_ASSERTION_FAILED', message: result.error } };
  await DB.prepare('UPDATE auth_passkeys SET sign_count = ?, last_used_at = ? WHERE credential_id = ? AND sign_count <= ?')
    .bind(result.newSignCount, nowSec(), pk.credential_id, pk.sign_count).run();
  const ctx = safeJson(flow.context_json);
  return { status: 200, body: { success: true, data: { method: 'passkey', scope: flow.scope, context_hash: ctx.hash || '', verified_at: nowSec() } } };
}

function sortKeys(o) {
  if (Array.isArray(o)) return o.map(sortKeys);
  if (o && typeof o === 'object') {
    const out = {};
    for (const k of Object.keys(o).sort()) out[k] = sortKeys(o[k]);
    return out;
  }
  return o;
}

function safeJson(s) { try { return JSON.parse(s || '{}'); } catch { return {}; } }

async function readJson(request) {
  try { return await request.json(); } catch { return {}; }
}

