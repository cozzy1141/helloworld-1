// newapi · GAP-033 · OAuth subset (email binding state machine).
//   node tests/test_gap033_oauth_subset.mjs
//
// Counterpart to upstream controller/email_binding.go, model/email_binding.go
// and service/email_binding.go at QuantumNous/new-api@04dfcbb. Every secret
// below is a dummy literal for the mock code channel; no real credential is
// needed or stored in the repository.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import worker from '../src/index.js';
import * as db from '../src/db.js';
import { hashPassword, sha256Hex } from '../src/lib.js';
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

let passed = 0; let failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  PASS ${name}`); }
  catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); }
}

// Match the existing suite's serialised warm-up of lazily created schemas.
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
  const env = {
    DB, JWT_SECRET: SECRET, APP_NAME: 'NewAPI',
    OAUTH_MOCK: '1', EMAIL_MOCK: '1', EMAIL_VERIFY_ENABLED: 'true',
    GITHUB_OAUTH_MOCK: '1', GITHUB_CLIENT_ID: 'dummy-client-id',
    GITHUB_CLIENT_SECRET: 'dummy-oauth-secret-for-tests-only',
    DISCORD_CLIENT_ID: 'dummy-client-id', DISCORD_CLIENT_SECRET: 'dummy-oauth-secret-for-tests-only',
    ...extraEnv,
  };
  await applyAuthSchema(env);
  await ensureAuthzSchema(env);
  await ensureAuthzPolicySchema(env);
  await ensureStepUpSchema(env);
  const users = {};
  for (const [name, role] of [['root', 100], ['admin', 10], ['alice', 1], ['bob', 1]]) {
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
const success = (r) => r.body?.success === true ? r.body.data : null;

console.log('GAP-033 OAuth subset (email binding state machine)');

await t('normal flow: start / resend / bind writes the email with upstream-shaped state', async () => {
  const { env, DB, users } = await fresh();
  const cookie = await session(env, users.alice.id);
  const started = await call(env, 'POST', '/api/oauth/email/bind/start', {
    cookie, body: { email: 'alice.new@example.test' },
  });
  const data = success(started);
  assert.ok(data?.flow_token, JSON.stringify(started.body));
  assert.equal(data.old_email_required, false);
  assert.equal(data.requires_old_code, false);
  assert.ok(data.expires_at > Math.floor(Date.now() / 1000));
  assert.ok(data.resend_at <= Math.floor(Date.now() / 1000) + 1);
  const resent = success(await call(env, 'POST', '/api/oauth/email/bind/resend', {
    cookie, body: { flow_token: data.flow_token },
  }));
  assert.match(String(resent.new_code), /^\d{6}$/);
  const done = success(await call(env, 'POST', '/api/oauth/email/bind', {
    cookie, body: { flow_token: data.flow_token, new_code: resent.new_code },
  }));
  assert.equal(done.email, 'alice.new@example.test');
  const row = await DB.prepare('SELECT email FROM users WHERE id = ?').bind(users.alice.id).first();
  assert.equal(row.email, 'alice.new@example.test');
});

await t('repeated bind is idempotent: replayed flow token cannot bind twice', async () => {
  const { env, DB, users } = await fresh();
  const cookie = await session(env, users.alice.id);
  const start = success(await call(env, 'POST', '/api/oauth/email/bind/start', {
    cookie, body: { email: 'repeat@example.test' },
  }));
  const done = await call(env, 'POST', '/api/oauth/email/bind', {
    cookie, body: { flow_token: start.flow_token, new_code: start.new_code },
  });
  assert.equal(done.body.success, true);
  const replay = await call(env, 'POST', '/api/oauth/email/bind', {
    cookie, body: { flow_token: start.flow_token, new_code: start.new_code },
  });
  assert.equal(replay.body.success, false);
  assert.equal(replay.body.code, 'AUTH_FLOW_INVALID', JSON.stringify(replay.body));
  const again = success(await call(env, 'POST', '/api/oauth/email/bind/start', {
    cookie, body: { email: 'repeat@example.test' },
  }));
  const second = await call(env, 'POST', '/api/oauth/email/bind', {
    cookie, body: { flow_token: again.flow_token, new_code: again.new_code },
  });
  assert.equal(second.body.success, true);
  const rows = await DB.prepare('SELECT COUNT(*) AS n FROM users WHERE email = ?').bind('repeat@example.test').first();
  assert.equal(rows.n, 1);
});

await t('unauthenticated callers and missing/unknown state are rejected', async () => {
  const { env, users } = await fresh();
  const cookie = await session(env, users.alice.id);
  for (const path of ['/api/oauth/email/bind/start', '/api/oauth/email/bind/resend', '/api/oauth/email/bind']) {
    const r = await call(env, 'POST', path, { body: { email: 'x@example.test' } });
    assert.equal(r.status, 401, path);
    assert.equal(r.body.success, false, path);
  }
  const noState = await call(env, 'POST', '/api/oauth/email/bind', { cookie, body: {} });
  assert.equal(noState.body.code, 'AUTH_FLOW_INVALID');
  const unknown = await call(env, 'POST', '/api/oauth/email/bind', {
    cookie, body: { flow_token: 'not-a-flow', new_code: '123456' },
  });
  assert.equal(unknown.body.code, 'AUTH_FLOW_INVALID');
  const resend = await call(env, 'POST', '/api/oauth/email/bind/resend', {
    cookie, body: { flow_token: 'not-a-flow' },
  });
  assert.equal(resend.body.code, 'AUTH_FLOW_INVALID');
});

await t('unknown OAuth provider is rejected by POST /api/oauth/state', async () => {
  const { env } = await fresh();
  const r = await call(env, 'POST', '/api/oauth/state', { body: { provider: 'no-such-provider' } });
  assert.equal(r.status, 400);
  assert.equal(r.body.success, false);
  assert.match(r.body.message, /Unknown OAuth provider/);
});

await t('resend wait state: 60s gate keeps the flow deadline', async () => {
  const { env, DB, users } = await fresh({ EMAIL_BIND_RESEND_DELAY: '60' });
  const cookie = await session(env, users.alice.id);
  const start = success(await call(env, 'POST', '/api/oauth/email/bind/start', {
    cookie, body: { email: 'gate@example.test' },
  }));
  const early = await call(env, 'POST', '/api/oauth/email/bind/resend', {
    cookie, body: { flow_token: start.flow_token },
  });
  assert.equal(early.status, 429);
  assert.equal(early.body.code, 'EMAIL_BINDING_RESEND_WAIT');
  // Move the deadline into the past without touching the flow's expiry.
  await DB.prepare('UPDATE auth_flows SET context_json = ? WHERE token_hash = ?')
    .bind(JSON.stringify({ email: 'gate@example.test', old_email: '', failed_attempts: 0, resend_at: Math.floor(Date.now() / 1000) - 1 }),
      await sha256Hex(start.flow_token))
    .run();
  const row = await DB.prepare('SELECT context_json, expires_at FROM auth_flows WHERE token_hash = ?')
    .bind(await sha256Hex(start.flow_token)).first();
  assert.ok(row, 'flow survived the early resend rejection');
  const late = success(await call(env, 'POST', '/api/oauth/email/bind/resend', {
    cookie, body: { flow_token: start.flow_token },
  }));
  assert.match(String(late.new_code), /^\d{6}$/);
  assert.equal(late.resend_at > Math.floor(Date.now() / 1000), true);
  const done = success(await call(env, 'POST', '/api/oauth/email/bind', {
    cookie, body: { flow_token: start.flow_token, new_code: late.new_code },
  }));
  assert.equal(done.email, 'gate@example.test');
});

await t('five wrong codes lock the flow (EMAIL_BINDING_LOCKED)', async () => {
  const { env, DB, users } = await fresh();
  const cookie = await session(env, users.alice.id);
  const start = success(await call(env, 'POST', '/api/oauth/email/bind/start', {
    cookie, body: { email: 'locked@example.test' },
  }));
  for (let i = 0; i < 5; i++) {
    const wrong = await call(env, 'POST', '/api/oauth/email/bind', {
      cookie, body: { flow_token: start.flow_token, new_code: '000000' },
    });
    assert.equal(wrong.body.success, false);
    assert.equal(wrong.body.code, i === 4 ? 'EMAIL_BINDING_LOCKED' : 'EMAIL_BINDING_CODE_INVALID', `attempt ${i + 1}`);
  }
  const correct = await call(env, 'POST', '/api/oauth/email/bind', {
    cookie, body: { flow_token: start.flow_token, new_code: start.new_code },
  });
  assert.equal(correct.body.code, 'EMAIL_BINDING_LOCKED');
  const row = await DB.prepare('SELECT email FROM users WHERE id = ?').bind(users.alice.id).first();
  assert.notEqual(row.email, 'locked@example.test');
});

await t('email already owned by another account returns EMAIL_ALREADY_TAKEN', async () => {
  const { env, DB, users } = await fresh();
  const cookie = await session(env, users.alice.id);
  const start = success(await call(env, 'POST', '/api/oauth/email/bind/start', {
    cookie, body: { email: 'race@example.test' },
  }));
  // Race: another account claims the address after the flow was issued.
  await DB.prepare('UPDATE users SET email = ? WHERE id = ?').bind('race@example.test', users.bob.id).run();
  const r = await call(env, 'POST', '/api/oauth/email/bind', {
    cookie, body: { flow_token: start.flow_token, new_code: start.new_code },
  });
  assert.equal(r.body.success, false);
  assert.equal(r.body.code, 'EMAIL_ALREADY_TAKEN');
  const row = await DB.prepare('SELECT email FROM users WHERE id = ?').bind(users.alice.id).first();
  assert.notEqual(row.email, 'race@example.test');
});

// ---------- GAP-033 slice1: self-unbind step-up + last-login guard ----------
async function stepProof(env, cookie, scope, context, method = 'password') {
  const r = await call(env, 'POST', '/api/verify', {
    cookie, body: { scope, method, password: PW, context },
  });
  assert.equal(r.body?.success, true, JSON.stringify(r.body));
  return r.body.data.proof_token;
}
async function makeBinding(env, DB, userId, providerId, providerUserId = `ext-${providerId}`, enabled = 1) {
  await ensureOAuthSupplementSchema(env);
  const now = Math.floor(Date.now() / 1000);
  await DB.prepare(
    'INSERT INTO custom_oauth_providers (id, name, slug, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(providerId, `Provider ${providerId}`, `provider-${providerId}`, enabled, now, now).run();
  await DB.prepare(
    'INSERT INTO user_oauth_bindings (user_id, provider_id, provider_user_id, created_at) VALUES (?, ?, ?, ?)',
  ).bind(userId, providerId, providerUserId, now).run();
}
const bindingCount = async (DB, userId, providerId) => Number((await DB.prepare(
  'SELECT COUNT(*) AS n FROM user_oauth_bindings WHERE user_id = ? AND provider_id = ?',
).bind(userId, providerId).first())?.n || 0);
const UNBIND_SCOPE = 'account.binding.unbind';

await t('self-unbind: proof required, scope/context bound, correct proof succeeds', async () => {
  const { env, DB, users } = await fresh();
  const cookie = await session(env, users.alice.id);
  await makeBinding(env, DB, users.alice.id, 7701);
  const path = '/api/user/oauth/bindings/7701';
  const noProof = await call(env, 'DELETE', path, { cookie });
  assert.equal(noProof.status, 403, JSON.stringify(noProof.body));
  assert.equal(noProof.body.code, 'SECURITY_PROOF_REQUIRED');
  assert.equal(await bindingCount(DB, users.alice.id, 7701), 1, 'binding survives missing proof');
  const wrongScope = await stepProof(env, cookie, '2fa.setup', { provider_id: 7701 });
  const scoped = await call(env, 'DELETE', path, { cookie, proof: wrongScope });
  assert.equal(scoped.status, 403);
  assert.equal(scoped.body.code, 'SECURITY_PROOF_SCOPE_MISMATCH');
  const wrongContext = await stepProof(env, cookie, UNBIND_SCOPE, { provider_id: 7702 });
  const mismatched = await call(env, 'DELETE', path, { cookie, proof: wrongContext });
  assert.equal(mismatched.status, 403);
  assert.equal(mismatched.body.code, 'SECURITY_PROOF_CONTEXT_MISMATCH');
  assert.equal(await bindingCount(DB, users.alice.id, 7701), 1, 'binding survives mismatched proofs');
  const good = await stepProof(env, cookie, UNBIND_SCOPE, { provider_id: 7701 });
  const done = await call(env, 'DELETE', path, { cookie, proof: good });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.success, true);
  assert.equal(done.body.data.notification_warning, false);
  assert.equal(await bindingCount(DB, users.alice.id, 7701), 0, 'binding removed with correct proof');
});

await t('self-unbind: last login method guard blocks, other enabled binding rescues', async () => {
  const { env, DB, users } = await fresh();
  const oauthOnly = await db.createUser(DB, {
    username: 'oauthonly', password_hash: '', aff_code: 'OAUTHONLY', quota: 0,
  });
  const cookie = await session(env, oauthOnly.id);
  await makeBinding(env, DB, oauthOnly.id, 7801);
  const proof1 = await stepProof(env, cookie, UNBIND_SCOPE, { provider_id: 7801 }, 'session');
  const blocked = await call(env, 'DELETE', '/api/user/oauth/bindings/7801', { cookie, proof: proof1 });
  assert.equal(blocked.body.success, false, JSON.stringify(blocked.body));
  assert.equal(blocked.body.code, 'LAST_LOGIN_METHOD');
  assert.equal(blocked.body.message, 'Add another login method before unlinking this account.');
  assert.equal(await bindingCount(DB, oauthOnly.id, 7801), 1, 'last login binding retained');
  await makeBinding(env, DB, oauthOnly.id, 7802);
  const proof2 = await stepProof(env, cookie, UNBIND_SCOPE, { provider_id: 7801 }, 'session');
  const done = await call(env, 'DELETE', '/api/user/oauth/bindings/7801', { cookie, proof: proof2 });
  assert.equal(done.body.success, true, JSON.stringify(done.body));
  assert.equal(await bindingCount(DB, oauthOnly.id, 7801), 0);
  assert.equal(await bindingCount(DB, oauthOnly.id, 7802), 1, 'second binding untouched');
});

await t('self-unbind: stale binding is 409 and proofs are single-use', async () => {
  const { env, DB, users } = await fresh();
  const cookie = await session(env, users.alice.id);
  const staleProof = await stepProof(env, cookie, UNBIND_SCOPE, { provider_id: 7901 });
  const stale = await call(env, 'DELETE', '/api/user/oauth/bindings/7901', { cookie, proof: staleProof });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(stale.body.code, 'ACCOUNT_SECURITY_STATE_CHANGED');
  await makeBinding(env, DB, users.alice.id, 7951);
  const proof = await stepProof(env, cookie, UNBIND_SCOPE, { provider_id: 7951 });
  const done = await call(env, 'DELETE', '/api/user/oauth/bindings/7951', { cookie, proof });
  assert.equal(done.body.success, true, JSON.stringify(done.body));
  const replay = await call(env, 'DELETE', '/api/user/oauth/bindings/7951', { cookie, proof });
  assert.equal(replay.status, 403);
  assert.equal(replay.body.code, 'SECURITY_PROOF_CONSUMED');
  const zero = await call(env, 'DELETE', '/api/user/oauth/bindings/0', { cookie });
  assert.equal(zero.body.success, false);
  assert.equal(zero.body.message, 'Invalid provider ID');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
