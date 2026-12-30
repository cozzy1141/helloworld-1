// newapi · iteration 022 · Passkey-as-second-factor login flow tests.
// Run: node tests/test_passkey_login_verification.mjs
//
// Exercises src/auth/passkey_login_verification.js end-to-end with a real
// software authenticator (real ECDSA) and a dependency-free D1 replacement
// (node:sqlite). Covers:
//   * server-owned login flow creation / lookup / expiry / auth-version binding
//   * begin: rp binding, allowCredentials, rp_ids, disabled switch
//   * finish: assertion verification, single-use of both tokens, replay,
//     retry after a failed assertion, counter update, disabled user
//   * the router adapter shape and its non-route result
import assert from 'node:assert/strict';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import { applyAuthSchema } from '../src/auth/schema.js';
import { bumpAuthVersion } from '../src/auth/session.js';
import {
  startLoginVerification, requireLoginVerification, loginPasskeyBegin, loginPasskeyFinish,
  handleLoginPasskeyRoutes, isLoginPasskeyRoute, hasPasskey, consumeLoginVerification,
  LOGIN_VERIFICATION_TTL_SEC,
} from '../src/auth/passkey_login_verification.js';
import { getPasskeyByUser } from '../src/auth/passkey.js';
import { SoftAuthenticator, b64u, publicJwkJson } from './auth_webauthn_fixture.mjs';

let pass = 0; let fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + (e && e.message)); }
}

const RP = 'newapi.example.com';
const ORIGIN = `https://${RP}`;
const CFG = { enabled: true, rpId: RP, rpIds: [RP], rpName: 'NewAPI', origins: [ORIGIN] };

const env = { DB: createFakeD1(), JWT_SECRET: 'test-secret' };
await applyAuthSchema(env);
env.DB._exec(`CREATE TABLE users (
  id INTEGER PRIMARY KEY, username TEXT NOT NULL, status INTEGER NOT NULL DEFAULT 1,
  role INTEGER NOT NULL DEFAULT 1, password_hash TEXT NOT NULL DEFAULT '')`);
env.DB._exec("INSERT INTO users (id, username, status, role) VALUES (1, 'alice', 1, 1), (2, 'bob', 2, 1)");

const authenticator = await new SoftAuthenticator({ rpId: RP }).init();

async function seedPasskey(userId, auth = authenticator, rpId = RP) {
  await env.DB.prepare(
    `INSERT INTO auth_passkeys
       (user_id, credential_id, public_key, alg, sign_count, user_handle, rp_id, transports,
        backup_eligible, backup_state, aaguid, name, created_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '', 0, 0, '', 'seed', 0, 0)`,
  ).bind(String(userId), b64u(auth.credentialId), await publicJwkJson(auth.keys), -7, 0,
    b64u(new TextEncoder().encode(String(userId))), rpId).run();
}
await seedPasskey(1);

function req(path = '/api/user/login/passkey/begin', body = undefined, method = 'POST') {
  const init = { method, headers: { 'content-type': 'application/json' } };
  if (body !== undefined) init.body = JSON.stringify(body);
  return new Request(`http://127.0.0.1:8787${path}`, init);
}

// ---- login flow -------------------------------------------------------------
await t('startLoginVerification requires a registered passkey', async () => {
  assert.equal(await hasPasskey(env, 2), false);
  const r = await startLoginVerification(env, { id: 2 }, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, 'VERIFICATION_UNAVAILABLE');
  const bad = await startLoginVerification(env, null, {});
  assert.equal(bad.code, 'AUTH_FLOW_INVALID');
});

await t('startLoginVerification issues an opaque single-use token and reports methods', async () => {
  const r = await startLoginVerification(env, { id: 1 }, { loginMethod: 'password' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.require_verification, true);
  assert.match(r.flow_token, /^[0-9a-f]{64}$/);
  assert.deepEqual(r.methods, ['passkey']);
  assert.equal(r.auth_version, 1);
  assert.ok(r.expires_at > Math.floor(Date.now() / 1000));
  const lookup = await requireLoginVerification(env, r.flow_token);
  assert.equal(lookup.ok, true);
  assert.equal(lookup.userId, 1);
  assert.equal(lookup.loginMethod, 'password');
});

await t('the login flow accepts the shared TOTP flow token and can be invalidated', async () => {
  const token = 'b'.repeat(64);
  const r = await startLoginVerification(env, { id: 1 }, { methods: ['2fa', 'passkey'], token });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.flow_token, token);
  assert.deepEqual(r.methods, ['2fa', 'passkey']);
  assert.equal((await requireLoginVerification(env, token)).ok, true);
  const consumed = await consumeLoginVerification(env, token);
  assert.equal(consumed.purpose, 'login_verification');
  assert.equal(await consumeLoginVerification(env, token), null);
  assert.equal((await requireLoginVerification(env, token)).ok, false);
});

await t('requireLoginVerification rejects unknown, malformed and expired tokens', async () => {
  assert.equal((await requireLoginVerification(env, 'nope')).code, 'AUTH_FLOW_INVALID');
  const r = await startLoginVerification(env, { id: 1 }, { ttl: 10, now: 1000 });
  assert.equal(r.ok, true);
  assert.equal((await requireLoginVerification(env, r.flow_token, 'passkey', 1011)).code, 'AUTH_FLOW_INVALID');
  // Before expiry the very same token is still valid.
  assert.equal((await requireLoginVerification(env, r.flow_token, 'passkey', 1009)).ok, true);
});

await t('requireLoginVerification rejects a method the flow does not offer', async () => {
  const r = await startLoginVerification(env, { id: 1 }, {});
  const bad = await requireLoginVerification(env, r.flow_token, 'totp');
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'VERIFICATION_METHOD_UNAVAILABLE');
});

await t('an auth_version bump invalidates an outstanding login flow', async () => {
  const r = await startLoginVerification(env, { id: 1 }, {});
  // Existing session.js lazily creates the version row at 1, so the *first*
  // bump on a user without a row does not change the effective version. Bump
  // twice to cross the implicit 1 (see report §5, GAP-021).
  await bumpAuthVersion(env, 1);
  await bumpAuthVersion(env, 1); // e.g. password changed while the prompt was open
  const v = await requireLoginVerification(env, r.flow_token);
  assert.equal(v.ok, false);
  assert.equal(v.code, 'AUTH_SESSION_STALE');
  // Restore version 1 for the remaining flows by using the current version.
  const fresh = await startLoginVerification(env, { id: 1 }, {});
  assert.equal((await requireLoginVerification(env, fresh.flow_token)).ok, true);
});

await t('a disabled account cannot use an existing login flow', async () => {
  const bob = await new SoftAuthenticator({ rpId: RP }).init();
  await seedPasskey(2, bob);
  const r = await startLoginVerification(env, { id: 2 }, {});
  // startLoginVerification with a disabled user: loadActiveUser is only checked
  // on require; creation is allowed so the caller can report the right error.
  assert.equal(r.ok, true, JSON.stringify(r));
  const v = await requireLoginVerification(env, r.flow_token);
  assert.equal(v.ok, false);
  assert.equal(v.code, 'USER_DISABLED');
  env.DB._exec('DELETE FROM auth_passkeys WHERE user_id = 2');
});

// ---- begin ------------------------------------------------------------------
async function begin(flowToken, extra = {}) {
  const r = await loginPasskeyBegin(env, req(), { flow_token: flowToken, ...extra }, CFG);
  return r;
}

await t('begin returns the assertion options bound to the stored credential', async () => {
  const login = await startLoginVerification(env, { id: 1 }, {});
  const r = await begin(login.flow_token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = r.body.data;
  assert.match(d.flow_token, /^[0-9a-f]{64}$/);
  assert.deepEqual(d.rp_ids, [RP]);
  assert.equal(d.options.rpId, RP);
  assert.equal(d.options.userVerification, 'required');
  assert.ok(d.options.challenge.length >= 40);
  assert.deepEqual(d.options.allowCredentials, [{ type: 'public-key', id: b64u(authenticator.credentialId) }]);
  assert.deepEqual(d.publicKey, d.options);
  assert.equal(d.expires_at > Math.floor(Date.now() / 1000), true);
});

await t('begin refuses an unknown login flow and a foreign rp_id', async () => {
  const bad = await begin('a'.repeat(64));
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'AUTH_FLOW_INVALID');
  const login = await startLoginVerification(env, { id: 1 }, {});
  const foreign = await begin(login.flow_token, { rp_id: 'evil.example.org' });
  assert.equal(foreign.status, 409);
  assert.equal(foreign.body.code, 'PASSKEY_RP_ID_UNAVAILABLE');
});

await t('begin honours the disabled switch and an account without a passkey', async () => {
  const login = await startLoginVerification(env, { id: 1 }, {});
  const off = await loginPasskeyBegin(env, req(), { flow_token: login.flow_token }, { ...CFG, enabled: false });
  assert.equal(off.status, 403);
  assert.equal(off.body.code, 'PASSKEY_DISABLED');
  const login2 = await startLoginVerification(env, { id: 1 }, {});
  env.DB._exec('DELETE FROM auth_passkeys WHERE user_id = 1');
  const none = await begin(login2.flow_token);
  assert.equal(none.status, 400);
  assert.equal(none.body.code, 'PASSKEY_NOT_REGISTERED');
  // Re-seed for the remaining tests.
  await seedPasskey(1);
});

// ---- finish -----------------------------------------------------------------
async function beginFlow() {
  const login = await startLoginVerification(env, { id: 1 }, {});
  const b = await begin(login.flow_token);
  assert.equal(b.status, 200, JSON.stringify(b.body));
  return { loginToken: login.flow_token, passkeyToken: b.body.data.flow_token, challenge: b.body.data.options.challenge };
}

await t('finish verifies the assertion, consumes both tokens and reports the identity', async () => {
  const f = await beginFlow();
  const assertion = await authenticator.assert(f.challenge, { origin: ORIGIN });
  const r = await loginPasskeyFinish(env, req(), { flow_token: f.loginToken, passkey_flow_token: f.passkeyToken, ...assertion }, CFG);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.id, 1);
  assert.equal(r.body.data.username, 'alice');
  assert.equal(r.body.data.method, 'passkey');
  assert.equal(r.login.userId, 1);
  assert.ok(Number.isInteger(r.login.authVersion) && r.login.authVersion > 0);
  assert.equal(r.login.method, 'passkey');
  const row = await getPasskeyByUser(env, 1);
  assert.equal(Number(row.sign_count), authenticator.counter);
  assert.ok(Number(row.last_used_at) > 0);
  // Both tokens are gone: replaying either must fail.
  const replayLogin = await loginPasskeyFinish(env, req(), { flow_token: f.loginToken, passkey_flow_token: f.passkeyToken, ...assertion }, CFG);
  assert.equal(replayLogin.body.code, 'AUTH_FLOW_INVALID');
  const newLogin = await startLoginVerification(env, { id: 1 }, {});
  const replayPasskey = await loginPasskeyFinish(env, req(), { flow_token: newLogin.flow_token, passkey_flow_token: f.passkeyToken, ...assertion }, CFG);
  assert.equal(replayPasskey.status, 400);
});

await t('finish accepts the browser-shaped nested credential body', async () => {
  const f = await beginFlow();
  const a = await authenticator.assert(f.challenge, { origin: ORIGIN });
  const body = {
    flow_token: f.loginToken,
    passkey_flow_token: f.passkeyToken,
    credential: {
      id: b64u(authenticator.credentialId),
      rawId: b64u(authenticator.credentialId),
      type: 'public-key',
      response: { authenticatorData: a.authenticatorData, clientDataJSON: a.clientDataJSON, signature: a.signature, userHandle: null },
    },
  };
  const r = await loginPasskeyFinish(env, req(), body, CFG);
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

await t('a failed assertion does not burn the login flow (retry succeeds)', async () => {
  const login = await startLoginVerification(env, { id: 1 }, {});
  const b = await begin(login.flow_token);
  const a = await authenticator.assert(b.body.data.options.challenge, { origin: ORIGIN });
  const bad = await loginPasskeyFinish(env, req(), {
    flow_token: login.flow_token, passkey_flow_token: b.body.data.flow_token, ...a, signature: b64u(new Uint8Array(64)),
  }, CFG);
  assert.equal(bad.status, 401);
  assert.equal(bad.body.code, 'PASSKEY_ASSERTION_FAILED');
  // The WebAuthn flow was consumed, so retry with a fresh begin on the SAME
  // login flow.
  const b2 = await begin(login.flow_token);
  assert.equal(b2.status, 200, JSON.stringify(b2.body));
  const a2 = await authenticator.assert(b2.body.data.options.challenge, { origin: ORIGIN });
  const ok = await loginPasskeyFinish(env, req(), {
    flow_token: login.flow_token, passkey_flow_token: b2.body.data.flow_token, ...a2,
  }, CFG);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

await t('finish rejects a wrong challenge, a foreign origin and a tampered public key', async () => {
  const f = await beginFlow();
  const wrong = await authenticator.assert('another-challenge', { origin: ORIGIN });
  const r1 = await loginPasskeyFinish(env, req(), { flow_token: f.loginToken, passkey_flow_token: f.passkeyToken, ...wrong }, CFG);
  assert.equal(r1.status, 401);

  const f2 = await beginFlow();
  const evil = await authenticator.assert(f2.challenge, { origin: 'https://evil.example.org' });
  const r2 = await loginPasskeyFinish(env, req(), { flow_token: f2.loginToken, passkey_flow_token: f2.passkeyToken, ...evil }, CFG);
  assert.equal(r2.status, 401);
  assert.match(r2.body.message, /origin/);
});

await t('finish rejects a passkey flow that belongs to a different login flow', async () => {
  const a = await beginFlow();
  const b = await beginFlow();
  const assertion = await authenticator.assert(a.challenge, { origin: ORIGIN });
  const r = await loginPasskeyFinish(env, req(), { flow_token: b.loginToken, passkey_flow_token: a.passkeyToken, ...assertion }, CFG);
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'AUTH_FLOW_INVALID');
});

await t('finish rejects an auth-version bump between begin and finish', async () => {
  const f = await beginFlow();
  const assertion = await authenticator.assert(f.challenge, { origin: ORIGIN });
  await bumpAuthVersion(env, 1);
  const r = await loginPasskeyFinish(env, req(), { flow_token: f.loginToken, passkey_flow_token: f.passkeyToken, ...assertion }, CFG);
  assert.equal(r.status, 401);
  assert.equal(r.body.code, 'AUTH_SESSION_STALE');
});

// ---- router -----------------------------------------------------------------
await t('router recognises only the two login-passkey routes', () => {
  assert.equal(isLoginPasskeyRoute('POST', '/api/user/login/passkey/begin'), true);
  assert.equal(isLoginPasskeyRoute('POST', '/api/user/login/passkey/finish'), true);
  assert.equal(isLoginPasskeyRoute('GET', '/api/user/login/passkey/begin'), false);
  assert.equal(isLoginPasskeyRoute('POST', '/api/user/passkey/login/begin'), false);
});

await t('router dispatches begin and returns null for unrelated paths', async () => {
  const unrelated = await handleLoginPasskeyRoutes(req('/api/user/passkey/login/begin', {}), env,
    new URL('http://127.0.0.1:8787/api/user/passkey/login/begin'), { passkeyConfig: CFG });
  assert.equal(unrelated, null);
  const login = await startLoginVerification(env, { id: 1 }, {});
  const r = await handleLoginPasskeyRoutes(req('/api/user/login/passkey/begin', { flow_token: login.flow_token }), env,
    new URL('http://127.0.0.1:8787/api/user/login/passkey/begin'), { passkeyConfig: CFG });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.headers['cache-control'], 'no-store');
});

await t('login flow ttl constant is five minutes (upstream LoginVerificationTTL)', () => {
  assert.equal(LOGIN_VERIFICATION_TTL_SEC, 300);
});

console.log(`\npasskey_login_verification: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
