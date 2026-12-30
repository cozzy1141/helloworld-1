// GAP-004 part 3 — Midjourney management views unit suite.
//   node tests/test_gap004_mj_admin.mjs
//
// Drives the real Worker router (src/index.js) with a signed session cookie /
// scoped PAT against in-memory SQLite D1, plus static checks of the plain
// static frontend (no browser, no DOM-shape assertions).
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import { applyAuthSchema } from '../src/auth/schema.js';
import { ensureBillingSchema } from '../src/billing/schema.js';
import * as db from '../src/db.js';
import * as store from '../src/tasks/store.js';
import { ensureTokenSchema, createAccessToken } from '../src/auth/access_token.js';
import { signSession, SESSION_COOKIE } from '../src/lib.js';
import worker from '../src/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, '..');
const SCHEMA = readFileSync(join(ROOT, 'schema.sql'), 'utf8');
const MJ_JS = readFileSync(join(ROOT, 'public/js/mj-tasks.js'), 'utf8');
const DASH_HTML = readFileSync(join(ROOT, 'public/dashboard.html'), 'utf8');
const MJ_HTML = readFileSync(join(ROOT, 'public/pages/midjourney.html'), 'utf8');
const ROUTER_JS = readFileSync(join(ROOT, 'public/js/router.js'), 'utf8');
const UI_JS = readFileSync(join(ROOT, 'public/js/ui.js'), 'utf8');
const DASH_JS = readFileSync(join(ROOT, 'public/js/dashboard.js'), 'utf8');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e.stack || e.message}`); }
}

const BASE = 1_700_000_000;
const SECRET = 'gap004-admin-secret';

async function world() {
  const DB = createFakeD1();
  DB._exec(SCHEMA);
  await store.ensureTaskSchema(DB);
  const root = await db.createUser(DB, { username: 'admin-root', password_hash: 'x', role: 100, quota: 10000000 });
  const admin = await db.createUser(DB, { username: 'admin-10', password_hash: 'x', role: 10, quota: 10000000 });
  const user = await db.createUser(DB, { username: 'mj-user', password_hash: 'x', role: 1, quota: 10000000 });
  const other = await db.createUser(DB, { username: 'mj-other', password_hash: 'x', role: 1, quota: 10000000 });

  const make = async ({ id, owner, seq, status, channelId, imageUrl = '', videoUrl = '', failReason = '', state = 'none' }) => {
    const now = BASE + seq * 10;
    await store.insertTask(DB, {
      task_id: id, platform: 'midjourney', action: 'IMAGINE', user_id: owner.id,
      channel_id: channelId, status, model_name: 'mj_imagine', upstream_task_id: id,
      quota: state === 'charged' ? 10000 : 0, billing_state: state,
      properties: { action: 'IMAGINE', prompt: `prompt-${id}` },
      data: { status, progress: '45%', imageUrl, videoUrl, failReason },
      now,
    });
    await DB.prepare(
      `UPDATE task SET created_at = ?, updated_at = ?, submit_time = ?, status = ?, progress = 45,
        upstream_task_id = ?, data = ?, fail_reason = ? WHERE task_id = ?`
    ).bind(now, now, now, status, id, JSON.stringify({ status, progress: '45%', imageUrl, videoUrl, failReason }), failReason, id).run();
    return id;
  };

  const u1 = await Promise.all([
    make({ id: 'u1-1', owner: user, seq: 1, status: 'SUBMITTED', channelId: 7 }),
    make({ id: 'u1-2', owner: user, seq: 2, status: 'SUCCESS', channelId: 8, imageUrl: 'https://cdn.mj.test/u1-2.png', videoUrl: 'https://cdn.mj.test/u1-2.mp4', state: 'charged' }),
    make({ id: 'u1-3', owner: user, seq: 3, status: 'FAILURE', channelId: 7, failReason: 'upstream timeout' }),
    make({ id: 'u1-4', owner: user, seq: 4, status: 'QUEUED', channelId: 9 }),
    make({ id: 'u1-5', owner: user, seq: 5, status: 'IN_PROGRESS', channelId: 7 }),
  ]);
  const u2 = await Promise.all([
    make({ id: 'u2-1', owner: other, seq: 6, status: 'SUCCESS', channelId: 7 }),
    make({ id: 'u2-2', owner: other, seq: 7, status: 'SUCCESS', channelId: 11 }),
    make({ id: 'u2-3', owner: other, seq: 8, status: 'FAILURE', channelId: 11, failReason: 'billing expired' }),
  ]);
  await store.insertTask(DB, {
    task_id: 'veo-1', platform: 'google_veo', action: 'generate', user_id: user.id,
    status: 'SUCCESS', now: BASE + 90,
  });
  await DB.prepare('UPDATE task SET created_at = ? WHERE task_id = ?').bind(BASE + 90, 'veo-1').run();

  const env = { DB, JWT_SECRET: SECRET, SSRF_ALLOW_PRIVATE_IP: 'false' };
  // Prime the lazy schemas sequentially: the fake D1 uses one SQLite
  // connection, so two concurrent DB.batch() calls would nest BEGIN.
  await applyAuthSchema(env);
  await ensureBillingSchema(DB);
  const ctx = { waitUntil() {} };
  const cookieFor = async (u) => `${SESSION_COOKIE}=${await signSession(u.id, SECRET)}`;
  const call = async (path, { user: who, headers = {}, method = 'GET' } = {}) => {
    const authHeader = who ? { cookie: await cookieFor(who) } : {};
    return worker.fetch(
      new Request(`https://gw.test${path}`, { method, headers: { ...authHeader, ...headers } }),
      env, ctx
    );
  };
  const list = async (path, opts) => {
    const res = await call(path, opts);
    const body = await res.json();
    return { res, body, data: body.data || {} };
  };
  const wallet = async () => ({
    user: Number((await DB.prepare('SELECT quota FROM users WHERE id = ?').bind(user.id).first()).quota),
    token: (await DB.prepare('SELECT COUNT(*) AS n FROM logs').first())?.n,
    audit: (await DB.prepare('SELECT COUNT(*) AS n FROM admin_audit').first())?.n,
  });
  return { DB, env, ctx, root, admin, user, other, u1, u2, call, list, wallet };
}

// ------------------------------------------------------------ auth & scope --
await test('unauthenticated /api/mj/self and /api/mj/ both return 401', async () => {
  const h = await world();
  assert.equal((await h.call('/api/mj/self')).status, 401);
  assert.equal((await h.call('/api/mj/')).status, 401);
});

await test('GET /api/mj/ is admin-only (role 1 => 403, admin => 200)', async () => {
  const h = await world();
  const denied = await h.call('/api/mj/', { user: h.user });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).success, false);
  const ok = await h.call('/api/mj/', { user: h.admin });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).success, true);
  assert.equal((await h.call('/api/mj/', { user: h.root })).status, 200);
});

await test('admin list sees every MJ task but no other platform', async () => {
  const h = await world();
  const { body, data } = await h.list('/api/mj/?page=1&page_size=20', { user: h.admin });
  assert.equal(body.success, true);
  assert.equal(data.total, 8);
  assert.equal(data.items.length, 8);
  assert.equal(data.items.some((x) => x.task_id === 'veo-1'), false);
  assert.deepEqual(data.items.map((x) => x.task_id), ['u2-3', 'u2-2', 'u2-1', 'u1-5', 'u1-4', 'u1-3', 'u1-2', 'u1-1']);
  assert.equal(data.items[0].username, 'mj-other');
});

await test('/api/mj/self is scoped to the signed-in user and ignores user_id', async () => {
  const h = await world();
  const { data } = await h.list('/api/mj/self?user_id=' + h.other.id, { user: h.user });
  assert.equal(data.total, 5);
  assert.ok(data.items.every((x) => Number(x.user_id) === h.user.id));
  assert.equal(data.items.some((x) => x.task_id.startsWith('u2-')), false);
  assert.equal('username' in data.items[0], false);
});

// ---------------------------------------------------------- paging/filters --
await test('pagination: page/page_size, p/ps aliases, stable total and ordering', async () => {
  const h = await world();
  const first = await h.list('/api/mj/?page=1&page_size=3', { user: h.admin });
  const second = await h.list('/api/mj/?p=2&ps=3', { user: h.admin });
  assert.equal(first.data.page, 1);
  assert.equal(first.data.page_size, 3);
  assert.equal(first.data.total, 8);
  assert.equal(first.data.items.length, 3);
  assert.equal(second.data.page, 2);
  assert.equal(second.data.items.length, 3);
  assert.deepEqual(second.data.items.map((x) => x.task_id), ['u1-5', 'u1-4', 'u1-3']);
  const beyond = await h.list('/api/mj/?page=99&page_size=3', { user: h.admin });
  assert.equal(beyond.data.items.length, 0);
  assert.equal(beyond.data.total, 8);
});

await test('paging input is bounded (page >= 1, page_size capped at 100)', async () => {
  const h = await world();
  const { data } = await h.list('/api/mj/self?page=-5&page_size=1000', { user: h.user });
  assert.equal(data.page, 1);
  assert.equal(data.page_size, 100);
});

await test('status filter works on both views', async () => {
  const h = await world();
  const admin = await h.list('/api/mj/?status=SUCCESS', { user: h.admin });
  assert.deepEqual(admin.data.items.map((x) => x.task_id).sort(), ['u1-2', 'u2-1', 'u2-2']);
  const self = await h.list('/api/mj/self?status=FAILURE', { user: h.user });
  assert.deepEqual(self.data.items.map((x) => x.task_id), ['u1-3']);
  const multi = await h.list('/api/mj/?status=SUCCESS,FAILURE', { user: h.admin });
  assert.equal(multi.data.total, 5);
});

await test('channel_id filter works for admin and self', async () => {
  const h = await world();
  const admin = await h.list('/api/mj/?channel_id=7', { user: h.admin });
  assert.equal(admin.data.total, 4);
  const self = await h.list('/api/mj/self?channel_id=9', { user: h.user });
  assert.deepEqual(self.data.items.map((x) => x.task_id), ['u1-4']);
});

await test('user_id filter is admin-only', async () => {
  const h = await world();
  const admin = await h.list(`/api/mj/?user_id=${h.user.id}`, { user: h.admin });
  assert.equal(admin.data.total, 5);
  assert.ok(admin.data.items.every((x) => Number(x.user_id) === h.user.id));
  const self = await h.list('/api/mj/self?user_id=1', { user: h.user });
  assert.equal(self.data.total, 5);
});

await test('mj_id / upstream_task_id lookup matches both local id columns', async () => {
  const h = await world();
  const byMj = await h.list('/api/mj/?mj_id=u2-2', { user: h.admin });
  assert.deepEqual(byMj.data.items.map((x) => x.task_id), ['u2-2']);
  const byLegacy = await h.list('/api/mj/self?upstream_task_id=u1-4', { user: h.user });
  assert.deepEqual(byLegacy.data.items.map((x) => x.task_id), ['u1-4']);
});

await test('start_timestamp / end_timestamp filter by created_at', async () => {
  const h = await world();
  const ranged = await h.list(`/api/mj/?start_timestamp=${BASE + 25}&end_timestamp=${BASE + 65}`, { user: h.admin });
  assert.deepEqual(ranged.data.items.map((x) => x.task_id), ['u2-1', 'u1-5', 'u1-4', 'u1-3']);
  const bad = await h.list('/api/mj/?start_timestamp=abc&end_timestamp=-1', { user: h.admin });
  assert.equal(bad.data.total, 8);
});

await test('action and billing_state filters are bound parameters', async () => {
  const h = await world();
  assert.equal((await h.list('/api/mj/?action=IMAGINE', { user: h.admin })).data.total, 8);
  assert.deepEqual((await h.list('/api/mj/?action=NOPE', { user: h.admin })).data.items, []);
  assert.deepEqual((await h.list('/api/mj/self?billing_state=charged', { user: h.user })).data.items.map((x) => x.task_id), ['u1-2']);
});

// ------------------------------------------------------------ row contract --
await test('rows expose upstream fields plus local task columns (part 2 storage)', async () => {
  const h = await world();
  const item = (await h.list('/api/mj/self?status=SUCCESS', { user: h.user })).data.items[0];
  assert.equal(item.task_id, 'u1-2');
  assert.equal(item.upstream_task_id, 'u1-2');
  assert.equal(item.mj_id, 'u1-2');
  assert.equal(item.channel_id, 8);
  assert.equal(item.properties.action, 'IMAGINE');
  assert.equal(item.status, 'SUCCESS');
  assert.equal(item.progress, '45%');
  assert.equal(item.imageUrl, 'https://cdn.mj.test/u1-2.png');
  assert.equal(item.videoUrl, 'https://cdn.mj.test/u1-2.mp4');
  assert.equal(item.billing_state, 'charged');
  assert.equal(item.quota, 10000);
  assert.equal(item.created_at, BASE + 20);
  assert.equal(typeof item.failReason, 'string');
});

await test('failure rows carry failReason / fail_reason', async () => {
  const h = await world();
  const item = (await h.list('/api/mj/self?status=FAILURE', { user: h.user })).data.items[0];
  assert.equal(item.failReason, 'upstream timeout');
  assert.equal(item.fail_reason, 'upstream timeout');
});

// -------------------------------------------------------- billing boundary --
await test('read-only views do not change quota, consume logs or admin_audit', async () => {
  const h = await world();
  const before = await h.wallet();
  await h.call('/api/mj/', { user: h.admin });
  await h.call('/api/mj/self', { user: h.user });
  await h.call('/api/mj/self?status=SUCCESS&page=2&page_size=1', { user: h.other });
  assert.deepEqual(await h.wallet(), before);
});

await test('non-GET methods are not claimed by the management views', async () => {
  const h = await world();
  assert.equal((await h.call('/api/mj/', { user: h.admin, method: 'POST' })).status, 404);
  assert.equal((await h.call('/api/mj/self', { user: h.user, method: 'DELETE' })).status, 404);
  const before = await h.wallet();
  assert.deepEqual(await h.wallet(), before);
});

// ---------------------------------------------------------------- PAT gate --
await test('PAT scopes mirror upstream (usage:read self, log:read admin)', async () => {
  const h = await world();
  await ensureTokenSchema(h.env);
  const selfPat = await createAccessToken(h.env, h.user, { name: 'self', scopes: ['usage:read'] });
  // log:read is an admin scope: a plain user cannot even mint such a token.
  const userLogPat = await createAccessToken(h.env, h.user, { name: 'log', scopes: ['log:read'] });
  const adminPat = await createAccessToken(h.env, h.admin, { name: 'admin', scopes: ['log:read'] });
  assert.equal(selfPat.ok, true);
  assert.equal(userLogPat.ok, false);
  assert.equal(adminPat.ok, true);
  const headers = (pat) => ({ authorization: `Bearer ${pat.token}` });
  const mine = await h.list('/api/mj/self', { headers: headers(selfPat) });
  assert.equal(mine.res.status, 200);
  assert.equal(mine.data.total, 5);
  assert.equal((await h.call('/api/mj/', { headers: headers(selfPat) })).status, 403);
  assert.equal((await h.call('/api/mj/', { headers: headers(userLogPat) })).status, 401, 'no token was minted');
  const all = await h.list('/api/mj/', { headers: headers(adminPat) });
  assert.equal(all.res.status, 200);
  assert.equal(all.data.total, 8);
  assert.equal('username' in all.data.items[0], true);
});

// -------------------------------------------------------------- frontend ----
await test('frontend files compile and expose the two management endpoints', () => {
  new vm.Script(MJ_JS, { filename: 'public/js/mj-tasks.js' });
  new vm.Script(ROUTER_JS, { filename: 'public/js/router.js' });
  new vm.Script(DASH_JS, { filename: 'public/js/dashboard.js' });
  assert.match(MJ_JS, /\/api\/mj\/self/);
  assert.match(MJ_JS, /\/api\/mj\//);
  assert.match(MJ_JS, /fetchWithAuth/);
  assert.match(MJ_JS, /page_size/);
  assert.match(MJ_JS, /status/);
  assert.match(MJ_JS, /channel_id/);
  assert.match(MJ_JS, /user_id/);
  for (const field of ['upstream_task_id', 'properties.action', 'status', 'progress', 'imageUrl', 'videoUrl', 'failReason', 'billing_state', 'created_at', 'channel_id']) {
    assert.ok(MJ_JS.includes(field), `renderer must use ${field}`);
  }
  assert.match(MJ_HTML, /id="view-midjourney"/);
  assert.match(DASH_HTML, /data-nav="midjourney"/);
  assert.match(DASH_HTML, /js\/mj-tasks\.js/);
  assert.match(ROUTER_JS, /'midjourney'/);
  assert.match(UI_JS, /midjourney/);
  assert.match(DASH_JS, /mj-refresh/);
  assert.match(DASH_JS, /mj-prev/);
  assert.match(DASH_JS, /mj-next/);
});

function frontendSandbox() {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id, value: '', innerHTML: '', textContent: '',
        classList: { add() {}, remove() {}, toggle() {} },
      });
    }
    return elements.get(id);
  };
  const sandbox = {
    console, URLSearchParams,
    escapeHtml: (s) => String(s ?? ''),
    document: {
      getElementById: element,
      addEventListener() {},
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(MJ_JS, sandbox);
  return { sandbox, element };
}

await test('frontend render uses API data (id, action, status, progress, links, reason)', () => {
  const { sandbox, element } = frontendSandbox();
  sandbox.renderMjTasks({
    success: true,
    data: {
      page: 1, page_size: 20, total: 1,
      items: [{
        task_id: 'u1-2', upstream_task_id: 'u1-2', channel_id: 8, user_id: 2,
        properties: { action: 'IMAGINE' }, status: 'SUCCESS', progress: '100%',
        imageUrl: 'https://cdn.mj.test/u1-2.png', videoUrl: 'https://cdn.mj.test/u1-2.mp4',
        failReason: '', billing_state: 'charged', created_at: BASE + 20,
      }],
    },
  });
  const html = element('mj-list-body').innerHTML;
  for (const fragment of ['u1-2', 'IMAGINE', 'SUCCESS', '100%', 'https://cdn.mj.test/u1-2.png', 'https://cdn.mj.test/u1-2.mp4', 'charged', '8']) {
    assert.ok(html.includes(fragment), `rendered row must include ${fragment}`);
  }
});

await test('frontend binds filters to /api/mj/self and admin scope to /api/mj/', async () => {
  const { sandbox, element } = frontendSandbox();
  const calls = [];
  sandbox.fetchWithAuth = async (url) => {
    calls.push(url);
    return { status: 200, json: async () => ({ success: true, data: { page: 1, page_size: 20, total: 0, items: [] } }) };
  };
  element('mj-status-filter').value = 'SUCCESS';
  element('mj-channel-filter').value = '7';
  element('mj-task-filter').value = 'u1-2';
  element('mj-user-filter').value = '2';
  element('mj-scope').value = 'self';
  await sandbox.loadMjTasks();
  assert.match(calls[0], /^\/api\/mj\/self\?/);
  assert.match(calls[0], /status=SUCCESS/);
  assert.match(calls[0], /channel_id=7/);
  assert.match(calls[0], /mj_id=u1-2/);
  assert.doesNotMatch(calls[0], /user_id=/);
  element('mj-scope').value = 'admin';
  await sandbox.loadMjTasks();
  assert.match(calls[1], /^\/api\/mj\/\?/);
  assert.match(calls[1], /user_id=2/);
});

console.log(`GAP-004 MJ admin suite: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
