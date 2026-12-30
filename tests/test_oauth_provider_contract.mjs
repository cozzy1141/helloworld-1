// newapi · D1 realtime prep · OAuth provider wire contract (offline).
//   node tests/test_oauth_provider_contract.mjs
//
// Drives the real Worker OAuth client (`src/auth/oauth_supplement.js`) against
// a loopback mock provider. This proves OUR side of the contract:
//
//   * POST /api/oauth/state builds the authorization URL and stores a one-time
//     auth_flow row;
//   * GET /api/oauth/:provider exchanges the code at the token endpoint,
//     fetches the identity, finds-or-creates/binds the user and consumes state;
//   * client credentials travel in the form body (auth_style 0) or Basic auth
//     (auth_style 2);
//   * a disabled provider is rejected before any token exchange.
//
// It cannot prove a real provider's consent screen, token rotation, rate
// limits or email deliverability. Those remain on the live checklist and are
// recorded separately. Every credential below is a dummy literal.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import { startMockOAuthProvider, mockProviderRow } from './mocks/oauth_provider.mjs';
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
  await worker.fetch(new Request('http://gw.test/api/user/2fa/stats'), {
    DB: warm, JWT_SECRET: SECRET,
  }, ctx);
}

async function fresh() {
  const DB = createFakeD1();
  DB._exec(SCHEMA);
  const env = {
    DB, JWT_SECRET: SECRET, APP_NAME: 'NewAPI',
    OAUTH_MOCK: '0', EMAIL_MOCK: '1', EMAIL_VERIFY_ENABLED: 'true',
  };
  await applyAuthSchema(env);
  await ensureAuthzSchema(env);
  await ensureAuthzPolicySchema(env);
  await ensureStepUpSchema(env);
  await ensureOAuthSupplementSchema(env);
  const users = {};
  for (const [name, role] of [['root', 100], ['admin', 10], ['alice', 1]]) {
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

async function call(env, method, path, { body, cookie } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = cookie;
  const req = new Request(`http://gw.test${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await worker.fetch(req, env, ctx);
  let out = null;
  try { out = await res.json(); } catch { /* non-json */ }
  return { status: res.status, body: out, headers: res.headers };
}

const PROVIDER_COLUMNS = [
  'id', 'name', 'slug', 'icon', 'enabled', 'client_id', 'client_secret',
  'authorization_endpoint', 'token_endpoint', 'user_info_endpoint', 'scopes',
  'user_id_field', 'username_field', 'display_name_field', 'email_field',
  'well_known', 'auth_style', 'access_policy', 'access_denied_message', 'created_at', 'updated_at',
];

async function insertProvider(DB, row) {
  const cols = PROVIDER_COLUMNS.join(', ');
  const marks = PROVIDER_COLUMNS.map(() => '?').join(', ');
  await DB.prepare(`INSERT INTO custom_oauth_providers (${cols}) VALUES (${marks})`)
    .bind(...PROVIDER_COLUMNS.map((c) => row[c])).run();
}

async function providerRow(base, overrides = {}) {
  return mockProviderRow(base, {
    id: 3001, slug: 'mock-oidc', name: 'Mock OIDC', enabled: 1, ...overrides,
  });
}

const userByUsername = (DB, name) => DB.prepare('SELECT * FROM users WHERE username = ?').bind(name).first();
const bindingOf = (DB, userId, providerId) => DB.prepare(
  'SELECT * FROM user_oauth_bindings WHERE user_id = ? AND provider_id = ?',
).bind(userId, providerId).first();
const flowCount = async (DB) => Number((await DB.prepare('SELECT COUNT(*) AS n FROM auth_flows').first())?.n || 0);

console.log('OAuth provider wire contract (offline mock)');

await t('login: state URL, code exchange, identity fetch and account creation follow the contract', async () => {
  const mock = await startMockOAuthProvider();
  try {
    const { env, DB } = await fresh();
    await insertProvider(DB, await providerRow(mock.base));

    const state = await call(env, 'POST', '/api/oauth/state', {
      body: { provider: 'mock-oidc', intent: 'login' },
    });
    assert.equal(state.body.success, true, JSON.stringify(state.body));
    const { flow_token: flowToken, authorization_url: authUrl } = state.body.data;
    assert.ok(flowToken);
    const u = new URL(authUrl);
    assert.equal(`${u.origin}${u.pathname}`, `${mock.base}/authorize`);
    assert.equal(u.searchParams.get('client_id'), 'mock-client-id');
    assert.equal(u.searchParams.get('response_type'), 'code');
    assert.equal(u.searchParams.get('scope'), 'openid profile email');
    assert.equal(u.searchParams.get('state'), flowToken);
    assert.equal(u.searchParams.get('redirect_uri'), 'http://gw.test/oauth/mock-oidc');

    const cb = await call(env, 'GET', `/api/oauth/mock-oidc?code=mock-code-1&state=${encodeURIComponent(flowToken)}`);
    assert.equal(cb.status, 200, JSON.stringify(cb.body));
    assert.equal(cb.body.success, true, JSON.stringify(cb.body));
    assert.equal(cb.body.data.username, 'mock-user');
    assert.equal(Number(cb.body.data.created), 1);
    assert.match(String(cb.headers.get('set-cookie') || ''), /newapi_session=/);

    const token = mock.last('/token');
    assert.equal(token.method, 'POST');
    assert.equal(token.form.grant_type, 'authorization_code');
    assert.equal(token.form.code, 'mock-code-1');
    assert.equal(token.form.client_id, 'mock-client-id');
    assert.equal(token.form.client_secret, 'mock-client-secret-for-tests-only');
    assert.equal(token.form.redirect_uri, 'http://gw.test/oauth/mock-oidc');

    const userinfo = mock.last('/userinfo');
    assert.equal(userinfo.method, 'GET');
    assert.equal(userinfo.headers.authorization, 'Bearer mock-access-token');

    const user = await userByUsername(DB, 'mock-user');
    assert.ok(user, 'user was created');
    assert.equal(user.email, 'mock-user@example.test');
    const binding = await bindingOf(DB, user.id, 3001);
    assert.ok(binding, 'binding row was written');
    assert.equal(binding.provider_user_id, 'mock-subject-1');
    assert.equal(await flowCount(DB), 0, 'the oauth-state flow was consumed');
  } finally {
    await mock.close();
  }
});

await t('login is idempotent for the same provider subject', async () => {
  const mock = await startMockOAuthProvider();
  try {
    const { env, DB } = await fresh();
    await insertProvider(DB, await providerRow(mock.base));

    const firstState = await call(env, 'POST', '/api/oauth/state', {
      body: { provider: 'mock-oidc', intent: 'login' },
    });
    const first = await call(env, 'GET',
      `/api/oauth/mock-oidc?code=one&state=${encodeURIComponent(firstState.body.data.flow_token)}`);
    assert.equal(Number(first.body.data.created), 1);

    const secondState = await call(env, 'POST', '/api/oauth/state', {
      body: { provider: 'mock-oidc', intent: 'login' },
    });
    const second = await call(env, 'GET',
      `/api/oauth/mock-oidc?code=two&state=${encodeURIComponent(secondState.body.data.flow_token)}`);
    assert.equal(second.body.success, true, JSON.stringify(second.body));
    assert.equal(Number(second.body.data.created), 0);
    assert.equal(Number(second.body.data.id), Number(first.body.data.id));
    const users = await DB.prepare('SELECT COUNT(*) AS n FROM users WHERE username = ?').bind('mock-user').first();
    assert.equal(Number(users.n), 1);
  } finally {
    await mock.close();
  }
});

await t('bind: an authenticated user gets a provider binding, not a second account', async () => {
  const mock = await startMockOAuthProvider();
  try {
    const { env, DB, users } = await fresh();
    await insertProvider(DB, await providerRow(mock.base, { id: 3002, slug: 'mock-bind', name: 'Mock Bind' }));
    const cookie = await cookieFor(env, users.alice.id);
    const before = Number((await DB.prepare('SELECT COUNT(*) AS n FROM users').first())?.n || 0);

    const state = await call(env, 'POST', '/api/oauth/state', {
      cookie, body: { provider: 'mock-bind', intent: 'bind' },
    });
    assert.equal(state.body.success, true, JSON.stringify(state.body));
    const cb = await call(env, 'GET',
      `/api/oauth/mock-bind?code=bind-code&state=${encodeURIComponent(state.body.data.flow_token)}`, { cookie });
    assert.equal(cb.body.success, true, JSON.stringify(cb.body));
    assert.equal(cb.body.data.action, 'bind');
    assert.equal(cb.body.data.provider, 'mock-bind');
    assert.equal(cb.body.data.provider_user_id, 'mock-subject-1');

    const after = Number((await DB.prepare('SELECT COUNT(*) AS n FROM users').first())?.n || 0);
    assert.equal(after, before, 'binding did not create a user');
    const binding = await bindingOf(DB, users.alice.id, 3002);
    assert.ok(binding);
    assert.equal(binding.provider_user_id, 'mock-subject-1');
  } finally {
    await mock.close();
  }
});

await t('auth_style=2 sends client credentials with HTTP Basic, not in the form body', async () => {
  const mock = await startMockOAuthProvider({ authStyle: 'basic' });
  try {
    const { env, DB } = await fresh();
    await insertProvider(DB, await providerRow(mock.base, {
      id: 3003, slug: 'mock-basic', name: 'Mock Basic', auth_style: 2,
    }));
    const state = await call(env, 'POST', '/api/oauth/state', {
      body: { provider: 'mock-basic', intent: 'login' },
    });
    const cb = await call(env, 'GET',
      `/api/oauth/mock-basic?code=basic-code&state=${encodeURIComponent(state.body.data.flow_token)}`);
    assert.equal(cb.body.success, true, JSON.stringify(cb.body));
    const token = mock.last('/token');
    const expected = `Basic ${Buffer.from('mock-client-id:mock-client-secret-for-tests-only').toString('base64')}`;
    assert.equal(token.headers.authorization, expected);
    assert.equal(token.form.client_secret, undefined);
    assert.equal(token.form.client_id, undefined);
  } finally {
    await mock.close();
  }
});

await t('a disabled provider is refused before the token endpoint is called', async () => {
  const mock = await startMockOAuthProvider();
  try {
    const { env, DB } = await fresh();
    await insertProvider(DB, await providerRow(mock.base, {
      id: 3004, slug: 'mock-disabled', name: 'Mock Disabled', enabled: 0,
    }));
    const state = await call(env, 'POST', '/api/oauth/state', {
      body: { provider: 'mock-disabled', intent: 'login' },
    });
    const cb = await call(env, 'GET',
      `/api/oauth/mock-disabled?code=any&state=${encodeURIComponent(state.body.data.flow_token)}`);
    assert.equal(cb.body.success, false, JSON.stringify(cb.body));
    assert.match(cb.body.message, /not been enabled|未启用/);
    assert.equal(mock.last('/token'), null, 'no code exchange happened');
  } finally {
    await mock.close();
  }
});

await t('a token endpoint failure surfaces a provider error without creating a user', async () => {
  const mock = await startMockOAuthProvider({ tokenStatus: 400 });
  try {
    const { env, DB } = await fresh();
    await insertProvider(DB, await providerRow(mock.base, {
      id: 3005, slug: 'mock-badtoken', name: 'Mock Bad Token', token_endpoint: `${mock.base}/token`,
    }));
    const state = await call(env, 'POST', '/api/oauth/state', {
      body: { provider: 'mock-badtoken', intent: 'login' },
    });
    const cb = await call(env, 'GET',
      `/api/oauth/mock-badtoken?code=bad&state=${encodeURIComponent(state.body.data.flow_token)}`);
    assert.equal(cb.body.success, false, JSON.stringify(cb.body));
    assert.match(cb.body.message, /授权失败|mock token endpoint/);
    const user = await userByUsername(DB, 'mock-user');
    assert.equal(user, null);
    assert.equal(mock.last('/userinfo'), null);
  } finally {
    await mock.close();
  }
});

await t('a mismatched state is rejected before any provider call', async () => {
  const mock = await startMockOAuthProvider();
  try {
    const { env, DB } = await fresh();
    await insertProvider(DB, await providerRow(mock.base, {
      id: 3006, slug: 'mock-state', name: 'Mock State',
    }));
    const cb = await call(env, 'GET', '/api/oauth/mock-state?code=x&state=not-a-flow');
    assert.equal(cb.body.success, false, JSON.stringify(cb.body));
    assert.match(cb.body.message, /State parameter/);
    assert.equal(mock.requests.length, 0, 'no provider endpoint was dialled');
  } finally {
    await mock.close();
  }
});

console.log(`\nOAuth provider wire contract: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
