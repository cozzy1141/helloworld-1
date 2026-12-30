// newapi · iteration G · HTTP adapter for the passkey surface (new file).
//
// Wires src/auth/passkey.js (ceremonies), passkey_domains.js (RP settings),
// passkey_session_proof.js (step-up proofs), session.js (sessions) and authz.js
// (role hierarchy) into the upstream passkey API:
//
//   POST   /api/user/login/passkey/begin|finish   (anonymous)
//   POST   /api/user/passkey/login/begin|finish   (anonymous)
//   GET    /api/user/passkey/login/begin          (anonymous, rp_ids)
//   GET    /api/user/passkey                      (login)
//   POST   /api/user/passkey/register/begin       (proof passkey:register)
//   POST   /api/user/passkey/register/finish      (proof passkey:register)
//   POST   /api/user/passkey/verify/begin|finish  (recent password login)
//   DELETE /api/user/passkey                      (proof passkey:delete)
//   DELETE /api/user/:id/reset_passkey            (admin, proof admin:user:reset_passkey)
//   PUT    /api/option/passkey/domains            (admin, root-level confirmation)
//
// Returns null when the path is not a passkey route (the caller's router then
// answers), otherwise { status, body, headers }. No Response is created here.
// Each handler parses the body once, calls exactly one ceremony function and
// performs at most one proof check.

import { handlePasskeyRoutes, loadPasskeyConfig } from './passkey.js';
import {
  explicitPasskeyEnabled, loadPasskeySettings, passkeyRouteConfig,
} from './passkey_settings.js';
import {
  recordAdminPasskeyReset, recordPasskeyDelete, recordPasskeyRegister, recordPasskeyVerify,
} from './passkey_audit.js';
import { handlePasskeyDomainsUpdate, rpIdAvailable, withDefaults } from './passkey_domains.js';
import { jwtSecret } from '../jwt_secret.js';
import {
  VERIFICATION_SCOPES, basisFromSession, consumePendingVerification, consumeProof, contextHashOf,
  createPendingVerification, recordProof,
} from './passkey_session_proof.js';
import { resolveSession } from './session.js';
import { canManageTarget } from './authz.js';
import { loadActiveUser, loadPasskeyDomainSettings, loadUserAnyStatus, optionStore } from './auth_database.js';

export const PASSWORD_STEPUP_WINDOW_SEC = 15 * 60;

const JSON_HEADERS = { 'cache-control': 'no-store' };

function reply(status, body, headers = {}) {
  return { status, headers: { ...JSON_HEADERS, ...headers }, body };
}

async function readJson(request) {
  try { return await request.json(); } catch { return {}; }
}

// Upstream finish bodies are `{ flow_token, credential }` where credential is
// the raw browser PublicKeyCredential JSON. Flatten it onto the ceremony
// module's field names; flat bodies (already supported by the module) win.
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

async function sessionOf(request, env) {
  const r = await resolveSession(request, env);
  return r && r.ok ? r : null;
}

async function userOf(session, env) {
  return session ? loadActiveUser(env, session.userId) : null;
}

// One config snapshot per request: the option table is the source of truth for
// PasskeySettings.Enabled (upstream setting/system_setting/passkey.go), while
// an unset option keeps the Worker's historical env-derived default so existing
// deployments are not silently switched off.
export async function passkeyConfigForRequest(env, request) {
  const base = loadPasskeyConfig(env, request);
  let loaded;
  try { loaded = await loadPasskeySettings(env); } catch { return base; }
  if (!loaded.ok) return base;
  const fromOptions = passkeyRouteConfig(loaded.value, { request });
  const explicit = explicitPasskeyEnabled(loaded.values || {}, env);
  return { ...base, ...fromOptions, enabled: explicit === null ? base.enabled : explicit };
}

// Single-use proof bound to (user, session basis, scope, context).
async function checkProof(env, user, session, proof, scope, context) {
  if (!user || !session) return reply(403, { success: false, code: 'AUTH_SESSION_REQUIRED', message: 'a dashboard login session is required' });
  if (!proof) {
    return reply(403, { success: false, code: 'SECURITY_VERIFICATION_REQUIRED', message: 'Security verification is required for this operation', data: { scope } });
  }
  const r = await consumeProof(env.DB, proof, {
    userId: user.id, sessionBasis: await basisFromSession(session), scope, contextHash: await contextHashOf(context),
  });
  if (!r.ok) return reply(403, { success: false, code: r.code, message: 'Security verification failed', data: { scope } });
  return null;
}

const ROUTES = new Set([
  'POST /api/user/login/passkey/begin', 'POST /api/user/login/passkey/finish',
  'POST /api/user/passkey/login/begin', 'POST /api/user/passkey/login/finish',
  'GET /api/user/passkey/login/begin',
  'GET /api/user/passkey', 'POST /api/user/passkey/register/begin', 'POST /api/user/passkey/register/finish',
  'DELETE /api/user/passkey', 'POST /api/user/passkey/verify/begin', 'POST /api/user/passkey/verify/finish',
]);

export function isPasskeyRoute(method, path) {
  const p = String(path || '').replace(/\/+$/, '') || '/';
  return ROUTES.has(`${String(method || 'GET').toUpperCase()} ${p}`)
    || /^\/api\/user\/\d+\/reset_passkey$/.test(p)
    || (p === '/api/option/passkey/domains' && String(method || '').toUpperCase() === 'PUT');
}

// ctx = { user?: row (optional, saves a lookup), proof?: string }
export async function handlePasskeyRequest(request, env, url, ctx = {}) {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = String(request.method || 'GET').toUpperCase();
  if (!isPasskeyRoute(method, path)) return null;

  if (path === '/api/option/passkey/domains') return updateDomains(request, env, ctx);

  const reset = /^\/api\/user\/(\d+)\/reset_passkey$/.exec(path);
  if (reset) return adminReset(request, env, ctx, Number(reset[1]));

  const session = ctx.session || await sessionOf(request, env);
  const user = ctx.user || await userOf(session, env);

  let body = {};
  if (method === 'POST') body = flattenCredential(await readJson(request));
  const cfg = await passkeyConfigForRequest(env, request);
  const call = () => handlePasskeyRoutes({ json: async () => body }, env, url, { user, passkeyConfig: cfg });

  switch (`${method} ${path}`) {
    case 'POST /api/user/passkey/register/begin':
    case 'POST /api/user/passkey/register/finish': {
      const denied = await checkProof(env, user, session, ctx.proof, VERIFICATION_SCOPES.register, {});
      if (denied) return denied;
      const result = wrap(await call());
      if (result?.status === 200 && user && path.endsWith('/finish')) {
        recordPasskeyRegister(env, user.id, { method: 'passkey', rp_id: cfg.rpId }).catch(() => {});
      }
      return result;
    }
    case 'DELETE /api/user/passkey': {
      const denied = await checkProof(env, user, session, ctx.proof, VERIFICATION_SCOPES.delete, {});
      if (denied) return denied;
      const result = wrap(await call());
      if (result?.status === 200 && user) {
        recordPasskeyDelete(env, user.id, { method: 'passkey', rp_id: cfg.rpId }).catch(() => {});
      }
      return result;
    }
    case 'POST /api/user/passkey/verify/begin':
      return verifyBegin(env, session, user, body, cfg);
    case 'POST /api/user/passkey/verify/finish':
      return verifyFinish(env, session, user, body, cfg);
    case 'GET /api/user/passkey':
      return wrap(await call());
    default:
      // Login begin/finish and rp_ids discovery: anonymous ceremony routes.
      return wrap(await call());
  }
}

function wrap(r) {
  return r ? { ...r, headers: { ...JSON_HEADERS, ...(r.headers || {}) } } : r;
}

// ---- admin: PUT /api/option/passkey/domains ----
async function updateDomains(request, env, ctx) {
  const session = ctx.session || await sessionOf(request, env);
  const caller = ctx.user || await userOf(session, env);
  if (!caller) return reply(401, { success: false, code: 'AUTH_UNAUTHORIZED', message: 'unauthorized' });
  if (Number(caller.role) < 10) return reply(403, { success: false, code: 'AUTH_FORBIDDEN', message: '需要管理员权限' });
  const body = await readJson(request);
  const r = await handlePasskeyDomainsUpdate(optionStore(env), body, { DB: env.DB, secret: jwtSecret(env) });
  return wrap(r);
}

// ---- admin: DELETE /api/user/:id/reset_passkey ----
async function adminReset(request, env, ctx, targetId) {
  const session = ctx.session || await sessionOf(request, env);
  const operator = ctx.user || await userOf(session, env);
  if (!operator) return reply(401, { success: false, code: 'AUTH_UNAUTHORIZED', message: 'unauthorized' });
  if (Number(operator.role) < 10) return reply(403, { success: false, code: 'AUTH_FORBIDDEN', message: '需要管理员权限' });
  const target = await loadUserAnyStatus(env, targetId);
  if (!target) return reply(404, { success: false, code: 'USER_NOT_FOUND', message: '用户不存在' });
  if (!canManageTarget(operator, target)) return reply(403, { success: false, code: 'AUTH_FORBIDDEN', message: '无法操作该用户' });
  const denied = await checkProof(env, operator, session, ctx.proof, VERIFICATION_SCOPES.adminReset, { user_id: targetId });
  if (denied) return denied;
  const { resetUserPasskey } = await import('./passkey.js');
  const r = await resetUserPasskey(env, targetId);
  if (!r.ok) return reply(r.status || 404, { success: false, code: r.code, message: r.message });
  recordAdminPasskeyReset(env, operator, targetId, {
    auth_version: r.authVersion, revoked_sessions: r.revoked,
  }).catch(() => {});
  return reply(200, { success: true, message: '', data: { user_id: targetId, auth_version: r.authVersion, revoked_sessions: r.revoked } });
}

// ---- step-up ----
// Upstream PasskeyVerifyBegin requires a "step-up identity" (a recent password
// sign-in); a plain cookie cannot prove that, so the challenge is only issued
// when the session was created within PASSWORD_STEPUP_WINDOW_SEC.
async function verifyBegin(env, session, user, body, cfg) {
  if (!user || !session) return reply(403, { success: false, code: 'AUTH_SESSION_REQUIRED' });
  const scope = String(body.scope || '').slice(0, 64);
  if (!scope) return reply(400, { success: false, code: 'VERIFY_SCOPE_REQUIRED', message: 'scope is required' });
  const age = Math.floor(Date.now() / 1000) - Number(session.created_at || session.session?.created_at || 0);
  if (!(age >= 0 && age <= PASSWORD_STEPUP_WINDOW_SEC)) {
    return reply(403, { success: false, code: 'STEPUP_IDENTITY_REQUIRED', message: 'The current sign-in method does not support security verification' });
  }
  const context = body.context && typeof body.context === 'object' ? body.context : {};
  const contextHash = await contextHashOf(context);
  const inner = await handlePasskeyRoutes({ json: async () => ({ scope, context }) }, env,
    new URL('http://local/api/user/passkey/verify/begin'), { user, passkeyConfig: cfg });
  if (inner.status !== 200) return wrap(inner);
  const pending = await createPendingVerification(env.DB, {
    userId: user.id, sessionBasis: await basisFromSession(session), scope, contextHash,
  });
  return reply(200, {
    success: true,
    data: { ...inner.body.data, pending_id: pending.id, pending_expires_at: pending.expires_at, scope, context_hash: contextHash },
  });
}

async function verifyFinish(env, session, user, body, cfg) {
  if (!user || !session) return reply(403, { success: false, code: 'AUTH_SESSION_REQUIRED' });
  const inner = await handlePasskeyRoutes({ json: async () => body }, env,
    new URL('http://local/api/user/passkey/verify/finish'), { user, passkeyConfig: cfg });
  if (inner.status !== 200) return wrap(inner);
  const { scope, context_hash: contextHash } = inner.body.data;
  const pending = await consumePendingVerification(env.DB, body.pending_id, {
    userId: user.id, sessionBasis: await basisFromSession(session), scope, contextHash,
  });
  if (!pending.ok) return reply(403, { success: false, code: pending.code, message: 'Security verification flow is invalid or expired' });
  const proof = await recordProof(env.DB, { userId: user.id, sessionBasis: await basisFromSession(session), method: 'passkey', scope, contextHash });
  recordPasskeyVerify(env, user.id, { method: 'passkey', scope }).catch(() => {});
  return reply(200, { success: true, message: '', data: { method: 'passkey', scope, context_hash: contextHash, proof: proof.proof, expires_at: proof.expires_at } });
}
