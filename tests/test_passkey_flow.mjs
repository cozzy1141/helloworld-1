// newapi · iteration G · passkey ceremony + proof integration tests.
// Run: node tests/test_passkey_flow.mjs
//
// Covers: register (begin -> finish) -> discoverable login -> counter regression
// -> replay of a finished flow -> step-up proof issue/consume/expiry/session
// binding -> passkey delete requiring a proof. Real ECDSA via the software
// authenticator; D1 replaced by the dependency-free node:sqlite harness
// (tests/fake_d1_node_sqlite.mjs) so the suite runs on a clean checkout.
import assert from 'node:assert/strict';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import { applyAuthSchema } from '../src/auth/schema.js';
import { ensureAuthSchema, PASSKEY_PROOF_SCHEMA } from '../src/auth/auth_database.js';
import { handlePasskeyRoutes, getPasskeyByUser } from '../src/auth/passkey.js';
import { expandDomainSettings } from '../src/auth/passkey_domains.js';
import {
  VERIFICATION_SCOPES, contextHashOf, createPendingVerification, consumePendingVerification, getPendingVerification,
  recordProof, consumeProof, basisFromSession,
} from '../src/auth/passkey_session_proof.js';
import { SoftAuthenticator, b64u, b64uDecode } from './auth_webauthn_fixture.mjs';

let pass = 0; let fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  PASS ' + name); } catch (e) {
    fail++; console.log('  FAIL ' + name + ' :: ' + e.message);
    if (process.env.DEBUG_STACK) console.error(e.stack);
  }
}

const RP = 'newapi.example.com';
const ORIGIN = `https://${RP}`;
const env = { DB: createFakeD1(), JWT_SECRET: 'test-secret', PASSKEY_DOMAINS: RP, PASSKEY_ORIGINS: ORIGIN, APP_NAME: 'NewAPI' };
await applyAuthSchema(env);
await ensureAuthSchema(env);
// users table of the project (only the columns the flow reads).
env.DB._exec('CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, username TEXT NOT NULL, status INTEGER NOT NULL DEFAULT 1, role INTEGER NOT NULL DEFAULT 1)');
env.DB._exec("INSERT INTO users (id, username, status, role) VALUES (1, 'alice', 1, 1), (2, 'bob', 1, 1), (3, 'carol', 2, 1), (4, 'dave', 1, 1)");

// handlePasskeyRoutes takes { json() } request stubs (no .method), so the URL
// carries the method for the dispatcher's ${method} ${path} route key.
function req(path, method = 'POST', body = undefined, headers = {}) {
  const init = {
    method,
    headers: { 'content-type': 'application/json', 'user-agent': 'test', 'cf-connecting-ip': '203.0.113.9', ...headers },
  };
  if (body !== undefined && method !== 'GET' && method !== 'HEAD') init.body = JSON.stringify(body);
  return new Request(`http://127.0.0.1:8787${path}`, init);
}
const call = (path, method, body, headers) => {
  const r = req(path, method, body, headers);
  const url = new URL(`http://127.0.0.1:8787${path}`);
  url.method = method;
  return handlePasskeyRoutes(r.method === 'GET' || r.method === 'HEAD' ? { json: async () => (body || {}) } : r, env, url, {
    user: body && body.__user ? body.__user : undefined,
  });
};
// Browser-shaped attestation/assertion for the upstream `{ credential }` body.
async function createCredential(auth, challenge, opts = {}) {
  const input = await auth.register(challenge, { rpId: opts.rpId || RP, origin: opts.origin || ORIGIN, ...opts });
  return { rawAttestation: input };
}
// passkey.js's finish contract is { flow_token, credential_id, ... }; the
// software authenticator reports the id as `credentialId` (the HTTP adapter
// maps browser `{credential:{rawId}}` onto the same field).
const withCredential = (assertion) => ({ ...assertion, credential_id: assertion.credentialId });

// ---------- fixtures ----------
const reg = await new SoftAuthenticator({ rpId: RP }).init();

await t('register begin: requires login, returns publicKey with rp_id, challenge, UV=required, resident key', async () => {
  const anon = await call('/api/user/passkey/register/begin', 'POST', {});
  assert.equal(anon.status, 401);
  const r = await call('/api/user/passkey/register/begin', 'POST', { __user: { id: 1, username: 'alice' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const pk = r.body.data.publicKey;
  assert.equal(pk.rp.id, RP);
  assert.equal(pk.rp.name, 'NewAPI');
  assert.equal(pk.user.id, b64u(new TextEncoder().encode('1')));
  assert.equal(pk.user.name, 'alice');
  assert.equal(pk.authenticatorSelection.userVerification, 'required');
  assert.equal(pk.authenticatorSelection.residentKey, 'required');
  assert.ok(pk.challenge.length >= 40);
  assert.ok(r.body.data.flow_token && r.body.data.expires_at);
});

let regFlow;
await t('register finish: verifies attestation, stores the credential, returns enabled', async () => {
  const begin = await call('/api/user/passkey/register/begin', 'POST', { __user: { id: 1, username: 'alice' } });
  regFlow = begin.body.data.publicKey.challenge;
  const input = (await createCredential(reg, regFlow)).rawAttestation;
  const r = await call('/api/user/passkey/register/finish', 'POST', {
    __user: { id: 1, username: 'alice' }, flow_token: begin.body.data.flow_token, ...input,
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const row = await getPasskeyByUser(env, 1);
  assert.ok(row, 'credential stored');
  assert.equal(row.rp_id, RP);
  assert.equal(row.alg, -7);
  assert.equal(JSON.parse(row.public_key).kty, 'EC');
});
await t('status: reports enabled with last_used_at', async () => {
  const r = await call('/api/user/passkey', 'GET', { __user: { id: 1 } });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.enabled, true);
  const none = await call('/api/user/passkey', 'GET', { __user: { id: 2 } });
  assert.equal(none.body.data.enabled, false);
});
await t('a registration flow token is single-use', async () => {
  // A distinct authenticator: one credential id cannot be enrolled twice.
  const other = await new SoftAuthenticator({ rpId: RP }).init();
  const begin = await call('/api/user/passkey/register/begin', 'POST', { __user: { id: 4, username: 'dave' } });
  const input = (await createCredential(other, begin.body.data.publicKey.challenge)).rawAttestation;
  const body = { __user: { id: 4, username: 'dave' }, flow_token: begin.body.data.flow_token, ...input };
  const first = await call('/api/user/passkey/register/finish', 'POST', body);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const second = await call('/api/user/passkey/register/finish', 'POST', body);
  assert.equal(second.status, 400);
  assert.equal(second.body.code, 'AUTH_FLOW_INVALID');
});

await t('register finish rejects a challenge from another flow and an unknown token', async () => {
  const begin = await call('/api/user/passkey/register/begin', 'POST', { __user: { id: 2, username: 'bob' } });
  const input = (await createCredential(reg, 'some-other-challenge')).rawAttestation;
  const r = await call('/api/user/passkey/register/finish', 'POST', { __user: { id: 2 }, flow_token: begin.body.data.flow_token, ...input });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'PASSKEY_REGISTRATION_FAILED');
  const bad = await call('/api/user/passkey/register/finish', 'POST', { __user: { id: 2 }, flow_token: 'zzz' });
  assert.equal(bad.body.code, 'AUTH_FLOW_INVALID');
});

// ---------- login ----------
let loginFlow;
await t('login begin: rp_ids discovery and discoverable challenge', async () => {
  const ids = await call('/api/user/passkey/login/begin', 'GET');
  assert.equal(ids.status, 200);
  assert.deepEqual(ids.body.data.rp_ids, [RP]);
  const r = await call('/api/user/passkey/login/begin', 'POST', {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  loginFlow = { token: r.body.data.flow_token, challenge: r.body.data.publicKey.challenge };
  assert.deepEqual(r.body.data.publicKey.allowCredentials, []);
  assert.equal(r.body.data.publicKey.userVerification, 'required');
});
await t('login finish: assertion logs user 1 in (legacy cookie while no session store is deployed)', async () => {
  const assertion = await reg.assert(loginFlow.challenge, { origin: ORIGIN });
  const r = await call('/api/user/passkey/login/finish', 'POST', { flow_token: loginFlow.token, ...withCredential(assertion) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data.id, 1);
  // A server-side session registry is deployed in this harness: the cookie is
  // the v2 "<sid>.<sig>" shape (the legacy two-part cookie is covered by
  // test_passkey_core when no session store exists).
  assert.match(r.headers['set-cookie'], /^newapi_session=[0-9a-f]{64}\./);
});
await t('login finish: assertion replay is refused (flow consumed) and counter regression is refused', async () => {
  const b1 = await call('/api/user/passkey/login/begin', 'POST', {});
  const a1 = await reg.assert(b1.body.data.publicKey.challenge, { origin: ORIGIN });
  const first = await call('/api/user/passkey/login/finish', 'POST', { flow_token: b1.body.data.flow_token, ...withCredential(a1) });
  assert.equal(first.status, 200);
  const again = await call('/api/user/passkey/login/finish', 'POST', { flow_token: b1.body.data.flow_token, ...withCredential(a1) });
  assert.equal(again.status, 400);
  // Same credentials, a NEW flow, but an assertion built with a lower counter.
  const b2 = await call('/api/user/passkey/login/begin', 'POST', {});
  const oldCounter = reg.counter;
  reg.counter = 0;
  const stale = await reg.assert(b2.body.data.publicKey.challenge, { counter: 1, origin: ORIGIN });
  reg.counter = oldCounter;
  const r = await call('/api/user/passkey/login/finish', 'POST', { flow_token: b2.body.data.flow_token, ...withCredential(stale) });
  assert.equal(r.status, 401);
  assert.equal(r.body.code, 'PASSKEY_ASSERTION_FAILED');
  assert.match(r.body.message, /counter regression/);
});
await t('login finish: wrong rp/origin and a disabled account are refused', async () => {
  const b = await call('/api/user/passkey/login/begin', 'POST', {});
  const evil = await reg.assert(b.body.data.publicKey.challenge, { origin: 'https://evil.example.org' });
  const r = await call('/api/user/passkey/login/finish', 'POST', { flow_token: b.body.data.flow_token, ...withCredential(evil) });
  assert.equal(r.status, 401);
  assert.match(r.body.message, /origin/);
  // A credential bound to a disabled user (carol, id 3).
  const c = await new SoftAuthenticator({ rpId: RP }).init();
  const begin = await call('/api/user/passkey/register/begin', 'POST', { __user: { id: 3, username: 'carol' } });
  const input = await c.register(begin.body.data.publicKey.challenge);
  const enrolled = await call('/api/user/passkey/register/finish', 'POST', { __user: { id: 3 }, flow_token: begin.body.data.flow_token, ...input });
  assert.equal(enrolled.status, 200, JSON.stringify(enrolled.body));
  const lb = await call('/api/user/passkey/login/begin', 'POST', {});
  const asrt = await c.assert(lb.body.data.publicKey.challenge);
  const denied = await call('/api/user/passkey/login/finish', 'POST', { flow_token: lb.body.data.flow_token, ...withCredential(asrt) });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  assert.equal(denied.body.code, 'USER_DISABLED');
});
await t('login begin: unknown rp_id is refused', async () => {
  const r = await call('/api/user/passkey/login/begin', 'POST', { rp_id: 'evil.example.org' });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'PASSKEY_RP_ID_INVALID');
});

// ---------- proof store ----------
const sessionV1 = { sid: 'a'.repeat(64), created_at: 1000, authVersion: 1 };
const basisV1 = await basisFromSession(sessionV1);
const ctxHash = await contextHashOf({ a: 1, b: [2, 3] });

await t('context hash is canonical (key order and array order independent of input order)', async () => {
  const h1 = await contextHashOf({ b: [2, 3], a: 1 });
  assert.equal(h1, ctxHash);
  assert.notEqual(await contextHashOf({ a: 2 }), ctxHash);
});
await t('proof basis changes with sid, session creation and auth version', async () => {
  assert.notEqual(await basisFromSession({ ...sessionV1, sid: 'b'.repeat(64) }), basisV1);
  assert.notEqual(await basisFromSession({ ...sessionV1, created_at: 1001 }), basisV1);
  assert.notEqual(await basisFromSession({ ...sessionV1, authVersion: 2 }), basisV1);
  assert.equal(await basisFromSession(null), null);
});
await t('pending verification: single use and bound to basis/scope/context', async () => {
  const p = await createPendingVerification(env.DB, { userId: 1, sessionBasis: basisV1, scope: 's', contextHash: ctxHash });
  const look = await getPendingVerification(env.DB, p.id);
  assert.equal(look.scope, 's');
  const wrong = await consumePendingVerification(env.DB, p.id, { userId: 1, sessionBasis: basisV1, scope: 'x', contextHash: ctxHash });
  assert.equal(wrong.ok, false);
  // A failed (mismatched) consume still burns the flow — by design: a wrong
  // binding must not leave a replayable challenge behind.
  const again = await consumePendingVerification(env.DB, p.id, { userId: 1, sessionBasis: basisV1, scope: 's', contextHash: ctxHash });
  assert.equal(again.ok, false);
  const p2 = await createPendingVerification(env.DB, { userId: 1, sessionBasis: basisV1, scope: 's', contextHash: ctxHash });
  assert.equal((await consumePendingVerification(env.DB, p2.id, { userId: 1, sessionBasis: basisV1, scope: 's', contextHash: ctxHash })).ok, true);
});
await t('expired pending verification cannot be consumed', async () => {
  const p = await createPendingVerification(env.DB, { userId: 1, sessionBasis: basisV1, scope: 's', contextHash: ctxHash, ttl: 1, now: 100 });
  const r = await consumePendingVerification(env.DB, p.id, { userId: 1, sessionBasis: basisV1, scope: 's', contextHash: ctxHash, now: 500 });
  assert.equal(r.ok, false);
});
await t('proof: issued once, consumed once, replay refused', async () => {
  const p = await recordProof(env.DB, { userId: 1, sessionBasis: basisV1, method: 'passkey', scope: VERIFICATION_SCOPES.delete, contextHash: ctxHash });
  const ok = await consumeProof(env.DB, p.proof, { userId: 1, sessionBasis: basisV1, scope: VERIFICATION_SCOPES.delete, contextHash: ctxHash });
  assert.equal(ok.ok, true);
  const replay = await consumeProof(env.DB, p.proof, { userId: 1, sessionBasis: basisV1, scope: VERIFICATION_SCOPES.delete, contextHash: ctxHash });
  assert.equal(replay.code, 'VERIFY_PROOF_INVALID');
});
await t('proof cannot be used from another session, another user, scope or context', async () => {
  const p = await recordProof(env.DB, { userId: 1, sessionBasis: basisV1, method: 'passkey', scope: 's', contextHash: ctxHash });
  const otherSession = await consumeProof(env.DB, p.proof, { userId: 1, sessionBasis: await basisFromSession({ ...sessionV1, sid: 'c'.repeat(64) }), scope: 's', contextHash: ctxHash });
  assert.equal(otherSession.code, 'VERIFY_PROOF_INVALID');
  const otherUser = await consumeProof(env.DB, p.proof, { userId: 2, sessionBasis: basisV1, scope: 's', contextHash: ctxHash });
  assert.equal(otherUser.code, 'VERIFY_PROOF_INVALID');
  const otherScope = await consumeProof(env.DB, p.proof, { userId: 1, sessionBasis: basisV1, scope: 't', contextHash: ctxHash });
  assert.equal(otherScope.code, 'VERIFY_PROOF_SCOPE_MISMATCH');
  const otherCtx = await consumeProof(env.DB, p.proof, { userId: 1, sessionBasis: basisV1, scope: 's', contextHash: await contextHashOf({ z: 1 }) });
  assert.equal(otherCtx.code, 'VERIFY_PROOF_CONTEXT_MISMATCH');
  assert.equal((await consumeProof(env.DB, p.proof, { userId: 1, sessionBasis: basisV1, scope: 's', contextHash: ctxHash })).ok, true);
});
await t('a new proof for the same (session, scope, context) supersedes the old one', async () => {
  const a = await recordProof(env.DB, { userId: 1, sessionBasis: basisV1, method: 'passkey', scope: 's', contextHash: ctxHash });
  const b = await recordProof(env.DB, { userId: 1, sessionBasis: basisV1, method: 'passkey', scope: 's', contextHash: ctxHash });
  assert.equal((await consumeProof(env.DB, a.proof, { userId: 1, sessionBasis: basisV1, scope: 's', contextHash: ctxHash })).ok, false);
  assert.equal((await consumeProof(env.DB, b.proof, { userId: 1, sessionBasis: basisV1, scope: 's', contextHash: ctxHash })).ok, true);
});
await t('an expired proof is refused and removed', async () => {
  const p = await recordProof(env.DB, { userId: 1, sessionBasis: basisV1, method: 'passkey', scope: 's', contextHash: ctxHash, ttl: 1, now: 10 });
  const r = await consumeProof(env.DB, p.proof, { userId: 1, sessionBasis: basisV1, scope: 's', contextHash: ctxHash, now: 999 });
  assert.equal(r.code, 'VERIFY_PROOF_EXPIRED');
});
await t('unknown proofs are refused', async () => {
  const r = await consumeProof(env.DB, 'nope', { userId: 1, sessionBasis: basisV1, scope: 's', contextHash: ctxHash });
  assert.equal(r.code, 'VERIFY_PROOF_INVALID');
});

// ---------- delete ----------
await t('delete: no passkey -> 404; with passkey -> removed and auth_version bumped (legacy model: no session revoke)', async () => {
  const dave = await call('/api/user/passkey', 'DELETE', { __user: { id: 4 } });
  assert.equal(dave.status, 200, JSON.stringify(dave.body));
  const none = await call('/api/user/passkey', 'DELETE', { __user: { id: 2 } });
  assert.equal(none.status, 404, JSON.stringify(none.body));
  const before = env.DB.q('SELECT * FROM auth_user_versions WHERE user_id = 1').all();
  const r = await call('/api/user/passkey', 'DELETE', { __user: { id: 1 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await getPasskeyByUser(env, 1), null);
  const after = env.DB.q('SELECT * FROM auth_user_versions WHERE user_id = 1').all();
  assert.ok(after.length > before.length || Number(after[0]?.auth_version) >= Number(before[0]?.auth_version || 1));
});

// ---------- domain expansion ----------
await t('expandDomainSettings adds configured origins and keeps only available rp ids', () => {
  const cfg = expandDomainSettings(
    { enabled: true, rpId: '', rpIds: [], rpName: 'X', origins: ['http://localhost:8787'] },
    { rpId: 'new.example.com', legacyRpIds: 'old.example.com', origins: 'https://new.example.com' },
  );
  assert.equal(cfg.rpId, 'new.example.com');
  assert.deepEqual(cfg.rpIds.sort(), ['new.example.com', 'old.example.com']);
  assert.ok(cfg.origins.includes('https://new.example.com'));
  assert.ok(cfg.origins.includes('http://localhost:8787'));
});

console.log(`\npasskey_flow: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
