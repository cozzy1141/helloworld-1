// newapi · GAP-028 · Turnstile + user/email/search rate limits.
//   node tests/test_gap028_rate_limits.mjs
//
// Black-box tests against the real Worker router with an in-process D1 and KV.
// Six acceptance points: Turnstile unconfigured pass-through, configured
// invalid-token rejection, email-code window, critical-operation window,
// search window, and unaffected unrelated requests after a denial.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import worker from '../src/index.js';
import * as db from '../src/db.js';
import { hashPassword, SESSION_COOKIE } from '../src/lib.js';
import { applyAuthSchema } from '../src/auth/schema.js';
import { ensureAuthzSchema } from '../src/auth/authz.js';
import { ensureAuthzPolicySchema } from '../src/auth/authz_policy.js';
import { ensureStepUpSchema } from '../src/auth/step_up.js';
import { ensureAuthSchema as ensurePasskeyProofSchema } from '../src/auth/auth_database.js';
import { createSession } from '../src/auth/session.js';
import { ensureUserCriticalSchema } from '../src/user_critical_limit.js';
import {
  turnstileConfig, turnstileGate, verifyTurnstile, TURNSTILE_VERIFY_URL,
} from '../src/turnstile.js';
import {
  emailLimitConfig, searchLimitConfig, fixedWindowKey, evaluateWindow,
  EMAIL_RATE_PREFIX, SEARCH_RATE_PREFIX, EMAIL_UPSTREAM_MAX, EMAIL_UPSTREAM_WINDOW,
  SEARCH_RATE_MAX, SEARCH_RATE_WINDOW,
} from '../src/gap028_limits.js';

const here = dirname(fileURLToPath(import.meta.url));
const SCHEMA = readFileSync(join(here, '..', 'schema.sql'), 'utf8');
const SECRET = 'dev-only-insecure-secret-change-me';
const PW = 'Gap028Pass123!';
const PW_HASH = await hashPassword(PW);
const ctx = { waitUntil() {}, passThroughOnException() {} };

let passed = 0; let failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  PASS ${name}`); }
  catch (e) { failed++; console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); }
}

function fakeKV() {
  const store = new Map();
  return {
    async get(key, type) {
      if (!store.has(key)) return null;
      const raw = store.get(key);
      return type === 'json' ? JSON.parse(raw) : raw;
    },
    async put(key, value, options) {
      assert.equal(options?.expirationTtl >= 60, true, 'KV TTL must be >= 60s');
      store.set(key, value);
    },
    async delete(key) { store.delete(key); },
    _store: store,
  };
}

// The Worker lazily provisions several schemas with Promise.all(D1.batch).
// node:sqlite has a single connection, so - exactly like the GAP-029 suite -
// warm that once on a throwaway DB with a serialised batch wrapper.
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

async function fresh(overrides = {}) {
  const DB = createFakeD1();
  DB._exec(SCHEMA);
  const env = {
    DB, KV: fakeKV(), JWT_SECRET: SECRET, APP_NAME: 'NewAPI',
    EMAIL_VERIFY_ENABLED: 'true', EMAIL_MOCK: '1',
    ...overrides,
  };
  await applyAuthSchema(env);
  await ensureAuthzSchema(env);
  await ensureAuthzPolicySchema(env);
  await ensureStepUpSchema(env);
  await ensurePasskeyProofSchema(env);
  await ensureUserCriticalSchema(DB);
  const user = await db.createUser(DB, {
    username: 'gap028', password_hash: PW_HASH, email: 'gap028@example.com',
    role: 1, aff_code: 'GAP028', quota: 1000000,
  });
  await DB.prepare('UPDATE users SET aff_quota = 500 WHERE id = ?').bind(user.id).run();
  return { env, DB, user };
}

async function cookieFor(env, userId) {
  const session = await createSession(env, userId, new Request('http://gw.test/'));
  assert.ok(session.cookie.startsWith(`${SESSION_COOKIE}=`));
  return session.cookie.split(';')[0];
}

async function call(env, method, path, { body, cookie, ip = '203.0.113.10', headers = {} } = {}) {
  const h = { 'cf-connecting-ip': ip, ...headers };
  if (cookie) h.cookie = cookie;
  if (body !== undefined) h['content-type'] = 'application/json';
  const req = new Request(`http://gw.test${path}`, {
    method, headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await worker.fetch(req, env, ctx);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
  return { status: res.status, data, headers: res.headers };
}

const verificationPath = (email, token) => `/api/verification?email=${encodeURIComponent(email)}`
  + (token === undefined ? '' : `&turnstile=${encodeURIComponent(token)}`);

// ---------------------------------------------------------------------------
await t('pure config: upstream values and bounded fixed windows', async () => {
  assert.equal(EMAIL_UPSTREAM_MAX, 2);
  assert.equal(EMAIL_UPSTREAM_WINDOW, 30);
  assert.equal(SEARCH_RATE_MAX, 10);
  assert.equal(SEARCH_RATE_WINDOW, 60);
  assert.deepEqual(emailLimitConfig({ EMAIL_RATE_LIMIT_MAX: '2', EMAIL_RATE_LIMIT_WINDOW: '30' }),
    { enabled: true, max: 2, duration: 30 });
  assert.equal(searchLimitConfig({}).enabled, false, 'search limiter must be opt-in for legacy suites');
  assert.deepEqual(searchLimitConfig({ SEARCH_RATE_LIMIT_ENABLED: 'true' }),
    { enabled: true, max: 10, duration: 60 });
  assert.equal(fixedWindowKey(EMAIL_RATE_PREFIX, ['IP', 'Mail@Example.com']),
    'EV|ip|mail@example.com');
  assert.equal(fixedWindowKey(SEARCH_RATE_PREFIX, ['user:7']), 'SR|user:7');
  assert.equal(evaluateWindow(null, 100, 2, 30).allowed, true);
  assert.equal(evaluateWindow({ window_start: 100, count: 2 }, 110, 2, 30).allowed, false);
  assert.equal(evaluateWindow({ window_start: 100, count: 2 }, 110, 2, 30).retry_after, 20);
  assert.equal(evaluateWindow({ window_start: 100, count: 2 }, 131, 2, 30).allowed, true);
});

await t('Turnstile unconfigured: explicit pass-through, no network call', async () => {
  let fetched = 0;
  const env = {
    ...(await fresh({ TURNSTILE_CHECK_ENABLED: 'true' })).env,
    TURNSTILE_FETCH: async () => { fetched++; throw new Error('must not fetch when unconfigured'); },
  };
  const cfg = await turnstileConfig(env);
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.mode, 'mock');
  const r = await call(env, 'GET', verificationPath('turnstile-off@example.com'));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.success, true, JSON.stringify(r.data));
  assert.equal(typeof r.data.data.code, 'string');
  assert.equal(fetched, 0);
  const login = await call(env, 'POST', '/api/user/login', {
    body: { username: 'gap028', password: PW },
  });
  assert.equal(login.data.success, true, JSON.stringify(login.data));
  assert.equal(fetched, 0);
});

await t('Turnstile configured: invalid token rejected, valid token verified via siteverify', async () => {
  const calls = [];
  const base = (await fresh({
    TURNSTILE_CHECK_ENABLED: 'true',
    TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
    TURNSTILE_SECRET_KEY: 'unit-test-secret',
  })).env;
  const env = {
    ...base,
    TURNSTILE_FETCH: async (url, init) => {
      const body = new URLSearchParams(init.body);
      calls.push({ url, body });
      const success = body.get('response') === 'good-token';
      return { status: 200, json: async () => ({ success, ...(success ? {} : { 'error-codes': ['invalid-input-response'] }) }) };
    },
  };
  const cfg = await turnstileConfig(env);
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.mode, 'enforce');
  assert.equal(cfg.endpoint, TURNSTILE_VERIFY_URL);
  assert.equal(cfg.siteKey, '1x00000000000000000000AA');
  assert.equal(String(cfg.secret).length > 0, true);

  const missing = await call(env, 'GET', verificationPath('turnstile-missing@example.com'));
  assert.equal(missing.data.success, false);
  assert.match(String(missing.data.message), /Turnstile/);
  assert.equal(calls.length, 0, 'empty token must be rejected before siteverify');

  const bad = await call(env, 'GET', verificationPath('turnstile-bad@example.com', 'bad-token'));
  assert.equal(bad.data.success, false, JSON.stringify(bad.data));
  assert.match(String(bad.data.message), /Turnstile/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, TURNSTILE_VERIFY_URL);
  assert.equal(calls[0].body.get('response'), 'bad-token');
  assert.equal(calls[0].body.get('secret'), 'unit-test-secret');
  assert.equal(calls[0].body.get('remoteip'), '203.0.113.10');

  const login = await call(env, 'POST', '/api/user/login', {
    body: { username: 'gap028', password: PW, turnstile: 'bad-token' },
  });
  assert.equal(login.data.success, false, JSON.stringify(login.data));
  assert.equal(calls.length, 2, 'login body token must reach siteverify');

  const good = await call(env, 'GET', verificationPath('turnstile-good@example.com', 'good-token'));
  assert.equal(good.data.success, true, JSON.stringify(good.data));
  const direct = await verifyTurnstile(cfg, 'good-token', '', env.TURNSTILE_FETCH);
  assert.equal(direct.ok, true);
});

await t('email verification: 3rd request in a 30s/2 window is throttled, other mailboxes pass', async () => {
  const { env } = await fresh({ EMAIL_RATE_LIMIT_MAX: '2', EMAIL_RATE_LIMIT_WINDOW: '30' });
  const email = 'flood@example.com';
  for (let i = 0; i < 2; i++) {
    const r = await call(env, 'GET', verificationPath(email), { ip: '198.51.100.7' });
    assert.equal(r.data.success, true, `attempt ${i + 1}: ${JSON.stringify(r.data)}`);
  }
  const limited = await call(env, 'GET', verificationPath(email), { ip: '198.51.100.7' });
  assert.equal(limited.status, 429, JSON.stringify(limited.data));
  assert.equal(limited.data.success, false);
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  assert.ok([...env.KV._store.keys()].some((k) => k.includes('g050:ratelimit:EV|')));
  const other = await call(env, 'GET', verificationPath('another@example.com'), { ip: '198.51.100.7' });
  assert.equal(other.data.success, true, JSON.stringify(other.data));
  const otherIp = await call(env, 'GET', verificationPath(email), { ip: '198.51.100.8' });
  assert.equal(otherIp.data.success, true, JSON.stringify(otherIp.data));
});

await t('critical operations: aff-transfer and security-verification share scope budgets', async () => {
  const { env, DB, user } = await fresh({
    USER_CRITICAL_RATE_LIMIT_MAX: '1', USER_CRITICAL_RATE_LIMIT_WINDOW: '60',
  });
  const cookie = await cookieFor(env, user.id);
  const first = await call(env, 'POST', '/api/user/aff_transfer', { cookie });
  assert.equal(first.data.success, true, JSON.stringify(first.data));
  const second = await call(env, 'POST', '/api/user/aff_transfer', { cookie });
  assert.equal(second.status, 429, JSON.stringify(second.data));
  assert.ok(Number(second.headers.get('retry-after')) >= 1);
  assert.match(String(second.data.message), /频繁/);
  const audit = await DB.prepare(
    "SELECT scope FROM user_critical_audit WHERE scope = 'aff-transfer'"
  ).all();
  assert.ok(audit.results.length >= 1, 'critical denial must be auditable');

  // A different scope has its own budget: the first /api/verify still passes.
  const proof = await call(env, 'POST', '/api/verify', {
    cookie, body: { scope: '2fa.setup', method: 'password', password: PW },
  });
  assert.equal(proof.data.success, true, JSON.stringify(proof.data));
  const proof2 = await call(env, 'POST', '/api/verify', {
    cookie, body: { scope: '2fa.setup', method: 'password', password: PW },
  });
  assert.equal(proof2.status, 429, JSON.stringify(proof2.data));
});

await t('search: 3rd token/log search denied; unrelated endpoints unaffected', async () => {
  const { env, user } = await fresh({
    SEARCH_RATE_LIMIT_ENABLED: 'true', SEARCH_RATE_LIMIT_MAX: '2', SEARCH_RATE_LIMIT_DURATION: '60',
  });
  const cookie = await cookieFor(env, user.id);
  for (let i = 0; i < 2; i++) {
    const r = await call(env, 'GET', '/api/token/search?page=1&page_size=10', { cookie });
    assert.equal(r.data.success, true, `search ${i + 1}: ${JSON.stringify(r.data)}`);
  }
  const limited = await call(env, 'GET', '/api/token/search?page=1&page_size=10', { cookie });
  assert.equal(limited.status, 429, JSON.stringify(limited.data));
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  assert.match(String(limited.data.message), /搜索/);
  assert.ok([...env.KV._store.keys()].some((k) => k.includes('g050:ratelimit:SR|user:')));

  // Same per-user SR budget covers log search.
  const logSearch = await call(env, 'GET', '/api/log/self/search?keyword=x', { cookie });
  assert.equal(logSearch.status, 429, JSON.stringify(logSearch.data));
  // A request to a non-search route is untouched by the limiter.
  const self = await call(env, 'GET', '/api/user/self', { cookie });
  assert.equal(self.data.success, true, JSON.stringify(self.data));
  const status = await call(env, 'GET', '/api/status');
  assert.equal(status.data.success, true, JSON.stringify(status.data));
  // A different user has an independent SR bucket.
  const other = await db.createUser(env.DB, {
    username: 'other', password_hash: PW_HASH, email: 'other@example.com', quota: 1000,
  });
  const otherCookie = await cookieFor(env, other.id);
  const otherSearch = await call(env, 'GET', '/api/token/search?page=1&page_size=10', { cookie: otherCookie });
  assert.equal(otherSearch.data.success, true, JSON.stringify(otherSearch.data));
});

await t('fail-open: absent KV never blocks Turnstile-disabled requests', async () => {
  const base = await fresh();
  const env = { ...base.env, KV: undefined, SEARCH_RATE_LIMIT_ENABLED: 'true' };
  const r = await call(env, 'GET', verificationPath('no-kv@example.com'));
  assert.equal(r.data.success, true, JSON.stringify(r.data));
  const gate = await turnstileGate(new Request('http://gw.test/api/verification'), env, new URL('http://gw.test/api/verification'));
  assert.equal(gate.allowed, true);
});

console.log(`\nGAP-028 rate limits: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
