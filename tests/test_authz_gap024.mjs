// newapi · GAP-024 · unit tests for D1 policy rows, role fallback, catalog
// payload and step-up proof generation/verification (expiry, tamper, binding).
// Run: node tests/test_authz_gap024.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
// Use the dependency-free node:sqlite D1 shim so this suite runs on a clean
// checkout (`npm run test:unit`) without sql.js in external/tools.
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import { applyAuthSchema } from '../src/auth/schema.js';
import {
  ensureAuthzSchema, catalogForUser, createRole, assignRoles, isKnownPermission,
} from '../src/auth/authz.js';
import {
  ensureAuthzPolicySchema, replaceUserPolicy, replaceRolePolicy, policyAllows,
} from '../src/auth/authz_policy.js';
import { checkPermission, channelPermissionFor } from '../src/auth/authz_guard.js';
import { buildCatalogPayload } from '../src/auth/authz_catalog.js';
import {
  ensureStepUpSchema, issueProof, consumeSecurityProof, verifyProofToken,
  getVerificationMethods, contextHashOf, normalizeContext, PROOF_TTL_SEC,
  sessionInfoForRequest,
} from '../src/auth/step_up.js';
import { hashPassword, signSession, SESSION_COOKIE } from '../src/lib.js';

let pass = 0; let fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  PASS ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + e.message); }
}

const JWT = 'dev-only-insecure-secret-change-me';
const root = { id: 1, role: 100, username: 'root' };
const admin = { id: 2, role: 10, username: 'admin' };
const user = { id: 3, role: 1, username: 'bob' };

function makeEnv() {
  const DB = createFakeD1();
  DB._exec(`CREATE TABLE IF NOT EXISTS twofa (
    user_id INTEGER PRIMARY KEY, secret TEXT, is_enabled INTEGER NOT NULL DEFAULT 0)`);
  return { DB, JWT_SECRET: JWT };
}
async function setup() {
  const env = makeEnv();
  await applyAuthSchema(env);
  await ensureAuthzSchema(env);
  await ensureAuthzPolicySchema(env);
  await ensureStepUpSchema(env);
  return env;
}

// ---------- D1 policy table ----------
await t('policy schema is idempotent and rows survive re-ensure', async () => {
  const env = await setup();
  await replaceUserPolicy(env, user.id, [{ permission: 'log:read', effect: 'allow' }]);
  await ensureAuthzPolicySchema(env);
  assert.equal(await policyAllows(env, user, 'log:read'), true);
});

await t('explicit policy allow hits, deny wins, unknown permission fails closed', async () => {
  const env = await setup();
  await replaceUserPolicy(env, user.id, [
    { permission: 'log:read', effect: 'allow' },
    { permission: 'channel:read', effect: 'deny' },
  ]);
  assert.equal(await policyAllows(env, user, 'log:read'), true, 'allow hit');
  assert.equal(await policyAllows(env, user, 'channel:read'), false, 'deny hit');
  assert.equal(await policyAllows(env, user, 'channel:write'), false, 'no row = miss');
  assert.equal(await policyAllows(env, user, 'bogus:read'), false, 'unknown = fail closed');
  assert.equal(await policyAllows(env, null, 'log:read'), false);
  await replaceUserPolicy(env, user.id, []);
  assert.equal(await policyAllows(env, user, 'log:read'), false, 'replace clears the old grant');
});

await t('role policy row grants to assignees; role deny overrides role allow', async () => {
  const env = await setup();
  assert.equal((await createRole(env, { key: 'ops', name: 'Ops', bindings: [] })).ok, true);
  assert.equal((await assignRoles(env, user.id, ['ops'])).ok, true);
  await replaceRolePolicy(env, 'ops', [{ permission: 'audit:read', effect: 'allow' }]);
  assert.equal(await policyAllows(env, user, 'audit:read'), true);
  await replaceRolePolicy(env, 'ops', [
    { permission: 'audit:read', effect: 'allow' },
    { permission: 'audit:read', effect: 'deny' },
  ]);
  assert.equal(await policyAllows(env, user, 'audit:read'), false, 'deny precedence');
});

// ---------- legacy role fallback ----------
await t('role >= 10 keeps full legacy admin behaviour even with deny rows', async () => {
  const env = await setup();
  await replaceUserPolicy(env, admin.id, [{ permission: 'channel:write', effect: 'deny' }]);
  for (const p of ['channel:write', 'user:manage', 'option:write', 'channel:secret_view']) {
    const r = await checkPermission(env, admin, p);
    assert.equal(r.ok, true, `admin ${p}`);
    assert.equal(r.via, 'role');
  }
  const r = await checkPermission(env, root, 'channel:secret_view');
  assert.equal(r.ok, true, 'root = superuser');
});

await t('role < 10 is denied without a grant; storage errors never grant', async () => {
  const env = await setup();
  const denied = await checkPermission(env, user, 'audit:read');
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'AUTHZ_DENIED');
  const missing = await checkPermission(env, null, 'audit:read');
  assert.equal(missing.status, 401);
  const broken = { DB: { prepare() { throw new Error('D1 unavailable'); } } };
  const err = await checkPermission(broken, user, 'audit:read');
  assert.equal(err.ok, false);
  assert.equal(err.code, 'AUTHZ_STORAGE_ERROR');
});

await t('channel routes map to catalog permissions', () => {
  assert.equal(channelPermissionFor('GET', '/api/channel/search'), 'channel:read');
  assert.equal(channelPermissionFor('POST', '/api/channel/7/key'), 'channel:secret_view');
  assert.equal(channelPermissionFor('DELETE', '/api/channel/7'), 'channel:sensitive_write');
  assert.equal(channelPermissionFor('POST', '/api/channel/status/batch'), 'channel:operate');
  assert.equal(channelPermissionFor('PUT', '/api/channel/7'), 'channel:write');
});

// ---------- catalog envelope ----------
await t('catalog payload has upstream resources/roles shape with label/description keys', async () => {
  const env = await setup();
  const payload = buildCatalogPayload(await catalogForUser(env, root));
  assert.ok(Array.isArray(payload.resources) && payload.resources.length >= 10);
  assert.ok(Array.isArray(payload.roles));
  const keys = payload.resources.map((r) => r.resource);
  for (const required of ['channel', 'user', 'log', 'option', 'authz']) {
    assert.ok(keys.includes(required), `${required} missing`);
  }
  for (const r of payload.resources) {
    assert.equal(typeof r.label_key, 'string');
    for (const a of r.actions) {
      assert.equal(typeof a.action, 'string');
      assert.equal(typeof a.label_key, 'string');
      assert.equal(typeof a.description_key, 'string');
      assert.equal(isKnownPermission(`${r.resource}:${a.action}`), true);
    }
  }
  const superuser = payload.roles.find((r) => r.key === 'root');
  assert.equal(superuser.superuser, true);
  assert.equal(superuser.grants['channel']['secret_view'], true);
  const adminRole = payload.roles.find((r) => r.key === 'admin');
  assert.equal(adminRole.superuser, false);
  assert.equal(adminRole.grants['channel']['secret_view'], false);
  assert.deepEqual(payload.custom_roles, []);
});

// ---------- step-up proofs ----------
const basis = '0123456789abcdef'.repeat(4);
const ctx = { channel_id: 7 };
async function issue(env, opts = {}) {
  return issueProof(env, {
    user: root, sessionBasis: basis, method: 'session',
    scope: 'channel.key.read', context: ctx, now: 1000, ...opts,
  });
}
const consumeOpts = { user: root, sessionBasis: basis, scope: 'channel.key.read', context: ctx, now: 1010 };

await t('proof is issued and consumed once', async () => {
  const env = await setup();
  const proof = await issue(env);
  assert.match(proof.proof_token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.equal(proof.expires_at, 1000 + PROOF_TTL_SEC);
  const payload = await verifyProofToken(env, proof.proof_token);
  assert.equal(payload.uid, root.id);
  assert.equal(payload.sb, basis);
  assert.equal(payload.ctx, await contextHashOf(ctx));
  const first = await consumeSecurityProof(env, proof.proof_token, consumeOpts);
  assert.equal(first.ok, true);
  assert.equal(first.method, 'session');
  const second = await consumeSecurityProof(env, proof.proof_token, consumeOpts);
  assert.equal(second.ok, false);
  assert.equal(second.code, 'SECURITY_PROOF_CONSUMED');
});

await t('expired proof is rejected', async () => {
  const env = await setup();
  const proof = await issue(env);
  const r = await consumeSecurityProof(env, proof.proof_token, { ...consumeOpts, now: 1061 });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'SECURITY_PROOF_EXPIRED');
});

await t('tampered proof is rejected (payload and signature)', async () => {
  const env = await setup();
  const proof = await issue(env);
  const [body, sig] = proof.proof_token.split('.');
  const altered = Buffer.from(JSON.stringify({ ...await verifyProofToken(env, proof.proof_token), uid: 999 })).toString('base64url');
  assert.equal(await verifyProofToken(env, `${altered}.${sig}`), null);
  // Tamper a character that is fully significant in the decoded MAC. The MAC is
  // 32 bytes -> 43 base64url chars, so the LAST char carries only 2 significant
  // bits + 4 padding bits that decoders ignore: flipping it (e.g. A -> B) can
  // decode to the byte-identical MAC, which is then accepted and makes this
  // step flaky (~1/16 of runs). Mutate the middle char instead (bits 6..11 are
  // fully significant) and assert the decoded MAC really changed before
  // proving the tampered token is rejected.
  const mid = Math.floor(sig.length / 2);
  const flip = (c) => (c === 'A' ? 'B' : 'A');
  const badSig = sig.slice(0, mid) + flip(sig[mid]) + sig.slice(mid + 1);
  const decodeSig = (s) => Buffer.from(s, 'base64url').toString('hex');
  assert.equal(badSig.length, sig.length, 'tamper keeps the MAC length');
  assert.notEqual(decodeSig(badSig), decodeSig(sig), 'tamper must change the decoded MAC');
  assert.equal(await verifyProofToken(env, `${body}.${badSig}`), null);
  const r = await consumeSecurityProof(env, `${body}.${badSig}`, consumeOpts);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'SECURITY_PROOF_INVALID');
  assert.equal(await consumeSecurityProof(env, '', consumeOpts).then((x) => x.code), 'SECURITY_PROOF_REQUIRED');
});

await t('proof is bound to scope, context and session', async () => {
  const env = await setup();
  const proof = await issue(env);
  assert.equal((await consumeSecurityProof(env, proof.proof_token, { ...consumeOpts, context: { channel_id: 8 } })).code, 'SECURITY_PROOF_CONTEXT_MISMATCH');
  assert.equal((await consumeSecurityProof(env, proof.proof_token, { ...consumeOpts, scope: '2fa.setup' })).code, 'SECURITY_PROOF_SCOPE_MISMATCH');
  assert.equal((await consumeSecurityProof(env, proof.proof_token, { ...consumeOpts, sessionBasis: 'deadbeef' })).code, 'SECURITY_PROOF_INVALID');
  assert.equal((await consumeSecurityProof(env, proof.proof_token, { ...consumeOpts, user: { ...root, id: 999 } })).code, 'SECURITY_PROOF_INVALID');
  // normalization: numeric strings and key order describe the same context
  const normalized = await issue(env, { context: { channel_id: 7 } });
  assert.equal(await contextHashOf({ channel_id: '7' }), await contextHashOf({ channel_id: 7 }));
  assert.ok(normalized.proof_token);
  assert.throws(() => normalizeContext({ channel_id: 0 }), /invalid context field/);
});

await t('cross-environment proof replay is rejected (different JWT secret)', async () => {
  const envA = await setup();
  const envB = makeEnv();
  await applyAuthSchema(envB);
  await ensureAuthzSchema(envB);
  await ensureAuthzPolicySchema(envB);
  await ensureStepUpSchema(envB);
  envB.JWT_SECRET = 'a-different-signing-key';
  const proof = await issue(envA);
  assert.equal((await consumeSecurityProof(envB, proof.proof_token, consumeOpts)).code, 'SECURITY_PROOF_INVALID');
});

await t('verification methods are root-only for channel.key.read', async () => {
  const env = await setup();
  const sessionInfo = { ok: true, basis, created_at: 1000 };
  const forRoot = await getVerificationMethods(env, root, 'channel.key.read', sessionInfo);
  assert.equal(forRoot.ok, true);
  assert.deepEqual(forRoot.data.methods.map((m) => m.method), ['session']);
  const forUser = await getVerificationMethods(env, user, 'channel.key.read', sessionInfo);
  assert.equal(forUser.ok, false);
  assert.equal(forUser.code, 'SECURITY_ACTION_FORBIDDEN');
  const nonRootScope = await getVerificationMethods(env, user, '2fa.setup', sessionInfo);
  assert.equal(nonRootScope.ok, true);
  assert.deepEqual(nonRootScope.data.methods.map((m) => m.method), ['session']);
  const unknown = await getVerificationMethods(env, root, 'unknown:scope', sessionInfo);
  assert.equal(unknown.ok, false);
});

await t('v1 dashboard login cookie yields a step-up session basis', async () => {
  const env = await setup();
  const token = await signSession(root.id, JWT, 3600);
  const request = new Request('http://localhost/api/verify', {
    headers: { cookie: `${SESSION_COOKIE}=${token}` },
  });
  const info = await sessionInfoForRequest(env, request);
  assert.equal(info.ok, true);
  assert.equal(info.mode, 'legacy');
  assert.equal(info.userId, root.id);
  assert.match(info.basis, /^[0-9a-f]{64}$/);
});

await t('password root has password method available (uses local hash format)', async () => {
  const env = await setup();
  const passwordHash = await hashPassword('not-a-real-secret');
  const withPassword = { ...root, password_hash: passwordHash };
  const r = await getVerificationMethods(env, withPassword, 'channel.key.read', null);
  assert.equal(r.ok, true);
  assert.equal(r.data.methods.some((m) => m.method === 'password'), true);
  assert.equal(r.data.methods.some((m) => m.method === 'session'), false);
});

await t('catalog and verification routes are mounted in the Worker router', async () => {
  const source = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(source, /path === '\/api\/authz\/catalog'/);
  assert.match(source, /handleAuthzCatalog\(request, env\)/);
  assert.match(source, /authzCatalog\.buildCatalogPayload/);
  assert.match(source, /path === '\/api\/verify\/methods'/);
  assert.match(source, /handleVerifyMethods\(request, env, url\)/);
  assert.match(source, /path === '\/api\/verify'/);
  assert.match(source, /return handleVerify\(request, env\);/);
});

await t('channel key view keeps root + permission + step-up + audit wiring', async () => {
  const source = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  const keyBlock = source.slice(
    source.indexOf('const keyMatch ='),
    source.indexOf('const denied = await requirePermission(env, user, channelPermissionFor'),
  );
  assert.notEqual(keyBlock.length, 0);
  assert.match(keyBlock, /requireRoot\(user\)/);
  assert.match(keyBlock, /requirePermission\(env, user, 'channel:secret_view'\)/);
  assert.match(keyBlock, /stepUp\.sessionInfoForRequest/);
  assert.match(keyBlock, /stepUp\.consumeSecurityProof/);
  assert.match(keyBlock, /stepUp\.CHANNEL_KEY_READ_SCOPE/);
  assert.match(keyBlock, /context: \{ channel_id: Number\(keyMatch\[1\]\) \}/);
  assert.match(keyBlock, /action: 'channel_key_view'/);
  assert.match(keyBlock, /key: channel\.key/);
});

console.log(`gap024: ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
