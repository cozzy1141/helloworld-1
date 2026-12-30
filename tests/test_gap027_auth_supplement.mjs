// newapi · GAP-027 · authentication supplement endpoints.
//   node tests/test_gap027_auth_supplement.mjs
//
// Exercises the real Worker router with an in-process D1. Every OAuth secret
// below is a dummy literal; no real credential is needed or stored in the repo.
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
import { totpCode } from '../src/totp.js';

const here = dirname(fileURLToPath(import.meta.url));
const SCHEMA = readFileSync(join(here, '..', 'schema.sql'), 'utf8');
const SECRET = 'dev-only-insecure-secret-change-me';
const PW = 'AdminPassw0rd!';
const PW_HASH = await hashPassword(PW);
const TOTP_SECRET = 'JBSWY3DPEHPK3PXP';
const ctx = { waitUntil() {}, passThroughOnException() {} };
const DUMMY = 'dummy-oauth-secret-for-tests-only';

let passed = 0; let failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  PASS ${name}`); }
  catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); }
}

// Warm the router's lazily-created auth schemas with a serialised batch D1
// (production D1 has a real connection pool; this fake has one connection).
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
    GITHUB_OAUTH_MOCK: '1', GITHUB_CLIENT_ID: 'dummy-client-id', GITHUB_CLIENT_SECRET: DUMMY,
    DISCORD_CLIENT_ID: 'dummy-client-id',
    DISCORD_CLIENT_SECRET: DUMMY, TELEGRAM_BOT_TOKEN: DUMMY,
    WECHAT_APP_ID: 'dummy-client-id', WECHAT_APP_SECRET: DUMMY,
    OIDC_CLIENT_ID: 'dummy-client-id', OIDC_CLIENT_SECRET: DUMMY,
    OIDC_AUTHORIZATION_ENDPOINT: 'https://idp.example.test/authorize',
    OIDC_TOKEN_ENDPOINT: 'https://idp.example.test/token',
    OIDC_USERINFO_ENDPOINT: 'https://idp.example.test/userinfo',
    LINUXDO_CLIENT_ID: 'dummy-client-id', LINUXDO_CLIENT_SECRET: DUMMY,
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
  return { status: res.status, body: out, headers: res.headers };
}
const okBody = (r) => { assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.success, true, JSON.stringify(r.body)); return r.body.data; };
const mockCode = (id, username, email = '') => `mock:${Buffer.from(JSON.stringify({ id, username, email })).toString('base64url')}`;

console.log('GAP-027 authentication supplement');

await t('POST /api/oauth/state issues upstream-shaped flow tokens for every built-in provider', async () => {
  const { env } = await fresh();
  for (const provider of ['github', 'discord', 'oidc', 'linuxdo', 'telegram', 'wechat']) {
    const data = okBody(await call(env, 'POST', '/api/oauth/state', { body: { provider, intent: 'login', aff: 'ALICE' } }));
    assert.ok(data.flow_token, provider);
    assert.ok(data.expires_at > Math.floor(Date.now() / 1000), provider);
    assert.ok(data.authorization_url, provider);
  }
  const invalid = await call(env, 'POST', '/api/oauth/state', { body: { provider: 'unknown' } });
  assert.equal(invalid.status, 400);
  const badIntent = await call(env, 'POST', '/api/oauth/state', { body: { provider: 'discord', intent: 'bogus' } });
  assert.equal(badIntent.status, 400, 'unsupported intent is rejected at state issue');
  // Legacy GET remains available for the backtest oracle.
  const legacy = okBody(await call(env, 'GET', '/api/oauth/state?aff=ADMINTEST&redirect_uri=https%3A%2F%2Fexample.test%2Foauth%2Fcallback'));
  assert.match(String(legacy), /^.*\..*$/, 'HMAC state keeps its body.sig shape');
});

await t('GET /api/oauth/:provider exchanges a mock code, creates a user and consumes the flow', async () => {
  const { env, DB } = await fresh();
  const state = okBody(await call(env, 'POST', '/api/oauth/state', { body: { provider: 'discord', intent: 'login' } })).flow_token;
  const res = await call(env, 'GET', `/api/oauth/discord?code=${encodeURIComponent(mockCode('disc-1', 'discord-user', 'discord@example.test'))}&state=${state}`);
  const data = okBody(res);
  assert.equal(data.created, 1);
  assert.ok(res.headers.get('set-cookie'), 'session cookie issued');
  const freshUser = await DB.prepare('SELECT * FROM users WHERE discord_id = ?').bind('disc-1').first();
  assert.ok(freshUser, 'provider id stored on user');
  const replay = await call(env, 'GET', `/api/oauth/discord?code=${encodeURIComponent(mockCode('disc-1', 'discord-user'))}&state=${state}`);
  assert.equal(replay.status, 403, 'one-time flow cannot be reused');
});

await t('bind intent attaches the provider identity to the signed-in user', async () => {
  const { env, DB, users } = await fresh();
  const cookie = await session(env, users.alice.id);
  const state = okBody(await call(env, 'POST', '/api/oauth/state', {
    body: { provider: 'linuxdo', intent: 'bind' }, cookie,
  })).flow_token;
  const data = okBody(await call(env, 'GET', `/api/oauth/linuxdo?code=${encodeURIComponent(mockCode('ld-1', 'ld-user'))}&state=${state}`, { cookie }));
  assert.equal(data.action, 'bind');
  const user = await DB.prepare('SELECT linux_do_id FROM users WHERE id = ?').bind(users.alice.id).first();
  assert.equal(user.linux_do_id, 'ld-1');
});

await t('GitHub bind flows from POST /api/oauth/state reach the unified callback', async () => {
  const { env, DB, users } = await fresh();
  const cookie = await session(env, users.alice.id);
  const state = okBody(await call(env, 'POST', '/api/oauth/state', {
    body: { provider: 'github', intent: 'bind' }, cookie,
  })).flow_token;
  const code = mockCode('gh-bind-1', 'github-bind-user');
  const bound = okBody(await call(env, 'GET', `/api/oauth/github?code=${encodeURIComponent(code)}&state=${state}`, { cookie }));
  assert.equal(bound.action, 'bind');
  assert.equal(bound.provider, 'github');
  assert.equal((await DB.prepare('SELECT github_id FROM users WHERE id = ?').bind(users.alice.id).first()).github_id, 'gh-bind-1');
  const replay = await call(env, 'GET', `/api/oauth/github?code=${encodeURIComponent(code)}&state=${state}`, { cookie });
  assert.notEqual(replay.body.success, true, 'GitHub bind flow is one-time');
  // The legacy GitHub login path (GET state + HMAC callback) is untouched.
  const legacy = okBody(await call(env, 'GET', '/api/oauth/state?aff=ALICE'));
  const login = okBody(await call(env, 'GET', `/api/oauth/github?code=${encodeURIComponent(mockCode('gh-login-1', 'github-login-user'))}&state=${encodeURIComponent(legacy)}`));
  assert.equal(login.created, 1);
});

await t('WeChat login and bind endpoints work through the mock OAuth channel', async () => {
  const { env, DB, users } = await fresh();
  const begin = okBody(await call(env, 'GET', '/api/oauth/wechat'));
  assert.ok(begin.flow_token);
  const login = await call(env, 'GET', `/api/oauth/wechat?code=${encodeURIComponent(mockCode('wx-1', 'wechat-user'))}&state=${begin.flow_token}`);
  okBody(login);
  assert.ok(await DB.prepare('SELECT id FROM users WHERE wechat_id = ?').bind('wx-1').first());
  const cookie = await session(env, users.bob.id);
  const bind = okBody(await call(env, 'POST', '/api/oauth/wechat/bind', {
    cookie, body: { code: mockCode('wx-2', 'wechat-two') },
  }));
  assert.equal(bind.action, 'bind');
  assert.equal((await DB.prepare('SELECT wechat_id FROM users WHERE id = ?').bind(users.bob.id).first()).wechat_id, 'wx-2');
});

await t('Telegram login / bind start / bind finish use one-time flow tokens', async () => {
  const { env, DB, users } = await fresh();
  const login = okBody(await call(env, 'GET', '/api/oauth/telegram/login'));
  assert.match(login.authorization_url, /oauth\.telegram\.org\/auth/);
  const cookie = await session(env, users.alice.id);
  const start = okBody(await call(env, 'POST', '/api/oauth/telegram/bind/start', { cookie, body: {} }));
  const finish = okBody(await call(env, 'GET', `/api/oauth/telegram/bind/${start.flow_token}?code=${encodeURIComponent(mockCode('tg-1', 'tele-user'))}`, { cookie }));
  assert.equal(finish.provider, 'telegram');
  assert.equal((await DB.prepare('SELECT telegram_id FROM users WHERE id = ?').bind(users.alice.id).first()).telegram_id, 'tg-1');
  const replay = await call(env, 'GET', `/api/oauth/telegram/bind/${start.flow_token}?code=${encodeURIComponent(mockCode('tg-1', 'tele-user'))}`, { cookie });
  assert.notEqual(replay.body.success, true, 'telegram bind flow is one-time');
});

await t('email binding: start / resend / bind with mock mail codes (and old-email proof)', async () => {
  const { env, DB, users } = await fresh();
  const cookie = await session(env, users.alice.id);
  const start = okBody(await call(env, 'POST', '/api/oauth/email/bind/start', {
    cookie, body: { email: 'Alice@Example.test' },
  }));
  assert.equal(start.email, 'alice@example.test');
  assert.match(String(start.new_code), /^\d{6}$/);
  assert.equal(start.requires_old_code, false);
  const resend = okBody(await call(env, 'POST', '/api/oauth/email/bind/resend', {
    cookie, body: { flow_token: start.flow_token },
  }));
  assert.match(String(resend.new_code), /^\d{6}$/);
  const wrong = await call(env, 'POST', '/api/oauth/email/bind', {
    cookie, body: { flow_token: start.flow_token, new_code: '000000' },
  });
  assert.notEqual(wrong.body.success, true);
  const finish = okBody(await call(env, 'POST', '/api/oauth/email/bind', {
    cookie, body: { flow_token: resend?.flow_token || start.flow_token, new_code: resend.new_code },
  }));
  assert.equal(finish.email, 'alice@example.test');
  assert.equal((await DB.prepare('SELECT email FROM users WHERE id = ?').bind(users.alice.id).first()).email, 'alice@example.test');

  // Changing an existing address requires a code for both mailboxes.
  await DB.prepare('UPDATE users SET email = ? WHERE id = ?').bind('old@example.test', users.bob.id).run();
  const bobCookie = await session(env, users.bob.id);
  const second = okBody(await call(env, 'POST', '/api/oauth/email/bind/start', {
    cookie: bobCookie, body: { email: 'new@example.test' },
  }));
  assert.equal(second.requires_old_code, true);
  assert.ok(second.new_code && second.old_code);
  const done = okBody(await call(env, 'POST', '/api/oauth/email/bind', {
    cookie: bobCookie,
    body: { flow_token: second.flow_token, new_code: second.new_code, old_code: second.old_code },
  }));
  assert.equal(done.email, 'new@example.test');
});

await t('custom OAuth provider CRUD is root-only and never returns client_secret', async () => {
  const { env, users } = await fresh();
  const rootCookie = await session(env, users.root.id);
  const aliceCookie = await session(env, users.alice.id);
  const payload = {
    name: 'Dummy Corp', slug: 'dummy-corp', enabled: true, client_id: 'dummy-client-id',
    client_secret: DUMMY, authorization_endpoint: 'https://idp.example.test/authorize',
    token_endpoint: 'https://idp.example.test/token', user_info_endpoint: 'https://idp.example.test/userinfo',
    scopes: 'openid email', user_id_field: 'sub', username_field: 'preferred_username',
  };
  const denied = await call(env, 'POST', '/api/custom-oauth-provider', { cookie: aliceCookie, body: payload });
  assert.equal(denied.status, 403);
  const created = okBody(await call(env, 'POST', '/api/custom-oauth-provider', { cookie: rootCookie, body: payload }));
  assert.equal(created.slug, 'dummy-corp');
  assert.equal(created.enabled, true);
  assert.ok(!('client_secret' in created), 'secret absent from API response');
  const list = okBody(await call(env, 'GET', '/api/custom-oauth-provider', { cookie: rootCookie }));
  assert.equal(list.length, 1);
  const updated = okBody(await call(env, 'PUT', `/api/custom-oauth-provider/${created.id}`, {
    cookie: rootCookie, body: { name: 'Dummy Corp 2' },
  }));
  assert.equal(updated.name, 'Dummy Corp 2');
  const conflict = await call(env, 'POST', '/api/custom-oauth-provider', {
    cookie: rootCookie, body: { ...payload, name: 'Builtin clash', slug: 'github' },
  });
  assert.notEqual(conflict.body.success, true, 'built-in slug cannot be shadowed');
  const removed = await call(env, 'DELETE', `/api/custom-oauth-provider/${created.id}`, { cookie: rootCookie });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.success, true);
});

await t('POST /api/custom-oauth-provider/discovery parses well-known metadata', async () => {
  const { env, users } = await fresh();
  const cookie = await session(env, users.root.id);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    issuer: 'https://idp.example.test', authorization_endpoint: 'https://idp.example.test/authorize',
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  try {
    const data = okBody(await call(env, 'POST', '/api/custom-oauth-provider/discovery', {
      cookie, body: { issuer_url: 'https://idp.example.test' },
    }));
    assert.equal(data.discovery.issuer, 'https://idp.example.test');
    assert.match(data.well_known_url, /openid-configuration$/);
  } finally { globalThis.fetch = originalFetch; }
});

await t('custom provider login and binding management (self + admin)', async () => {
  const { env, DB, users } = await fresh();
  const rootCookie = await session(env, users.root.id);
  const created = okBody(await call(env, 'POST', '/api/custom-oauth-provider', {
    cookie: rootCookie,
    body: {
      name: 'Dummy Corp', slug: 'dummy-corp', enabled: true, client_id: 'dummy-client-id',
      client_secret: DUMMY, authorization_endpoint: 'https://idp.example.test/authorize',
      token_endpoint: 'https://idp.example.test/token', user_info_endpoint: 'https://idp.example.test/userinfo',
    },
  }));
  // Bind the custom provider through the normal state -> callback flow.
  const aliceCookie = await session(env, users.alice.id);
  const state = okBody(await call(env, 'POST', '/api/oauth/state', {
    cookie: aliceCookie, body: { provider: 'dummy-corp', intent: 'bind' },
  })).flow_token;
  okBody(await call(env, 'GET', `/api/oauth/dummy-corp?code=${encodeURIComponent(mockCode('cp-1', 'cp-user'))}&state=${state}`, { cookie: aliceCookie }));
  const selfList = okBody(await call(env, 'GET', '/api/user/oauth/bindings', { cookie: aliceCookie }));
  assert.equal(selfList.length, 1);
  assert.equal(selfList[0].provider_user_id, 'cp-1');
  const adminList = okBody(await call(env, 'GET', `/api/user/${users.alice.id}/oauth/bindings`, { cookie: rootCookie }));
  assert.equal(adminList.length, 1);
  // GAP-033 slice1: self-unbind now requires a step-up proof bound to the
  // provider (upstream account.binding.unbind); GAP-033 slice2 extends the
  // same requirement to the admin surface (admin.user.binding.clear), so every
  // admin unbind/clear below carries a proof bound to the target and action.
  const unbindProof = okBody(await call(env, 'POST', '/api/verify', {
    cookie: aliceCookie,
    body: { scope: 'account.binding.unbind', method: 'password', password: PW, context: { provider_id: created.id } },
  })).proof_token;
  okBody(await call(env, 'DELETE', `/api/user/oauth/bindings/${created.id}`, { cookie: aliceCookie, proof: unbindProof }));
  assert.equal(okBody(await call(env, 'GET', '/api/user/oauth/bindings', { cookie: aliceCookie })).length, 0);
  // Admin unbind of a custom provider binding, with an audit row.
  const secondState = okBody(await call(env, 'POST', '/api/oauth/state', {
    cookie: aliceCookie, body: { provider: 'dummy-corp', intent: 'bind' },
  })).flow_token;
  okBody(await call(env, 'GET', `/api/oauth/dummy-corp?code=${encodeURIComponent(mockCode('cp-2', 'cp-user-2'))}&state=${secondState}`, { cookie: aliceCookie }));
  const adminUnbindProof = okBody(await call(env, 'POST', '/api/verify', {
    cookie: rootCookie,
    body: {
      scope: 'admin.user.binding.clear', method: 'password', password: PW,
      context: { user_id: users.alice.id, provider_id: created.id },
    },
  })).proof_token;
  const adminUnbind = okBody(await call(env, 'DELETE', `/api/user/${users.alice.id}/oauth/bindings/${created.id}`, { cookie: rootCookie, proof: adminUnbindProof }));
  assert.equal(adminUnbind.success, true);
  assert.equal(okBody(await call(env, 'GET', `/api/user/${users.alice.id}/oauth/bindings`, { cookie: rootCookie })).length, 0);
  const unbindAudits = await DB.prepare('SELECT * FROM admin_audit WHERE target_id = ? AND action = ?')
    .bind(users.alice.id, 'user.binding_clear').all();
  assert.ok(unbindAudits.results.some((a) => String(a.detail).includes('custom_oauth')), 'admin unbind is audited');
  assert.ok(unbindAudits.results.some((a) => String(a.detail).includes('"verification_method":"password"')), 'admin unbind audit records the proof method');
  // Built-in binding type cleared by admin, with an audit row.
  await DB.prepare('UPDATE users SET github_id = ? WHERE id = ?').bind('gh-1', users.bob.id).run();
  const clearProof = okBody(await call(env, 'POST', '/api/verify', {
    cookie: rootCookie,
    body: {
      scope: 'admin.user.binding.clear', method: 'password', password: PW,
      context: { user_id: users.bob.id, binding_type: 'github' },
    },
  })).proof_token;
  const cleared = okBody(await call(env, 'DELETE', `/api/user/${users.bob.id}/bindings/github`, { cookie: rootCookie, proof: clearProof }));
  assert.equal(cleared.success, true);
  assert.equal((await DB.prepare('SELECT github_id FROM users WHERE id = ?').bind(users.bob.id).first()).github_id, '');
  const audits = await DB.prepare('SELECT * FROM admin_audit WHERE target_id = ?').bind(users.bob.id).all();
  assert.ok(audits.results.some((a) => a.action === 'user.binding_clear'));
});

await t('login helper: encryption key is opt-in and encrypted passwords work', async () => {
  const { env, DB } = await fresh();
  const disabled = okBody(await call(env, 'GET', '/api/user/login/encryption-key'));
  assert.equal(disabled.enabled, false);
  const enabledEnv = { ...env, PASSWORD_LOGIN_ENCRYPTION: 'true' };
  const key = okBody(await call(enabledEnv, 'GET', '/api/user/login/encryption-key'));
  assert.equal(key.enabled, true);
  assert.match(key.public_key, /^-----BEGIN PUBLIC KEY-----/);
  const row = await DB.prepare('SELECT private_jwk FROM login_encryption_keys WHERE kid = ?').bind(key.kid).first();
  const jwk = JSON.parse(row.private_jwk);
  const pub = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e },
    { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
  const encrypted = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, pub, new TextEncoder().encode(PW));
  const login = await call(enabledEnv, 'POST', '/api/user/login', {
    body: {
      username: 'alice', encrypted_password: btoa(String.fromCharCode(...new Uint8Array(encrypted))),
      key_id: key.kid,
    },
  });
  okBody(login);
  assert.ok(login.headers.get('set-cookie'));
});

await t('POST /api/user/login/verify exchanges a one-time flow_token for a 2FA session', async () => {
  const { env, DB, users } = await fresh();
  await db.upsertTwoFA(DB, users.alice.id, TOTP_SECRET, []);
  await db.enableTwoFA(DB, users.alice.id);
  const login = okBody(await call(env, 'POST', '/api/user/login', { body: { username: 'alice', password: PW } }));
  assert.equal(login.twofa_required, true);
  assert.ok(login.flow_token);
  const code = await totpCode(TOTP_SECRET, Math.floor(Date.now() / 30000));
  const verified = await call(env, 'POST', '/api/user/login/verify', {
    body: { flow_token: login.flow_token, method: '2fa', code },
  });
  okBody(verified);
  assert.ok(verified.headers.get('set-cookie'));
  const replay = await call(env, 'POST', '/api/user/login/verify', {
    body: { flow_token: login.flow_token, method: '2fa', code },
  });
  assert.notEqual(replay.body.success, true, 'verification flow is one-time');
  const unsupported = await call(env, 'POST', '/api/user/login/verify', {
    body: { flow_token: login.flow_token, method: 'passkey', code },
  });
  assert.equal(unsupported.status, 400);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
