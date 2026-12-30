// E2E for GAP-032 (task / audit / affinity query surface).
// Usage: node tests/test_gap032_e2e.mjs [base]
// Default base: http://127.0.0.1:8971 (a private port, never 8787).
import assert from 'node:assert/strict';
import { gateOrExit } from './live_gate.mjs';

const base = (process.argv[2] || 'http://127.0.0.1:8971').replace(/\/+$/, '');
// Self-gate: skip (exit 0) only when the target Worker is unreachable.
await gateOrExit(base, 'test_gap032_e2e');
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

console.log('== auth gates ==');
await t('audit self requires auth', async () => {
  const r = await call('GET', '/api/audit/self');
  assert.equal(r.status, 401, String(r.status));
});
await t('audit admin exact path is routed (was 404 before GAP-032)', async () => {
  const r = await call('GET', '/api/audit', { cookie: adminCookie });
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.equal(r.json?.success, true, r.text.slice(0, 200));
  assert.ok(Array.isArray(r.json.data?.items), 'items array');
  assert.equal(typeof r.json.data?.total, 'number');
});
await t('audit admin rejects plain users', async () => {
  const r = await call('GET', '/api/audit', { cookie: demoCookie });
  assert.equal(r.json?.success, false, r.text.slice(0, 200));
});
await t('audit self works for a plain user', async () => {
  const r = await call('GET', '/api/audit/self', { cookie: demoCookie });
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.equal(r.json?.success, true);
  assert.ok(Array.isArray(r.json.data.items));
  assert.equal(r.json.data.total, 0, 'demo performed no audited operation');
});
await t('audit self paginates for admins', async () => {
  const r = await call('GET', '/api/audit/self?p=1&page_size=5', { cookie: adminCookie });
  assert.equal(r.json?.success, true);
  assert.equal(r.json.data.page, 1);
  assert.equal(r.json.data.page_size, 5);
});

console.log('== log self search ==');
await t('self/search requires auth', async () => {
  const r = await call('GET', '/api/log/self/search');
  assert.equal(r.status, 401);
});
await t('self/search matches /api/log/self envelope', async () => {
  const a = await call('GET', '/api/log/self?p=1&page_size=5', { cookie: demoCookie });
  const b = await call('GET', '/api/log/self/search?p=1&page_size=5', { cookie: demoCookie });
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(b.json?.success, true, b.text.slice(0, 200));
  assert.equal(b.json.data.page, a.json.data.page);
  assert.equal(b.json.data.page_size, a.json.data.page_size);
  assert.equal(b.json.data.total, a.json.data.total);
});

console.log('== channel affinity usage cache ==');
await t('affinity usage cache is admin-only', async () => {
  const r = await call('GET', '/api/log/channel_affinity_usage_cache?rule_name=r&key_fp=f', { cookie: demoCookie });
  assert.equal(r.json?.success, false);
});
await t('affinity usage cache validates rule_name', async () => {
  const r = await call('GET', '/api/log/channel_affinity_usage_cache', { cookie: adminCookie });
  assert.equal(r.status, 400, String(r.status));
  assert.match(String(r.json?.message || ''), /rule_name/);
});
await t('affinity usage cache validates key_fp', async () => {
  const r = await call('GET', '/api/log/channel_affinity_usage_cache?rule_name=r', { cookie: adminCookie });
  assert.equal(r.status, 400, String(r.status));
  assert.match(String(r.json?.message || ''), /key_fp/);
});
await t('affinity usage cache returns upstream zeroed shape on a miss', async () => {
  const r = await call('GET', '/api/log/channel_affinity_usage_cache?rule_name=session&using_group=vip&key_fp=abc',
    { cookie: adminCookie });
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.equal(r.json?.success, true);
  const d = r.json.data;
  assert.equal(d.rule_name, 'session');
  assert.equal(d.using_group, 'vip');
  assert.equal(d.key_fp, 'abc');
  for (const k of ['hit', 'total', 'window_seconds', 'prompt_tokens', 'completion_tokens',
    'total_tokens', 'cached_tokens', 'prompt_cache_hit_tokens', 'last_seen_at']) {
    assert.equal(d[k], 0, k);
  }
});

console.log('== dashboard tasks ==');
await t('task self requires auth', async () => {
  const r = await call('GET', '/api/task/self');
  assert.equal(r.status, 401);
});
await t('task self returns a page envelope', async () => {
  const r = await call('GET', '/api/task/self?p=1&page_size=5', { cookie: demoCookie });
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.equal(r.json?.success, true);
  assert.equal(r.json.data.page, 1);
  assert.equal(r.json.data.page_size, 5);
  assert.ok(Array.isArray(r.json.data.items));
});
await t('task admin list rejects plain users', async () => {
  const r = await call('GET', '/api/task', { cookie: demoCookie });
  assert.equal(r.json?.success, false);
});
await t('task admin list works', async () => {
  const r = await call('GET', '/api/task?p=1&page_size=5', { cookie: adminCookie });
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.equal(r.json?.success, true);
  assert.ok(Array.isArray(r.json.data.items));
});
await t('artifacts unknown task is 404', async () => {
  const r = await call('GET', '/api/task/task_missing/artifacts', { cookie: demoCookie });
  assert.equal(r.status, 404, String(r.status));
  assert.equal(r.json?.success, false);
});
await t('artifacts path requires auth', async () => {
  const r = await call('GET', '/api/task/task_missing/artifacts');
  assert.equal(r.status, 401);
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);