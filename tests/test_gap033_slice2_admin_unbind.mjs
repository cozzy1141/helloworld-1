// newapi · GAP-033 slice2 · admin OAuth 解绑 / 按类型清除 step-up.
//   node tests/test_gap033_slice2_admin_unbind.mjs
//
// Counterpart to upstream QuantumNous/new-api@185e1e5
// controller/custom_oauth.go UnbindCustomOAuthByAdmin and controller/user.go
// AdminClearUserBinding, both gated by requireAdminUserProof with
// VerificationScopeAdminUserBindingClear ("admin.user.binding.clear").
// Every secret below is a dummy literal for the local fake D1 / mock channels.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import worker from '../src/index.js';
import * as db from '../src/db.js';
import { hashPassword } from '../src/lib.js';
import { applyAuthSchema } from '../src/auth/schema.js';
import { ensureAuthzSchema } from '../src/auth/authz.js';
import { ensureAuthzPolicySchema } from '../src/auth/authz_policy.js';
import { ensureStepUpSchema } from '../src/auth/step_up.js';
import { createSession } from '../src/auth/session.js';
import { ensureOAuthSupplementSchema } from '../src/auth/oauth_supplement.js';

const here = dirname(fileURLToPath(import.meta.url));
const SCHEMA = readFileSync(join(here, '..', 'schema.sql'), 'utf8');
const SECRET = 'dev-only-insecure-secret-change-me';
const PW = 'AdminPassw0rd!';
const PW_HASH = await hashPassword(PW);
const ctx = { waitUntil() {}, passThroughOnException() {} };
const SCOPE = 'admin.user.binding.clear';

let passed = 0; let failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  PASS ${name}`); }
  catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); }
}

// Same serialised warm-up of lazily created schemas as the slice1 suite.
{
  const warm = createFakeD1();
  const batch = warm.batch.bind(warm);
  let queue = Promise.resolve();
  warm.batch = (...args) => {
    const p = queue.then(() => batch(...args));
    queue = p.catch(() => {});
    return p;
  };
  await worker.fetch(new Request('http://gw.test/api/user/2fa/stats'), { DB: warm, JWT_SECRET: SECRET }, ctx);
}

async function fresh(extraEnv = {}) {
  const DB = createFakeD1();
  DB._exec(SCHEMA);
  const env = { DB, JWT_SECRET: SECRET, APP_NAME: 'NewAPI', ...extraEnv };
  await applyAuthSchema(env);
  await ensureAuthzSchema(env);
  await ensureAuthzPolicySchema(env);
  await ensureStepUpSchema(env);
  const users = {};
  for (const [name, role] of [['root', 100], ['admin', 10], ['peer', 10], ['alice', 1]]) {
    users[name] = await db.createUser(DB, {
      username: name, password_hash: PW_HASH, role, aff_code: name.toUpperCase(), quota: 1000000,
    });
  }
  return { env, DB, users };
}

async function session(env, userId) {
  const s = await createSession(env, userId, new Request('http://gw.test/'));
  return s.cookie.split(';')[0];
}

async function call(env, method, path, { body, cookie, proof } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = cookie;
  if (proof) headers['x-security-proof'] = proof;
  const req = new Request(`http://gw.test${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await worker.fetch(req, env, ctx);
  let out = null;
  try { out = await res.json(); } catch { /* non-json */ }
  return { status: res.status, body: out };
}

// Issue a proof through the existing generic endpoint; a failure here is a
// suite error, not a silent skip.
async function proofFor(env, cookie, context, scope = SCOPE) {
  const r = await call(env, 'POST', '/api/verify', {
    cookie, body: { scope, method: 'password', password: PW, context },
  });
  assert.equal(r.body?.success, true, JSON.stringify(r.body));
  return r.body.data.proof_token;
}

async function makeBinding(env, DB, userId, providerId, enabled = 1) {
  await ensureOAuthSupplementSchema(env);
  const now = Math.floor(Date.now() / 1000);
  await DB.prepare(
    'INSERT INTO custom_oauth_providers (id, name, slug, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(providerId, `Provider ${providerId}`, `provider-${providerId}`, enabled, now, now).run();
  await DB.prepare(
    'INSERT INTO user_oauth_bindings (user_id, provider_id, provider_user_id, created_at) VALUES (?, ?, ?, ?)',
  ).bind(userId, providerId, `ext-${providerId}`, now).run();
}
const bindingCount = async (DB, userId, providerId) => Number((await DB.prepare(
  'SELECT COUNT(*) AS n FROM user_oauth_bindings WHERE user_id = ? AND provider_id = ?',
).bind(userId, providerId).first())?.n || 0);
const auditsFor = async (DB, targetId) => (await DB.prepare(
  'SELECT operator_id, action, target_id, detail FROM admin_audit WHERE target_id = ? AND action = ?',
).bind(targetId, 'user.binding_clear').all()).results;
const nonceCount = async (DB, userId) => Number((await DB.prepare(
  'SELECT COUNT(*) AS n FROM authz_proof_nonces WHERE user_id = ?',
).bind(userId).first())?.n || 0);

console.log('GAP-033 slice2 · admin binding clear step-up');

await t('admin gate: unauthenticated 401, non-admin 403, target stays', async () => {
  const { env, DB, users } = await fresh();
  await makeBinding(env, DB, users.alice.id, 8101);
  const anon = await call(env, 'DELETE', `/api/user/${users.alice.id}/oauth/bindings/8101`);
  assert.equal(anon.status, 401, JSON.stringify(anon.body));
  const aliceCookie = await session(env, users.alice.id);
  const lower = await call(env, 'DELETE', `/api/user/${users.alice.id}/oauth/bindings/8101`, { cookie: aliceCookie });
  assert.equal(lower.status, 403, JSON.stringify(lower.body));
  assert.equal(await bindingCount(DB, users.alice.id, 8101), 1);
  assert.equal((await auditsFor(DB, users.alice.id)).length, 0);
});

await t('provider unbind: proof required, context bound to target user and provider', async () => {
  const { env, DB, users } = await fresh();
  const rootCookie = await session(env, users.root.id);
  await makeBinding(env, DB, users.alice.id, 8201);
  await makeBinding(env, DB, users.alice.id, 8202);
  const path = `/api/user/${users.alice.id}/oauth/bindings/8201`;

  const noProof = await call(env, 'DELETE', path, { cookie: rootCookie });
  assert.equal(noProof.status, 403, JSON.stringify(noProof.body));
  assert.equal(noProof.body.code, 'SECURITY_PROOF_REQUIRED');
  assert.equal(await bindingCount(DB, users.alice.id, 8201), 1, 'binding survives missing proof');

  const wrongScope = await proofFor(env, rootCookie, { provider_id: 8201 }, 'account.binding.unbind');
  const scoped = await call(env, 'DELETE', path, { cookie: rootCookie, proof: wrongScope });
  assert.equal(scoped.status, 403);
  assert.equal(scoped.body.code, 'SECURITY_PROOF_SCOPE_MISMATCH');

  const otherProvider = await proofFor(env, rootCookie, { user_id: users.alice.id, provider_id: 8202 });
  const providerMismatch = await call(env, 'DELETE', path, { cookie: rootCookie, proof: otherProvider });
  assert.equal(providerMismatch.status, 403, JSON.stringify(providerMismatch.body));
  assert.equal(providerMismatch.body.code, 'SECURITY_PROOF_CONTEXT_MISMATCH');
  assert.equal(await bindingCount(DB, users.alice.id, 8201), 1);

  const otherUser = await proofFor(env, rootCookie, { user_id: users.peer.id, provider_id: 8201 });
  const userMismatch = await call(env, 'DELETE', path, { cookie: rootCookie, proof: otherUser });
  assert.equal(userMismatch.body.code, 'SECURITY_PROOF_CONTEXT_MISMATCH');
  assert.equal(await bindingCount(DB, users.alice.id, 8201), 1);

  const good = await proofFor(env, rootCookie, { user_id: users.alice.id, provider_id: 8201 });
  const done = await call(env, 'DELETE', path, { cookie: rootCookie, proof: good });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.success, true);
  assert.equal(await bindingCount(DB, users.alice.id, 8201), 0, 'target provider removed');
  assert.equal(await bindingCount(DB, users.alice.id, 8202), 1, 'other provider untouched');
  const audits = await auditsFor(DB, users.alice.id);
  assert.equal(audits.length, 1, 'one audit row');
  assert.equal(audits[0].operator_id, users.root.id);
  const detail = JSON.parse(audits[0].detail);
  assert.equal(detail.provider_id, 8201);
  assert.equal(detail.binding_type, 'custom_oauth');
  assert.equal(detail.verification_method, 'password', 'audit records the proof method');
  assert.equal(JSON.stringify(auditDetailHasToken(audits[0])), 'false', 'no proof token in audit');
});
function auditDetailHasToken(row) {
  const detail = String(row.detail || '');
  return /proof_token|x-security-proof|\./.test(detail) && /eyJ/.test(detail);
}

await t('provider unbind: proof is single-use, replay never clears twice', async () => {
  const { env, DB, users } = await fresh();
  const rootCookie = await session(env, users.root.id);
  await makeBinding(env, DB, users.alice.id, 8301);
  const path = `/api/user/${users.alice.id}/oauth/bindings/8301`;
  const proof = await proofFor(env, rootCookie, { user_id: users.alice.id, provider_id: 8301 });
  assert.equal((await call(env, 'DELETE', path, { cookie: rootCookie, proof })).body.success, true);
  const replay = await call(env, 'DELETE', path, { cookie: rootCookie, proof });
  assert.equal(replay.status, 403, JSON.stringify(replay.body));
  assert.equal(replay.body.code, 'SECURITY_PROOF_CONSUMED');
  assert.equal((await auditsFor(DB, users.alice.id)).length, 1, 'no duplicate audit');
});

await t('binding-type clear: proof bound to normalized type, success audited', async () => {
  const { env, DB, users } = await fresh();
  const rootCookie = await session(env, users.root.id);
  await DB.prepare('UPDATE users SET github_id = ? WHERE id = ?').bind('gh-alice', users.alice.id).run();
  const path = `/api/user/${users.alice.id}/bindings/github`;

  const noProof = await call(env, 'DELETE', path, { cookie: rootCookie });
  assert.equal(noProof.body.code, 'SECURITY_PROOF_REQUIRED');
  assert.equal((await DB.prepare('SELECT github_id FROM users WHERE id = ?').bind(users.alice.id).first()).github_id, 'gh-alice');

  const wrongType = await proofFor(env, rootCookie, { user_id: users.alice.id, binding_type: 'discord' });
  const mismatch = await call(env, 'DELETE', path, { cookie: rootCookie, proof: wrongType });
  assert.equal(mismatch.body.code, 'SECURITY_PROOF_CONTEXT_MISMATCH');
  assert.equal((await DB.prepare('SELECT github_id FROM users WHERE id = ?').bind(users.alice.id).first()).github_id, 'gh-alice');

  const wrongUser = await proofFor(env, rootCookie, { user_id: users.peer.id, binding_type: 'github' });
  assert.equal((await call(env, 'DELETE', path, { cookie: rootCookie, proof: wrongUser })).body.code,
    'SECURITY_PROOF_CONTEXT_MISMATCH');

  // Context normalization: a proof issued with padded/upper-case type still
  // describes the same operation as the route's lower-cased parameter.
  const good = await proofFor(env, rootCookie, { user_id: users.alice.id, binding_type: '  GitHub  ' });
  const done = await call(env, 'DELETE', path, { cookie: rootCookie, proof: good });
  assert.equal(done.body.success, true, JSON.stringify(done.body));
  assert.equal((await DB.prepare('SELECT github_id FROM users WHERE id = ?').bind(users.alice.id).first()).github_id, '');
  const audits = await auditsFor(DB, users.alice.id);
  assert.equal(audits.length, 1);
  const detail = JSON.parse(audits[0].detail);
  assert.equal(detail.binding_type, 'github');
  assert.equal(detail.verification_method, 'password');
});

await t('target level guard rejects before proof consumption', async () => {
  const { env, DB, users } = await fresh();
  const peerCookie = await session(env, users.peer.id); // role 10 admin
  await makeBinding(env, DB, users.admin.id, 8401);
  const proof = await proofFor(env, peerCookie, { user_id: users.admin.id, provider_id: 8401 });
  assert.equal(await nonceCount(DB, users.peer.id), 1);
  const denied = await call(env, 'DELETE', `/api/user/${users.admin.id}/oauth/bindings/8401`, {
    cookie: peerCookie, proof,
  });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  assert.match(String(denied.body.message), /same or higher level/);
  assert.equal(await bindingCount(DB, users.admin.id, 8401), 1, 'peer admin binding untouched');
  assert.equal(await nonceCount(DB, users.peer.id), 1, 'proof was NOT consumed by the level check');
  assert.equal((await auditsFor(DB, users.admin.id)).length, 0);
});

await t('invalid context shapes are rejected with no side effects', async () => {
  const { env, DB, users } = await fresh();
  const rootCookie = await session(env, users.root.id);
  await makeBinding(env, DB, users.alice.id, 8501);
  const bad = [
    { user_id: users.alice.id, provider_id: 8501, binding_type: 'github' }, // both
    { user_id: users.alice.id }, // neither
    { user_id: 0, provider_id: 8501 }, // non-positive user
    { user_id: users.alice.id, provider_id: 0 }, // non-positive provider
    { user_id: users.alice.id, provider_id: 'x' }, // non-numeric provider
    { user_id: users.alice.id, binding_type: 'a'.repeat(33) }, // too long
    { user_id: users.alice.id, provider_id: 8501, extra: 1 }, // extra field
  ];
  for (const context of bad) {
    const r = await call(env, 'POST', '/api/verify', {
      cookie: rootCookie, body: { scope: SCOPE, method: 'password', password: PW, context },
    });
    assert.equal(r.status, 400, `${JSON.stringify(context)} -> ${JSON.stringify(r.body)}`);
    assert.equal(r.body.code, 'SECURITY_CONTEXT_INVALID', JSON.stringify(context));
  }
  const zeroProvider = await call(env, 'DELETE', `/api/user/${users.alice.id}/oauth/bindings/0`, { cookie: rootCookie });
  assert.equal(zeroProvider.body.success, false);
  assert.equal(zeroProvider.body.message, 'Invalid provider ID');
  const unknownType = await call(env, 'DELETE', `/api/user/${users.alice.id}/bindings/notatype`, { cookie: rootCookie });
  assert.equal(unknownType.body.success, false);
  assert.equal(unknownType.body.message, 'invalid binding type');
  assert.equal(await bindingCount(DB, users.alice.id, 8501), 1, 'nothing cleared');
  assert.equal((await auditsFor(DB, users.alice.id)).length, 0, 'no audit on rejected paths');
  assert.equal(await nonceCount(DB, users.root.id), 0, 'rejected shapes issued no nonce');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
