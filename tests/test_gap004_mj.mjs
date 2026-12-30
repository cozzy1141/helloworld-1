// GAP-004 part 1 — Midjourney submit proxy + router unit suite.
//   node tests/test_gap004_mj.mjs
//
// Drives the real module (src/relay/mjproxy.js) and the real Worker router
// (src/index.js) against an in-memory SQLite D1 and a local mock upstream.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import * as db from '../src/db.js';
import * as store from '../src/tasks/store.js';
import { matchMjPath, routeMjRequest, parseCustomId, parseSimpleChange } from '../src/relay/mjproxy.js';
import worker from '../src/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const SCHEMA = readFileSync(join(here, '..', 'schema.sql'), 'utf8');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e.stack || e.message}`); }
}
const jsonResponse = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json' },
});

function mockUpstream(routes) {
  const calls = [];
  const table = Object.entries(routes).map(([key, fn]) => {
    const sp = key.indexOf(' ');
    return { method: key.slice(0, sp).toUpperCase(), prefix: key.slice(sp + 1), fn };
  });
  return {
    calls,
    fetch: async (rawUrl, init = {}) => {
      const url = new URL(String(rawUrl));
      const method = String(init.method || 'GET').toUpperCase();
      const entry = {
        method, url: String(rawUrl), path: url.pathname,
        headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : undefined,
      };
      calls.push(entry);
      const hit = table.find((r) => r.method === method && url.pathname.startsWith(r.prefix));
      if (!hit) return jsonResponse({ error: `unexpected ${method} ${url.pathname}` }, 500);
      return hit.fn(entry);
    },
  };
}

async function world({ routes = {}, channelType = 2 } = {}) {
  const DB = createFakeD1();
  DB._exec(SCHEMA);
  const user = await db.createUser(DB, { username: 'mj-user', password_hash: 'x', quota: 10000000 });
  const other = await db.createUser(DB, { username: 'mj-other', password_hash: 'x', quota: 10000000 });
  const { record: token, key } = await db.createToken(DB, user.id, {
    name: 'mj', remain_quota: -1, unlimited_quota: true, model_limits: '', allow_ips: '',
  });
  const { key: otherKey } = await db.createToken(DB, other.id, {
    name: 'mj2', remain_quota: -1, unlimited_quota: true, model_limits: '', allow_ips: '',
  });
  const channel = await db.createChannel(DB, {
    name: 'mj-channel', type: channelType, key: 'mj-upstream-key', base_url: 'https://mj.test',
    models: '', group_name: 'default', weight: 1, priority: 0, status: 1,
    model_mapping: '', remark: '',
  });
  const up = mockUpstream({
    'POST /mj/submit/imagine': (e) => jsonResponse({ code: 1, description: 'SUCCESS', result: `imagine-${up.calls.length}`, properties: { status: 'SUBMITTED' } }),
    'POST /mj/submit/change': (e) => jsonResponse({ code: 1, description: 'SUCCESS', result: `change-${up.calls.length}` }),
    'POST /mj/submit/simple-change': (e) => jsonResponse({ code: 1, description: 'SUCCESS', result: `simple-${up.calls.length}` }),
    'POST /mj/submit/action': (e) => jsonResponse({ code: 1, description: 'SUCCESS', result: `action-${up.calls.length}` }),
    'POST /mj/submit/modal': (e) => jsonResponse({ code: 1, description: 'SUCCESS', result: `modal-${up.calls.length}` }),
    'POST /mj/submit/video': (e) => jsonResponse({ code: 1, description: 'SUCCESS', result: `video-${up.calls.length}` }),
    'POST /mj/submit/describe': (e) => jsonResponse({ code: 1, description: 'SUCCESS', result: `describe-${up.calls.length}` }),
    'POST /mj/submit/blend': (e) => jsonResponse({ code: 1, description: 'SUCCESS', result: `blend-${up.calls.length}` }),
    'POST /mj/submit/edits': (e) => jsonResponse({ code: 1, description: 'SUCCESS', result: `edits-${up.calls.length}` }),
    'POST /mj/submit/shorten': (e) => jsonResponse({ code: 1, description: 'SUCCESS', result: `shorten-${up.calls.length}` }),
    'GET /mj/task/task-seed/image-seed': () => jsonResponse({ code: 1, description: 'OK', result: 42, properties: { imageSeed: 42 } }, 202),
    'POST /mj/insight-face/swap': () => jsonResponse({ code: 1, description: 'OK', result: 'swap-1' }),
    'POST /mj/submit/upload-discord-images': () => jsonResponse({ code: 1, description: 'OK', result: ['https://cdn.mj.test/a.png', 'https://cdn.mj.test/b.png'] }),
    'GET /image.png': () => new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'content-type': 'image/png' } }),
    ...routes,
  });
  const env = { DB, SSRF_ALLOW_PRIVATE_IP: 'false' };
  const deps = { fetch: up.fetch };
  const call = async (path, { method = 'GET', body, apiKey = key, prefix = '' } = {}) => {
    const init = { method, headers: {} };
    if (apiKey) init.headers.authorization = `Bearer ${apiKey}`;
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const req = new Request(`https://gw.test${prefix}${path}`, init);
    return routeMjRequest(req, env, {}, { deps, requestId: 'gap004-req' });
  };
  return { DB, user, other, token, key, otherKey, channel, up, env, deps, call };
}

// ---------------------------------------------------------------- route table
await test('matchMjPath claims /mj/* and /:mode/mj/* but not /api/mj/*', () => {
  assert.deepEqual(matchMjPath('/mj/submit/imagine'), { kind: 'submit', actionRoute: 'imagine' });
  assert.deepEqual(matchMjPath('/fast/mj/task/abc/fetch'), { kind: 'fetch', id: 'abc' });
  assert.deepEqual(matchMjPath('/mj/image/a%20b'), { kind: 'image', id: 'a b' });
  assert.deepEqual(matchMjPath('/mj/task/list-by-condition'), { kind: 'list' });
  assert.equal(matchMjPath('/api/mj/'), null);
  assert.equal(matchMjPath('/mj/submit/nope'), null);
  assert.equal(matchMjPath('/v1/chat/completions'), null);
});

await test('customId / simple-change parsers mirror upstream helpers', () => {
  assert.deepEqual(parseCustomId('MJ::JOB::upsample::2::uuid'), { action: 'UPSCALE', index: 2 });
  assert.deepEqual(parseCustomId('MJ::JOB::low_variation::1::uuid'), { action: 'LOW_VARIATION', index: 1 });
  assert.deepEqual(parseCustomId('MJ::JOB::reroll::1::uuid'), { action: 'REROLL', index: 1 });
  assert.equal(parseCustomId('bad::nope'), null);
  assert.deepEqual(parseSimpleChange('1234 u2'), { taskId: '1234', action: 'UPSCALE', index: 2 });
  assert.deepEqual(parseSimpleChange('1234 r'), { taskId: '1234', action: 'REROLL', index: 0 });
  assert.equal(parseSimpleChange('1234 u9'), null);
});

// ------------------------------------------------------------------ submits
await test('POST /mj/submit/imagine forwards upstream wire shape and persists a task', async () => {
  const h = await world();
  const res = await h.call('/mj/submit/imagine', { method: 'POST', body: { prompt: 'a cat', botType: 'MJ', notifyHook: 'http://evil.local/hook', accountFilter: 'x' } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.code, 1);
  assert.ok(body.result.startsWith('imagine-'));
  const call = h.up.calls[0];
  assert.equal(call.method, 'POST');
  assert.equal(call.url, 'https://mj.test/mj/submit/imagine');
  assert.equal(call.headers['mj-api-secret'], 'mj-upstream-key');
  assert.equal(call.body.action, 'IMAGINE');
  assert.equal(call.body.prompt, 'a cat');
  assert.equal(call.body.notifyHook, undefined, 'private notifyHook must be stripped');
  assert.equal(call.body.accountFilter, undefined);
  const task = await store.getTask(h.DB, body.result);
  assert.equal(task.platform, 'midjourney');
  assert.equal(task.action, 'IMAGINE');
  assert.equal(Number(task.user_id), h.user.id);
  assert.equal(Number(task.channel_id), h.channel.id);
  assert.equal(task.model_name, 'mj_imagine');
  assert.equal(task.billing_state, 'none');
  assert.equal(task.status, 'SUBMITTED');
});

await test('imagine without prompt is rejected before any upstream call', async () => {
  const h = await world();
  const res = await h.call('/mj/submit/imagine', { method: 'POST', body: {} });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).description, 'prompt_is_required');
  assert.equal(h.up.calls.length, 0);
});

await test('submit/change validates fields and uses the original job channel', async () => {
  const h = await world({ channelType: 5 });
  const first = await h.call('/mj/submit/imagine', { method: 'POST', body: { prompt: 'orig' } });
  const id = (await first.json()).result;
  const res = await h.call('/mj/submit/change', { method: 'POST', body: { taskId: id, action: 'UPSCALE', index: 2 } });
  assert.equal(res.status, 200);
  const up = h.up.calls.at(-1);
  assert.equal(up.url, 'https://mj.test/mj/submit/change');
  assert.equal(up.body.action, 'UPSCALE');
  assert.equal(up.body.index, 2);
  assert.equal(up.body.prompt, 'orig', 'follow-up inherits the original prompt');
  const task = await store.getTask(h.DB, (await res.json()).result);
  assert.equal(Number(task.channel_id), h.channel.id);
  for (const bad of [{ taskId: id, action: 'UPSCALE' }, { taskId: id, index: 1 }, { action: 'UPSCALE', index: 1 }]) {
    const r = await h.call('/mj/submit/change', { method: 'POST', body: bad });
    assert.equal(r.status, 400);
  }
});

await test('simple-change parses "id uN" content into UPSCALE + index', async () => {
  const h = await world();
  const first = await h.call('/mj/submit/imagine', { method: 'POST', body: { prompt: 'p' } });
  const id = (await first.json()).result;
  const res = await h.call('/mj/submit/simple-change', { method: 'POST', body: { content: `${id} u3` } });
  assert.equal(res.status, 200);
  const up = h.up.calls.at(-1);
  assert.equal(up.body.taskId, id);
  assert.equal(up.body.action, 'UPSCALE');
  assert.equal(up.body.index, 3);
  const bad = await h.call('/mj/submit/simple-change', { method: 'POST', body: { content: 'nonsense' } });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).description, 'content_parse_failed');
});

await test('plus action converts customId into UPSCALE and keeps original channel', async () => {
  const h = await world({ channelType: 5 });
  const first = await h.call('/mj/submit/imagine', { method: 'POST', body: { prompt: 'p' } });
  const id = (await first.json()).result;
  const res = await h.call('/mj/submit/action', {
    method: 'POST', body: { taskId: id, customId: 'MJ::JOB::upsample::4::uuid' },
  });
  assert.equal(res.status, 200);
  const up = h.up.calls.at(-1);
  assert.equal(up.body.action, 'UPSCALE');
  assert.equal(up.body.index, 4);
});

await test('modal and video submissions set their upstream actions', async () => {
  const h = await world();
  const first = await h.call('/mj/submit/imagine', { method: 'POST', body: { prompt: 'p' } });
  const id = (await first.json()).result;
  const modal = await h.call('/mj/submit/modal', { method: 'POST', body: { taskId: id, maskBase64: 'AAAA' } });
  assert.equal(modal.status, 200);
  assert.equal(h.up.calls.at(-1).body.action, 'MODAL');
  const vid = await h.call('/mj/submit/video', { method: 'POST', body: { taskId: id, prompt: 'clip' } });
  assert.equal(vid.status, 200);
  assert.equal(h.up.calls.at(-1).body.action, 'VIDEO');
  assert.equal((await store.getTask(h.DB, (await vid.json()).result)).action, 'VIDEO');
  const noId = await h.call('/mj/submit/video', { method: 'POST', body: { prompt: 'clip' } });
  assert.equal(noId.status, 200, 'video without taskId is a fresh video job upstream');
  assert.equal(h.up.calls.at(-1).body.action, 'VIDEO');
});

await test('describe / blend / edits / shorten map to Midjourney action constants', async () => {
  const h = await world();
  const expect = { describe: 'DESCRIBE', blend: 'BLEND', edits: 'EDITS', shorten: 'SHORTEN' };
  for (const [route, action] of Object.entries(expect)) {
    const res = await h.call(`/mj/submit/${route}`, { method: 'POST', body: { base64Array: ['x'], prompt: 'p' } });
    assert.equal(res.status, 200, route);
    assert.equal(h.up.calls.at(-1).body.action, action, route);
    assert.equal((await store.getTask(h.DB, (await res.json()).result)).action, action);
  }
});

await test('non-accepted upstream codes surface upstream_error and create no task', async () => {
  const h = await world({
    routes: { 'POST /mj/submit/imagine': () => jsonResponse({ code: 24, description: '可能包含敏感词', result: '' }) },
  });
  const res = await h.call('/mj/submit/imagine', { method: 'POST', body: { prompt: 'bad' } });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), {
    description: '可能包含敏感词', result: '', type: 'upstream_error', code: 24,
  });
  const rows = await h.DB.prepare("SELECT COUNT(*) AS n FROM task WHERE platform='midjourney'").first();
  assert.equal(Number(rows.n), 0);
});

await test('code 21 already-done result is persisted with SUCCESS data', async () => {
  const h = await world({
    routes: {
      'POST /mj/submit/imagine': () => jsonResponse({
        code: 21, description: '任务已存在', result: 'exists-1',
        properties: { status: 'SUCCESS', imageUrl: 'https://cdn.mj.test/image.png' },
      }),
    },
  });
  const res = await h.call('/mj/submit/imagine', { method: 'POST', body: { prompt: 'p' } });
  assert.equal(res.status, 200);
  const task = await store.getTask(h.DB, 'exists-1');
  const data = JSON.parse(task.data);
  assert.equal(data.status, 'SUCCESS');
  assert.equal(data.imageUrl, 'https://cdn.mj.test/image.png');
  assert.equal(data.progress, '100%');
});

// --------------------------------------------------------------- task reads
await test('GET /mj/task/:id/fetch returns the upstream MidjourneyDto shape', async () => {
  const h = await world();
  const first = await h.call('/mj/submit/imagine', { method: 'POST', body: { prompt: 'dto' } });
  const id = (await first.json()).result;
  const res = await h.call(`/mj/task/${id}/fetch`);
  assert.equal(res.status, 200);
  const dto = await res.json();
  assert.equal(dto.id, id);
  assert.equal(dto.action, 'IMAGINE');
  assert.equal(dto.prompt, 'dto');
  assert.equal(dto.progress, '0%');
  assert.ok(Array.isArray(dto.videoUrls));
  assert.equal(h.up.calls.length, 1, 'fetch is served from the local task table');
});

await test('fetch and image-seed are owner-scoped', async () => {
  const h = await world();
  const first = await h.call('/mj/submit/imagine', { method: 'POST', body: { prompt: 'owned' } });
  const id = (await first.json()).result;
  const otherFetch = await h.call(`/mj/task/${id}/fetch`, { apiKey: h.otherKey });
  assert.equal(otherFetch.status, 400);
  assert.equal((await otherFetch.json()).description, 'task_no_found');
  const otherSeed = await h.call(`/mj/task/${id}/image-seed`, { apiKey: h.otherKey });
  assert.equal(otherSeed.status, 400);
});

await test('POST /mj/task/list-by-condition returns only owned tasks in request order', async () => {
  const h = await world();
  const a = (await (await h.call('/mj/submit/imagine', { method: 'POST', body: { prompt: 'a' } })).json()).result;
  const b = (await (await h.call('/mj/submit/describe', { method: 'POST', body: {} })).json()).result;
  const res = await h.call('/mj/task/list-by-condition', { method: 'POST', body: { ids: [b, a, 'missing'] } });
  assert.equal(res.status, 200);
  const list = await res.json();
  assert.deepEqual(list.map((x) => x.id), [b, a]);
  assert.equal(list[0].action, 'DESCRIBE');
  const empty = await h.call('/mj/task/list-by-condition', { method: 'POST', body: {} });
  assert.deepEqual(await empty.json(), []);
});

await test('GET /mj/task/:id/image-seed forwards to the owning channel with its key', async () => {
  const h = await world();
  // Seed task with a known id (one of the mock routes).
  await h.DB.prepare('INSERT INTO task (task_id, platform, action, user_id, channel_id, status, properties, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind('task-seed', 'midjourney', 'IMAGINE', h.user.id, h.channel.id, 'SUBMITTED', '{}', '{}', 1, 1).run();
  const res = await h.call('/mj/task/task-seed/image-seed');
  assert.equal(res.status, 202, 'upstream status code is preserved');
  assert.deepEqual(await res.json(), { code: 1, description: 'OK', result: 42, properties: { imageSeed: 42 } });
  const up = h.up.calls[0];
  assert.equal(up.method, 'GET');
  assert.equal(up.url, 'https://mj.test/mj/task/task-seed/image-seed');
  assert.equal(up.headers['mj-api-secret'], 'mj-upstream-key');
});

await test('image-seed refuses a disabled channel', async () => {
  const h = await world();
  await db.setChannelStatus(h.DB, h.channel.id, 2);
  await h.DB.prepare('INSERT INTO task (task_id, platform, action, user_id, channel_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind('task-seed', 'midjourney', 'IMAGINE', h.user.id, h.channel.id, 'SUBMITTED', 1, 1).run();
  const res = await h.call('/mj/task/task-seed/image-seed');
  assert.equal(res.status, 400);
  assert.equal((await res.json()).description, 'relay_task_channel_disabled');
  assert.equal(h.up.calls.length, 0);
});

// --------------------------------------------------------- face / uploads
await test('insight-face/swap validates inputs, forwards and persists SWAP_FACE', async () => {
  const h = await world();
  const bad = await h.call('/mj/insight-face/swap', { method: 'POST', body: { sourceBase64: 'a' } });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).description, 'sour_base64_and_target_base64_is_required');
  const res = await h.call('/mj/insight-face/swap', {
    method: 'POST', body: { sourceBase64: 'source', targetBase64: 'target' },
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).result, 'swap-1');
  const up = h.up.calls[0];
  assert.equal(up.url, 'https://mj.test/mj/insight-face/swap');
  assert.equal(up.body.sourceBase64, 'source');
  const task = await store.getTask(h.DB, 'swap-1');
  assert.equal(task.action, 'SWAP_FACE');
  assert.equal(task.model_name, 'swap_face');
});

await test('upload-discord-images returns the upstream result array verbatim', async () => {
  const h = await world();
  const res = await h.call('/mj/submit/upload-discord-images', {
    method: 'POST', body: { base64Array: ['AAAA', 'BBBB'] },
  });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).result, ['https://cdn.mj.test/a.png', 'https://cdn.mj.test/b.png']);
  assert.equal(h.up.calls[0].url, 'https://mj.test/mj/submit/upload-discord-images');
  assert.deepEqual(h.up.calls[0].body.base64Array, ['AAAA', 'BBBB']);
});

// ---------------------------------------------------------------- image proxy
async function worldWithImage(imageUrl = 'https://cdn.mj.test/image.png') {
  const h = await world();
  await h.DB.prepare('INSERT INTO task (task_id, platform, action, user_id, channel_id, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind('img-1', 'midjourney', 'IMAGINE', h.user.id, h.channel.id, 'SUCCESS', JSON.stringify({ imageUrl }), 1, 1).run();
  return h;
}

await test('GET /mj/image/:id streams the image without an API key', async () => {
  const h = await worldWithImage('https://cdn.mj.test/image.png');
  const res = await h.call('/mj/image/img-1', { apiKey: '' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.deepEqual(Array.from(new Uint8Array(await res.arrayBuffer())), [137, 80, 78, 71]);
  assert.equal(h.up.calls[0].url, 'https://cdn.mj.test/image.png');
});

await test('GET /mj/image/:id 400 on unknown task and blocks private/metadata URLs', async () => {
  const h = await worldWithImage('https://cdn.mj.test/image.png');
  const missing = await h.call('/mj/image/nope', { apiKey: '' });
  assert.equal(missing.status, 400);
  assert.deepEqual(await missing.json(), { error: 'midjourney_task_not_found' });

  const bad = await worldWithImage('http://169.254.169.254/latest/meta-data');
  const blocked = await bad.call('/mj/image/img-1', { apiKey: '' });
  assert.equal(blocked.status, 403);
  assert.match((await blocked.json()).error, /request blocked/);
  assert.equal(bad.up.calls.length, 0);
});

await test('GET /mj/image/:id passes through upstream non-200 responses', async () => {
  const h = await world({
    routes: { 'GET /gone.png': () => new Response('gone', { status: 404 }) },
  });
  await h.DB.prepare('INSERT INTO task (task_id, platform, action, user_id, channel_id, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind('img-1', 'midjourney', 'IMAGINE', h.user.id, h.channel.id, 'SUCCESS', JSON.stringify({ imageUrl: 'https://cdn.mj.test/gone.png' }), 1, 1).run();
  const res = await h.call('/mj/image/img-1', { apiKey: '' });
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'gone' });
});

// -------------------------------------------------------------- auth / wiring
await test('all non-public MJ routes require a valid API key', async () => {
  const h = await world();
  for (const [path, opts] of [
    ['/mj/submit/imagine', { method: 'POST', body: { prompt: 'x' } }],
    ['/mj/task/abc/fetch', {}],
    ['/mj/task/list-by-condition', { method: 'POST', body: {} }],
    ['/mj/insight-face/swap', { method: 'POST', body: {} }],
  ]) {
    const missing = await h.call(path, { ...opts, apiKey: '' });
    assert.equal(missing.status, 401, path);
    const invalid = await h.call(path, { ...opts, apiKey: 'sk-not-a-real-key' });
    assert.equal(invalid.status, 401, path);
  }
  assert.equal(h.up.calls.length, 0);
});

await test('expired and disabled tokens cannot submit', async () => {
  const h = await world();
  await h.DB.prepare('UPDATE tokens SET expired_time = 1 WHERE id = ?').bind(h.token.id).run();
  const expired = await h.call('/mj/submit/imagine', { method: 'POST', body: { prompt: 'x' } });
  assert.equal(expired.status, 401);
  assert.match((await expired.json()).error.message, /expired/);
  await h.DB.prepare('UPDATE tokens SET expired_time = -1 WHERE id = ?').bind(h.token.id).run();
  await h.DB.prepare('UPDATE users SET status = 2 WHERE id = ?').bind(h.user.id).run();
  const disabled = await h.call('/mj/submit/imagine', { method: 'POST', body: { prompt: 'x' } });
  assert.equal(disabled.status, 403);
});

await test('/:mode/mj/* serves the same handlers as /mj/*', async () => {
  const h = await world();
  const one = await h.call('/mj/submit/imagine', { method: 'POST', body: { prompt: 'm' } });
  const id = (await one.json()).result;
  for (const prefix of ['', '/fast', '/apiary']) {
    const res = await h.call(`/mj/task/${id}/fetch`, { prefix });
    assert.equal(res.status, 200, prefix);
    assert.equal((await res.json()).id, id);
  }
});

await test('method mismatches yield 405 instead of falling through', async () => {
  const h = await world();
  const res = await h.call('/mj/task/list-by-condition', { method: 'GET' });
  assert.equal(res.status, 405);
  const img = await h.call('/mj/image/img-1', { method: 'POST', apiKey: '' });
  assert.equal(img.status, 405);
});

await test('Worker routeRequest mounts both MJ prefixes and sets the request id', async () => {
  const h = await worldWithImage();
  h.env.fetch = h.up.fetch; // the Worker has no injected deps
  for (const prefix of ['', '/fast']) {
    const res = await worker.fetch(
      new Request(`https://gw.test${prefix}/mj/image/img-1`),
      h.env, {},
    );
    assert.equal(res.status, 200, prefix);
    assert.ok(res.headers.get('x-oneapi-request-id'), 'request id header present');
  }
  const unauthorized = await worker.fetch(
    new Request('https://gw.test/mj/task/img-1/fetch'), h.env, {},
  );
  assert.equal(unauthorized.status, 401);
  // Part 3 now mounts the read-only management view; without a session it
  // must reject with 401 instead of falling through to 404.
  const admin = await worker.fetch(new Request('https://gw.test/api/mj/'), h.env, {});
  assert.equal(admin.status, 401, 'part 3 management view requires auth');
});

console.log(`\nGAP-004 MJ suite: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
