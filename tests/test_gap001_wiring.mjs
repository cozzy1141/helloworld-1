// GAP-001 wiring tests — no real upstream is ever contacted.
//   node tests/test_gap001_wiring.mjs
//
// Part 1 checks that the router/migration/package wiring really exists.
// Part 2 drives the real Worker entry (src/index.js) with an in-memory D1 shim
// so every task/video endpoint must pass through the newly wired branch.
// Part 3 uses routeTaskRequest's injectable clock/fetch to verify the on-demand
// state machine (queued -> running -> success/failure, and timeout status).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import worker from '../src/index.js';
import { matchTaskRoute, routeTaskRequest } from '../src/tasks/routes.js';
import {
  ARTIFACT_ACCESS_PARAM, issueArtifactAccess, verifyArtifactAccess,
  readArtifactAccess, signedContentUrl,
} from '../src/tasks/artifact_access.js';
import * as db from '../src/db.js';
import * as store from '../src/tasks/store.js';
import { defaultPricingMaps } from '../src/model_pricing.js';
import { VIDEO_TASK_PLUGIN } from '../src/video/video.js';

const here = dirname(fileURLToPath(import.meta.url));
const SECRET = 'dev-only-insecure-secret-change-me';
let pass = 0, fail = 0;

function t(name, fn) {
  try { fn(); pass++; console.log(`  ok  - ${name}`); }
  catch (e) { fail++; console.log(`  NOT OK - ${name} :: ${e.stack.split('\n').slice(0, 3).join(' | ')}`); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log(`  ok  - ${name}`); }
  catch (e) { fail++; console.log(`  NOT OK - ${name} :: ${e.stack.split('\n').slice(0, 4).join(' | ')}`); }
}

const src = (rel) => readFileSync(join(here, '..', rel), 'utf8');

console.log('== GAP-001 static wiring ==');

t('index.js calls routeTaskRequest before the generic /v1 branch', () => {
  const code = src('src/index.js');
  assert.match(code, /import \{ routeTaskRequest \} from '\.\/tasks\/routes\.js'/);
  const hook = code.indexOf('await routeTaskRequest(request, env, ctx, { requestId })');
  const generic = code.indexOf("path.startsWith('/v1/') || path.startsWith('/v1beta/')", hook);
  assert.ok(hook > 0 && generic > hook, 'task hook must precede the generic /v1 relay branch');
  assert.match(code.slice(hook, generic), /if \(taskResponse\) return taskResponse/);
});

t('main schema and incremental migration carry task tables + poll_failures', () => {
  const schema = src('schema.sql');
  const migration = src('scripts/migrate.py');
  assert.match(schema, /CREATE TABLE IF NOT EXISTS task \(/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS task_artifact \(/);
  // The additive column stays in migrate.py / lazy store ALTER so schema.sql
  // remains re-runnable (SQLite has no ADD COLUMN IF NOT EXISTS).
  assert.match(schema, /poll_failures/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS task \(/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS task_artifact \(/);
  assert.match(migration, /'task', 'poll_failures'/);
});

t('test:unit runs both task suites', () => {
  const pkg = JSON.parse(src('package.json'));
  assert.match(pkg.scripts['test:unit'], /tests\/test_tasks_video\.mjs/);
  assert.match(pkg.scripts['test:unit'], /tests\/test_gap001_wiring\.mjs/);
});

t('HEAD is registered on the artifact content route', () => {
  const route = matchTaskRoute('/v1/tasks/task_1/artifacts/art_1_0/content');
  assert.deepEqual(route.methods, ['GET', 'HEAD']);
});

console.log('== signed artifact capability (upstream service/task_artifact_access.go) ==');

await ta('HMAC capability is stable, route-bound and canonical', async () => {
  const a = await issueArtifactAccess('task_1', 'art_1_0', SECRET);
  assert.equal(a.length, 43);
  assert.equal(a, await issueArtifactAccess('task_1', 'art_1_0', SECRET));
  assert.equal(await verifyArtifactAccess(a, 'task_1', 'art_1_0', SECRET), true);
  assert.equal(await verifyArtifactAccess(a, 'task_2', 'art_1_0', SECRET), false);
  assert.equal(await verifyArtifactAccess(a, 'task_1', 'art_1_1', SECRET), false);
  assert.equal(await verifyArtifactAccess(`${a}x`, 'task_1', 'art_1_0', SECRET), false);
  assert.equal(await verifyArtifactAccess(a, 'task_1', 'art_1_0', 'other-secret'), false);
  assert.equal(await verifyArtifactAccess(a, 'task_1', 'a/b', SECRET), false);
  assert.equal(await issueArtifactAccess('', 'art_1_0', SECRET), '');
});

await ta('capability query parsing rejects duplicates and oversized values', () => {
  const one = readArtifactAccess(new Request(`http://gw.test/x?${ARTIFACT_ACCESS_PARAM}=abc`));
  assert.deepEqual(one, { present: true, value: 'abc', invalid: false });
  const dup = readArtifactAccess(new Request(`http://gw.test/x?${ARTIFACT_ACCESS_PARAM}=a&${ARTIFACT_ACCESS_PARAM}=b`));
  assert.equal(dup.invalid, true);
  const big = readArtifactAccess(new Request(`http://gw.test/x?${ARTIFACT_ACCESS_PARAM}=${'a'.repeat(129)}`));
  assert.equal(big.invalid, true);
  assert.equal(readArtifactAccess(new Request('http://gw.test/x')).present, false);
});

await ta('content_url carries the capability and no secret material', async () => {
  const url = await signedContentUrl('http://gw.test', 'task_1', 'art_1_0', SECRET);
  assert.match(url, /^http:\/\/gw\.test\/v1\/tasks\/task_1\/artifacts\/art_1_0\/content\?access=/);
  assert.equal(url.includes(SECRET), false);
});

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* integration skipped */ }

function makeD1() {
  const sqlite = new DatabaseSync(':memory:');
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    async first() {
      const row = sqlite.prepare(sql).get(...args);
      return row === undefined ? null : { ...row };
    },
    async all() { return { results: sqlite.prepare(sql).all(...args).map((r) => ({ ...r })) }; },
    async run() {
      const info = sqlite.prepare(sql).run(...args);
      return { meta: { changes: Number(info.changes) } };
    },
  });
  return {
    prepare: (sql) => stmt(sql),
    async batch(stmts) {
      const out = [];
      sqlite.exec('BEGIN');
      try { for (const s of stmts) out.push(await s.run()); sqlite.exec('COMMIT'); }
      catch (e) { sqlite.exec('ROLLBACK'); throw e; }
      return out;
    },
    execRaw: (sql) => sqlite.exec(sql),
  };
}

async function seededWorld() {
  const DB = makeD1();
  DB.execRaw(src('schema.sql'));
  const user = await db.createUser(DB, { username: 'gap001', password_hash: 'x', quota: 10_000_000 });
  const other = await db.createUser(DB, { username: 'other', password_hash: 'x', quota: 10_000_000 });
  const { record: token, key } = await db.createToken(DB, user.id, {
    name: 'tk', remain_quota: -1, unlimited_quota: true, model_limits: '', allow_ips: '',
  });
  const { key: otherKey } = await db.createToken(DB, other.id, {
    name: 'ot', remain_quota: -1, unlimited_quota: true, model_limits: '', allow_ips: '',
  });
  return { DB, user, token, key, otherKey };
}

const ctx = { waitUntil() {}, passThroughOnException() {} };
function request(method, url, { body, key } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (key) headers.authorization = `Bearer ${key}`;
  return new Request(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}
const fetchWorker = (env, req) => worker.fetch(req, env, ctx);

if (!DatabaseSync) {
  console.log('  SKIP - node:sqlite is unavailable; integration parts skipped');
} else {
  console.log('== Worker entry: create / query / poll / artifacts / video ==');

  const w = await seededWorld();
  const env = { DB: w.DB, JWT_SECRET: SECRET };

  let taskId;
  await ta('POST /v1/tasks/{key} reaches the wired task branch', async () => {
    const r = await fetchWorker(env, request('POST', 'http://gw.test/v1/tasks/openai_video', {
      key: w.key, body: { model: 'sora-2', prompt: 'cat', seconds: 4 },
    }));
    assert.equal(r.status, 200, await r.clone().text());
    const body = await r.json();
    taskId = body.id;
    assert.match(taskId, /^task_/);
    assert.equal(r.headers.get('x-newapi-task-id'), taskId);
    assert.equal(body.status, 'queued'); // NOT_START/SUBMITTED -> public status
  });

  let contentUrl;
  await ta('GET /v1/tasks/{id} polls to success and exposes a signed content_url', async () => {
    const r = await fetchWorker(env, request('GET', `http://gw.test/v1/tasks/${taskId}`, { key: w.key }));
    assert.equal(r.status, 200, await r.clone().text());
    const body = await r.json();
    assert.equal(body.status, 'succeeded');
    assert.equal(body.raw_status, 'SUCCESS');
    assert.equal(body.artifacts.length, 1);
    contentUrl = body.artifacts[0].content_url;
    assert.match(contentUrl, /\?access=[A-Za-z0-9_-]{43}$/);
  });

  await ta('GET /v1/tasks/{id}/artifacts lists the same capability URL', async () => {
    const r = await fetchWorker(env, request('GET', `http://gw.test/v1/tasks/${taskId}/artifacts`, { key: w.key }));
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.task_id, taskId);
    assert.equal(body.data[0].content_url, contentUrl);
  });

  await ta('artifact GET works with a Bearer key and with no key via capability', async () => {
    const authed = await fetchWorker(env, request('GET', contentUrl, { key: w.key }));
    assert.equal(authed.status, 200);
    assert.equal((await authed.arrayBuffer()).byteLength, 24); // offline echo MP4
    const anonymous = await fetchWorker(env, new Request(contentUrl));
    assert.equal(anonymous.status, 200, await anonymous.clone().text());
    assert.equal((await anonymous.arrayBuffer()).byteLength, 24);
  });

  await ta('HEAD /artifacts/{id}/content mirrors GET without a body', async () => {
    const head = await fetchWorker(env, new Request(contentUrl, { method: 'HEAD' }));
    assert.equal(head.status, 200, await head.clone().text());
    assert.equal(head.body, null);
    assert.equal(head.headers.get('content-type'), 'video/mp4');
  });

  await ta('invalid capability is 404 even when a valid Bearer key is present', async () => {
    const bad = contentUrl.replace(/access=[^&]+/, 'access=tampered');
    const r = await fetchWorker(env, request('GET', bad, { key: w.key }));
    assert.equal(r.status, 404);
    assert.equal(r.headers.get('cache-control'), 'private, no-store');
  });

  await ta('another user cannot read a task with a normal Bearer key', async () => {
    const r = await fetchWorker(env, request('GET', `http://gw.test/v1/tasks/${taskId}`, { key: w.otherKey }));
    assert.equal(r.status, 404);
  });

  let videoId;
  await ta('POST /v1/video/generations + GET /v1/video/generations/{id} are wired', async () => {
    const r = await fetchWorker(env, request('POST', 'http://gw.test/v1/video/generations', {
      key: w.key, body: { model: 'sora-2', prompt: 'cat', seconds: 4 },
    }));
    assert.equal(r.status, 200, await r.clone().text());
    videoId = (await r.json()).task_id;
    assert.match(String(videoId), /^task_/);
    const q = await fetchWorker(env, request('GET', `http://gw.test/v1/video/generations/${videoId}`, { key: w.key }));
    assert.equal(q.status, 200, await q.clone().text());
    const body = await q.json();
    assert.equal(body.code, 'success');
    assert.equal(body.data.status, 'SUCCESS');
    assert.equal(body.data.progress, '100%');
    assert.match(body.data.content_url, /\?access=/);
  });

  await ta('POST /v1/videos/{id}/remix inherits the completed parent', async () => {
    const r = await fetchWorker(env, request('POST', `http://gw.test/v1/videos/${videoId}/remix`, {
      key: w.key, body: { prompt: 'bigger cat' },
    }));
    assert.equal(r.status, 200, await r.clone().text());
    const child = await r.json();
    assert.match(child.id, /^task_/);
    const row = await store.getTask(w.DB, child.id);
    assert.equal(row.parent_task_id, videoId);
    assert.equal(row.action, 'remix');
  });

  console.log('== injected polling: status transitions and timeout status ==');

  const s = await seededWorld();
  const senv = {
    DB: s.DB, JWT_SECRET: SECRET, UPSTREAM_BASE_URL: 'https://up.test',
    UPSTREAM_API_KEY: 'up-key', TASK_QUERY_REFRESH_SEC: '0', TASK_TIMEOUT_SEC: '60',
  };
  const auth = {
    token: s.token, user: s.user,
    pricingCfg: { maps: defaultPricingMaps() },
    groupCtx: { ok: true, group: 'default', ratio: 1 },
  };
  let clock = 1_800_000_000;
  let answer = () => new Response(JSON.stringify({ id: 'up-1', status: 'queued' }), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
  const deps = {
    now: () => clock,
    fetch: async () => answer(),
  };
  const call = async (method, path, body) => routeTaskRequest(
    request(method, `http://gw.test${path}`, { body }), senv, ctx, { auth, deps, requestId: 'gap001' }
  );

  const submit = async (prompt) => {
    const r = await call('POST', '/v1/tasks/openai_video', {
      model: 'sora-2', prompt, seconds: 4,
    });
    assert.equal(r.status, 200, await r.clone().text());
    return (await r.json()).id;
  };
  const statusOf = async (id) => {
    const r = await call('GET', `/v1/tasks/${id}`);
    assert.equal(r.status, 200, await r.clone().text());
    return r.json();
  };

  await ta('queued -> running -> success via on-demand refresh', async () => {
    const id = await submit('queued then running then done');
    answer = () => new Response(JSON.stringify({ id: 'up-1', status: 'in_progress', progress: 40 }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
    clock += 10;
    let body = await statusOf(id);
    assert.equal(body.raw_status, 'IN_PROGRESS');
    assert.equal(body.progress, 40);
    clock += 10;
    answer = () => new Response(JSON.stringify({
      id: 'up-1', status: 'completed', url: 'https://cdn.test/v.mp4',
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    body = await statusOf(id);
    assert.equal(body.raw_status, 'SUCCESS');
    assert.equal(body.status, 'succeeded');
    assert.equal(body.artifacts.length, 1);
    assert.equal((await statusOf(id)).raw_status, 'SUCCESS'); // terminal is stable
  });

  await ta('upstream failure moves the task to FAILURE with a reason', async () => {
    const id = await submit('fails');
    answer = () => new Response(JSON.stringify({
      id: 'up-2', status: 'failed', error: { message: 'blocked by moderation' },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    clock += 10;
    const body = await statusOf(id);
    assert.equal(body.raw_status, 'FAILURE');
    assert.equal(body.status, 'failed');
    assert.match(body.error.message, /blocked by moderation/);
  });

  await ta('timeout is reflected as terminal FAILURE without polling the provider again', async () => {
    answer = () => new Response(JSON.stringify({ id: 'up-3', status: 'queued' }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
    const id = await submit('times out');
    let polls = 0;
    answer = () => {
      polls += 1;
      return new Response(JSON.stringify({ id: 'up-3', status: 'in_progress' }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    };
    const pollsBefore = polls;
    clock += 61;
    const body = await statusOf(id);
    assert.equal(body.raw_status, 'FAILURE');
    assert.match(body.error.message, /timed out/);
    assert.equal(polls, pollsBefore); // timeout short-circuits before any provider poll
  });
}

console.log(`\nGAP-001 wiring: ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
