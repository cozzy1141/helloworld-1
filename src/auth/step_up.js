// newapi · GAP-024 · short-lived HMAC security proofs (upstream
// service/security_verification.go + middleware/secure_verification.go @185e1e5).
//
// Upstream issues a one-minute HS256 proof carrying {user, session identity,
// method, scope, context hash}, binds it to a normalized operation context and
// consumes it at most once (auth_flow row). This module keeps that contract but
// uses a compact HMAC token instead of a JWT: WebCrypto only (no Node `fs`, no
// third-party dependency), and a D1 nonce row provides the single-use guarantee.
//
//   token = base64url(JSON payload) + "." + base64url(HMAC-SHA256(subkey, payload))
//   subkey = HMAC-SHA256(JWT_SECRET, "newapi:stepup:v1:<purpose>")
//
// Binding fields: user id, session basis (from auth/session.js), scope,
// canonical context hash, method and a 60s expiry. A proof for channel A cannot
// be replayed for channel B, by another user, in another session, or twice.

import { verifyPassword } from '../lib.js';
import { verifyTotp } from '../totp.js';
import {
  b64urlDecodeStrict, b64urlEncode, dbFirst, intArg, nowSec, randomId,
  requireDb, sha256Hex, sqlArgs, timingSafeEqualStr, utf8,
} from './shared.js';
import { basisFromSession } from './passkey_session_proof.js';
import { resolveSession } from './session.js';
import { jwtSecret } from '../jwt_secret.js';

export const PROOF_TTL_SEC = 60;        // upstream SecurityProofTTL = time.Minute
export const SESSION_STEPUP_WINDOW_SEC = 15 * 60;
const TOKEN_VERSION = 1;

// Scope -> allowed methods. `channel.key.read` is root-only upstream; the
// other scopes are included because the catalog/verification pair is generic
// in upstream and the dashboard uses the same endpoint for them.
export const VERIFICATION_SCOPES = Object.freeze({
  'channel.key.read': { rootOnly: true, methods: ['2fa', 'passkey', 'password', 'session'] },
  '2fa.setup': { rootOnly: false, methods: ['2fa', 'passkey', 'password', 'session'] },
  'passkey.delete': { rootOnly: false, methods: ['2fa', 'passkey', 'password', 'session'] },
  'admin.user.update': { rootOnly: false, methods: ['2fa', 'passkey', 'password', 'session'] },
  // Upstream VerificationScopeAdminUserTwoFADisable ("admin.user.2fa.disable")
  // used by requireAdminUserProof in AdminDisable2FA; context is {user_id}.
  'admin.user.2fa.disable': { rootOnly: false, methods: ['2fa', 'passkey', 'password', 'session'] },
  // GAP-033 slice1: upstream VerificationScopeAccountUnbind
  // ("account.binding.unbind", service/security_verification.go:35) used by
  // RequireSecurityProof in UnbindCustomOAuth; context is {provider_id}.
  'account.binding.unbind': { rootOnly: false, methods: ['2fa', 'passkey', 'password', 'session'] },
  // GAP-033 slice2: upstream VerificationScopeAdminUserBindingClear
  // (service/security_verification.go:48) used by AdminClearUserBinding and
  // UnbindCustomOAuthByAdmin. Context is exactly {user_id} plus one of
  // {provider_id} / {binding_type}; the strict shape is enforced by the
  // scope's own normalizer so the two admin routes and POST /api/verify
  // cannot disagree about what was signed.
  'admin.user.binding.clear': {
    rootOnly: false,
    methods: ['2fa', 'passkey', 'password', 'session'],
    normalize: normalizeAdminUserBindingContext,
  },
});
export const ACCOUNT_BINDING_UNBIND_SCOPE = 'account.binding.unbind';
export const ADMIN_USER_BINDING_CLEAR_SCOPE = 'admin.user.binding.clear';
export const CHANNEL_KEY_READ_SCOPE = 'channel.key.read';

const DDL = [
  `CREATE TABLE IF NOT EXISTS authz_proof_nonces (
     jti           TEXT PRIMARY KEY,
     user_id       INTEGER NOT NULL,
     session_basis TEXT NOT NULL,
     scope         TEXT NOT NULL,
     context_hash  TEXT NOT NULL,
     method        TEXT NOT NULL,
     created_at    INTEGER NOT NULL,
     expires_at    INTEGER NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS idx_authz_proof_nonces_expiry ON authz_proof_nonces(expires_at)',
];
const schemaReady = new WeakSet();

export async function ensureStepUpSchema(env) {
  const DB = requireDb(env);
  if (schemaReady.has(DB)) return;
  await DB.batch(DDL.map((sql) => DB.prepare(sql)));
  schemaReady.add(DB);
}

export function proofSecret(env) {
  return jwtSecret(env);
}

async function hmac(env, purpose, message) {
  const secret = proofSecret(env);
  const importKey = (raw) => crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const root = await importKey(utf8(secret));
  const subBytes = new Uint8Array(await crypto.subtle.sign('HMAC', root, utf8(`newapi:stepup:v1:${purpose}`)));
  const sub = await importKey(subBytes);
  return new Uint8Array(await crypto.subtle.sign('HMAC', sub, utf8(message)));
}

function canonicalJson(value) {
  const sort = (v) => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object') {
      const out = {};
      for (const k of Object.keys(v).sort()) out[k] = sort(v[k]);
      return out;
    }
    return v;
  };
  return JSON.stringify(sort(value && typeof value === 'object' ? value : {}));
}

// The context is normalized before hashing, so {"channel_id": 7} and
// {"channel_id": "7"} (and reordered keys) describe the same operation.
export async function contextHashOf(context) {
  // Normalizing here too guarantees one canonical hash whether the caller is
  // issuing, consuming or just comparing (string vs numeric ids, key order).
  return sha256Hex(`stepup-context-v1:${canonicalJson(normalizeContext(context))}`);
}

function invalidContext(message) {
  return Object.assign(new Error(message || 'The action details are invalid.'), { code: 'SECURITY_CONTEXT_INVALID' });
}

// Upstream parses AdminUserBindingContext with `len(fields) != 2`, a positive
// user id, a lower-cased binding type of at most 32 chars and *exactly one* of
// binding_type / provider_id (service/security_verification.go:213-222). The
// local port keeps that contract and additionally accepts integer-valued
// strings for the two ids, matching normalizeContext so that issuing and
// consuming a proof can never normalize differently.
export function normalizeAdminUserBindingContext(context) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) {
    throw invalidContext();
  }
  const present = Object.entries(context).filter(([, v]) => v !== undefined && v !== null && v !== '');
  if (present.length !== 2) throw invalidContext();
  for (const [k] of present) {
    if (!['user_id', 'provider_id', 'binding_type'].includes(k)) throw invalidContext();
  }
  const userId = Number(context.user_id);
  if (!Number.isInteger(userId) || userId <= 0) throw invalidContext();
  const hasProvider = context.provider_id !== undefined && context.provider_id !== null && context.provider_id !== '';
  const hasType = context.binding_type !== undefined && context.binding_type !== null && context.binding_type !== '';
  if (hasProvider === hasType) throw invalidContext();
  if (hasProvider) {
    const providerId = Number(context.provider_id);
    if (!Number.isInteger(providerId) || providerId <= 0) throw invalidContext();
    return { provider_id: providerId, user_id: userId };
  }
  const bindingType = String(context.binding_type).trim().toLowerCase();
  if (!bindingType || bindingType.length > 32) throw invalidContext();
  return { binding_type: bindingType, user_id: userId };
}

// Scope-aware normalization: scopes that declare a strict context shape use
// it, everything else keeps the generic field coercion above.
export function normalizeContextForScope(scope, context) {
  const spec = VERIFICATION_SCOPES[scope];
  if (spec && typeof spec.normalize === 'function') return spec.normalize(context);
  return normalizeContext(context);
}

export function normalizeContext(context) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) return {};
  const out = {};
  for (const [k, v] of Object.entries(context)) {
    if (['channel_id', 'user_id', 'token_id', 'provider_id'].includes(k)) {
      const n = Number(v);
      if (!Number.isInteger(n) || n <= 0) throw Object.assign(new Error(`invalid context field: ${k}`), { code: 'SECURITY_CONTEXT_INVALID' });
      out[k] = n;
    } else {
      out[k] = String(v).slice(0, 256);
    }
  }
  return out;
}

export async function signProofToken(env, payload) {
  const body = b64urlEncode(utf8(JSON.stringify(payload)));
  const sig = await hmac(env, 'security-proof', body);
  return `${body}.${b64urlEncode(sig)}`;
}

export async function verifyProofToken(env, token) {
  const raw = String(token || '').trim();
  const dot = raw.indexOf('.');
  if (dot <= 0 || raw.indexOf('.', dot + 1) !== -1) return null;
  const body = raw.slice(0, dot);
  const sigText = raw.slice(dot + 1);
  let payload;
  let sig;
  try {
    payload = JSON.parse(new TextDecoder().decode(b64urlDecodeStrict(body)));
    sig = b64urlDecodeStrict(sigText);
  } catch { return null; }
  if (!payload || typeof payload !== 'object' || payload.v !== TOKEN_VERSION) return null;
  const expected = await hmac(env, 'security-proof', body);
  if (expected.length !== sig.length) return null;
  let diff = 0;
  for (let i = 0; i < sig.length; i++) diff |= expected[i] ^ sig[i];
  if (diff !== 0) return null;
  return payload;
}

// Issue a proof. Callers must already have authenticated the user and fetched
// a live session basis (sessionBasisForRequest). No plaintext secret is stored.
export async function issueProof(env, {
  user, sessionBasis, method, scope, context = {},
  ttl = PROOF_TTL_SEC, now: at = nowSec(),
}) {
  await ensureStepUpSchema(env);
  if (!user || !sessionBasis) throw new Error('proof requires a user and a live session');
  const spec = VERIFICATION_SCOPES[scope];
  if (!spec) throw Object.assign(new Error('unknown verification scope'), { code: 'SECURITY_PROOF_SCOPE_MISMATCH' });
  const ctx = normalizeContextForScope(scope, context);
  const jti = randomId(16);
  const payload = {
    v: TOKEN_VERSION, uid: Number(user.id), sb: String(sessionBasis),
    scope, ctx: await contextHashOf(ctx), m: String(method),
    iat: intArg(at), exp: intArg(at + ttl), jti,
  };
  const token = await signProofToken(env, payload);
  const DB = requireDb(env);
  await DB.prepare(
    `INSERT OR IGNORE INTO authz_proof_nonces
       (jti, user_id, session_basis, scope, context_hash, method, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(...sqlArgs([jti, payload.uid, payload.sb, scope, payload.ctx, payload.m, payload.iat, payload.exp])).run();
  return {
    proof_token: token, expires_at: payload.exp, method: payload.m, scope,
    context_hash: payload.ctx, context: ctx, jti,
  };
}

function proofError(code, message) {
  return { ok: false, code, message: message || code };
}

// Verify signature, binding, expiry and single-use consumption. Atomic DELETE
// ... RETURNING means two concurrent requests cannot both consume a proof.
export async function consumeSecurityProof(env, token, {
  user, sessionBasis, scope, context = {}, now: at = nowSec(),
}) {
  if (!token || !String(token).trim()) return proofError('SECURITY_PROOF_REQUIRED', 'Additional verification required');
  const payload = await verifyProofToken(env, token);
  if (!payload) return proofError('SECURITY_PROOF_INVALID', 'Security verification is no longer valid');
  if (Number(payload.uid) !== Number(user?.id) || !timingSafeEqualStr(String(payload.sb || ''), String(sessionBasis || ''))
    || !Number.isInteger(payload.exp) || !Number.isInteger(payload.iat)) {
    return proofError('SECURITY_PROOF_INVALID', 'Security verification is no longer valid');
  }
  if (payload.exp <= at) return proofError('SECURITY_PROOF_EXPIRED', 'Security verification has expired');
  if (!VERIFICATION_SCOPES[scope] || payload.scope !== scope) {
    return proofError('SECURITY_PROOF_SCOPE_MISMATCH', 'Verification does not match this action');
  }
  let ctx;
  try { ctx = normalizeContextForScope(scope, context); } catch (e) {
    return proofError(e.code || 'SECURITY_CONTEXT_INVALID', e.message);
  }
  const hash = await contextHashOf(ctx);
  if (!timingSafeEqualStr(String(payload.ctx || ''), hash)) {
    return proofError('SECURITY_PROOF_CONTEXT_MISMATCH', 'Verification does not match this action details');
  }
  if (!VERIFICATION_SCOPES[scope].methods.includes(payload.m)) {
    return proofError('SECURITY_PROOF_METHOD_MISMATCH', 'This verification method is not allowed');
  }
  await ensureStepUpSchema(env);
  const DB = requireDb(env);
  const row = await DB.prepare('DELETE FROM authz_proof_nonces WHERE jti = ? AND expires_at > ? RETURNING *')
    .bind(...sqlArgs([String(payload.jti), intArg(at)])).first();
  if (!row) return proofError('SECURITY_PROOF_CONSUMED', 'This verification has already been used');
  if (Number(row.user_id) !== Number(payload.uid) || row.session_basis !== payload.sb
    || row.scope !== payload.scope || row.context_hash !== payload.ctx || row.method !== payload.m) {
    return proofError('SECURITY_PROOF_INVALID', 'Security verification is no longer valid');
  }
  return { ok: true, method: row.method, scope: row.scope, jti: row.jti, context: ctx };
}

// Live dashboard session required for step-up; PATs cannot satisfy it (same
// as upstream GetStepUpIdentity). Both the v2 sid session and the v1 JWT cookie
// (still issued by /api/user/login on this baseline) carry a session identity;
// PATs and bare bearer tokens never do.
export async function sessionInfoForRequest(env, request, opts = {}) {
  const resolved = await resolveSession(request, env, { touch: false, ...opts });
  if (!resolved || !resolved.ok) {
    return { ok: false, code: resolved?.code || 'AUTH_SESSION_REQUIRED' };
  }
  if (resolved.mode === 'legacy' && resolved.payload?.uid) {
    const payload = resolved.payload;
    return {
      ok: true, mode: 'legacy', userId: resolved.userId,
      basis: await sha256Hex(`legacy-session:${Number(payload.uid)}:${Number(payload.iat || 0)}`),
      created_at: Number(payload.iat || 0),
    };
  }
  if (resolved.mode !== 'session' || !resolved.session) {
    return { ok: false, code: 'AUTH_SESSION_REQUIRED' };
  }
  return {
    ok: true, mode: 'session', userId: resolved.userId, session: resolved.session,
    basis: await basisFromSession(resolved.session),
    created_at: Number(resolved.session.created_at || 0),
  };
}

// ---- GET /api/verify/methods ----
export async function getVerificationMethods(env, user, scope, sessionInfo = null) {
  const spec = VERIFICATION_SCOPES[scope];
  if (!spec) return { ok: false, status: 400, code: 'SECURITY_CONTEXT_INVALID', message: 'unknown verification scope' };
  if (spec.rootOnly && Number(user?.role) < 100) {
    return { ok: false, status: 403, code: 'SECURITY_ACTION_FORBIDDEN', message: 'You do not have permission to perform this action' };
  }
  const DB = requireDb(env);
  const twofa = await DB.prepare('SELECT is_enabled FROM twofa WHERE user_id = ? AND is_enabled = 1')
    .bind(...sqlArgs([intArg(user.id)])).first();
  const passkey = await DB.prepare('SELECT user_id FROM auth_passkeys WHERE user_id = ?')
    .bind(...sqlArgs([intArg(user.id)])).first();
  const methods = [];
  for (const method of spec.methods) {
    if (method === '2fa' && twofa) methods.push({ method, available: true });
    if (method === 'passkey' && passkey) methods.push({ method, available: true });
    if (method === 'password' && user.password_hash) methods.push({ method, available: true });
    if (method === 'session' && sessionInfo?.ok) methods.push({ method, available: true });
  }
  return {
    ok: true,
    data: {
      scope, methods, oauth_providers: [], password_encryption_enabled: false,
    },
  };
}

// ---- POST /api/verify ----
// Input: {method, scope, context, password, code}. Returns a proof on success.
export async function verifySecurityInput(env, user, body, sessionInfo = null) {
  const scope = String(body?.scope || '');
  const spec = VERIFICATION_SCOPES[scope];
  if (!spec) return { ok: false, status: 400, code: 'SECURITY_CONTEXT_INVALID', message: 'unknown verification scope' };
  if (spec.rootOnly && Number(user?.role) < 100) {
    return { ok: false, status: 403, code: 'SECURITY_ACTION_FORBIDDEN', message: 'You do not have permission to perform this action' };
  }
  const method = String(body?.method || '');
  let context;
  try { context = normalizeContextForScope(scope, body?.context); } catch (e) {
    return { ok: false, status: 400, code: e.code || 'SECURITY_CONTEXT_INVALID', message: e.message };
  }
  const available = await getVerificationMethods(env, user, scope, sessionInfo);
  if (!available.ok) return available;
  if (!available.data.methods.some((m) => m.method === method && m.available)) {
    return { ok: false, status: 403, code: 'SECURITY_PROOF_METHOD_MISMATCH', message: 'This verification method is not available' };
  }
  if (!sessionInfo?.ok || !sessionInfo.basis) {
    return { ok: false, status: 403, code: 'AUTH_SESSION_REQUIRED', message: 'a dashboard login session is required' };
  }
  let verified = false;
  if (method === 'password') {
    verified = await verifyPassword(String(body?.password || ''), user.password_hash);
  } else if (method === '2fa') {
    const DB = requireDb(env);
    const row = await dbFirst(DB, 'SELECT secret FROM twofa WHERE user_id = ? AND is_enabled = 1', intArg(user.id));
    verified = !!row && await verifyTotp(row.secret, String(body?.code || ''), nowSec());
  } else if (method === 'session') {
    verified = nowSec() - Number(sessionInfo.created_at || 0) <= SESSION_STEPUP_WINDOW_SEC;
  } else if (method === 'passkey') {
    // Upstream passkey verification requires the dedicated WebAuthn flow; this
    // generic endpoint never accepts an assertion supplied in JSON.
    return { ok: false, status: 400, code: 'SECURITY_VERIFICATION_FLOW_REQUIRED', message: 'use /api/user/passkey/verify/begin' };
  }
  if (!verified) {
    return { ok: false, status: 403, code: 'SECURITY_VERIFICATION_FAILED', message: 'Verification failed. Please try again.' };
  }
  const proof = await issueProof(env, {
    user, sessionBasis: sessionInfo.basis, method, scope, context,
  });
  return { ok: true, data: proof };
}

export async function cleanupExpiredProofs(env, now = nowSec()) {
  const DB = requireDb(env);
  const res = await DB.prepare('DELETE FROM authz_proof_nonces WHERE expires_at <= ?')
    .bind(...sqlArgs([intArg(now)])).run();
  return Number(res?.meta?.changes || 0);
}
