// GAP-032 end-to-end route matrix against an isolated wrangler dev worker.
// Usage: node tests/test_gap032_route_matrix_e2e.mjs [base]
// Default base: http://127.0.0.1:8971 (a private port, never 8787).
import assert from 'node:assert/strict';
import { gateOrExit } from './live_gate.mjs';

const base = (process.argv[2] || 'http://127.0.0.1:8971').replace(/\/+$/, '');
// Self-gate: skip (exit 0) only when the target Worker is unreachable.
await gateOrExit(base, 'test_gap032_route_matrix_e2e');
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
  assert.equal(r.json?.success, true, r.text.slice(0, 160));
  const raw = r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie')];
  const cookie = (raw || []).filter(Boolean).map((c) => String(c).split(';')[0]).join('; ');
  assert.ok(cookie, 'session cookie missing');
  return cookie;
}

const adminCookie = await login('admin', process.env.ADMIN_PASSWORD || 'AdminPass123!');
const demoCookie = await login('demo', 'DemoPass123');

console.log('== log search aliases ==');
await t('/api/log/self/search requires auth', async () => {
  const r = await call('GET', '/api/log/self/search');
  assert.equal(r.status, 401);
});
await t('/api/log/self/search matches /api/log/self for a normal user', async () => {
  const a = await call('GET', '/api/log/self?p=1&page_size=5', { cookie: demoCookie });
  const b = await call('GET', '/api/log/self/search?p=1&page_size=5', { cookie: demoCookie });
  assert.equal(b.json?.success, true, b.text.slice(0, 160));
  assert.deepEqual(
    [b.json.data.page, b.json.data.page_size, b.json.data.total],
    [a.json.data.page, a.json.data.page_size, a.json.data.total],
  );
});
await t('/api/log/search answers the admin /api/log/ list', async () => {
  const a = await call('GET', '/api/log/?p=1&page_size=5', { cookie: adminCookie });
  const b = await call('GET', '/api/log/search?p=1&page_size=5', { cookie: adminCookie });
  assert.equal(a.json?.success, true, a.text.slice(0, 160));
  assert.equal(b.json?.success, true, b.text.slice(0, 160));
  assert.deepEqual(
    [b.json.data.page, b.json.data.page_size, b.json.data.total],
    [a.json.data.page, a.json.data.page_size, a.json.data.total],
  );
  const denied = await call('GET', '/api/log/search', { cookie: demoCookie });
  assert.ok(denied.json?.success === false, denied.text.slice(0, 160));
});

console.log('== audit ==');
await t('/api/audit exact path is admin-only', async () => {
  const anon = await call('GET', '/api/audit');
  assert.equal(anon.status, 401);
  const admin = await call('GET', '/api/audit', { cookie: adminCookie });
  assert.equal(admin.json?.success, true, admin.text.slice(0, 160));
  assert.equal(typeof admin.json.data.total, 'number');
  const demo = await call('GET', '/api/audit', { cookie: demoCookie });
  assert.equal(demo.json?.success, false, demo.text.slice(0, 160));
});
await t('/api/audit/self works for a plain user', async () => {
  const demo = await call('GET', '/api/audit/self?p=1&page_size=3', { cookie: demoCookie });
  assert.equal(demo.json?.success, true, demo.text.slice(0, 160));
  assert.deepEqual([demo.json.data.page, demo.json.data.page_size], [1, 3]);
  assert.equal(demo.json.data.total, 0, 'seed demo has no audited operations');
});

console.log('== affinity usage cache ==');
await t('affinity usage cache validates params and stays admin-only', async () => {
  const demo = await call('GET', '/api/log/channel_affinity_usage_cache?rule_name=r&key_fp=f', { cookie: demoCookie });
  assert.equal(demo.json?.success, false, demo.text.slice(0, 160));
  const noRule = await call('GET', '/api/log/channel_affinity_usage_cache', { cookie: adminCookie });
  assert.equal(noRule.status, 400);
  const noFp = await call('GET', '/api/log/channel_affinity_usage_cache?rule_name=r', { cookie: adminCookie });
  assert.equal(noFp.status, 400);
});
await t('affinity usage cache returns upstream zeroed shape on a miss', async () => {
  const r = await call('GET', '/api/log/channel_affinity_usage_cache?rule_name=session&using_group=vip&key_fp=abc', { cookie: adminCookie });
  assert.equal(r.json?.success, true, r.text.slice(0, 160));
  assert.deepEqual([r.json.data.rule_name, r.json.data.using_group, r.json.data.key_fp], ['session', 'vip', 'abc']);
  for (const k of ['hit', 'total', 'fallback', 'cache_hits', 'window_seconds', 'prompt_tokens',
    'completion_tokens', 'total_tokens', 'cached_tokens', 'prompt_cache_hit_tokens', 'last_seen_at']) {
    assert.equal(r.json.data[k], 0, k);
  }
});

console.log('== tasks ==');
await t('task self is user-scoped and requires auth', async () => {
  const anon = await call('GET', '/api/task/self');
  assert.equal(anon.status, 401);
  const demo = await call('GET', '/api/task/self?p=1&page_size=5', { cookie: demoCookie });
  assert.equal(demo.json?.success, true, demo.text.slice(0, 160));
  assert.deepEqual([demo.json.data.page, demo.json.data.page_size], [1, 5]);
  assert.ok(Array.isArray(demo.json.data.items));
  for (const item of demo.json.data.items) assert.equal(item.channel_id, 0, 'self view hides channel id');
});
await t('task admin list is admin-only', async () => {
  const anon = await call('GET', '/api/task');
  assert.equal(anon.status, 401);
  const demo = await call('GET', '/api/task', { cookie: demoCookie });
  assert.equal(demo.json?.success, false, demo.text.slice(0, 160));
  const admin = await call('GET', '/api/task?p=1&page_size=5', { cookie: adminCookie });
  assert.equal(admin.json?.success, true, admin.text.slice(0, 160));
  assert.ok(Array.isArray(admin.json.data.items));
});
await t('task artifacts enforce auth and ownership', async () => {
  const anon = await call('GET', '/api/task/task_missing/artifacts');
  assert.equal(anon.status, 401);
  const demo = await call('GET', '/api/task/task_missing/artifacts', { cookie: demoCookie });
  assert.equal(demo.status, 404);
  assert.equal(demo.json?.success, false);
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
