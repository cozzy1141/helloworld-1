// GAP-028a · UserCriticalRateLimit — black-box HTTP acceptance.
//
//   BASE_URL=http://127.0.0.1:8793 node tests/test_gap028a_critical_ratelimit.mjs
//
// Upstream (middleware/rate-limit.go @185e1e5) protects critical routes with
// fixed windows. The CF edition keys on BOTH client IP and account identity,
// defaults to 30 attempts / 20 minutes (a wider budget than the legacy
// 20-failure login gate so existing acceptance tests keep their exact counts),
// and records every rejection in an admin-readable audit table.
import assert from 'node:assert/strict';
import {
  USER_CRITICAL_LIMIT, USER_CRITICAL_WINDOW, userCriticalConfig,
  evaluateUserCritical, userCriticalKey, normalizeCriticalAccount,
} from '../src/rate_limit.js';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8787';
const STAMP = Math.random().toString(36).slice(2, 8);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'AdminPass123!';
let pass = 0; let fail = 0;

async function t(name, fn) {
  try { await fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + (e && e.message)); }
}

async function api(method, path, { body, cookie, ip = '203.0.113.1' } = {}) {
  const headers = { 'cf-connecting-ip': ip };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(BASE + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }
  return { status: res.status, data, headers: res.headers };
}
const cookieOf = (res) => String(res.headers.get('set-cookie') || '').split(';')[0];
const retryAfter = (res) => Number(res.headers.get('retry-after') || 0);

await t('pure limiter defaults mirror a fixed 30/1200 window', async () => {
  assert.equal(USER_CRITICAL_LIMIT, 30);
  assert.equal(USER_CRITICAL_WINDOW, 1200);
  const cfg = userCriticalConfig({});
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.max, 30);
  assert.equal(cfg.duration, 1200);
  assert.equal(evaluateUserCritical(null, 100, 30, 1200).allowed, true);
  assert.equal(evaluateUserCritical({ window_start: 100, count: 29 }, 130, 30, 1200).allowed, true);
  const denied = evaluateUserCritical({ window_start: 100, count: 30 }, 130, 30, 1200);
  assert.equal(denied.allowed, false);
  assert.equal(denied.retry_after, 1170);
  // window rollover resets the budget.
  assert.equal(evaluateUserCritical({ window_start: 100, count: 30 }, 1301, 30, 1200).allowed, true);
});

await t('env overrides and key normalisation', async () => {
  const cfg = userCriticalConfig({ USER_CRITICAL_RATE_LIMIT_ENABLED: 'false', USER_CRITICAL_RATE_LIMIT_MAX: '7', USER_CRITICAL_RATE_LIMIT_WINDOW: '45' });
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.max, 7);
  assert.equal(cfg.duration, 45);
  assert.equal(evaluateUserCritical({ window_start: 100, count: 7 }, 101, 7, 45).allowed, false);
  const key = userCriticalKey('login', '203.0.113.7', 'Some.User');
  assert.ok(key.includes('203.0.113.7'));
  assert.ok(key.includes('some.user'));
  assert.equal(normalizeCriticalAccount(''), 'unknown');
});

const adminLogin = await api('POST', '/api/user/login', {
  body: { username: 'admin', password: ADMIN_PASSWORD }, ip: '203.0.113.2',
});
const adminCookie = cookieOf(adminLogin);
assert.equal(adminLogin.status, 200, 'admin login must succeed for audit checks');

await t('register: 31st attempt from one IP+username is rejected', async () => {
  const ip = '203.0.113.11';
  const name = 'c028r' + STAMP;
  const statuses = [];
  for (let i = 0; i < USER_CRITICAL_LIMIT + 1; i++) {
    const r = await api('POST', '/api/user/register', {
      body: { username: name, password: 'CritPass123!' }, ip,
    });
    statuses.push(r.status);
    if (i === USER_CRITICAL_LIMIT - 1) assert.notEqual(r.status, 429, 'attempt 30 must still pass');
    if (i === USER_CRITICAL_LIMIT) {
      assert.equal(r.status, 429, JSON.stringify(r.data));
      assert.ok(retryAfter(r) > 0);
      assert.ok(String(r.data?.message || '').includes('频繁'));
    }
  }
  assert.equal(statuses.filter((s) => s === 429).length, 1);
});

await t('login: strict budget is independent of the 20-failure gate', async () => {
  const ip = '203.0.113.12';
  const name = 'c028l' + STAMP;
  const reg = await api('POST', '/api/user/register', {
    body: { username: name, password: 'CritPass123!' }, ip: '203.0.113.13',
  });
  assert.equal(reg.data.success, true);
  const wrong = () => api('POST', '/api/user/login', {
    body: { username: name, password: 'definitely-wrong' }, ip,
  });
  // 19 wrong + 1 correct keeps the legacy failure counter below 20 while the
  // strict limiter accumulates 20 slots. Nine more wrong attempts bring the
  // strict counter to 29; two more must be stopped by the strict gate only.
  for (let i = 0; i < 19; i++) assert.notEqual((await wrong()).status, 429);
  const good = await api('POST', '/api/user/login', {
    body: { username: name, password: 'CritPass123!' }, ip,
  });
  assert.equal(good.data.success, true, 'legacy failure gate should be cleared by success');
  for (let i = 0; i < 9; i++) assert.notEqual((await wrong()).status, 429);
  assert.notEqual((await wrong()).status, 429, 'attempt 30 must still pass');
  const denied = await wrong();
  assert.equal(denied.status, 429, JSON.stringify(denied.data));
  assert.ok(retryAfter(denied) > 0);
});

await t('reset: strict budget and audit scope', async () => {
  const ip = '203.0.113.14';
  const email = 'c028-' + STAMP + '@example.com';
  let denied = null;
  for (let i = 0; i < USER_CRITICAL_LIMIT + 1; i++) {
    const r = await api('POST', '/api/user/reset', {
      body: { email, token: '0'.repeat(32) }, ip,
    });
    if (i === USER_CRITICAL_LIMIT) denied = r;
  }
  assert.ok(denied);
  assert.equal(denied.status, 429, JSON.stringify(denied.data));
  const audit = await api('GET', '/api/user/critical-audit?scope=reset&limit=200', { cookie: adminCookie });
  assert.equal(audit.status, 200);
  assert.ok(audit.data.data.items.some((row) => row.scope === 'reset' && row.outcome === 'denied'));
});

await t('email verification + reset request are critical routes', async () => {
  for (const [scope, path] of [
    ['email-verification', '/api/verification?email='],
    ['password-reset-request', '/api/reset_password?email='],
  ]) {
    const ip = '203.0.113.' + (20 + scope.length);
    const email = 'c028' + scope.length + '-' + STAMP + '@example.com';
    let denied = null;
    for (let i = 0; i < USER_CRITICAL_LIMIT + 1; i++) {
      const r = await api('GET', path + email, { ip });
      if (i === USER_CRITICAL_LIMIT) denied = r;
    }
    assert.ok(denied);
    assert.equal(denied.status, 429, scope + ' ' + JSON.stringify(denied.data));
    const audit = await api('GET', '/api/user/critical-audit?scope=' + scope + '&limit=200', { cookie: adminCookie });
    assert.ok(audit.data.data.items.some((row) => row.scope === scope && row.outcome === 'denied'), scope);
  }
});

await t('access-token mutation: 31st write is rejected, reads stay open', async () => {
  const name = 'c028t' + STAMP;
  const reg = await api('POST', '/api/user/register', {
    body: { username: name, password: 'CritPass123!' }, ip: '203.0.113.30',
  });
  assert.equal(reg.data.success, true);
  const login = await api('POST', '/api/user/login', {
    body: { username: name, password: 'CritPass123!' }, ip: '203.0.113.31',
  });
  const cookie = cookieOf(login);
  const ip = '203.0.113.32';
  let denied = null;
  for (let i = 0; i < USER_CRITICAL_LIMIT + 1; i++) {
    const r = await api('POST', '/api/user/access_tokens', { body: { name: 't' + i }, cookie, ip });
    if (i === USER_CRITICAL_LIMIT) denied = r;
  }
  assert.ok(denied);
  assert.equal(denied.status, 429, JSON.stringify(denied.data));
  // GET is deliberately outside the strict budget.
  const read = await api('GET', '/api/user/access_tokens', { cookie, ip });
  assert.notEqual(read.status, 429);
  const audit = await api('GET', '/api/user/critical-audit?scope=access-token&limit=200', { cookie: adminCookie });
  assert.ok(audit.data.data.items.some((row) => row.scope === 'access-token' && row.outcome === 'denied'));
});

await t('critical audit is admin-only and records request metadata', async () => {
  const normal = await api('GET', '/api/user/critical-audit', { ip: '203.0.113.40' });
  assert.equal(normal.status, 401);
  const reg = await api('POST', '/api/user/register', {
    body: { username: 'c028a' + STAMP, password: 'CritPass123!' }, ip: '203.0.113.41',
  });
  const login = await api('POST', '/api/user/login', {
    body: { username: 'c028a' + STAMP, password: 'CritPass123!' }, ip: '203.0.113.42',
  });
  const userAudit = await api('GET', '/api/user/critical-audit', { cookie: cookieOf(login), ip: '203.0.113.43' });
  assert.equal(userAudit.status, 403);
  assert.equal(reg.data.success, true);
  const all = await api('GET', '/api/user/critical-audit?limit=200', { cookie: adminCookie });
  assert.equal(all.status, 200);
  const row = all.data.data.items.find((x) => x.scope === 'register' && x.outcome === 'denied');
  assert.ok(row, JSON.stringify(all.data).slice(0, 300));
  assert.ok(row.ip.startsWith('203.0.113.'));
  assert.ok(row.account.startsWith('c028r'));
  assert.ok(row.retry_after > 0);
});

console.log(`\nGAP-028a: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
