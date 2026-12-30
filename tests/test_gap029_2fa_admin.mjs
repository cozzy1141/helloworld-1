// newapi · GAP-029 · administrator 2FA statistics and forced disable.
//   node tests/test_gap029_2fa_admin.mjs
//
// Exercises the real Worker router (src/index.js), the step-up proof service,
// the passkey reset route this feature depends on, and an in-process D1.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import worker from '../src/index.js';
import * as db from '../src/db.js';
import { hashPassword, cookieHeader, SESSION_COOKIE } from '../src/lib.js';
import { applyAuthSchema } from '../src/auth/schema.js';
import { ensureAuthzSchema } from '../src/auth/authz.js';
import { ensureAuthzPolicySchema } from '../src/auth/authz_policy.js';
import { replaceUserPolicy } from '../src/auth/authz_policy.js';
import { ensureStepUpSchema } from '../src/auth/step_up.js';
import { ensureAuthSchema as ensurePasskeyProofSchema } from '../src/auth/auth_database.js';
import {
  createSession, resolveSession, getAuthVersion, signSid,
} from '../src/auth/session.js';
import {
  VERIFICATION_SCOPES as PASSKEY_SCOPES, basisFromSession, contextHashOf, recordProof,
} from '../src/auth/passkey_session_proof.js';

const here = dirname(fileURLToPath(import.meta.url));
const SCHEMA = readFileSync(join(here, '..', 'schema.sql'), 'utf8');
const SECRET = 'dev-only-insecure-secret-change-me';
const PW = 'AdminPassw0rd!';
const PW_HASH = await hashPassword(PW);
const ctx = { waitUntil() {}, passThroughOnException() {} };
const SECRET_TOTP = 'JBSWY3DPEHPK3PXP';

let passed = 0; let failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  PASS ${name}`); }
  catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); }
}

// The Worker initialises two lazily-created schemas on its first /api/ request
// with a Promise.all of D1 batches; the minimal in-process D1 cannot run two
// BEGINs on one connection. Warm that singleton on a throwaway DB with a
// serialised batch wrapper (production D1 is a real connection pool).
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

async function fresh() {
  const DB = createFakeD1();
  DB._exec(SCHEMA);
  const env = { DB, JWT_SECRET: SECRET, APP_NAME: 'NewAPI' };
  await applyAuthSchema(env);
  await ensureAuthzSchema(env);
  await ensureAuthzPolicySchema(env);
  await ensureStepUpSchema(env);
  await ensurePasskeyProofSchema(env);
  const users = {};
  for (const [name, role] of [
    ['root', 100], ['admin', 10], ['alice', 1], ['bob', 1], ['carol', 1], ['dave', 1],
  ]) {
    users[name] = await db.createUser(DB, {
      username: name, password_hash: PW_HASH, role, aff_code: name.toUpperCase(), quota: 1000000,
    });
  }
  return { env, DB, users };
}

async function v2(env, userId) {
  const s = await createSession(env, userId, new Request('http://gw.test/'));
  return { sid: s.sid, cookie: s.cookie.split(';')[0], authVersion: s.authVersion };
}

async function call(env, method, path, { body, cookie, proof } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = cookie;
  if (proof) headers['x-security-proof'] = proof;
  const req = new Request(`http://gw.test${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await worker.fetch(req, env, ctx);
  let bodyOut = null;
  try { bodyOut = await res.json(); } catch { /* non-json response */ }
  return { status: res.status, body: bodyOut, headers: res.headers };
}

async function stepProof(env, session, scope, context, method = 'password') {
  const r = await call(env, 'POST', '/api/verify', {
    cookie: session.cookie,
    body: { scope, method, password: PW, context },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.success, true);
  return r.body.data.proof_token;
}

async function addTwoFA(DB, userId, codes = []) {
  await db.upsertTwoFA(DB, userId, SECRET_TOTP, codes);
  await db.enableTwoFA(DB, userId);
  return db.getTwoFA(DB, userId);
}

const auditFor = (DB, targetId) => DB.prepare(
  'SELECT * FROM admin_audit WHERE target_id = ? ORDER BY id DESC',
).bind(targetId).all().then((r) => r.results);

// ---------- dependency verification: GAP-022 reset_passkey is really wired ----------
await t('dependency: DELETE /api/user/:id/reset_passkey is reachable and removes the passkey', async () => {
  const { env, DB, users } = await fresh();
  const admin = await v2(env, users.admin.id);
  const victimSession = await v2(env, users.alice.id);
  assert.ok(victimSession.cookie.startsWith(`${SESSION_COOKIE}=`), 'target has a live session');
  const now = Math.floor(Date.now() / 1000);
  await DB.prepare(
    `INSERT INTO auth_passkeys (user_id, credential_id, public_key, alg, rp_id, created_at)
     VALUES (?, ?, ?, -7, ?, ?)`
  ).bind(users.alice.id, 'cred-1', 'pub-1', 'gw.test', now).run();
  const resolved = await resolveSession(
    new Request('http://gw.test/', { headers: { cookie: admin.cookie } }), env, { touch: false },
  );
  assert.equal(resolved?.ok, true, 'v2 session resolves');
  const { proof } = await recordProof(env.DB, {
    userId: users.admin.id,
    sessionBasis: await basisFromSession(resolved),
    method: 'password',
    scope: PASSKEY_SCOPES.adminReset,
    contextHash: await contextHashOf({ user_id: users.alice.id }),
  });
  const res = await call(env, 'DELETE', `/api/user/${users.alice.id}/reset_passkey`, {
    cookie: admin.cookie, proof,
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.success, true);
  assert.equal((await DB.prepare('SELECT * FROM auth_passkeys WHERE user_id = ?').bind(users.alice.id).first()), null);
  const version = await DB.prepare('SELECT * FROM auth_user_versions WHERE user_id = ?').bind(users.alice.id).first();
  assert.ok(version && Number(version.updated_at) > 0, 'auth version row advanced');
  const sessions = await DB.prepare('SELECT revoked_at, revoked_reason FROM auth_sessions WHERE user_id = ?').bind(users.alice.id).all();
  assert.ok(sessions.results.length > 0 && sessions.results.every((r) => Number(r.revoked_at) > 0), 'sessions revoked');
});

// ---------- stats ----------
await t('stats: zero users yields 0 / 0 / 0.0%', async () => {
  const { env, DB } = await fresh();
  await DB.prepare('DELETE FROM users').run();
  const solo = await db.createUser(DB, {
    username: 'solo-admin', password_hash: PW_HASH, role: 100, aff_code: 'SOLO',
  });
  const s = await v2(env, solo.id);
  const res = await call(env, 'GET', '/api/user/2fa/stats', { cookie: s.cookie });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.data, { total_users: 1, enabled_users: 0, enabled_rate: '0.0%' });
});

await t('stats: counts enabled users and formats a one-decimal rate', async () => {
  const { env, DB, users } = await fresh();
  const admin = await v2(env, users.admin.id);
  await addTwoFA(DB, users.alice.id);
  let res = await call(env, 'GET', '/api/user/2fa/stats', { cookie: admin.cookie });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.data, { total_users: 6, enabled_users: 1, enabled_rate: '16.7%' });
  await addTwoFA(DB, users.bob.id);
  res = await call(env, 'GET', '/api/user/2fa/stats', { cookie: admin.cookie });
  assert.deepEqual(res.body.data, { total_users: 6, enabled_users: 2, enabled_rate: '33.3%' });
});

await t('stats: pending enrollments and soft-deleted users are excluded', async () => {
  const { env, DB, users } = await fresh();
  const admin = await v2(env, users.admin.id);
  await addTwoFA(DB, users.alice.id);
  await db.upsertTwoFA(DB, users.bob.id, SECRET_TOTP, []); // is_enabled = 0
  await DB.prepare('UPDATE users SET deleted_at = ? WHERE id = ?').bind(1, users.carol.id).run();
  await addTwoFA(DB, users.carol.id);
  const res = await call(env, 'GET', '/api/user/2fa/stats', { cookie: admin.cookie });
  assert.deepEqual(res.body.data, { total_users: 5, enabled_users: 1, enabled_rate: '20.0%' });
});

await t('stats: anonymous and non-admin callers are rejected', async () => {
  const { env, users } = await fresh();
  const anon = await call(env, 'GET', '/api/user/2fa/stats');
  assert.equal(anon.status, 401);
  const user = await v2(env, users.alice.id);
  const denied = await call(env, 'GET', '/api/user/2fa/stats', { cookie: user.cookie });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.success, false);
});

// ---------- forced disable ----------
await t('disable: success removes factor + backup codes and bumps the auth version', async () => {
  const { env, DB, users } = await fresh();
  const admin = await v2(env, users.admin.id);
  await addTwoFA(DB, users.alice.id, [{ hash: 'abc', used: false }]);
  const proof = await stepProof(env, admin, 'admin.user.2fa.disable', { user_id: users.alice.id });
  const res = await call(env, 'DELETE', `/api/user/${users.alice.id}/2fa`, { cookie: admin.cookie, proof });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.success, true);
  assert.equal(res.body.message, 'Two-factor authentication reset');
  assert.equal(res.body.data, null);
  assert.equal(await db.getTwoFA(DB, users.alice.id), null, 'factor removed');
  assert.deepEqual(await db.getBackupCodes(DB, users.alice.id), [], 'backup codes removed');
  const version = await DB.prepare('SELECT * FROM auth_user_versions WHERE user_id = ?').bind(users.alice.id).first();
  assert.ok(version && Number(version.updated_at) > 0, 'version row advanced');
});

await t('disable: anonymous / non-admin callers are rejected', async () => {
  const { env, users } = await fresh();
  await addTwoFA(env.DB, users.alice.id);
  const anon = await call(env, 'DELETE', `/api/user/${users.alice.id}/2fa`);
  assert.equal(anon.status, 401);
  const user = await v2(env, users.bob.id);
  const denied = await call(env, 'DELETE', `/api/user/${users.alice.id}/2fa`, { cookie: user.cookie });
  assert.equal(denied.status, 403);
  assert.ok(await db.getTwoFA(env.DB, users.alice.id), 'factor untouched');
});

await t('disable: catalog permission denial blocks a non-admin even with an allow row', async () => {
  const { env, users } = await fresh();
  const user = await v2(env, users.alice.id);
  await addTwoFA(env.DB, users.bob.id);
  await replaceUserPolicy(env, users.alice.id, [
    { permission: 'user:write', effect: 'allow' }, { permission: 'user:read', effect: 'allow' },
  ]);
  const read = await call(env, 'GET', '/api/user/2fa/stats', { cookie: user.cookie });
  assert.equal(read.status, 403, 'role gate still applies to reads');
  const del = await call(env, 'DELETE', `/api/user/${users.bob.id}/2fa`, { cookie: user.cookie });
  assert.equal(del.status, 403, 'role gate still applies to writes');
});

await t('disable: target role hierarchy rejects peer / higher-level accounts', async () => {
  const { env, users } = await fresh();
  const admin = await v2(env, users.admin.id);
  const proof = await stepProof(env, admin, 'admin.user.2fa.disable', { user_id: users.root.id });
  const res = await call(env, 'DELETE', `/api/user/${users.root.id}/2fa`, { cookie: admin.cookie, proof });
  assert.equal(res.status, 403);
  assert.match(res.body.message, /No permission to change the 2FA settings/);
});

await t('disable: missing target is 404', async () => {
  const { env, users } = await fresh();
  const admin = await v2(env, users.admin.id);
  const proof = await stepProof(env, admin, 'admin.user.2fa.disable', { user_id: 999 });
  const res = await call(env, 'DELETE', '/api/user/999/2fa', { cookie: admin.cookie, proof });
  assert.equal(res.status, 404);
});

await t('disable: proof is required, wrong context is rejected, proof is single-use', async () => {
  const { env, DB, users } = await fresh();
  const admin = await v2(env, users.admin.id);
  await addTwoFA(DB, users.alice.id);
  await addTwoFA(DB, users.bob.id);
  const missing = await call(env, 'DELETE', `/api/user/${users.alice.id}/2fa`, { cookie: admin.cookie });
  assert.equal(missing.status, 403);
  assert.equal(missing.body.code, 'SECURITY_PROOF_REQUIRED');
  const proof = await stepProof(env, admin, 'admin.user.2fa.disable', { user_id: users.alice.id });
  const wrong = await call(env, 'DELETE', `/api/user/${users.bob.id}/2fa`, { cookie: admin.cookie, proof });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.code, 'SECURITY_PROOF_CONTEXT_MISMATCH');
  const good = await call(env, 'DELETE', `/api/user/${users.alice.id}/2fa`, { cookie: admin.cookie, proof });
  assert.equal(good.status, 200, JSON.stringify(good.body));
  const replay = await call(env, 'DELETE', `/api/user/${users.alice.id}/2fa`, { cookie: admin.cookie, proof });
  assert.equal(replay.status, 403);
  assert.equal(replay.body.code, 'SECURITY_PROOF_CONSUMED');
  assert.ok(await db.getTwoFA(DB, users.bob.id), 'second factor untouched after replay');
});

await t('disable: a user without 2FA returns the upstream error and writes no audit', async () => {
  const { env, DB, users } = await fresh();
  const admin = await v2(env, users.admin.id);
  const proof = await stepProof(env, admin, 'admin.user.2fa.disable', { user_id: users.bob.id });
  const res = await call(env, 'DELETE', `/api/user/${users.bob.id}/2fa`, { cookie: admin.cookie, proof });
  assert.equal(res.status, 400);
  assert.equal(res.body.message, 'Two-factor authentication is not enabled.');
  assert.deepEqual(await auditFor(DB, users.bob.id), []);
});

await t('disable: exactly one management audit row records operator/target/method', async () => {
  const { env, DB, users } = await fresh();
  const admin = await v2(env, users.admin.id);
  await addTwoFA(DB, users.alice.id);
  const proof = await stepProof(env, admin, 'admin.user.2fa.disable', { user_id: users.alice.id });
  const res = await call(env, 'DELETE', `/api/user/${users.alice.id}/2fa`, { cookie: admin.cookie, proof });
  assert.equal(res.status, 200);
  const rows = await auditFor(DB, users.alice.id);
  assert.equal(rows.length, 1, JSON.stringify((await DB.prepare('SELECT * FROM admin_audit').all()).results));
  assert.equal(rows[0].operator_id, users.admin.id);
  assert.equal(rows[0].operator_role, 10);
  assert.equal(rows[0].action, 'user.2fa_disable');
  assert.match(rows[0].detail, /username=alice/);
  assert.match(rows[0].detail, /verification_method=password/);
});

// ---------- post-disable semantics ----------
await t('after disable: login uses the password alone (no 2FA challenge)', async () => {
  const { env, DB, users } = await fresh();
  const admin = await v2(env, users.admin.id);
  await addTwoFA(DB, users.alice.id);
  const before = await call(env, 'POST', '/api/user/login', {
    body: { username: 'alice', password: PW },
  });
  assert.equal(before.status, 200);
  assert.equal(before.body.data.twofa_required, true, 'factor still required before reset');
  const proof = await stepProof(env, admin, 'admin.user.2fa.disable', { user_id: users.alice.id });
  const reset = await call(env, 'DELETE', `/api/user/${users.alice.id}/2fa`, { cookie: admin.cookie, proof });
  assert.equal(reset.status, 200);
  const after = await call(env, 'POST', '/api/user/login', {
    body: { username: 'alice', password: PW },
  });
  assert.equal(after.status, 200, JSON.stringify(after.body));
  assert.equal(after.body.success, true);
  assert.equal(after.body.data.twofa_required, undefined, 'no factor after reset');
  assert.ok(after.headers.get('set-cookie'), 'a session cookie was issued');
});

await t('after disable: issued v2 sessions are revoked and same-second v1 cookies are stale', async () => {
  const { env, DB, users } = await fresh();
  const admin = await v2(env, users.admin.id);
  const issued = await v2(env, users.alice.id);
  await addTwoFA(DB, users.alice.id);
  const before = await call(env, 'GET', '/api/user/self', { cookie: issued.cookie });
  assert.equal(before.status, 200, JSON.stringify(before.body));
  const proof = await stepProof(env, admin, 'admin.user.2fa.disable', { user_id: users.alice.id });
  const reset = await call(env, 'DELETE', `/api/user/${users.alice.id}/2fa`, { cookie: admin.cookie, proof });
  assert.equal(reset.status, 200);
  const after = await call(env, 'GET', '/api/user/self', { cookie: issued.cookie });
  assert.equal(after.status, 401, 'old v2 session is revoked immediately');
  // v1 cookies have only second-resolution iat; a cookie minted in the same
  // second as the bump must not survive (upstream revokes all issued sessions).
  const { signSession } = await import('../src/lib.js');
  const token = await signSession(users.alice.id, SECRET);
  const iat = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString()).iat;
  // Pin the version bump to the exact second encoded in the legacy cookie,
  // reproducing the same-second boundary without depending on wall-clock luck.
  await DB.prepare('UPDATE auth_user_versions SET updated_at = ? WHERE user_id = ?').bind(iat, users.alice.id).run();
  const legacyCookie = cookieHeader(token).split(';')[0];
  const legacy = await call(env, 'GET', '/api/user/self', { cookie: legacyCookie });
  assert.equal(legacy.status, 401, 'legacy cookie minted in the bump second is stale');
});

await t('after disable: stats immediately reflect the removal', async () => {
  const { env, DB, users } = await fresh();
  const admin = await v2(env, users.admin.id);
  await addTwoFA(DB, users.alice.id);
  const proof = await stepProof(env, admin, 'admin.user.2fa.disable', { user_id: users.alice.id });
  assert.equal((await call(env, 'DELETE', `/api/user/${users.alice.id}/2fa`, { cookie: admin.cookie, proof })).status, 200);
  const stats = await call(env, 'GET', '/api/user/2fa/stats', { cookie: admin.cookie });
  assert.deepEqual(stats.body.data, { total_users: 6, enabled_users: 0, enabled_rate: '0.0%' });
});

await t('proofs are bound to the operator session, not just the account', async () => {
  const { env, DB, users } = await fresh();
  const admin = await v2(env, users.admin.id);
  const other = await v2(env, users.admin.id);
  await addTwoFA(DB, users.alice.id);
  const proof = await stepProof(env, admin, 'admin.user.2fa.disable', { user_id: users.alice.id });
  const res = await call(env, 'DELETE', `/api/user/${users.alice.id}/2fa`, { cookie: other.cookie, proof });
  assert.equal(res.status, 403);
  assert.match(res.body.code, /SECURITY_PROOF/);
  assert.ok(await db.getTwoFA(DB, users.alice.id), 'factor survives a cross-session proof');
});

await t('step-up method "session" also issues a usable proof', async () => {
  const { env, DB, users } = await fresh();
  const admin = await v2(env, users.admin.id);
  await addTwoFA(DB, users.alice.id);
  const proof = await stepProof(env, admin, 'admin.user.2fa.disable', { user_id: users.alice.id }, 'session');
  const res = await call(env, 'DELETE', `/api/user/${users.alice.id}/2fa`, { cookie: admin.cookie, proof });
  assert.equal(res.status, 200, JSON.stringify(res.body));
});

await t('v2 sid signature is required for admin auth (forged sid is rejected)', async () => {
  const { env, users } = await fresh();
  const admin = await v2(env, users.admin.id);
  const forged = `${admin.sid}.${await signSid({ JWT_SECRET: 'different-secret' }, admin.sid)}`;
  const res = await call(env, 'GET', '/api/user/2fa/stats', {
    cookie: `${SESSION_COOKIE}=${forged}`,
  });
  assert.equal(res.status, 401);
});

console.log(`\ngap029 2fa admin: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
