// newapi · D1 realtime prep · row-level D1 contract (offline).
//   node tests/test_d1_rowlevel_contract.mjs
//
// M7's DB facets, reduced to what a local SQLite adapter can prove:
//
//   A. authz_proof_nonces single-use row (DELETE ... RETURNING)
//   B. conditional DELETE + meta.changes
//   C. remaining-login-method COUNT(*) including the provider enabled JOIN
//   D. admin binding-clear audit row
//
// D1 is SQLite, so node:sqlite exercises the same statement semantics. This is
// NOT the production D1 binding: multi-connection races, D1 statement
// limits/retries and the deployed schema are live-checklist items, not claimed
// here. No network and no real credential is used.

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
import {
  ensureStepUpSchema, issueProof, consumeSecurityProof, cleanupExpiredProofs,
  ACCOUNT_BINDING_UNBIND_SCOPE, ADMIN_USER_BINDING_CLEAR_SCOPE,
} from '../src/auth/step_up.js';
import { createSession } from '../src/auth/session.js';
import { ensureOAuthSupplementSchema } from '../src/auth/oauth_supplement.js';

const here = dirname(fileURLToPath(import.meta.url));
const SCHEMA = readFileSync(join(here, '..', 'schema.sql'), 'utf8');
const SECRET = 'dev-only-insecure-secret-change-me';
const PW = 'AdminPassw0rd!';
const PW_HASH = await hashPassword(PW);
const ctx = { waitUntil() {}, passThroughOnException() {} };
const UNBIND = ACCOUNT_BINDING_UNBIND_SCOPE;

let passed = 0; let failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  PASS ${name}`); }
  catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); }
}

async function fresh(extraEnv = {}) {
  const DB = createFakeD1();
  DB._exec(SCHEMA);
  const env = {
    DB, JWT_SECRET: SECRET, APP_NAME: 'NewAPI',
    OAUTH_MOCK: '1', EMAIL_MOCK: '1', EMAIL_VERIFY_ENABLED: 'true',
    ...extraEnv,
  };
  await applyAuthSchema(env);
  await ensureAuthzSchema(env);
  await ensureAuthzPolicySchema(env);
  await ensureStepUpSchema(env);
  await ensureOAuthSupplementSchema(env);
  const users = {};
  for (const [name, role] of [['root', 100], ['admin', 10], ['alice', 1], ['bob', 1]]) {
    users[name] = await db.createUser(DB, {
      username: name, password_hash: PW_HASH, role, aff_code: name.toUpperCase(), quota: 1000000,
    });
  }
  return { env, DB, users };
}

async function cookieFor(env, userId) {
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

const nonceCount = async (DB) => Number((await DB.prepare(
  'SELECT COUNT(*) AS n FROM authz_proof_nonces',
).first())?.n || 0);
const bindingCount = async (DB, userId, providerId) => Number((await DB.prepare(
  'SELECT COUNT(*) AS n FROM user_oauth_bindings WHERE user_id = ? AND provider_id = ?',
).bind(userId, providerId).first())?.n || 0);

async function addProvider(DB, providerId, { enabled = 1, slug = `provider-${providerId}` } = {}) {
  const now = Math.floor(Date.now() / 1000);
  await DB.prepare(
    `INSERT INTO custom_oauth_providers (id, name, slug, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(providerId, `Provider ${providerId}`, slug, enabled ? 1 : 0, now, now).run();
}

async function makeBinding(env, DB, userId, providerId, { enabled = 1, providerUserId = `ext-${providerId}` } = {}) {
  await addProvider(DB, providerId, { enabled });
  await DB.prepare(
    'INSERT INTO user_oauth_bindings (user_id, provider_id, provider_user_id, created_at) VALUES (?, ?, ?, ?)',
  ).bind(userId, providerId, providerUserId, Math.floor(Date.now() / 1000)).run();
}

async function oauthOnly(env, DB, name) {
  return db.createUser(DB, {
    username: name, password_hash: '', aff_code: name.toUpperCase(), quota: 0,
  });
}

async function sessionProof(env, cookie, providerId) {
  const r = await call(env, 'POST', '/api/verify', {
    cookie, body: { scope: UNBIND, method: 'session', context: { provider_id: providerId } },
  });
  assert.equal(r.body?.success, true, JSON.stringify(r.body));
  return r.body.data.proof_token;
}

// GAP-033 slice2 (now on main) step-up-guards admin binding clears. Sign the
// same scope/context the route consumes so this branch's D-contract keeps
// testing the audit row, not the newer 403 gate.
async function adminClearProof(env, cookie, userId, providerId) {
  const r = await call(env, 'POST', '/api/verify', {
    cookie, body: {
      scope: ADMIN_USER_BINDING_CLEAR_SCOPE,
      method: 'password', password: PW,
      context: { user_id: userId, provider_id: providerId },
    },
  });
  assert.equal(r.body?.success, true, JSON.stringify(r.body));
  return r.body.data.proof_token;
}

// The Worker keeps a module-global schema promise. Warm it once on a throwaway
// DB with a serialised batch(), so later tests create their own schemas without
// two overlapping BEGINs in the fake adapter (same pattern as the GAP-033 suite).
{
  const warm = createFakeD1();
  const batch = warm.batch.bind(warm);
  let queue = Promise.resolve();
  warm.batch = (...args) => {
    const p = queue.then(() => batch(...args));
    queue = p.catch(() => {});
    return p;
  };
  await worker.fetch(new Request('http://gw.test/api/user/2fa/stats'), {
    DB: warm, JWT_SECRET: SECRET,
  }, ctx);
}

console.log('D1 row-level contract (offline SQLite)');

// -- A. authz_proof_nonces ---------------------------------------------------

await t('A1: proof issuance writes exactly one nonce row and consumption deletes it', async () => {
  const { env, DB, users } = await fresh();
  const user = users.alice;
  const p = await issueProof(env, {
    user, sessionBasis: 'basis-A1', method: 'password', scope: UNBIND,
    context: { provider_id: 11 }, now: 1000,
  });
  assert.equal(await nonceCount(DB), 1);
  const row = await DB.prepare('SELECT jti, user_id, scope, context_hash FROM authz_proof_nonces WHERE jti = ?')
    .bind(p.jti).first();
  assert.equal(Number(row.user_id), user.id);
  assert.equal(row.scope, UNBIND);
  assert.equal(row.context_hash, p.context_hash);

  const ok = await consumeSecurityProof(env, p.proof_token, {
    user, sessionBasis: 'basis-A1', scope: UNBIND, context: { provider_id: 11 }, now: 1001,
  });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(await nonceCount(DB), 0, 'consumed row is deleted, not merely flagged');
});

await t('A2: a replay of the same token is refused after the row is gone', async () => {
  const { env, DB, users } = await fresh();
  const user = users.alice;
  const p = await issueProof(env, {
    user, sessionBasis: 'basis-A2', method: 'password', scope: UNBIND,
    context: { provider_id: 12 }, now: 1000,
  });
  const first = await consumeSecurityProof(env, p.proof_token, {
    user, sessionBasis: 'basis-A2', scope: UNBIND, context: { provider_id: 12 }, now: 1001,
  });
  const replay = await consumeSecurityProof(env, p.proof_token, {
    user, sessionBasis: 'basis-A2', scope: UNBIND, context: { provider_id: 12 }, now: 1001,
  });
  assert.equal(first.ok, true);
  assert.equal(replay.ok, false);
  assert.equal(replay.code, 'SECURITY_PROOF_CONSUMED');
  assert.equal(await nonceCount(DB), 0);
});

await t('A3: two concurrent consumptions yield exactly one winner', async () => {
  const { env, DB, users } = await fresh();
  const user = users.alice;
  const p = await issueProof(env, {
    user, sessionBasis: 'basis-A3', method: 'password', scope: UNBIND,
    context: { provider_id: 13 }, now: 1000,
  });
  const consume = () => consumeSecurityProof(env, p.proof_token, {
    user, sessionBasis: 'basis-A3', scope: UNBIND, context: { provider_id: 13 }, now: 1001,
  });
  const results = await Promise.all([consume(), consume()]);
  const winners = results.filter((r) => r.ok).length;
  const losers = results.filter((r) => !r.ok && r.code === 'SECURITY_PROOF_CONSUMED').length;
  assert.equal(winners, 1, JSON.stringify(results));
  assert.equal(losers, 1, JSON.stringify(results));
  assert.equal(await nonceCount(DB), 0);
});

await t('A4: binding mismatches are refused without burning the nonce; expiry is enforced', async () => {
  const { env, DB, users } = await fresh();
  const user = users.alice;
  const p = await issueProof(env, {
    user, sessionBasis: 'basis-A4', method: 'password', scope: UNBIND,
    context: { provider_id: 14 }, now: 1000,
  });
  const wrongUser = await consumeSecurityProof(env, p.proof_token, {
    user: users.bob, sessionBasis: 'basis-A4', scope: UNBIND, context: { provider_id: 14 }, now: 1001,
  });
  assert.equal(wrongUser.code, 'SECURITY_PROOF_INVALID');
  const wrongScope = await consumeSecurityProof(env, p.proof_token, {
    user, sessionBasis: 'basis-A4', scope: '2fa.setup', context: { provider_id: 14 }, now: 1001,
  });
  assert.equal(wrongScope.code, 'SECURITY_PROOF_SCOPE_MISMATCH');
  const wrongContext = await consumeSecurityProof(env, p.proof_token, {
    user, sessionBasis: 'basis-A4', scope: UNBIND, context: { provider_id: 15 }, now: 1001,
  });
  assert.equal(wrongContext.code, 'SECURITY_PROOF_CONTEXT_MISMATCH');
  assert.equal(await nonceCount(DB), 1, 'pre-DELETE validation failures leave the row intact');

  const expired = await consumeSecurityProof(env, p.proof_token, {
    user, sessionBasis: 'basis-A4', scope: UNBIND, context: { provider_id: 14 }, now: 2000,
  });
  assert.equal(expired.code, 'SECURITY_PROOF_EXPIRED');
  assert.equal(await nonceCount(DB), 1, 'expired rows are removed by cleanup, not by a failed consume');
});

await t('A5: cleanupExpiredProofs returns the number of rows it deleted', async () => {
  const { env, DB, users } = await fresh();
  const user = users.alice;
  await issueProof(env, {
    user, sessionBasis: 'basis-A5a', method: 'password', scope: UNBIND,
    context: { provider_id: 16 }, ttl: 10, now: 100,
  });
  await issueProof(env, {
    user, sessionBasis: 'basis-A5b', method: 'password', scope: UNBIND,
    context: { provider_id: 17 }, ttl: 10, now: 100,
  });
  await issueProof(env, {
    user, sessionBasis: 'basis-A5c', method: 'password', scope: UNBIND,
    context: { provider_id: 18 }, ttl: 600, now: 100,
  });
  assert.equal(await nonceCount(DB), 3);
  const removed = await cleanupExpiredProofs(env, 200);
  assert.equal(removed, 2);
  assert.equal(await nonceCount(DB), 1);
});

// -- B. conditional DELETE / meta.changes -----------------------------------

await t('B1: DELETE ... WHERE matching row reports changes=1, a second run reports 0', async () => {
  const { env, DB, users } = await fresh();
  await makeBinding(env, DB, users.alice.id, 2101);
  const sql = 'DELETE FROM user_oauth_bindings WHERE user_id = ? AND provider_id = ?';
  const first = await DB.prepare(sql).bind(users.alice.id, 2101).run();
  const second = await DB.prepare(sql).bind(users.alice.id, 2101).run();
  assert.equal(Number(first.meta.changes), 1);
  assert.equal(Number(second.meta.changes), 0);
  assert.equal(await bindingCount(DB, users.alice.id, 2101), 0);
});

await t('B2: an endpoint delete that loses the race returns 409 and burns the proof', async () => {
  const { env, DB, users } = await fresh();
  const cookie = await cookieFor(env, users.alice.id);
  await makeBinding(env, DB, users.alice.id, 2102);
  const proof = await sessionProof(env, cookie, 2102);
  // Race: the binding disappears between proof verification and the DELETE.
  await DB.prepare('DELETE FROM user_oauth_bindings WHERE user_id = ? AND provider_id = ?')
    .bind(users.alice.id, 2102).run();
  const r = await call(env, 'DELETE', '/api/user/oauth/bindings/2102', { cookie, proof });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'ACCOUNT_SECURITY_STATE_CHANGED');
  assert.equal(await nonceCount(DB), 0, 'the proof was consumed before the conditional DELETE');
});

// -- C. remaining-login-method COUNT(*) + enabled JOIN ----------------------

await t('C1: a binding to a disabled provider does not count as a remaining login method', async () => {
  const { env, DB } = await fresh();
  const user = await oauthOnly(env, DB, 'onlyone');
  const cookie = await cookieFor(env, user.id);
  await makeBinding(env, DB, user.id, 2201, { enabled: 1 });
  await makeBinding(env, DB, user.id, 2202, { enabled: 0 });
  const proof = await sessionProof(env, cookie, 2201);
  const r = await call(env, 'DELETE', '/api/user/oauth/bindings/2201', { cookie, proof });
  assert.equal(r.body.success, false, JSON.stringify(r.body));
  assert.equal(r.body.code, 'LAST_LOGIN_METHOD');
  assert.equal(await bindingCount(DB, user.id, 2201), 1);
  const enabledCount = await DB.prepare(
    `SELECT COUNT(*) AS n FROM user_oauth_bindings b
       JOIN custom_oauth_providers p ON p.id = b.provider_id
      WHERE b.user_id = ? AND b.provider_id <> ? AND p.enabled = 1`,
  ).bind(user.id, 2201).first();
  assert.equal(Number(enabledCount.n), 0, 'disabled provider is filtered by the JOIN');
});

await t('C2: enabling that provider makes the same unbind succeed', async () => {
  const { env, DB } = await fresh();
  const user = await oauthOnly(env, DB, 'enableother');
  const cookie = await cookieFor(env, user.id);
  await makeBinding(env, DB, user.id, 2211, { enabled: 1 });
  await makeBinding(env, DB, user.id, 2212, { enabled: 0 });
  await DB.prepare('UPDATE custom_oauth_providers SET enabled = 1 WHERE id = ?').bind(2212).run();
  const proof = await sessionProof(env, cookie, 2211);
  const r = await call(env, 'DELETE', '/api/user/oauth/bindings/2211', { cookie, proof });
  assert.equal(r.body.success, true, JSON.stringify(r.body));
  assert.equal(await bindingCount(DB, user.id, 2211), 0);
  assert.equal(await bindingCount(DB, user.id, 2212), 1);
});

await t('C3: password, a built-in OAuth id and a passkey each satisfy the remaining-method guard', async () => {
  // password
  {
    const { env, DB } = await fresh();
    const user = await oauthOnly(env, DB, 'withpass');
    await DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(PW_HASH, user.id).run();
    const cookie = await cookieFor(env, user.id);
    await makeBinding(env, DB, user.id, 2301, { enabled: 1 });
    const proof = await sessionProof(env, cookie, 2301);
    const r = await call(env, 'DELETE', '/api/user/oauth/bindings/2301', { cookie, proof });
    assert.equal(r.body.success, true, JSON.stringify(r.body));
  }
  // built-in OAuth identity column
  {
    const { env, DB } = await fresh();
    const user = await oauthOnly(env, DB, 'withgithub');
    await DB.prepare('UPDATE users SET github_id = ? WHERE id = ?').bind('gh-9001', user.id).run();
    const cookie = await cookieFor(env, user.id);
    await makeBinding(env, DB, user.id, 2302, { enabled: 1 });
    const proof = await sessionProof(env, cookie, 2302);
    const r = await call(env, 'DELETE', '/api/user/oauth/bindings/2302', { cookie, proof });
    assert.equal(r.body.success, true, JSON.stringify(r.body));
  }
  // passkey
  {
    const { env, DB } = await fresh();
    const user = await oauthOnly(env, DB, 'withpasskey');
    await DB.prepare(
      `INSERT INTO auth_passkeys (user_id, credential_id, public_key, alg, sign_count, user_handle, rp_id, created_at)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
    ).bind(user.id, 'cred-d1-contract', 'pk-dummy', -7, String(user.id), 'gw.test',
      Math.floor(Date.now() / 1000)).run();
    const cookie = await cookieFor(env, user.id);
    await makeBinding(env, DB, user.id, 2303, { enabled: 1 });
    const proof = await sessionProof(env, cookie, 2303);
    const r = await call(env, 'DELETE', '/api/user/oauth/bindings/2303', { cookie, proof });
    assert.equal(r.body.success, true, JSON.stringify(r.body));
  }
});

// -- D. admin binding-clear audit row ---------------------------------------

await t('D1: admin custom-provider clear writes one admin_audit row without secrets', async () => {
  const { env, DB, users } = await fresh();
  const adminCookie = await cookieFor(env, users.admin.id);
  await makeBinding(env, DB, users.alice.id, 2401);
  const proof = await adminClearProof(env, adminCookie, users.alice.id, 2401);
  const r = await call(env, 'DELETE', `/api/user/${users.alice.id}/oauth/bindings/2401`, { cookie: adminCookie, proof });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.success, true, JSON.stringify(r.body));
  const audit = await DB.prepare(
    'SELECT operator_id, operator_role, action, target_id, detail FROM admin_audit WHERE action = ? ORDER BY id DESC LIMIT 1',
  ).bind('user.binding_clear').first();
  assert.ok(audit, 'audit row exists');
  assert.equal(Number(audit.operator_id), users.admin.id);
  assert.equal(Number(audit.operator_role), 10);
  assert.equal(Number(audit.target_id), users.alice.id);
  const detail = JSON.parse(audit.detail);
  assert.equal(detail.binding_type, 'custom_oauth');
  assert.equal(detail.provider_id, 2401);
  assert.equal(detail.username, 'alice');
  assert.equal(await bindingCount(DB, users.alice.id, 2401), 0);
  // The audit row must not contain provider credentials or binding subject ids.
  assert.doesNotMatch(audit.detail, /client_secret|access_token|ext-2401/);
});

await t('D2: a no-op admin clear reports failure and writes no audit row', async () => {
  const { env, DB, users } = await fresh();
  const adminCookie = await cookieFor(env, users.admin.id);
  const proof = await adminClearProof(env, adminCookie, users.alice.id, 2499);
  // /api/verify itself writes a security_verify audit row on main; count
  // clearance audits only after the proof has been issued.
  const before = Number((await DB.prepare('SELECT COUNT(*) AS n FROM admin_audit').first())?.n || 0);
  const r = await call(env, 'DELETE', `/api/user/${users.alice.id}/oauth/bindings/2499`, { cookie: adminCookie, proof });
  assert.equal(r.body.success, false, JSON.stringify(r.body));
  const after = Number((await DB.prepare('SELECT COUNT(*) AS n FROM admin_audit').first())?.n || 0);
  assert.equal(after, before);
});

// -- E. SQL surface guards (the exact predicates the live check must match) ---

await t('E1: source uses a conditional DELETE with meta.changes and an enabled JOIN', async () => {
  const oauth = readFileSync(join(here, '..', 'src', 'auth', 'oauth_supplement.js'), 'utf8');
  const stepUp = readFileSync(join(here, '..', 'src', 'auth', 'step_up.js'), 'utf8');
  assert.match(stepUp, /DELETE FROM authz_proof_nonces WHERE jti = \? AND expires_at > \? RETURNING \*/);
  assert.match(oauth, /DELETE FROM user_oauth_bindings WHERE user_id = \? AND provider_id = \?/);
  assert.match(oauth, /if \(!res\.meta\?\.changes\)/);
  assert.match(oauth, /JOIN custom_oauth_providers p ON p\.id = b\.provider_id/);
  assert.match(oauth, /p\.enabled = 1/);
});

console.log(`\nD1 row-level contract: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
