// E2E for GAP-033 (admin top-up order listing + manual completion surface).
// Usage: node tests/test_gap033_e2e.mjs [base]
// Default base: http://127.0.0.1:8971 (a private port, never 8787).
import assert from 'node:assert/strict';
import { gateOrExit } from './live_gate.mjs';

const base = (process.argv[2] || 'http://127.0.0.1:8971').replace(/\/+$/, '');
// Self-gate: skip (exit 0) only when the target Worker is unreachable.
await gateOrExit(base, 'test_gap033_e2e');
let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}

async function call(method, path, { body, cookie } = {}) {
  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  const r = await fetch(base + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: r.status, json, text, headers: r.headers };
}

async function login(username, password) {
  const r = await call('POST', '/api/user/login', { body: { username, password } });
  assert.equal(r.status, 200, `login ${username} status=${r.status} ${r.text.slice(0, 200)}`);
  assert.equal(r.json?.success, true, `login ${username} ${r.text.slice(0, 200)}`);
  const raw = r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie')];
  const cookie = (raw || []).filter(Boolean).map((c) => String(c).split(';')[0]).join('; ');
  assert.ok(cookie, 'session cookie missing');
  return cookie;
}

const adminCookie = await login('admin', process.env.ADMIN_PASSWORD || 'AdminPass123!');
const demoCookie = await login('demo', 'DemoPass123');

console.log('== admin order list ==');
await t('topup list requires auth', async () => {
  const r = await call('GET', '/api/user/topup');
  assert.equal(r.status, 401, String(r.status));
});
await t('topup list rejects plain users', async () => {
  const r = await call('GET', '/api/user/topup', { cookie: demoCookie });
  assert.equal(r.json?.success, false, r.text.slice(0, 200));
  assert.equal(r.status, 403, String(r.status));
});
await t('topup list defaults to upstream page size 10', async () => {
  const r = await call('GET', '/api/user/topup', { cookie: adminCookie });
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.equal(r.json?.success, true, r.text.slice(0, 200));
  assert.equal(r.json.data.page, 1);
  assert.equal(r.json.data.page_size, 10, 'absent page_size must be 10, not 1');
  assert.ok(Array.isArray(r.json.data.items), 'items array');
  assert.ok(Array.isArray(r.json.data.stats), 'stats array');
});
await t('topup list honours keyword and caps page size', async () => {
  const miss = await call('GET', '/api/user/topup?keyword=NO-SUCH-ORDER', { cookie: adminCookie });
  assert.equal(miss.json?.success, true);
  assert.equal(miss.json.data.total, 0);
  const capped = await call('GET', '/api/user/topup?page_size=999', { cookie: adminCookie });
  assert.equal(capped.json?.success, true);
  assert.equal(capped.json.data.page_size, 100);
});
await t('self topup history defaults to page size 10', async () => {
  const r = await call('GET', '/api/user/topup/self', { cookie: demoCookie });
  assert.equal(r.json?.success, true, r.text.slice(0, 200));
  assert.equal(r.json.data.page_size, 10);
});

console.log('== manual completion ==');
await t('completion requires auth', async () => {
  const r = await call('POST', '/api/user/topup/complete', { body: { trade_no: 'NO-SUCH' } });
  assert.equal(r.status, 401, String(r.status));
});
await t('completion rejects plain users', async () => {
  const r = await call('POST', '/api/user/topup/complete', { body: { trade_no: 'NO-SUCH' }, cookie: demoCookie });
  assert.equal(r.status, 403, String(r.status));
  assert.equal(r.json?.success, false, r.text.slice(0, 200));
});
await t('completion rejects an unknown order without a 500', async () => {
  const r = await call('POST', '/api/user/topup/complete', { body: { trade_no: 'NO-SUCH' }, cookie: adminCookie });
  assert.equal(r.json?.success, false, r.text.slice(0, 200));
  assert.notEqual(r.status, 500, r.text.slice(0, 200));
});

console.log('== debug surface ==');
await t('runtime info is not exposed by the main router', async () => {
  const r = await call('GET', '/api/__runtime_info');
  assert.equal(r.text.includes('AdminPass123!'), false);
  if (r.json?.success) {
    assert.equal('adminTopup' in (r.json.data || {}), false);
    assert.equal('lastWebhook' in (r.json.data || {}), false);
  }
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);