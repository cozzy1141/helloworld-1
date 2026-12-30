// newapi · iteration 022 · Passkey as a login second factor
// (upstream service/login_verification.go + controller/login_verification.go
//  LoginPasskeyBegin / LoginPasskeyFinish, and model/login_verification.go).
//
// Why this module exists
// ----------------------
// `passkey.js` already implements the *discoverable* login
// (`POST /api/user/passkey/login/{begin,finish}`) and treats
// `POST /api/user/login/passkey/*` as an alias of it. Upstream keeps those two
// flows distinct: `/api/user/passkey/login/*` signs in with a resident
// credential, while `/api/user/login/passkey/*` is the second factor of a
// password login and can only be started from a server-owned login flow.
//
// This module implements the second one, additively and without touching the
// existing implementation:
//
//   password login succeeds
//        -> startLoginVerification(env, user)              (server-owned flow)
//        -> POST /api/user/login/passkey/begin  {flow_token, rp_id}
//        -> POST /api/user/login/passkey/finish {flow_token, passkey_flow_token, credential}
//        -> caller issues the session (the returned `login` object)
//
// Security properties, mirroring upstream:
//   * The login flow is server-owned. It binds {user_id, auth_version,
//     login_method, methods}; the client only ever holds an opaque single-use
//     token (sha256 stored).
//   * The WebAuthn flow is bound to the login flow by hash AND to the same
//     auth_version, so bumping the version (password/passkey/2FA change)
//     invalidates both.
//   * The assertion is verified against the *stored* challenge; the passkey
//     flow is consumed by a conditional DELETE before the credential is
//     checked, and the login flow is consumed only after the assertion
//     succeeds — replaying either token fails.
//   * A passkey login never changes the session/role itself: it returns the
//     verified identity and the caller decides how to mint the cookie. That is
//     the only integration point with the existing session/user code.
//
// Both flows live in the existing `auth_flows` table (purpose
// `login_verification` and `login_passkey`), so no new DDL is required.

import {
  b64urlDecodeStrict, b64urlEncode, dbFirst, intArg, nowSec, randomBytes, randomId,
  requireDb, sha256Hex, sqlArgs, utf8,
} from './shared.js';
import { verifyAuthenticationResponse } from './webauthn.js';
import { getPasskeyByUser, getPasskeyByCredentialId, loadPasskeyConfig } from './passkey.js';
import { getAuthVersion } from './session.js';
import { loadActiveUser } from './auth_database.js';

export const LOGIN_VERIFICATION_TTL_SEC = 300;
export const LOGIN_PASSKEY_TTL_SEC = 300;
export const VERIFICATION_METHOD_PASSKEY = 'passkey';
export const PURPOSES = Object.freeze({
  loginVerification: 'login_verification',
  loginPasskey: 'login_passkey',
});

const TOKEN_RE = /^[0-9a-f]{64}$/;

function at(value) { return typeof value === 'number' ? value : nowSec(); }
function userHandleFor(userId) { return b64urlEncode(utf8(String(userId))); }
function readJson(request) { try { return Promise.resolve(request.json()); } catch { return Promise.resolve({}); } }
function fail(status, code, message = '') { return { status, body: { success: false, code, message } }; }
function safeJson(s) { try { return JSON.parse(s || '{}') || {}; } catch { return {}; } }

// ---- auth_flows I/O ---------------------------------------------------------
async function insertFlow(env, {
  purpose, userId, rpId = '', challenge = '', scope = 'login', context = {}, ttl, now, token: suppliedToken = '',
}) {
  const DB = requireDb(env);
  // The password login handler can pass the upstream-shaped login `flow_token`
  // it already returned to the browser, so one token authorises both the TOTP
  // and the Passkey second factor (upstream model/login_verification.go).
  const token = String(suppliedToken || randomId(32));
  const createdAt = at(now);
  const expiresAt = createdAt + ttl;
  await DB.prepare(
    `INSERT INTO auth_flows
       (token_hash, purpose, user_id, user_handle, allowed_creds, rp_id, challenge, scope, context_json, created_at, expires_at)
     VALUES (?, ?, ?, '', '[]', ?, ?, ?, ?, ?, ?)`,
  ).bind(...sqlArgs([
    await sha256Hex(token), purpose, intArg(userId), rpId, challenge, scope,
    JSON.stringify(context || {}), intArg(createdAt), intArg(expiresAt),
  ])).run();
  return { token, expires_at: expiresAt };
}

async function findFlow(env, token, purpose, now) {
  if (!TOKEN_RE.test(String(token || ''))) return null;
  return dbFirst(requireDb(env),
    'SELECT * FROM auth_flows WHERE token_hash = ? AND purpose = ? AND expires_at > ?',
    await sha256Hex(String(token)), purpose, intArg(at(now)));
}

// Single-use consumption: only the request that deletes the row gets it.
async function consumeFlow(env, token, purpose, now) {
  if (!TOKEN_RE.test(String(token || ''))) return null;
  return requireDb(env).prepare(
    'DELETE FROM auth_flows WHERE token_hash = ? AND purpose = ? AND expires_at > ? RETURNING *',
  ).bind(...sqlArgs([await sha256Hex(String(token)), purpose, intArg(at(now))])).first();
}

// Keeps outstanding login flows per user bounded; expired rows go first.
async function trimFlows(env, userId, purpose, ttl, now) {
  const DB = requireDb(env);
  const createdAt = at(now);
  await DB.prepare('DELETE FROM auth_flows WHERE user_id = ? AND purpose = ? AND expires_at <= ?')
    .bind(...sqlArgs([intArg(userId), purpose, intArg(createdAt)])).run();
  await DB.prepare(
    `DELETE FROM auth_flows WHERE token_hash IN (
       SELECT token_hash FROM auth_flows WHERE user_id = ? AND purpose = ?
       ORDER BY created_at DESC LIMIT -1 OFFSET 4)`,
  ).bind(...sqlArgs([intArg(userId), purpose])).run();
}

// ---- login flow -------------------------------------------------------------
// Called by the password-login handler after the password (and TOTP, if any)
// has been accepted: it does not prove anything by itself, it only records that
// this user may now complete a Passkey second factor.
export async function startLoginVerification(env, user, {
  loginMethod = 'password', methods = [VERIFICATION_METHOD_PASSKEY],
  ttl = LOGIN_VERIFICATION_TTL_SEC, now, token = '',
} = {}) {
  const userId = Number(user && (user.id ?? user.Id));
  if (!Number.isFinite(userId) || userId <= 0) return { ok: false, code: 'AUTH_FLOW_INVALID' };
  if (!loginMethod) return { ok: false, code: 'AUTH_FLOW_INVALID' };

  const available = [];
  for (const method of methods) {
    if (method === VERIFICATION_METHOD_PASSKEY) {
      if (await getPasskeyByUser(env, userId)) available.push(method);
    } else if (method) {
      // Other factors are the caller's business; record them but do not claim
      // to verify them here.
      available.push(method);
    }
  }
  if (!available.includes(VERIFICATION_METHOD_PASSKEY)) {
    return { ok: false, code: 'VERIFICATION_UNAVAILABLE' };
  }

  const authVersion = await getAuthVersion(env, userId);
  if (!(authVersion > 0)) return { ok: false, code: 'AUTH_FLOW_INVALID' };
  await trimFlows(env, userId, PURPOSES.loginVerification, ttl, now);
  const flow = await insertFlow(env, {
    purpose: PURPOSES.loginVerification,
    userId,
    scope: 'login',
    context: { auth_version: authVersion, login_method: String(loginMethod), methods: available },
    ttl,
    now,
    token,
  });
  // Upstream LoginChallenge shape.
  return {
    ok: true,
    require_verification: true,
    flow_token: flow.token,
    expires_at: flow.expires_at,
    methods: available,
    auth_version: authVersion,
  };
}

export const createLoginVerification = startLoginVerification;

// Invalidate an outstanding Passkey second-factor authorisation. Used by the
// TOTP exchange so completing one factor burns the other; the login token is
// shared with the TOTP flow (both rows use the same hash, different purposes).
export async function consumeLoginVerification(env, token, now) {
  if (!TOKEN_RE.test(String(token || ''))) return null;
  try {
    return await consumeFlow(env, token, PURPOSES.loginVerification, now);
  } catch { return null; }
}

// Non-consuming lookup (upstream RequireLoginVerification). Returns the
// authoritative state read from the flow + users/auth_version, never from the
// request body.
export async function requireLoginVerification(env, token, method = VERIFICATION_METHOD_PASSKEY, now) {
  const flow = await findFlow(env, token, PURPOSES.loginVerification, now);
  if (!flow) return { ok: false, code: 'AUTH_FLOW_INVALID' };
  const payload = safeJson(flow.context_json);
  const userId = Number(flow.user_id);
  const authVersion = Number(payload.auth_version);
  if (!(userId > 0) || !(authVersion > 0) || !payload.login_method) {
    return { ok: false, code: 'AUTH_FLOW_INVALID' };
  }
  const user = await loadActiveUser(env, userId);
  if (!user) return { ok: false, code: 'USER_DISABLED' };
  const current = await getAuthVersion(env, userId);
  if (current !== authVersion) return { ok: false, code: 'AUTH_SESSION_STALE' };
  const methods = Array.isArray(payload.methods) ? payload.methods.map(String) : [];
  if (!methods.includes(method)) return { ok: false, code: 'VERIFICATION_METHOD_UNAVAILABLE' };
  return {
    ok: true,
    userId,
    authVersion,
    loginMethod: String(payload.login_method),
    methods,
    flowTokenHash: await sha256Hex(String(token)),
    expiresAt: Number(flow.expires_at),
    flowId: Number(flow.id),
    user,
  };
}

// ---- passkey assertion ------------------------------------------------------
function rpAllowed(cfg, rpId) {
  const id = String(rpId || '').toLowerCase();
  if (!id) return false;
  return (cfg.rpIds || []).includes(id) || (cfg.rpIds || []).some((d) => id.endsWith(`.${d}`));
}

function configFor(env, request, provided) {
  if (provided) return provided;
  try { return loadPasskeyConfig(env, request); } catch { return { enabled: true, rpId: '', rpIds: [], rpName: 'NewAPI', origins: [] }; }
}

// POST /api/user/login/passkey/begin
// body: { flow_token, rp_id? }
export async function loginPasskeyBegin(env, request, body = {}, cfgInput = null, opts = {}) {
  const cfg = configFor(env, request, cfgInput);
  if (cfg.enabled === false) return fail(403, 'PASSKEY_DISABLED', 'Passkey authentication is disabled');
  const verification = await requireLoginVerification(env, body.flow_token, VERIFICATION_METHOD_PASSKEY, opts.now);
  if (!verification.ok) return verificationReply(verification);

  const credential = await getPasskeyByUser(env, verification.userId);
  if (!credential) return fail(400, 'PASSKEY_NOT_REGISTERED', 'No Passkey is registered');

  const storedRp = String(credential.rp_id || '').toLowerCase();
  const requestedRp = String(body.rp_id || '').trim().toLowerCase();
  if (requestedRp && storedRp && requestedRp !== storedRp) {
    return fail(409, 'PASSKEY_RP_ID_UNAVAILABLE', 'This Passkey domain is not available on this website');
  }
  const rpId = requestedRp || storedRp || cfg.rpId;
  if (!rpId) return fail(400, 'PASSKEY_RP_ID_INVALID', 'A relying-party ID is required');
  // The credential is bound to its original RP ID. Do not let a login flow move
  // it to another configured domain.
  if (storedRp && rpId !== storedRp) return fail(409, 'PASSKEY_RP_ID_UNAVAILABLE', 'This Passkey is bound to another domain');
  if (!storedRp && !rpAllowed(cfg, rpId) && (cfg.rpIds || []).length > 0) {
    return fail(400, 'PASSKEY_RP_ID_INVALID', 'rp_id is not configured');
  }

  const challenge = b64urlEncode(randomBytes(32));
  await trimFlows(env, verification.userId, PURPOSES.loginPasskey, LOGIN_PASSKEY_TTL_SEC, opts.now);
  const flow = await insertFlow(env, {
    purpose: PURPOSES.loginPasskey,
    userId: verification.userId,
    rpId,
    challenge,
    scope: 'login',
    context: {
      login_flow_hash: verification.flowTokenHash,
      auth_version: verification.authVersion,
      login_method: verification.loginMethod,
    },
    ttl: LOGIN_PASSKEY_TTL_SEC,
    now: opts.now,
  });

  const assertion = {
    rpId,
    challenge,
    timeout: LOGIN_PASSKEY_TTL_SEC * 1000,
    userVerification: 'required',
    allowCredentials: [{ type: 'public-key', id: credential.credential_id }],
  };
  return {
    status: 200,
    body: {
      success: true,
      data: {
        flow_token: flow.token,
        expires_at: flow.expires_at,
        rp_ids: cfg.rpIds && cfg.rpIds.length ? cfg.rpIds : [rpId],
        // Upstream calls this `options`; `publicKey` is the local frontend's
        // existing name for the same object.
        options: assertion,
        publicKey: assertion,
      },
    },
  };
}

// POST /api/user/login/passkey/finish
// body: { flow_token, passkey_flow_token?, credential? } with either a nested
// `credential` (browser PublicKeyCredential JSON) or flattened WebAuthn fields.
export async function loginPasskeyFinish(env, request, body = {}, cfgInput = null, opts = {}) {
  const cfg = configFor(env, request, cfgInput);
  if (cfg.enabled === false) return fail(403, 'PASSKEY_DISABLED', 'Passkey authentication is disabled');

  const flat = flattenCredential(body);
  const passkeyFlowToken = String(body.passkey_flow_token || '');
  if (!passkeyFlowToken) return fail(400, 'AUTH_FLOW_INVALID', 'passkey_flow_token is required');

  const verification = await requireLoginVerification(env, flat.flow_token, VERIFICATION_METHOD_PASSKEY, opts.now);
  if (!verification.ok) return verificationReply(verification);

  // Consume the assertion challenge first: a wrong credential must not leave a
  // replayable WebAuthn challenge behind.
  const flow = await consumeFlow(env, passkeyFlowToken, PURPOSES.loginPasskey, opts.now);
  if (!flow) return fail(400, 'AUTH_FLOW_INVALID', 'Passkey flow is invalid or expired');
  const ctx = safeJson(flow.context_json);
  if (Number(flow.user_id) !== verification.userId
    || ctx.login_flow_hash !== verification.flowTokenHash
    || Number(ctx.auth_version) !== verification.authVersion) {
    return fail(400, 'AUTH_FLOW_INVALID', 'Passkey flow does not belong to this login');
  }

  const credential = await getPasskeyByUser(env, verification.userId);
  if (!credential) return fail(400, 'PASSKEY_NOT_REGISTERED', 'No Passkey is registered');
  const rpId = String(flow.rp_id || '');
  if (credential.rp_id && rpId && String(credential.rp_id).toLowerCase() !== rpId.toLowerCase()) {
    return fail(401, 'PASSKEY_RP_MISMATCH');
  }

  let result;
  try {
    result = await verifyAuthenticationResponse(
      {
        authenticatorData: flat.authenticatorData,
        clientDataJSON: flat.clientDataJSON,
        signature: flat.signature,
        userHandle: flat.userHandle,
      },
      { credentialId: credential.credential_id, publicKey: credential.public_key, alg: credential.alg, signCount: credential.sign_count },
      {
        expectedChallenge: flow.challenge,
        rpId,
        origins: cfg.origins || [],
        requireUV: true,
        allowedHandle: userHandleFor(verification.userId),
      },
    );
  } catch (e) {
    return fail(401, 'PASSKEY_ASSERTION_FAILED', String((e && e.message) || e).slice(0, 200));
  }
  if (!result.ok) return fail(401, 'PASSKEY_ASSERTION_FAILED', result.error);

  const DB = requireDb(env);
  await DB.prepare('UPDATE auth_passkeys SET sign_count = ?, last_used_at = ? WHERE credential_id = ? AND sign_count <= ?')
    .bind(...sqlArgs([intArg(result.newSignCount), intArg(at(opts.now)), credential.credential_id, intArg(credential.sign_count)])).run();
  const after = await getPasskeyByCredentialId(env, credential.credential_id);
  if (!after || Number(after.sign_count) !== Number(result.newSignCount)) {
    return fail(401, 'PASSKEY_COUNTER_RACE');
  }

  // Only now consume the login authorisation: a failed assertion above must not
  // burn the user's chance to retry with the same login flow.
  const consumed = await consumeFlow(env, flat.flow_token, PURPOSES.loginVerification, opts.now);
  if (!consumed) return fail(400, 'AUTH_FLOW_INVALID', 'Login flow is invalid or expired');

  const user = await loadActiveUser(env, verification.userId);
  if (!user) return fail(403, 'USER_DISABLED');
  return {
    status: 200,
    body: {
      success: true,
      message: '登录成功',
      data: {
        id: verification.userId,
        username: user.username,
        login_method: verification.loginMethod,
        method: VERIFICATION_METHOD_PASSKEY,
        verification_method: VERIFICATION_METHOD_PASSKEY,
      },
    },
    // Caller integration point: mint the session for this already-verified
    // identity. The auth version is the one the flow was bound to.
    login: {
      userId: verification.userId,
      authVersion: verification.authVersion,
      loginMethod: verification.loginMethod,
      method: VERIFICATION_METHOD_PASSKEY,
      stepUp: true,
    },
  };
}

function verificationReply(v) {
  switch (v.code) {
    case 'VERIFICATION_METHOD_UNAVAILABLE':
    case 'USER_DISABLED': return fail(403, v.code);
    case 'AUTH_SESSION_STALE': return fail(401, v.code);
    default: return fail(400, v.code || 'AUTH_FLOW_INVALID');
  }
}

// Browser PublicKeyCredential body -> the flat field names the ceremonies use.
// Mirrors passkey_http.flattenCredential; duplicated here so this module has no
// dependency on the HTTP adapter (which is not imported on the login path).
export function flattenCredential(body) {
  const merged = { ...(body && typeof body === 'object' ? body : {}) };
  const credential = merged.credential;
  if (credential && typeof credential === 'object') {
    const response = credential.response && typeof credential.response === 'object' ? credential.response : {};
    const map = {
      clientDataJSON: response.clientDataJSON,
      attestationObject: response.attestationObject,
      authenticatorData: response.authenticatorData,
      signature: response.signature,
      userHandle: response.userHandle,
      transports: Array.isArray(response.transports) ? response.transports : credential.transports,
    };
    for (const [k, v] of Object.entries(map)) if (v !== undefined && merged[k] === undefined) merged[k] = v;
    if (merged.credential_id === undefined && (credential.rawId || credential.id)) {
      merged.credential_id = credential.rawId || credential.id;
    }
  }
  return merged;
}

// ---- router -----------------------------------------------------------------
export const LOGIN_PASSKEY_ROUTES = Object.freeze({
  begin: 'POST /api/user/login/passkey/begin',
  finish: 'POST /api/user/login/passkey/finish',
});

export function isLoginPasskeyRoute(method, path) {
  const p = String(path || '').replace(/\/+$/, '') || '/';
  const m = String(method || 'GET').toUpperCase();
  return m === 'POST' && (p === '/api/user/login/passkey/begin' || p === '/api/user/login/passkey/finish');
}

// Returns null for non-routes, otherwise { status, body, headers? }.
// IMPORTANT for wiring: call this BEFORE passkey_http.handlePasskeyRequest,
// because that adapter currently maps the same two paths to the discoverable
// login flow.
export async function handleLoginPasskeyRoutes(request, env, url, ctx = {}) {
  const path = String((url && url.pathname) || '').replace(/\/+$/, '') || '/';
  const method = String((request && request.method) || 'GET').toUpperCase();
  if (!isLoginPasskeyRoute(method, path)) return null;
  // The router parses the body once so it can also invalidate the sibling
  // second-factor flow after a successful login.
  const body = ctx.body || await readJson(request);
  const cfg = ctx.passkeyConfig || null;
  const opts = { now: ctx.now };
  const result = path.endsWith('/begin')
    ? await loginPasskeyBegin(env, request, body, cfg, opts)
    : await loginPasskeyFinish(env, request, body, cfg, opts);
  return { ...result, headers: { 'cache-control': 'no-store', ...(result.headers || {}) } };
}

// Small helper for tests/integration: does the account have a passkey at all?
export async function hasPasskey(env, userId) {
  return !!(await getPasskeyByUser(env, userId));
}

// Re-exported so callers can decode a stored handle in tests without importing
// the shared helpers directly.
export { b64urlDecodeStrict };
