// newapi · GAP-033 slice3 · security-notice delivery + audit rows.
//   node tests/test_gap033_slice3_notify.mjs
//
// Counterpart to upstream QuantumNous/new-api@185e1e5
// service/account_security.go NotifyAccountSecurityChange and its two
// in-scope callers (custom_oauth.go UnbindCustomOAuth, email_binding.go
// EmailBind finish). Local delivery reuses the existing MAIL_WEBHOOK_URL
// shim; a loopback stub captures payloads. Every secret is a dummy literal.
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import worker from '../src/index.js';
import * as db from '../src/db.js';
import { hashPassword } from '../src/lib.js';
import { notifyAccountSecurityChange } from '../src/verification.js';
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
const UNBIND_SCOPE = 'account.binding.unbind';
const ADMIN_SCOPE = 'admin.user.binding.clear';

let passed = 0; let failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  PASS ${name}`); }
  catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); }
}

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

async function stepProof(env, cookie, scope, context, method = 'password') {
  const r = await call(env, 'POST', '/api/verify', {
    cookie, body: { scope, method, password: PW, context },
  });
  assert.equal(r.body?.success, true, JSON.stringify(r.body));
  return r.body.data.proof_token;
}

async function makeBinding(env, DB, userId, providerId) {
  await ensureOAuthSupplementSchema(env);
  const now = Math.floor(Date.now() / 1000);
  await DB.prepare(
    'INSERT INTO custom_oauth_providers (id, name, slug, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(providerId, `Provider ${providerId}`, `provider-${providerId}`, 1, now, now).run();
  await DB.prepare(
    'INSERT INTO user_oauth_bindings (user_id, provider_id, provider_user_id, created_at) VALUES (?, ?, ?, ?)',
  ).bind(userId, providerId, `ext-${providerId}`, now).run();
}
const bindingCount = async (DB, userId, providerId) => Number((await DB.prepare(
  'SELECT COUNT(*) AS n FROM user_oauth_bindings WHERE user_id = ? AND provider_id = ?',
).bind(userId, providerId).first())?.n || 0);
const setEmail = async (DB, userId, email) => DB.prepare('UPDATE users SET email = ? WHERE id = ?').bind(email, userId).run();
const userEmail = async (DB, userId) => (await DB.prepare('SELECT email FROM users WHERE id = ?').bind(userId).first())?.email;
const auditsFor = async (DB, action, targetId) => (await DB.prepare(
  'SELECT operator_id, action, target_id, detail FROM admin_audit WHERE target_id = ? AND action = ? ORDER BY id ASC',
).bind(targetId, action).all()).results;

async function withStub(responder, fn) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      let payload = null;
      try { payload = JSON.parse(data); } catch { /* keep null */ }
      calls.push(payload);
      const status = typeof responder === 'function' ? responder(payload) : (Number(responder) || 200);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/hook`;
  try { return await fn({ calls, url }); }
  finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
}
const notices = (calls) => calls.filter((p) => p?.purpose === 'security-notice');
async function closedPortUrl() {
  const server = http.createServer(() => {});
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/hook`;
  await new Promise((r) => server.close(r));
  return url;
}

console.log('GAP-033 slice3 · security-notice delivery + audit');

await t('helper: empty/mock/no-channel/2xx/500 semantics and payload shape', async () => {
  await withStub((p) => (p?.event === 'failme' ? 500 : 200), async ({ calls, url }) => {
    assert.equal(await notifyAccountSecurityChange({ MAIL_WEBHOOK_URL: url }, '', 'login_unlinked'), false, 'empty recipient never attempts');
    assert.equal(await notifyAccountSecurityChange({ EMAIL_MOCK: '1', MAIL_WEBHOOK_URL: url }, 'a@example.test', 'login_unlinked'), false, 'mock counts delivered');
    assert.equal(calls.length, 0, 'empty/mock made no HTTP attempt');
    assert.equal(await notifyAccountSecurityChange({}, 'a@example.test', 'login_unlinked'), true, 'non-empty without channel fails');
    assert.equal(await notifyAccountSecurityChange({ APP_NAME: 'NewAPI', MAIL_WEBHOOK_URL: url }, 'a@example.test', 'login_unlinked'), false, '2xx delivers');
    assert.equal(await notifyAccountSecurityChange({ MAIL_WEBHOOK_URL: url }, 'a@example.test', 'failme'), true, '500 fails');
    assert.equal(calls.length, 2);
    const [okCall] = notices(calls);
    assert.equal(okCall.to, 'a@example.test');
    assert.equal(okCall.event, 'login_unlinked');
    assert.equal(okCall.purpose, 'security-notice');
    assert.match(okCall.subject, /NewAPI/);
    assert.match(okCall.content, /unlinked/i);
    assert.equal('code' in okCall, false, 'notice payload carries no verification code field');
    assert.equal(JSON.stringify(okCall).includes(PW), false);
  });
});

await t('self-unbind mock: warning false, binding gone, success audit notified=false', async () => {
  const { env, DB, users } = await fresh();
  const cookie = await session(env, users.alice.id);
  await setEmail(DB, users.alice.id, 'alice.old@example.test');
  await makeBinding(env, DB, users.alice.id, 9001);
  const proof = await stepProof(env, cookie, UNBIND_SCOPE, { provider_id: 9001 });
  const done = await call(env, 'DELETE', '/api/user/oauth/bindings/9001', { cookie, proof });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.data.notification_warning, false);
  assert.equal(await bindingCount(DB, users.alice.id, 9001), 0);
  const audits = await auditsFor(DB, 'user.binding_unbind', users.alice.id);
  assert.equal(audits.length, 1);
  const detail = JSON.parse(audits[0].detail);
  assert.deepEqual(detail, { provider_id: 9001, success: true, notification_failed: false });
});

await t('self-unbind stub 2xx: one login_unlinked notice, no proof/credential leakage', async () => {
  await withStub(200, async ({ calls, url }) => {
    const { env, DB, users } = await fresh({ EMAIL_MOCK: '', MAIL_WEBHOOK_URL: url });
    const cookie = await session(env, users.alice.id);
    await setEmail(DB, users.alice.id, 'alice.old@example.test');
    await makeBinding(env, DB, users.alice.id, 9002);
    await makeBinding(env, DB, users.alice.id, 9003);
    const proof = await stepProof(env, cookie, UNBIND_SCOPE, { provider_id: 9002 });
    const done = await call(env, 'DELETE', '/api/user/oauth/bindings/9002', { cookie, proof });
    assert.equal(done.body.success, true, JSON.stringify(done.body));
    assert.equal(done.body.data.notification_warning, false);
    assert.equal(await bindingCount(DB, users.alice.id, 9002), 0);
    assert.equal(await bindingCount(DB, users.alice.id, 9003), 1, 'other binding untouched');
    const sent = notices(calls);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'alice.old@example.test');
    assert.equal(sent[0].event, 'login_unlinked');
    const audits = await auditsFor(DB, 'user.binding_unbind', users.alice.id);
    assert.equal(audits.length, 1);
    assert.equal(JSON.parse(audits[0].detail).notification_failed, false);
    assert.equal(JSON.stringify(sent[0]).includes(proof), false, 'proof not in payload');
    assert.equal(audits[0].detail.includes(proof), false, 'proof not in audit');
    assert.equal(JSON.stringify(sent[0]).includes(PW), false);
    assert.equal(JSON.stringify(sent[0]).includes(cookie), false);
  });
});

await t('self-unbind stub 500: warning true, binding still deleted, audit failed=true', async () => {
  await withStub(500, async ({ calls, url }) => {
    const { env, DB, users } = await fresh({ EMAIL_MOCK: '', MAIL_WEBHOOK_URL: url });
    const cookie = await session(env, users.alice.id);
    await setEmail(DB, users.alice.id, 'alice.old@example.test');
    await makeBinding(env, DB, users.alice.id, 9004);
    const proof = await stepProof(env, cookie, UNBIND_SCOPE, { provider_id: 9004 });
    const done = await call(env, 'DELETE', '/api/user/oauth/bindings/9004', { cookie, proof });
    assert.equal(done.body.success, true, JSON.stringify(done.body));
    assert.equal(done.body.data.notification_warning, true);
    assert.equal(await bindingCount(DB, users.alice.id, 9004), 0, 'notification failure never rolls back');
    assert.equal(notices(calls).length, 1, 'delivery was attempted');
    const audits = await auditsFor(DB, 'user.binding_unbind', users.alice.id);
    assert.deepEqual(JSON.parse(audits[0].detail), { provider_id: 9004, success: true, notification_failed: true });
  });
});

await t('self-unbind unreachable webhook: warning true, binding still deleted', async () => {
  const url = await closedPortUrl();
  const { env, DB, users } = await fresh({ EMAIL_MOCK: '', MAIL_WEBHOOK_URL: url });
  const cookie = await session(env, users.alice.id);
  await setEmail(DB, users.alice.id, 'alice.old@example.test');
  await makeBinding(env, DB, users.alice.id, 9005);
  const proof = await stepProof(env, cookie, UNBIND_SCOPE, { provider_id: 9005 });
  const done = await call(env, 'DELETE', '/api/user/oauth/bindings/9005', { cookie, proof });
  assert.equal(done.body.success, true, JSON.stringify(done.body));
  assert.equal(done.body.data.notification_warning, true);
  assert.equal(await bindingCount(DB, users.alice.id, 9005), 0);
  const audits = await auditsFor(DB, 'user.binding_unbind', users.alice.id);
  assert.equal(JSON.parse(audits[0].detail).notification_failed, true);
});

await t('self-unbind empty email: warning false, zero delivery attempts', async () => {
  await withStub(200, async ({ calls, url }) => {
    const { env, DB, users } = await fresh({ EMAIL_MOCK: '', MAIL_WEBHOOK_URL: url });
    const cookie = await session(env, users.bob.id);
    await setEmail(DB, users.bob.id, '');
    await makeBinding(env, DB, users.bob.id, 9006);
    const proof = await stepProof(env, cookie, UNBIND_SCOPE, { provider_id: 9006 });
    const done = await call(env, 'DELETE', '/api/user/oauth/bindings/9006', { cookie, proof });
    assert.equal(done.body.data.notification_warning, false);
    assert.equal(await bindingCount(DB, users.bob.id, 9006), 0);
    assert.equal(notices(calls).length, 0);
    const audits = await auditsFor(DB, 'user.binding_unbind', users.bob.id);
    assert.equal(JSON.parse(audits[0].detail).notification_failed, false);
  });
});

await t('self-unbind has email but no channel (DEC-1): warning true', async () => {
  const { env, DB, users } = await fresh({ EMAIL_MOCK: '' });
  delete env.MAIL_WEBHOOK_URL;
  const cookie = await session(env, users.alice.id);
  await setEmail(DB, users.alice.id, 'alice.old@example.test');
  await makeBinding(env, DB, users.alice.id, 9007);
  const proof = await stepProof(env, cookie, UNBIND_SCOPE, { provider_id: 9007 });
  const done = await call(env, 'DELETE', '/api/user/oauth/bindings/9007', { cookie, proof });
  assert.equal(done.body.data.notification_warning, true, 'DEC-1: non-empty recipient without a channel must warn');
  assert.equal(await bindingCount(DB, users.alice.id, 9007), 0);
});

await t('self-unbind without proof: stub zero calls and no audit row (D6)', async () => {
  await withStub(200, async ({ calls, url }) => {
    const { env, DB, users } = await fresh({ EMAIL_MOCK: '', MAIL_WEBHOOK_URL: url });
    const cookie = await session(env, users.alice.id);
    await setEmail(DB, users.alice.id, 'alice.old@example.test');
    await makeBinding(env, DB, users.alice.id, 9008);
    const denied = await call(env, 'DELETE', '/api/user/oauth/bindings/9008', { cookie });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, 'SECURITY_PROOF_REQUIRED');
    assert.equal(await bindingCount(DB, users.alice.id, 9008), 1);
    assert.equal(calls.length, 0, 'webhook never touched');
    assert.equal((await auditsFor(DB, 'user.binding_unbind', users.alice.id)).length, 0, 'D6: proof failures write no row');
  });
});

await t('self-unbind last-login rejection: audit success=false, stub zero calls', async () => {
  await withStub(200, async ({ calls, url }) => {
    const { env, DB, users } = await fresh({ EMAIL_MOCK: '', MAIL_WEBHOOK_URL: url });
    const oauthOnly = await db.createUser(DB, {
      username: 'oauthonly3', password_hash: '', aff_code: 'OAUTHONLY3', quota: 0,
    });
    const cookie = await session(env, oauthOnly.id);
    await setEmail(DB, oauthOnly.id, 'oauthonly@example.test');
    await makeBinding(env, DB, oauthOnly.id, 9009);
    const proof = await stepProof(env, cookie, UNBIND_SCOPE, { provider_id: 9009 }, 'session');
    const blocked = await call(env, 'DELETE', '/api/user/oauth/bindings/9009', { cookie, proof });
    assert.equal(blocked.body.code, 'LAST_LOGIN_METHOD', JSON.stringify(blocked.body));
    assert.equal(await bindingCount(DB, oauthOnly.id, 9009), 1);
    assert.equal(notices(calls).length, 0);
    const audits = await auditsFor(DB, 'user.binding_unbind', oauthOnly.id);
    assert.equal(audits.length, 1);
    assert.deepEqual(JSON.parse(audits[0].detail), { provider_id: 9009, success: false, notification_failed: false });
  });
});

await t('email-bind mock finish: warning false, email updated, binding_bind audit', async () => {
  const { env, DB, users } = await fresh();
  const cookie = await session(env, users.alice.id);
  await setEmail(DB, users.alice.id, 'alice.old@example.test');
  const start = success(await call(env, 'POST', '/api/oauth/email/bind/start', {
    cookie, body: { email: 'alice.new@example.test' },
  }));
  assert.ok(start?.flow_token && start?.new_code && start?.old_code, JSON.stringify(start));
  const done = success(await call(env, 'POST', '/api/oauth/email/bind', {
    cookie, body: { flow_token: start.flow_token, new_code: start.new_code, old_code: start.old_code },
  }));
  assert.equal(done.email, 'alice.new@example.test');
  assert.equal(done.notification_warning, false);
  assert.equal(await userEmail(DB, users.alice.id), 'alice.new@example.test');
  const audits = await auditsFor(DB, 'user.binding_bind', users.alice.id);
  assert.equal(audits.length, 1);
  assert.deepEqual(JSON.parse(audits[0].detail), { provider: 'email', success: true, notification_failed: false });
});

await t('email-bind stub 2xx: ordered dual send old->changed then new->confirmed', async () => {
  await withStub(200, async ({ calls, url }) => {
    const { env, DB, users } = await fresh({ EMAIL_MOCK: '', MAIL_WEBHOOK_URL: url });
    const cookie = await session(env, users.alice.id);
    await setEmail(DB, users.alice.id, 'alice.old@example.test');
    const start = success(await call(env, 'POST', '/api/oauth/email/bind/start', {
      cookie, body: { email: 'alice.new@example.test' },
    }));
    assert.ok(start?.flow_token && !start.new_code, 'codes travel via webhook only when not mocked');
    const newCode = calls.find((p) => p?.purpose === 'email-bind-new')?.code;
    const oldCode = calls.find((p) => p?.purpose === 'email-bind-old')?.code;
    assert.ok(newCode && oldCode, JSON.stringify(calls));
    const done = success(await call(env, 'POST', '/api/oauth/email/bind', {
      cookie, body: { flow_token: start.flow_token, new_code: newCode, old_code: oldCode },
    }));
    assert.equal(done.notification_warning, false, JSON.stringify(done));
    assert.equal(await userEmail(DB, users.alice.id), 'alice.new@example.test');
    const sent = notices(calls);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent.map((p) => [p.to, p.event]), [
      ['alice.old@example.test', 'email_changed'],
      ['alice.new@example.test', 'email_confirmed'],
    ]);
    const audits = await auditsFor(DB, 'user.binding_bind', users.alice.id);
    assert.deepEqual(JSON.parse(audits[0].detail), { provider: 'email', success: true, notification_failed: false });
  });
});

await t('email-bind first notice 500: second still attempted, warning true, email updated', async () => {
  await withStub((p) => (p?.purpose === 'security-notice' && p?.event === 'email_changed' ? 500 : 200), async ({ calls, url }) => {
    const { env, DB, users } = await fresh({ EMAIL_MOCK: '', MAIL_WEBHOOK_URL: url });
    const cookie = await session(env, users.alice.id);
    await setEmail(DB, users.alice.id, 'alice.old@example.test');
    const start = success(await call(env, 'POST', '/api/oauth/email/bind/start', {
      cookie, body: { email: 'alice.new2@example.test' },
    }));
    const newCode = calls.find((p) => p?.purpose === 'email-bind-new')?.code;
    const oldCode = calls.find((p) => p?.purpose === 'email-bind-old')?.code;
    const done = success(await call(env, 'POST', '/api/oauth/email/bind', {
      cookie, body: { flow_token: start.flow_token, new_code: newCode, old_code: oldCode },
    }));
    assert.equal(done.notification_warning, true);
    assert.equal(await userEmail(DB, users.alice.id), 'alice.new2@example.test', 'email update is not rolled back');
    const sent = notices(calls);
    assert.equal(sent.length, 2, 'both sends attempted despite first failure');
    assert.deepEqual(sent.map((p) => p.event), ['email_changed', 'email_confirmed']);
    const audits = await auditsFor(DB, 'user.binding_bind', users.alice.id);
    assert.equal(JSON.parse(audits[0].detail).notification_failed, true);
    assert.equal(JSON.stringify(sent).includes(newCode), false, 'verification code never rides a notice');
  });
});

await t('email-bind empty old inbox: only the confirmed notice is sent', async () => {
  await withStub(200, async ({ calls, url }) => {
    const { env, DB, users } = await fresh({ EMAIL_MOCK: '', MAIL_WEBHOOK_URL: url });
    const cookie = await session(env, users.bob.id);
    await setEmail(DB, users.bob.id, '');
    const start = success(await call(env, 'POST', '/api/oauth/email/bind/start', {
      cookie, body: { email: 'bob.new@example.test' },
    }));
    const newCode = calls.find((p) => p?.purpose === 'email-bind-new')?.code;
    assert.ok(newCode);
    const done = success(await call(env, 'POST', '/api/oauth/email/bind', {
      cookie, body: { flow_token: start.flow_token, new_code: newCode },
    }));
    assert.equal(done.notification_warning, false);
    const sent = notices(calls);
    assert.equal(sent.length, 1);
    assert.deepEqual([sent[0].to, sent[0].event], ['bob.new@example.test', 'email_confirmed']);
  });
});

await t('admin clear paths send zero security notices (OUT regression)', async () => {
  await withStub(200, async ({ calls, url }) => {
    const { env, DB, users } = await fresh({ EMAIL_MOCK: '', MAIL_WEBHOOK_URL: url });
    const rootCookie = await session(env, users.root.id);
    await setEmail(DB, users.alice.id, 'alice.old@example.test');
    await makeBinding(env, DB, users.alice.id, 9013);
    await DB.prepare('UPDATE users SET github_id = ? WHERE id = ?').bind('gh-alice', users.alice.id).run();

    const p1 = await stepProof(env, rootCookie, ADMIN_SCOPE, { user_id: users.alice.id, provider_id: 9013 });
    const cleared = await call(env, 'DELETE', `/api/user/${users.alice.id}/oauth/bindings/9013`, { cookie: rootCookie, proof: p1 });
    assert.equal(cleared.body.success, true, JSON.stringify(cleared.body));
    assert.equal(await bindingCount(DB, users.alice.id, 9013), 0);

    const p2 = await stepProof(env, rootCookie, ADMIN_SCOPE, { user_id: users.alice.id, binding_type: 'github' });
    const clearedType = await call(env, 'DELETE', `/api/user/${users.alice.id}/bindings/github`, { cookie: rootCookie, proof: p2 });
    assert.equal(clearedType.body.success, true, JSON.stringify(clearedType.body));
    assert.equal((await DB.prepare('SELECT github_id FROM users WHERE id = ?').bind(users.alice.id).first()).github_id, '');

    assert.equal(notices(calls).length, 0, 'admin paths must not emit security notices');
    assert.equal(calls.length, 0, 'admin paths must not touch the webhook at all');
    assert.equal((await auditsFor(DB, 'user.binding_clear', users.alice.id)).length, 2, 'slice2 audit rows unchanged');
    assert.equal((await auditsFor(DB, 'user.binding_unbind', users.alice.id)).length, 0);
  });
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
