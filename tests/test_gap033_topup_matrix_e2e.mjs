// GAP-033 end-to-end route matrix for admin top-up order management.
// Usage: node tests/test_gap033_topup_matrix_e2e.mjs [base]
// Default base: http://127.0.0.1:8971 (a private port, never 8787).
import assert from 'node:assert/strict';
import { gateOrExit } from './live_gate.mjs';

const base = (process.argv[2] || 'http://127.0.0.1:8971').replace(/\/+$/, '');
// Self-gate: skip (exit 0) only when the target Worker is unreachable.
await gateOrExit(base, 'test_gap033_topup_matrix_e2e');
let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

async function call(method, path, { body, cookie } = {}) {
  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  const r = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: r.status, json, text, headers: r.headers };
}

async function login(username, password) {
  const r = await call('POST', '/api/user/login', { body: { username, password } });
  assert.equal(r.status, 200, `login ${username}: ${r.status} ${r.text.slice(0, 160)}`);
  const raw = r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie')];
  const cookie = (raw || []).filter(Boolean).map((c) => String(c).split(';')[0]).join('; ');
  assert.ok(cookie, 'session cookie missing');
  return cookie;
}

const adminCookie = await login('admin', process.env.ADMIN_PASSWORD || 'AdminPass123!');
const demoCookie = await login('demo', 'DemoPass123');

console.log('== admin top-up list ==');
await t('GET /api/user/topup requires auth', async () => {
  const r = await call('GET', '/api/user/topup');
  assert.equal(r.status, 401);
});
await t('GET /api/user/topup rejects plain users', async () => {
  const r = await call('GET', '/api/user/topup', { cookie: demoCookie });
  assert.equal(r.json?.success, false, r.text.slice(0, 160));
});
await t('GET /api/user/topup returns an upstream-shaped admin page', async () => {
  const r = await call('GET', '/api/user/topup?p=1&page_size=5', { cookie: adminCookie });
  assert.equal(r.json?.success, true, r.text.slice(0, 160));
  assert.deepEqual([r.json.data.page, r.json.data.page_size], [1, 5]);
  assert.equal(typeof r.json.data.total, 'number');
  assert.ok(Array.isArray(r.json.data.items));
  assert.ok(Array.isArray(r.json.data.stats));
});
await t('GET /api/user/topup defaults to 10 rows like upstream', async () => {
  const r = await call('GET', '/api/user/topup', { cookie: adminCookie });
  assert.equal(r.json?.success, true, r.text.slice(0, 160));
  assert.equal(r.json.data.page_size, 10);
});
await t('user self history stays on the user path', async () => {
  const admin = await call('GET', '/api/user/topup/self', { cookie: adminCookie });
  const demo = await call('GET', '/api/user/topup/self', { cookie: demoCookie });
  assert.equal(admin.json?.success, true, admin.text.slice(0, 160));
  assert.equal(demo.json?.success, true, demo.text.slice(0, 160));
  assert.ok(Array.isArray(demo.json.data.items));
});

console.log('== manual completion ==');
await t('POST /api/user/topup/complete requires auth and admin role', async () => {
  const anon = await call('POST', '/api/user/topup/complete', { body: { trade_no: 'missing-e2e' } });
  assert.equal(anon.status, 401);
  const demo = await call('POST', '/api/user/topup/complete', { body: { trade_no: 'missing-e2e' }, cookie: demoCookie });
  assert.equal(demo.json?.success, false, demo.text.slice(0, 160));
});
await t('unknown trade_no returns a normal failure envelope, never a 500', async () => {
  const r = await call('POST', '/api/user/topup/complete', { body: { trade_no: 'missing-e2e' }, cookie: adminCookie });
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.equal(r.json?.success, false);
  assert.match(String(r.json?.message || ''), /订单/);
});
await t('missing trade_no is rejected without a server error', async () => {
  const r = await call('POST', '/api/user/topup/complete', { body: {}, cookie: adminCookie });
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.equal(r.json?.success, false);
});

console.log('== credential hygiene ==');
await t('runtime info surface does not echo admin credentials', async () => {
  const r = await call('GET', '/api/__runtime_info', { cookie: adminCookie });
  if (r.json && r.json.success) {
    assert.equal(JSON.stringify(r.json).includes(process.env.ADMIN_PASSWORD || 'AdminPass123!'), false);
  } else {
    assert.equal(r.status, 404, r.text.slice(0, 160));
  }
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
