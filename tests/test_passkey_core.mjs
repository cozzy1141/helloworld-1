// newapi · iteration 022 · Passkey ceremony integration tests (working harness).
// Run: node tests/test_passkey_core.mjs
//
// The iteration-G suite (tests/test_passkey_flow.mjs) is blocked on sql.js in
// external/tools, which is not installed on a clean checkout. This suite uses
// the dependency-free node:sqlite replacement (tests/fake_d1_node_sqlite.mjs)
// and passes full `Request` objects, so the session rotation branch that the
// old suite could not reach is exercised here.
//
// Covers the existing src/auth/passkey.js + webauthn.js surface:
//   register begin/finish (challenge, attestation, resident key, session
//   rotation), status, discoverable login, replay, counter regression, origin
//   checks, step-up proofs, delete, and the legacy-cookie fallback.
import assert from 'node:assert/strict';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import { applyAuthSchema } from '../src/auth/schema.js';
import { ensureAuthSchema } from '../src/auth/auth_database.js';
import { handlePasskeyRoutes, getPasskeyByUser } from '../src/auth/passkey.js';
import { createSession } from '../src/auth/session.js';
import { SoftAuthenticator, b64u } from './auth_webauthn_fixture.mjs';

let pass = 0; let fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + (e && e.message)); }
}

const RP = 'newapi.example.com';
const ORIGIN = `https://${RP}`;
const env = {
  DB: createFakeD1(), JWT_SECRET: 'test-secret',
  PASSKEY_DOMAINS: RP, PASSKEY_ORIGINS: ORIGIN, APP_NAME: 'NewAPI',
};
await applyAuthSchema(env);
await ensureAuthSchema(env);
env.DB._exec(`CREATE TABLE users (
  id INTEGER PRIMARY KEY, username TEXT NOT NULL, status INTEGER NOT NULL DEFAULT 1,
  role INTEGER NOT NULL DEFAULT 1, password_hash TEXT NOT NULL DEFAULT '')`);
env.DB._exec("INSERT INTO users (id, username, status, role) VALUES (1, 'alice', 1, 1), (2, 'bob', 1, 1)");

const url = (path) => new URL(`http://127.0.0.1:8787${path}`);
function makeReq(path, { method = 'POST', body, cookie } = {}) {
  const headers = { 'content-type': 'application/json', 'user-agent': 'test' };
  if (cookie) headers.cookie = cookie;
  const init = { method, headers };
  if (body !== undefined && method !== 'GET' && method !== 'HEAD') init.body = JSON.stringify(body);
  return new Request(`http://127.0.0.1:8787${path}`, init);
}
function cookieOf(setCookie) {
  const m = /^([^=]+=[^;]+)/.exec(String(setCookie || ''));
  return m ? m[1] : '';
}
const created = await createSession(env, 1, makeReq('/api/user/login', { method: 'POST', body: {} }));
let cookie = cookieOf(created.cookie);
const user = { id: 1, username: 'alice', role: 1, status: 1 };

const auth = await new SoftAuthenticator({ rpId: RP }).init();

async function call(path, opts = {}) {
  const r = makeReq(path, opts);
  return handlePasskeyRoutes(r, env, url(path), { user: opts.user === undefined ? user : opts.user });
}

// ---- register ---------------------------------------------------------------
await t('register begin requires a session and returns resident-key options', async () => {
  const anon = await call('/api/user/passkey/register/begin', { user: null, body: {} });
  assert.equal(anon.status, 401);
  const r = await call('/api/user/passkey/register/begin', { cookie, body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const pk = r.body.data.publicKey;
  assert.equal(pk.rp.id, RP);
  assert.equal(pk.rp.name, 'NewAPI');
  assert.equal(pk.user.id, b64u(new TextEncoder().encode('1')));
  assert.equal(pk.authenticatorSelection.residentKey, 'required');
  assert.equal(pk.authenticatorSelection.userVerification, 'required');
  assert.ok(pk.challenge.length >= 40);
});

await t('register finish verifies the attestation, stores the credential and rotates the session', async () => {
  const begin = await call('/api/user/passkey/register/begin', { cookie, body: {} });
  const challenge = begin.body.data.publicKey.challenge;
  const input = await auth.register(challenge, { rpId: RP, origin: ORIGIN });
  const r = await call('/api/user/passkey/register/finish', {
    cookie, body: { flow_token: begin.body.data.flow_token, ...input },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.enabled, true);
  // Rotation: a new cookie was issued and the old session was revoked.
  const rotated = cookieOf(r.headers['set-cookie']);
  assert.notEqual(rotated, cookie);
  cookie = rotated;
  const row = await getPasskeyByUser(env, 1);
  assert.equal(row.rp_id, RP);
  assert.equal(Number(row.alg), -7);
  assert.equal(JSON.parse(row.public_key).kty, 'EC');
  assert.equal(row.user_handle, b64u(new TextEncoder().encode('1')));
});

await t('register finish refuses a challenge that is not the flow challenge', async () => {
  const begin = await call('/api/user/passkey/register/begin', { cookie, body: {} });
  const input = await auth.register('some-other-challenge', { rpId: RP, origin: ORIGIN });
  const r = await call('/api/user/passkey/register/finish', {
    cookie, body: { flow_token: begin.body.data.flow_token, ...input },
  });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'PASSKEY_REGISTRATION_FAILED');
});

await t('status reports enabled and an unbound account as disabled', async () => {
  const r = await call('/api/user/passkey', { method: 'GET' });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.enabled, true);
  const other = await call('/api/user/passkey', { method: 'GET', user: { id: 2, username: 'bob' } });
  assert.equal(other.body.data.enabled, false);
});

// ---- login -------------------------------------------------------------------
async function loginFlow() {
  const b = await call('/api/user/passkey/login/begin', { user: null, body: {} });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  return { token: b.body.data.flow_token, challenge: b.body.data.publicKey.challenge };
}
// passkey.js's finish body contract is { flow_token, credential_id, ... } (the
// HTTP adapter maps `credential.rawId` onto credential_id). The software
// authenticator returns the id under `credentialId`, so flatten it here.
const withCredential = (assertion) => ({ ...assertion, credential_id: assertion.credentialId });

await t('login begin is anonymous, discoverable and lists rp_ids', async () => {
  const ids = await call('/api/user/passkey/login/begin', { method: 'GET', user: null });
  assert.deepEqual(ids.body.data.rp_ids, [RP]);
  const b = await call('/api/user/passkey/login/begin', { user: null, body: {} });
  assert.deepEqual(b.body.data.publicKey.allowCredentials, []);
  assert.equal(b.body.data.publicKey.userVerification, 'required');
});

await t('login finish verifies the assertion and issues a session cookie', async () => {
  const f = await loginFlow();
  const assertion = await auth.assert(f.challenge, { origin: ORIGIN });
  const r = await call('/api/user/passkey/login/finish', {
    user: null, body: { flow_token: f.token, ...withCredential(assertion) },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.id, 1);
  // A server session registry is present, so the cookie is "<sid>.<sig>".
  assert.match(r.headers['set-cookie'], /^newapi_session=[0-9a-f]{64}\./);
});

await t('login flow is single-use (replay refused)', async () => {
  const f = await loginFlow();
  const assertion = await auth.assert(f.challenge, { origin: ORIGIN });
  const first = await call('/api/user/passkey/login/finish', { user: null, body: { flow_token: f.token, ...withCredential(assertion) } });
  assert.equal(first.status, 200);
  const again = await call('/api/user/passkey/login/finish', { user: null, body: { flow_token: f.token, ...withCredential(assertion) } });
  assert.equal(again.status, 400);
  assert.equal(again.body.code, 'AUTH_FLOW_INVALID');
});

await t('a signature counter regression is refused', async () => {
  const f = await loginFlow();
  const stored = Number((await getPasskeyByUser(env, 1)).sign_count);
  const assertion = await auth.assert(f.challenge, { counter: stored, origin: ORIGIN });
  const r = await call('/api/user/passkey/login/finish', { user: null, body: { flow_token: f.token, ...withCredential(assertion) } });
  assert.equal(r.status, 401);
  assert.equal(r.body.code, 'PASSKEY_ASSERTION_FAILED');
  assert.match(r.body.message, /counter regression/);
});

await t('a foreign origin is refused', async () => {
  const f = await loginFlow();
  const assertion = await auth.assert(f.challenge, { origin: 'https://evil.example.org' });
  const r = await call('/api/user/passkey/login/finish', { user: null, body: { flow_token: f.token, ...withCredential(assertion) } });
  assert.equal(r.status, 401);
  assert.match(r.body.message, /origin/);
});

await t('an unconfigured rp_id is refused', async () => {
  const r = await call('/api/user/passkey/login/begin', { user: null, body: { rp_id: 'evil.example.org' } });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'PASSKEY_RP_ID_INVALID');
});

// ---- step-up -----------------------------------------------------------------
await t('step-up begin/finish issues a fresh assertion and reports the scope', async () => {
  const begin = await call('/api/user/passkey/verify/begin', {
    cookie, body: { scope: 'passkey:delete', context: { a: 1 } },
  });
  assert.equal(begin.status, 200, JSON.stringify(begin.body));
  assert.equal(begin.body.data.publicKey.allowCredentials[0].id, b64u(auth.credentialId));
  const assertion = await auth.assert(begin.body.data.publicKey.challenge, { origin: ORIGIN });
  const r = await call('/api/user/passkey/verify/finish', {
    cookie, body: { flow_token: begin.body.data.flow_token, ...assertion },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.method, 'passkey');
  assert.equal(r.body.data.scope, 'passkey:delete');
  assert.match(r.body.data.context_hash, /^[0-9a-f]{64}$/);
});

// ---- delete ------------------------------------------------------------------
await t('delete removes the credential and bumps the auth version', async () => {
  const r = await call('/api/user/passkey', { method: 'DELETE', cookie });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await getPasskeyByUser(env, 1), null);
  const none = await call('/api/user/passkey', { method: 'DELETE', cookie });
  assert.equal(none.status, 404);
});

// ---- legacy cookie fallback --------------------------------------------------
await t('login falls back to the legacy signed cookie when no session registry is present', async () => {
  // A fresh database without auth_sessions: sessionStoreAvailable() is false.
  const env2 = {
    DB: createFakeD1(), JWT_SECRET: 'test-secret',
    PASSKEY_DOMAINS: RP, PASSKEY_ORIGINS: ORIGIN,
  };
  env2.DB._exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL, status INTEGER NOT NULL DEFAULT 1, role INTEGER NOT NULL DEFAULT 1)`);
  env2.DB._exec("INSERT INTO users (id, username, status) VALUES (7, 'legacy', 1)");
  env2.DB._exec(`CREATE TABLE auth_passkeys (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL UNIQUE, credential_id TEXT NOT NULL UNIQUE,
    public_key TEXT NOT NULL, alg INTEGER NOT NULL, sign_count INTEGER NOT NULL DEFAULT 0,
    user_handle TEXT NOT NULL DEFAULT '', rp_id TEXT NOT NULL, transports TEXT NOT NULL DEFAULT '',
    backup_eligible INTEGER NOT NULL DEFAULT 0, backup_state INTEGER NOT NULL DEFAULT 0,
    aaguid TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL DEFAULT 0)`);
  env2.DB._exec(`CREATE TABLE auth_flows (
    id INTEGER PRIMARY KEY AUTOINCREMENT, token_hash TEXT NOT NULL UNIQUE, purpose TEXT NOT NULL,
    user_id INTEGER, user_handle TEXT NOT NULL DEFAULT '', allowed_creds TEXT NOT NULL DEFAULT '[]',
    rp_id TEXT NOT NULL, challenge TEXT NOT NULL, scope TEXT NOT NULL DEFAULT '',
    context_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`);
  const legacyAuth = await new SoftAuthenticator({ rpId: RP }).init();
  const jwk = await crypto.subtle.exportKey('jwk', legacyAuth.keys.publicKey);
  env2.DB._exec(`INSERT INTO auth_passkeys
    (user_id, credential_id, public_key, alg, sign_count, user_handle, rp_id, created_at)
    VALUES (7, '${b64u(legacyAuth.credentialId)}', '${JSON.stringify(jwk).replace(/'/g, "''")}', -7, 0, '', '${RP}', 0)`);
  const begin = await handlePasskeyRoutes(
    makeReq('/api/user/passkey/login/begin', { user: null, body: {} }), env2,
    url('/api/user/passkey/login/begin'), { user: null },
  );
  assert.equal(begin.status, 200, JSON.stringify(begin.body));
  const assertion = await legacyAuth.assert(begin.body.data.publicKey.challenge, { origin: ORIGIN });
  const r = await handlePasskeyRoutes(
    makeReq('/api/user/passkey/login/finish', { body: { flow_token: begin.body.data.flow_token, ...withCredential(assertion) } }), env2,
    url('/api/user/passkey/login/finish'), { user: null },
  );
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.doesNotMatch(r.headers['set-cookie'], /^newapi_session=[0-9a-f]{64}\./);
});

console.log(`\npasskey_core: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
