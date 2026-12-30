// Unit + integration tests for iteration D (tasks & video).
//   node tests/test_tasks_video.mjs
//
// Part 1 is pure logic (protocol, video pricing, routing table).
// Part 2 drives the real engine (src/tasks/service.js + routes.js + the shared
// billing/db modules) against an in-memory SQLite database exposed through a
// minimal D1-shaped shim (node:sqlite, Node >= 22.5) with an injected fetch and
// clock. If node:sqlite is unavailable, part 2 is reported as SKIPPED.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  TASK_STATUS, BILLING_STATE, LOG_TYPE_REFUND, mapUpstreamStatus, parseProgress,
  parseUpstreamTask, publicStatus, taskConfig, nextPollDelay, newTaskId, artifactIdFor,
  isValidTaskId, boundedJson, taskView, ECHO_MP4_BYTES,
} from '../src/tasks/protocol.js';
import {
  normalizeVideoRequest, planVideoCharge, videoSizeRatio, isKnownVideoModel, buildVideoSubmit,
  videoPollPath, videoArtifacts, videoWireFor, videoChannelSelectOptions, videoObject,
  videoGenerationView, WIRE_OPENAI_VIDEOS, WIRE_NEWAPI_VIDEO, CHANNEL_TYPE_SORA,
  MAX_VIDEO_SECONDS, MAX_VIDEO_PROMPT_CHARS, VIDEO_TASK_PLUGIN,
} from '../src/video/video.js';
import { getTaskPlugin, taskPluginKeys } from '../src/tasks/plugins.js';
import { IMAGE_TASK_PLUGIN } from '../src/tasks/image_plugin.js';
import { VEO_TASK_PLUGIN } from '../src/tasks/veo.js';
import { VENDOR_TASK_PLUGINS } from '../src/tasks/vendors/index.js';
import { matchTaskRoute, routeTaskRequest } from '../src/tasks/routes.js';
import * as store from '../src/tasks/store.js';
import { submitTask, refreshTask, pollDueTasks, failTask } from '../src/tasks/service.js';
import { defaultPricingMaps, OPTION_MODEL_PRICE } from '../src/model_pricing.js';
import * as db from '../src/db.js';

const here = dirname(fileURLToPath(import.meta.url));

let pass = 0, fail = 0, skipped = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e)); }
}

// ======================================================================
console.log('== task protocol ==');

t('provider status words map onto the upstream TaskStatus set', () => {
  assert.equal(mapUpstreamStatus('queued'), TASK_STATUS.QUEUED);
  assert.equal(mapUpstreamStatus('pending'), TASK_STATUS.QUEUED);
  assert.equal(mapUpstreamStatus('in_progress'), TASK_STATUS.IN_PROGRESS);
  assert.equal(mapUpstreamStatus('IN_PROGRESS'), TASK_STATUS.IN_PROGRESS);
  assert.equal(mapUpstreamStatus('processing'), TASK_STATUS.IN_PROGRESS);
  assert.equal(mapUpstreamStatus('completed'), TASK_STATUS.SUCCESS);
  assert.equal(mapUpstreamStatus('SUCCESS'), TASK_STATUS.SUCCESS);
  assert.equal(mapUpstreamStatus('failed'), TASK_STATUS.FAILURE);
  assert.equal(mapUpstreamStatus('FAILURE'), TASK_STATUS.FAILURE);
  assert.equal(mapUpstreamStatus('cancelled'), TASK_STATUS.FAILURE);
  assert.equal(mapUpstreamStatus('NOT_START'), TASK_STATUS.SUBMITTED);
});

t('unknown status words never complete or fail a task', () => {
  for (const bad of ['', 'weird', null, undefined, 42, {}]) {
    assert.equal(mapUpstreamStatus(bad), '', JSON.stringify(bad));
  }
});

t('progress accepts numbers, percent strings and fractions', () => {
  assert.equal(parseProgress(42), 42);
  assert.equal(parseProgress('42'), 42);
  assert.equal(parseProgress('42%'), 42);
  assert.equal(parseProgress(0.5), 50);
  assert.equal(parseProgress(250), 100);
  assert.equal(parseProgress(-3), 0);
  assert.equal(parseProgress('abc'), null);
  assert.equal(parseProgress(undefined), null);
});

t('parseUpstreamTask reads the OpenAI video object', () => {
  const p = parseUpstreamTask({ id: 'video_1', object: 'video', status: 'in_progress', progress: 37 });
  assert.equal(p.id, 'video_1');
  assert.equal(p.status, TASK_STATUS.IN_PROGRESS);
  assert.equal(p.progress, 37);
  assert.equal(p.softError, '');
});

t('parseUpstreamTask reads the new-api envelope and result url', () => {
  const p = parseUpstreamTask({
    code: 'success', message: '',
    data: { task_id: 't-9', status: 'SUCCESS', progress: '100%', url: 'https://cdn.test/v.mp4' },
  });
  assert.equal(p.id, 't-9');
  assert.equal(p.status, TASK_STATUS.SUCCESS);
  assert.equal(p.progress, 100);
  assert.deepEqual(p.urls, ['https://cdn.test/v.mp4']);
});

t('parseUpstreamTask extracts failure reasons', () => {
  assert.equal(parseUpstreamTask({ id: 'v', status: 'failed', error: { message: 'moderation' } }).error, 'moderation');
  assert.equal(parseUpstreamTask({ data: { task_id: 'v', status: 'FAILURE', fail_reason: 'nsfw' } }).error, 'nsfw');
});

t('parseUpstreamTask flags a 200 + error envelope as a soft error', () => {
  assert.equal(parseUpstreamTask({ error: { message: 'quota exceeded' } }).softError, 'quota exceeded');
  assert.equal(parseUpstreamTask({ code: 'fail', message: 'no channel' }).softError, 'no channel');
  assert.equal(parseUpstreamTask(null).id, '');
  assert.equal(parseUpstreamTask([]).status, '');
});

t('non-http urls are never collected as artifacts', () => {
  const p = parseUpstreamTask({ id: 'v', status: 'completed', url: 'javascript:alert(1)', video_url: 'file:///etc/passwd' });
  assert.deepEqual(p.urls, []);
});

t('config defaults and clamps', () => {
  const d = taskConfig({});
  assert.equal(d.timeoutSec, 3600);
  assert.equal(d.pollIntervalSec, 15);
  assert.equal(d.pollBatch, 20);
  assert.equal(taskConfig({ TASK_TIMEOUT_SEC: '5' }).timeoutSec, 60);
  assert.equal(taskConfig({ TASK_POLL_BATCH: '9999' }).pollBatch, 40);
  assert.equal(taskConfig({ TASK_TIMEOUT_SEC: 'abc' }).timeoutSec, 3600);
});

t('poll delay backs off linearly and is capped', () => {
  const cfg = taskConfig({});
  assert.equal(nextPollDelay(0, cfg), 15);
  assert.equal(nextPollDelay(10, cfg), 30);
  assert.equal(nextPollDelay(1000, cfg), 60);
});

t('ids are well formed and artifact ids are deterministic', () => {
  const id = newTaskId();
  assert.match(id, /^task_[0-9a-f]{32}$/);
  assert.equal(isValidTaskId(id), true);
  assert.equal(isValidTaskId('a/b'), false);
  assert.equal(isValidTaskId(''), false);
  assert.equal(artifactIdFor(id, 0), artifactIdFor(id, 0));
  assert.notEqual(artifactIdFor(id, 0), artifactIdFor(id, 1));
});

t('boundedJson never stores an oversized provider payload', () => {
  const big = boundedJson({ blob: 'x'.repeat(50000) });
  assert.equal(JSON.parse(big).truncated, true);
  assert.equal(boundedJson({ a: 1 }), '{"a":1}');
});

t('public task view hides provider internals', () => {
  const view = taskView({
    task_id: 'task_x', platform: 'openai_video', action: 'generate', model_name: 'sora-2',
    status: TASK_STATUS.FAILURE, progress: 10, fail_reason: 'boom', quota: 5, refunded_quota: 5,
    billing_state: BILLING_STATE.REFUNDED, properties: '{"seconds":4}', upstream_task_id: 'secret',
    channel_id: 9, created_at: 1,
  }, [{ artifact_id: 'art_x_0', task_id: 'task_x', kind: 'video', content_type: 'video/mp4', url: 'https://provider.test/raw' }], 'https://gw.test');
  assert.equal(view.status, 'failed');
  assert.equal(view.error.message, 'boom');
  assert.equal(publicStatus(TASK_STATUS.SUBMITTED), 'queued');
  const text = JSON.stringify(view);
  assert.equal(text.includes('secret'), false);
  assert.equal(text.includes('provider.test'), false);
  assert.equal(view.artifacts[0].url, 'https://gw.test/v1/tasks/task_x/artifacts/art_x_0/content');
});

// ======================================================================
console.log('== video request normalisation ==');

t('minimal sora request defaults to 4 seconds', () => {
  const r = normalizeVideoRequest({ model: 'sora-2', prompt: 'a cat' });
  assert.equal(r.ok, true);
  assert.equal(r.seconds, 4);
  assert.equal(r.secondsDeclared, false);
  assert.equal(r.size, '');
});

t('seconds accepts the OpenAI string form and new-api duration', () => {
  assert.equal(normalizeVideoRequest({ model: 'sora-2', prompt: 'x', seconds: '8' }).seconds, 8);
  assert.equal(normalizeVideoRequest({ model: 'sora-2', prompt: 'x', seconds: 12 }).seconds, 12);
  assert.equal(normalizeVideoRequest({ model: 'kling-v1', prompt: 'x', duration: 5 }).seconds, 5);
  assert.equal(normalizeVideoRequest({ model: 'kling-v1', prompt: 'x' }).seconds, 0);
});

t('invalid input is rejected before any money moves', () => {
  const bad = [
    null, [], 'x',
    { prompt: 'x' },
    { model: 'sora-2' },
    { model: 'sora-2', prompt: '   ' },
    { model: 'sora-2', prompt: 5 },
    { model: 'sora-2', prompt: 'a'.repeat(MAX_VIDEO_PROMPT_CHARS + 1) },
    { model: 'sora-2', prompt: 'x', seconds: 0 },
    { model: 'sora-2', prompt: 'x', seconds: -4 },
    { model: 'sora-2', prompt: 'x', seconds: 1.5 },
    { model: 'sora-2', prompt: 'x', seconds: MAX_VIDEO_SECONDS + 1 },
    { model: 'sora-2', prompt: 'x', seconds: 'eight' },
    { model: 'sora-2', prompt: 'x', size: 'huge' },
    { model: 'sora-2', prompt: 'x', size: 720 },
    { model: 'sora-2', prompt: 'x', n: 2 },
  ];
  for (const b of bad) assert.equal(normalizeVideoRequest(b).ok, false, JSON.stringify(b)?.slice(0, 80));
});

t('remix inherits model, duration and size from the source video', () => {
  const parent = { model_name: 'sora-2', properties: '{"seconds":8,"size":"1280x720"}' };
  const r = normalizeVideoRequest({ prompt: 'make it night' }, { action: 'remix', parent });
  assert.equal(r.ok, true);
  assert.equal(r.model, 'sora-2');
  assert.equal(r.seconds, 8);
  assert.equal(r.size, '1280x720');
  assert.equal(normalizeVideoRequest({ prompt: 'x' }, { action: 'remix' }).ok, false);
  assert.equal(normalizeVideoRequest({ prompt: '' }, { action: 'remix', parent }).ok, false);
  assert.equal(normalizeVideoRequest({ model: 'sora-2', prompt: 'x' }, { action: 'explode' }).ok, false);
});

// ======================================================================
console.log('== video billing ==');

const cfg = { maps: defaultPricingMaps() };

t('sora-2 bills per second: 0.1 USD x 500000 x 4s = 200000', () => {
  const p = planVideoCharge({ model: 'sora-2', seconds: 4, cfg });
  assert.equal(p.ok, true);
  assert.equal(p.quota, 200000);
  assert.equal(p.per_second, true);
  assert.equal(p.billed_seconds, 4);
  assert.equal(planVideoCharge({ model: 'sora-2', seconds: 12, cfg }).quota, 600000);
});

t('group ratio multiplies the charge', () => {
  assert.equal(planVideoCharge({ model: 'sora-2', seconds: 4, groupRatio: 0.5, cfg }).quota, 100000);
  assert.equal(planVideoCharge({ model: 'sora-2', seconds: 4, groupRatio: 0, cfg }).quota, 0);
});

t('sora-2-pro large canvas uses the 1.666667 size ratio', () => {
  assert.equal(videoSizeRatio({ model: 'sora-2-pro', size: '1792x1024' }), 1.666667);
  assert.equal(videoSizeRatio({ model: 'sora-2', size: '1792x1024' }), 1);
  const base = planVideoCharge({ model: 'sora-2-pro', seconds: 4, size: '1280x720', cfg }).quota;
  const large = planVideoCharge({ model: 'sora-2-pro', seconds: 4, size: '1792x1024', cfg }).quota;
  assert.equal(base, 600000);
  assert.equal(large, Math.round(0.3 * 500000 * 4 * 1.666667));
});

t('unpriced and ratio-only models fail closed', () => {
  const p = planVideoCharge({ model: 'mystery-video', seconds: 4, cfg });
  assert.equal(p.ok, false);
  assert.equal(p.code, 'MODEL_PRICE_NOT_CONFIGURED');
  // gpt-4o-mini has a ModelRatio but no ModelPrice: not a video model.
  assert.equal(planVideoCharge({ model: 'gpt-4o-mini', seconds: 4, cfg }).ok, false);
  assert.equal(isKnownVideoModel('sora-2', cfg), true);
  assert.equal(isKnownVideoModel('mystery-video', cfg), false);
});

t('administrator ModelPrice overrides the default and prices per-call models', () => {
  const maps = defaultPricingMaps();
  maps[OPTION_MODEL_PRICE] = { ...maps[OPTION_MODEL_PRICE], 'sora-2': 0.2, 'kling-v1': 0.5 };
  const custom = { maps };
  assert.equal(planVideoCharge({ model: 'sora-2', seconds: 4, cfg: custom }).quota, 400000);
  const perCall = planVideoCharge({ model: 'kling-v1', seconds: 10, cfg: custom });
  assert.equal(perCall.quota, 250000); // seconds do not multiply a per-call model
  assert.equal(perCall.per_second, false);
});

t('a billable task is never free and never overflows', () => {
  const maps = defaultPricingMaps();
  maps[OPTION_MODEL_PRICE] = { ...maps[OPTION_MODEL_PRICE], tiny: 1e-9, huge: 1e6 };
  assert.equal(planVideoCharge({ model: 'tiny', cfg: { maps } }).quota, 1);
  assert.ok(planVideoCharge({ model: 'huge', groupRatio: 1e9, cfg: { maps } }).quota <= 1e15);
});

// ======================================================================
console.log('== video upstream wire ==');

t('wire is chosen by channel type and model family', () => {
  assert.equal(videoWireFor({ type: CHANNEL_TYPE_SORA }, 'anything'), WIRE_OPENAI_VIDEOS);
  assert.equal(videoWireFor({ type: 1 }, 'sora-2'), WIRE_OPENAI_VIDEOS);
  assert.equal(videoWireFor({ type: 1 }, 'kling-v1'), WIRE_NEWAPI_VIDEO);
  assert.equal(videoWireFor(null, 'veo-3'), WIRE_NEWAPI_VIDEO);
});

t('video channels include Sora but still exclude other native types', () => {
  const opts = videoChannelSelectOptions();
  assert.equal(opts.excludeTypes.includes(CHANNEL_TYPE_SORA), false);
  assert.equal(opts.excludeTypes.includes(14), true);
  assert.equal(opts.excludeTypes.includes(24), true);
});

t('OpenAI videos submit sends seconds as a string and maps the model', () => {
  const norm = normalizeVideoRequest({ model: 'sora-2', prompt: 'cat', seconds: 8, size: '1280x720' });
  const sub = buildVideoSubmit({
    wire: WIRE_OPENAI_VIDEOS, action: 'generate', norm, upstreamModel: 'sora-2-2025',
    body: { model: 'sora-2', prompt: 'cat', seconds: 8, size: '1280x720', duration: 8, extra: true },
  });
  assert.equal(sub.path, '/v1/videos');
  assert.equal(sub.body.model, 'sora-2-2025');
  assert.equal(sub.body.seconds, '8');
  assert.equal(sub.body.size, '1280x720');
  assert.equal(sub.body.extra, true);
  assert.equal('duration' in sub.body, false);
});

t('new-api submit and remix paths', () => {
  const norm = normalizeVideoRequest({ model: 'kling-v1', prompt: 'cat', duration: 5 });
  const sub = buildVideoSubmit({ wire: WIRE_NEWAPI_VIDEO, action: 'generate', norm, upstreamModel: 'kling-v1', body: { model: 'kling-v1', prompt: 'cat', duration: 5 } });
  assert.equal(sub.path, '/v1/video/generations');
  assert.equal(sub.body.duration, 5);
  const remix = buildVideoSubmit({ wire: WIRE_OPENAI_VIDEOS, action: 'remix', norm: { prompt: 'night' }, parentUpstreamId: 'video a/b' });
  assert.equal(remix.path, '/v1/videos/video%20a%2Fb/remix');
  assert.deepEqual(remix.body, { prompt: 'night' });
  assert.equal(videoPollPath({ wire: WIRE_OPENAI_VIDEOS, upstreamTaskId: 'v1' }), '/v1/videos/v1');
  assert.equal(videoPollPath({ wire: WIRE_NEWAPI_VIDEO, upstreamTaskId: 'v1' }), '/v1/video/generations/v1');
});

t('artifacts: provider url wins, OpenAI videos falls back to authenticated /content', () => {
  const direct = videoArtifacts({ wire: WIRE_NEWAPI_VIDEO, parsed: { urls: ['https://cdn.test/a.mp4'] }, base: 'https://up.test', upstreamTaskId: 'v1' });
  assert.equal(direct.length, 1);
  assert.equal(direct[0].auth_required, 0);
  const authed = videoArtifacts({ wire: WIRE_OPENAI_VIDEOS, parsed: { urls: [] }, base: 'https://up.test/', upstreamTaskId: 'v1' });
  assert.equal(authed[0].url, 'https://up.test/v1/videos/v1/content');
  assert.equal(authed[0].auth_required, 1);
  assert.deepEqual(videoArtifacts({ wire: WIRE_NEWAPI_VIDEO, parsed: { urls: [] }, base: 'https://up.test', upstreamTaskId: 'v1' }), []);
});

t('client views', () => {
  const task = {
    task_id: 'task_a', action: 'generate', model_name: 'sora-2', status: TASK_STATUS.SUCCESS, progress: 100,
    submit_time: 10, finish_time: 20, properties: '{"seconds":4,"size":"1280x720"}', quota: 200000,
  };
  const obj = videoObject(task);
  assert.equal(obj.object, 'video');
  assert.equal(obj.status, 'completed');
  assert.equal(obj.seconds, '4');
  assert.equal(obj.task_id, 'task_a');
  const view = videoGenerationView(task, [{ artifact_id: 'art_a_0' }], 'https://gw.test');
  assert.equal(view.code, 'success');
  assert.equal(view.data.status, 'SUCCESS');
  assert.equal(view.data.progress, '100%');
  assert.equal(view.data.url, 'https://gw.test/v1/tasks/task_a/artifacts/art_a_0/content');
  assert.equal(videoObject({ ...task, status: TASK_STATUS.FAILURE, fail_reason: 'x' }).error.message, 'x');
});

// ======================================================================
console.log('== plugins + routing table ==');

t('plugin registry', () => {
  assert.equal(getTaskPlugin('openai_video'), VIDEO_TASK_PLUGIN);
  assert.equal(getTaskPlugin('video'), VIDEO_TASK_PLUGIN);
  assert.equal(getTaskPlugin('OPENAI_VIDEO'), VIDEO_TASK_PLUGIN);
  // GAP-003 registered the image and responses owners alongside video.
  assert.equal(getTaskPlugin('openai_image'), IMAGE_TASK_PLUGIN);
  assert.equal(getTaskPlugin('openai_responses'), VEO_TASK_PLUGIN);
  assert.equal(getTaskPlugin('google_veo'), VEO_TASK_PLUGIN);
  assert.equal(getTaskPlugin(''), null);
  assert.deepEqual(taskPluginKeys(), [
    'openai_video', 'openai_image', 'google_veo',
    ...VENDOR_TASK_PLUGINS.map((plugin) => plugin.key),
  ]);
});

t('route matcher covers every iteration-D path and nothing else', () => {
  assert.equal(matchTaskRoute('/v1/tasks/openai_video').kind, 'task');
  assert.equal(matchTaskRoute('/v1/tasks/task_1/artifacts').kind, 'artifacts');
  const c = matchTaskRoute('/v1/tasks/task_1/artifacts/art_1_0/content');
  assert.equal(c.kind, 'artifact_content');
  assert.equal(c.id, 'task_1');
  assert.equal(c.artifactId, 'art_1_0');
  assert.equal(matchTaskRoute('/v1/video/generations').kind, 'video_generations');
  assert.equal(matchTaskRoute('/v1/video/generations/task_1').id, 'task_1');
  assert.equal(matchTaskRoute('/v1/videos').kind, 'videos');
  assert.equal(matchTaskRoute('/v1/videos/task_1').kind, 'video');
  assert.equal(matchTaskRoute('/v1/videos/task_1/content').kind, 'video_content');
  assert.equal(matchTaskRoute('/v1/videos/task_1/remix').kind, 'video_remix');
  assert.equal(matchTaskRoute('/v1/videos/task_1/remix/').kind, 'video_remix');
  for (const other of ['/v1/chat/completions', '/v1/models', '/v1/tasks', '/v1/images/generations',
    '/api/task/1', '/v1/video', '/v1/videos/a/b/c', '/v1/tasks/a/artifacts/b', '/']) {
    assert.equal(matchTaskRoute(other), null, other);
  }
});

t('schema.sql and the embedded statements are identical', () => {
  const norm = (s) => s.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim();
  const file = readFileSync(join(here, '..', 'src', 'tasks', 'schema.sql'), 'utf8');
  const fromFile = file.split(';').map(norm).filter(Boolean);
  // GAP-002: additive ALTER TABLE statements are applied one-by-one by the
  // store (not re-runnable), so they sit between CREATEs in the file.
  const embedded = store.TASK_SCHEMA_STATEMENTS.map(norm);
  const alters = fromFile.filter((s) => /^ALTER TABLE/i.test(s));
  assert.ok(alters.length >= 1 && alters.every((s) => /poll_failures/i.test(s)));
  assert.deepEqual(fromFile.filter((s) => !/^ALTER TABLE/i.test(s)), embedded);
});

// ======================================================================
// Part 2: engine against SQLite through a D1-shaped shim.

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { DatabaseSync = null; }

function makeD1() {
  const sqlite = new DatabaseSync(':memory:');
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    async first() {
      const row = sqlite.prepare(sql).get(...args);
      return row === undefined ? null : { ...row };
    },
    async all() {
      return { results: sqlite.prepare(sql).all(...args).map((r) => ({ ...r })) };
    },
    async run() {
      const info = sqlite.prepare(sql).run(...args);
      return { meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
    },
  });
  return {
    prepare: (sql) => stmt(sql),
    async batch(stmts) {
      const out = [];
      sqlite.exec('BEGIN');
      try {
        for (const s of stmts) out.push(await s.run());
        sqlite.exec('COMMIT');
      } catch (e) {
        sqlite.exec('ROLLBACK');
        throw e;
      }
      return out;
    },
    execRaw: (sql) => sqlite.exec(sql),
  };
}

const jsonResponse = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json', ...headers },
});

async function integration() {
  console.log('== engine (SQLite-backed D1 shim) ==');
  const DB = makeD1();
  DB.execRaw(readFileSync(join(here, '..', 'schema.sql'), 'utf8'));

  const START_QUOTA = 10_000_000;
  const user = await db.createUser(DB, { username: 'tasker', password_hash: 'x', quota: START_QUOTA });
  const other = await db.createUser(DB, { username: 'stranger', password_hash: 'x', quota: START_QUOTA });
  const TOKEN_QUOTA = 5_000_000;
  const { record: token, key: apiKey } = await db.createToken(DB, user.id, {
    name: 'tk', remain_quota: TOKEN_QUOTA, unlimited_quota: false, model_limits: '', allow_ips: '',
  });
  const { key: otherKey } = await db.createToken(DB, other.id, {
    name: 'ot', remain_quota: -1, unlimited_quota: true, model_limits: '', allow_ips: '',
  });
  const groupCtx = { ok: true, group: 'default', ratio: 1 };
  const pricingCfg = { maps: defaultPricingMaps() };

  let clock = 1_800_000_000;
  const calls = [];
  let handler = () => jsonResponse({ error: { message: 'unexpected call' } }, 500);
  const deps = {
    now: () => clock,
    fetch: async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method || 'GET', headers: init.headers || {}, body: init.body });
      return handler(String(url), init);
    },
  };

  const wallet = async () => DB.prepare('SELECT quota, used_quota, request_count FROM users WHERE id = ?').bind(user.id).first();
  const tok = async () => DB.prepare('SELECT remain_quota, used_quota FROM tokens WHERE id = ?').bind(token.id).first();
  const logCount = async (type) => (await DB.prepare('SELECT COUNT(*) AS n FROM logs WHERE user_id = ? AND type = ?').bind(user.id, type).first()).n;
  const freshToken = async () => DB.prepare('SELECT * FROM tokens WHERE id = ?').bind(token.id).first();
  const submit = async (env, body, extra = {}) => submitTask(env, {
    plugin: VIDEO_TASK_PLUGIN, body, token: await freshToken(), user, groupCtx, pricingCfg,
    requestId: 'req', deps, ...extra,
  });

  const localEnv = { DB };
  const upEnv = { DB, UPSTREAM_BASE_URL: 'https://up.test/', UPSTREAM_API_KEY: 'up-key' };

  // ---------------- offline echo ----------------
  let localTask;
  await ta('schema is created lazily and idempotently', async () => {
    await store.ensureTaskSchema(DB);
    await store.ensureTaskSchema(DB);
    assert.equal(await store.countActiveTasks(DB), 0);
  });

  await ta('offline echo: submit charges the plan and writes one consume log', async () => {
    const r = await submit(localEnv, { model: 'sora-2', prompt: 'a cat', seconds: 4 });
    assert.equal(r.ok, true, JSON.stringify(r));
    localTask = r.task;
    assert.equal(r.charged, 200000);
    assert.equal(localTask.status, TASK_STATUS.SUBMITTED);
    assert.equal(localTask.billing_state, BILLING_STATE.CHARGED);
    assert.equal(localTask.upstream_wire, 'local');
    const w = await wallet();
    assert.equal(w.quota, START_QUOTA - 200000);
    assert.equal(w.used_quota, 200000);
    assert.equal(w.request_count, 1);
    const k = await tok();
    assert.equal(k.remain_quota, TOKEN_QUOTA - 200000);
    assert.equal(k.used_quota, 200000);
    assert.equal(await logCount(2), 1);
    assert.equal(calls.length, 0);
  });

  await ta('offline echo: first refresh completes the task with a downloadable artifact', async () => {
    const after = await refreshTask(localEnv, localTask, { deps });
    assert.equal(after.status, TASK_STATUS.SUCCESS);
    assert.equal(after.progress, 100);
    const arts = await store.listArtifacts(DB, after.task_id);
    assert.equal(arts.length, 1);
    assert.equal(arts[0].size_bytes, ECHO_MP4_BYTES.length);
    // a second refresh is a no-op (no duplicate artifact, no status change)
    const again = await refreshTask(localEnv, after, { deps });
    assert.equal(again.status, TASK_STATUS.SUCCESS);
    assert.equal((await store.listArtifacts(DB, after.task_id)).length, 1);
    const w = await wallet();
    assert.equal(w.quota, START_QUOTA - 200000); // success keeps the charge
  });

  // ---------------- admission failures ----------------
  await ta('invalid request / unpriced model / model limit never touch the wallet', async () => {
    const before = await wallet();
    assert.equal((await submit(localEnv, { model: 'sora-2' })).status, 400);
    const unpriced = await submit(localEnv, { model: 'mystery-video', prompt: 'x' });
    assert.equal(unpriced.status, 400);
    assert.equal(unpriced.code, 'MODEL_PRICE_NOT_CONFIGURED');
    const limited = await submit(localEnv, { model: 'sora-2', prompt: 'x' }, {
      token: { ...(await freshToken()), model_limits: 'gpt-4o-mini' },
    });
    assert.equal(limited.status, 403);
    assert.deepEqual(await wallet(), before);
  });

  await ta('insufficient token quota is a 429 and reserves nothing', async () => {
    const before = await tok();
    // 0.1 x 500000 x 120s = 6,000,000 > 4,800,000 remaining on the token
    const r = await submit(localEnv, { model: 'sora-2', prompt: 'x', seconds: 120 });
    assert.equal(r.ok, false);
    assert.equal(r.status, 429);
    assert.equal(r.type, 'insufficient_quota');
    assert.deepEqual(await tok(), before);
  });

  // ---------------- upstream lifecycle ----------------
  let upTask;
  await ta('upstream submit stores the provider id and charges once', async () => {
    const before = await wallet();
    handler = (url, init) => {
      assert.equal(url, 'https://up.test/v1/videos');
      assert.equal(init.headers.authorization, 'Bearer up-key');
      const sent = JSON.parse(init.body);
      assert.equal(sent.model, 'sora-2');
      assert.equal(sent.seconds, '4');
      return jsonResponse({ id: 'video_up1', object: 'video', status: 'queued', progress: 0 }, 200, { 'x-request-id': 'prov-1' });
    };
    const r = await submit(upEnv, { model: 'sora-2', prompt: 'a dog' });
    assert.equal(r.ok, true, JSON.stringify(r));
    upTask = r.task;
    assert.equal(upTask.upstream_task_id, 'video_up1');
    assert.equal(upTask.status, TASK_STATUS.QUEUED);
    assert.equal(upTask.upstream_wire, WIRE_OPENAI_VIDEOS);
    assert.equal((await wallet()).quota, before.quota - 200000);
    const log = await DB.prepare('SELECT * FROM logs WHERE user_id = ? ORDER BY id DESC LIMIT 1').bind(user.id).first();
    assert.equal(log.quota, 200000);
    assert.equal(log.upstream_request_id, 'prov-1');
    assert.ok(log.content.includes(upTask.task_id));
  });

  await ta('an on-demand refresh is throttled right after submit', async () => {
    const n = calls.length;
    const same = await refreshTask(upEnv, upTask, { deps });
    assert.equal(same.status, TASK_STATUS.QUEUED);
    assert.equal(calls.length, n);
  });

  await ta('cron poll advances progress, never moves it backwards', async () => {
    clock += 20;
    handler = (url) => {
      assert.equal(url, 'https://up.test/v1/videos/video_up1');
      return jsonResponse({ id: 'video_up1', status: 'in_progress', progress: 55 });
    };
    let s = await pollDueTasks(upEnv, { deps });
    assert.equal(s.scanned, 1);
    assert.equal(s.pending, 1);
    let row = await store.getTask(DB, upTask.task_id);
    assert.equal(row.status, TASK_STATUS.IN_PROGRESS);
    assert.equal(row.progress, 55);
    assert.ok(row.start_time > 0);
    clock += 20;
    handler = () => jsonResponse({ id: 'video_up1', status: 'queued', progress: 10 });
    await pollDueTasks(upEnv, { deps });
    row = await store.getTask(DB, upTask.task_id);
    assert.equal(row.status, TASK_STATUS.IN_PROGRESS);
    assert.equal(row.progress, 55);
  });

  await ta('a provider outage during polling is not a task failure', async () => {
    clock += 40;
    handler = () => jsonResponse({ error: { message: 'bad gateway' } }, 502);
    await pollDueTasks(upEnv, { deps });
    handler = () => { throw new Error('network down'); };
    clock += 40;
    await pollDueTasks(upEnv, { deps });
    const row = await store.getTask(DB, upTask.task_id);
    assert.equal(row.status, TASK_STATUS.IN_PROGRESS);
    assert.equal(row.billing_state, BILLING_STATE.CHARGED);
  });

  await ta('completion creates an authenticated artifact and keeps the charge', async () => {
    const before = await wallet();
    clock += 60;
    handler = () => jsonResponse({ id: 'video_up1', status: 'completed', progress: 100 });
    const s = await pollDueTasks(upEnv, { deps });
    assert.equal(s.succeeded, 1);
    const row = await store.getTask(DB, upTask.task_id);
    assert.equal(row.status, TASK_STATUS.SUCCESS);
    const arts = await store.listArtifacts(DB, row.task_id);
    assert.equal(arts.length, 1);
    assert.equal(arts[0].url, 'https://up.test/v1/videos/video_up1/content');
    assert.equal(arts[0].auth_required, 1);
    assert.deepEqual(await wallet(), before);
    upTask = row;
  });

  // ---------------- failure + refund ----------------
  await ta('provider failure refunds wallet + token exactly once and logs it', async () => {
    handler = () => jsonResponse({ id: 'video_bad', status: 'queued' });
    const before = await wallet();
    const beforeTok = await tok();
    const r = await submit(upEnv, { model: 'sora-2', prompt: 'will fail' });
    assert.equal(r.ok, true);
    assert.equal((await wallet()).quota, before.quota - 200000);
    const refundsBefore = await logCount(LOG_TYPE_REFUND);

    clock += 20;
    handler = () => jsonResponse({ id: 'video_bad', status: 'failed', error: { message: 'content policy' } });
    const s = await pollDueTasks(upEnv, { deps });
    assert.equal(s.failed, 1);
    assert.equal(s.refunded_quota, 200000);
    const row = await store.getTask(DB, r.task.task_id);
    assert.equal(row.status, TASK_STATUS.FAILURE);
    assert.equal(row.fail_reason, 'content policy');
    assert.equal(row.billing_state, BILLING_STATE.REFUNDED);
    assert.equal(row.refunded_quota, 200000);
    const w = await wallet();
    assert.equal(w.quota, before.quota);
    assert.equal(w.used_quota, before.used_quota);
    assert.deepEqual(await tok(), beforeTok);
    assert.equal(await logCount(LOG_TYPE_REFUND), refundsBefore + 1);

    // replaying the failure with the stale pre-failure row must be a no-op
    const replay = await failTask(upEnv, r.task, 'again');
    assert.equal(replay.changed, false);
    const replay2 = await failTask(upEnv, row, 'again');
    assert.equal(replay2.changed, false);
    assert.equal((await wallet()).quota, before.quota);
    assert.equal(await logCount(LOG_TYPE_REFUND), refundsBefore + 1);
  });

  await ta('timeout fails the task and refunds without calling the provider', async () => {
    handler = () => jsonResponse({ id: 'video_slow', status: 'queued' });
    const before = await wallet();
    const r = await submit(upEnv, { model: 'sora-2', prompt: 'never finishes' });
    assert.equal(r.ok, true);
    clock += taskConfig(upEnv).timeoutSec + 1;
    const n = calls.length;
    const s = await pollDueTasks(upEnv, { deps });
    assert.equal(s.failed, 1);
    assert.equal(calls.length, n);
    const row = await store.getTask(DB, r.task.task_id);
    assert.equal(row.status, TASK_STATUS.FAILURE);
    assert.equal(row.billing_state, BILLING_STATE.REFUNDED);
    // GAP-002: the shared fixed sentence (upstream "Task timed out").
    assert.ok(row.fail_reason.startsWith('Task timed out'), row.fail_reason);
    assert.equal((await wallet()).quota, before.quota);
  });

  await ta('provider rejection at submit releases the hold and logs nothing', async () => {
    const before = await wallet();
    const beforeTok = await tok();
    const consumeBefore = await logCount(2);
    handler = () => jsonResponse({ error: { message: 'invalid prompt' } }, 400);
    const r = await submit(upEnv, { model: 'sora-2', prompt: 'rejected' });
    assert.equal(r.ok, false);
    assert.equal(r.status, 400);
    assert.ok(r.passthrough.text.includes('invalid prompt'));
    assert.deepEqual(await wallet(), before);
    assert.deepEqual(await tok(), beforeTok);
    assert.equal(await logCount(2), consumeBefore);
    const row = await DB.prepare('SELECT * FROM task ORDER BY id DESC LIMIT 1').first();
    assert.equal(row.status, TASK_STATUS.FAILURE);
    assert.equal(row.billing_state, BILLING_STATE.RELEASED);
    assert.equal(row.refunded_quota, 0);
  });

  await ta('200 + error envelope and network errors are not charged either', async () => {
    const before = await wallet();
    handler = () => jsonResponse({ error: { message: 'quota exhausted' } }, 200);
    const soft = await submit(upEnv, { model: 'sora-2', prompt: 'soft' });
    assert.equal(soft.status, 502);
    handler = () => { throw new Error('connect ECONNREFUSED'); };
    const net = await submit(upEnv, { model: 'sora-2', prompt: 'net' });
    assert.equal(net.status, 502);
    assert.deepEqual(await wallet(), before);
  });

  await ta('an interrupted submit (NOT_START) is released after the grace period', async () => {
    const before = await wallet();
    const cur = await freshToken();
    // simulate: reserved + row inserted, then the isolate died
    const { reserveForRelay } = await import('../src/billing.js');
    const hold = await reserveForRelay(DB, { token: cur, user, model: 'sora-2', body: {}, groupRatio: 1, cfg: pricingCfg, quota: 200000 });
    assert.equal(hold.ok, true);
    const orphan = await store.insertTask(DB, {
      task_id: newTaskId(), platform: 'openai_video', user_id: user.id, token_id: token.id, token_name: 'tk',
      model_name: 'sora-2', upstream_wire: WIRE_OPENAI_VIDEOS, quota: 200000,
      billing_state: BILLING_STATE.RESERVED, properties: {}, next_poll_at: clock + 600, timeout_at: clock + 3600, now: clock,
    });
    assert.equal((await wallet()).quota, before.quota - 200000);
    let s = await pollDueTasks(upEnv, { deps });
    assert.equal(s.scanned, 0); // still inside the grace period
    clock += 601;
    s = await pollDueTasks(upEnv, { deps });
    assert.equal(s.failed, 1);
    const row = await store.getTask(DB, orphan.task_id);
    assert.equal(row.billing_state, BILLING_STATE.RELEASED);
    assert.equal((await wallet()).quota, before.quota);
  });

  // ---------------- HTTP surface ----------------
  const call = (env, method, path, { key = apiKey, body, headers = {} } = {}) => routeTaskRequest(
    new Request(`https://gw.test${path}`, {
      method,
      headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    }), env, { waitUntil() {} }, { deps });

  await ta('router ignores foreign paths and enforces auth / methods', async () => {
    assert.equal(await call(localEnv, 'POST', '/v1/chat/completions', { body: {} }), null);
    assert.equal((await call(localEnv, 'GET', '/v1/tasks/task_x', { key: '' })).status, 401);
    assert.equal((await call(localEnv, 'GET', '/v1/tasks/task_x', { key: 'sk-nope' })).status, 401);
    assert.equal((await call(localEnv, 'DELETE', '/v1/tasks/task_x')).status, 405);
    assert.equal((await call(localEnv, 'GET', '/v1/video/generations')).status, 405);
    assert.equal((await call(localEnv, 'POST', '/v1/tasks/not_a_plugin', { body: { model: 'x', prompt: 'y' } })).status, 404);
    // GAP-003 registered the image plugin: its request is now validated by
    // that plugin instead of falling through as an unknown key.
    assert.equal((await call(localEnv, 'POST', '/v1/tasks/openai_image', { body: { model: 'x', prompt: 'y' } })).status, 400);
    assert.equal((await call(localEnv, 'OPTIONS', '/v1/videos', { key: '' })).status, 204);
  });

  let httpTaskId;
  await ta('POST /v1/video/generations -> GET /v1/video/generations/{id} -> download', async () => {
    const res = await call(localEnv, 'POST', '/v1/video/generations', { body: { model: 'sora-2', prompt: 'http cat', seconds: '4', size: '1280x720' } });
    assert.equal(res.status, 200);
    const created = await res.json();
    assert.equal(created.object, 'video');
    assert.equal(created.status, 'queued');
    assert.equal(res.headers.get('x-newapi-task-quota'), '200000');
    assert.ok(res.headers.get('x-oneapi-request-id'));
    httpTaskId = created.task_id;

    const q = await (await call(localEnv, 'GET', `/v1/video/generations/${httpTaskId}`)).json();
    assert.equal(q.code, 'success');
    assert.equal(q.data.status, 'SUCCESS');
    assert.equal(q.data.progress, '100%');
    assert.ok(q.data.url.startsWith('https://gw.test/v1/tasks/'));

    const dl = await call(localEnv, 'GET', new URL(q.data.url).pathname);
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get('content-type'), 'video/mp4');
    const bytes = new Uint8Array(await dl.arrayBuffer());
    assert.deepEqual([...bytes], [...ECHO_MP4_BYTES]);
  });

  await ta('GET /v1/tasks/{id}, /artifacts and the OpenAI video aliases agree', async () => {
    const task = await (await call(localEnv, 'GET', `/v1/tasks/${httpTaskId}`)).json();
    assert.equal(task.object, 'task');
    assert.equal(task.status, 'succeeded');
    assert.equal(task.key, 'openai_video');
    assert.equal(task.artifacts.length, 1);
    const list = await (await call(localEnv, 'GET', `/v1/tasks/${httpTaskId}/artifacts`)).json();
    assert.equal(list.object, 'list');
    assert.equal(list.data[0].id, task.artifacts[0].id);
    const video = await (await call(localEnv, 'GET', `/v1/videos/${httpTaskId}`)).json();
    assert.equal(video.status, 'completed');
    const content = await call(localEnv, 'GET', `/v1/videos/${httpTaskId}/content`);
    assert.equal(content.status, 200);
    assert.equal((await content.arrayBuffer()).byteLength, ECHO_MP4_BYTES.length);
    assert.equal((await call(localEnv, 'GET', `/v1/tasks/${httpTaskId}/artifacts/art_missing_0/content`)).status, 404);
  });

  await ta('tasks are owner-scoped: another user gets 404 everywhere', async () => {
    for (const path of [`/v1/tasks/${httpTaskId}`, `/v1/tasks/${httpTaskId}/artifacts`,
      `/v1/video/generations/${httpTaskId}`, `/v1/videos/${httpTaskId}`, `/v1/videos/${httpTaskId}/content`]) {
      assert.equal((await call(localEnv, 'GET', path, { key: otherKey })).status, 404, path);
    }
    const remix = await call(localEnv, 'POST', `/v1/videos/${httpTaskId}/remix`, { key: otherKey, body: { prompt: 'steal' } });
    assert.equal(remix.status, 404);
  });

  await ta('POST /v1/tasks/{key} accepts the flat and the input envelope forms', async () => {
    const flat = await call(localEnv, 'POST', '/v1/tasks/openai_video', { body: { model: 'sora-2', prompt: 'flat' } });
    assert.equal(flat.status, 200);
    const a = await flat.json();
    assert.equal(a.object, 'task');
    assert.equal(a.status, 'queued');
    assert.equal(a.quota, 200000);
    const env2 = await call(localEnv, 'POST', '/v1/tasks/video', { body: { model: 'sora-2', input: { prompt: 'enveloped', seconds: 8 } } });
    const b = await env2.json();
    assert.equal(b.quota, 400000);
    assert.equal(b.input.seconds, 8);
    assert.equal((await call(localEnv, 'POST', '/v1/tasks/openai_video', { body: { model: 'sora-2', prompt: 'x', action: 'explode' } })).status, 400);
    assert.equal((await call(localEnv, 'POST', '/v1/tasks/openai_video', { body: { model: 'sora-2' } })).status, 400);
  });

  await ta('remix: completed source only, runs on the source provider job, billed as new', async () => {
    // not completed yet -> 400, nothing charged
    handler = () => jsonResponse({ id: 'video_pending', status: 'queued' });
    const pending = await submit(upEnv, { model: 'sora-2', prompt: 'pending source', seconds: 8 });
    const before = await wallet();
    const early = await call(upEnv, 'POST', `/v1/videos/${pending.task.task_id}/remix`, { body: { prompt: 'too early' } });
    assert.equal(early.status, 400);
    assert.deepEqual(await wallet(), before);

    // complete it, then remix
    clock += 20;
    handler = () => jsonResponse({ id: 'video_pending', status: 'completed' });
    await pollDueTasks(upEnv, { deps });
    let remixCall = null;
    handler = (url, init) => {
      remixCall = { url, body: JSON.parse(init.body), auth: init.headers.authorization };
      return jsonResponse({ id: 'video_remix1', status: 'queued', remixed_from_video_id: 'video_pending' });
    };
    const res = await call(upEnv, 'POST', `/v1/videos/${pending.task.task_id}/remix`, { body: { prompt: 'at night' } });
    assert.equal(res.status, 200);
    const video = await res.json();
    assert.equal(remixCall.url, 'https://up.test/v1/videos/video_pending/remix');
    assert.deepEqual(remixCall.body, { prompt: 'at night' });
    assert.equal(remixCall.auth, 'Bearer up-key');
    assert.equal(video.remixed_from_video_id, pending.task.task_id);
    assert.equal(video.model, 'sora-2');
    assert.equal(video.seconds, '8');
    assert.equal((await wallet()).quota, before.quota - 400000);
    const row = await store.getTask(DB, video.id);
    assert.equal(row.action, 'remix');
    assert.equal(row.upstream_task_id, 'video_remix1');
  });

  await ta('authenticated artifact download carries the channel key, never leaks it', async () => {
    handler = (url, init) => {
      assert.equal(url, 'https://up.test/v1/videos/video_up1/content');
      assert.equal(init.headers.authorization, 'Bearer up-key');
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '3' } });
    };
    const res = await call(upEnv, 'GET', `/v1/videos/${upTask.task_id}/content`);
    assert.equal(res.status, 200);
    assert.equal((await res.arrayBuffer()).byteLength, 3);
    const view = JSON.stringify(await (await call(upEnv, 'GET', `/v1/tasks/${upTask.task_id}`)).json());
    assert.equal(view.includes('up.test'), false);
    assert.equal(view.includes('up-key'), false);
    assert.equal(view.includes('video_up1'), false);
  });

  await ta('books balance: wallet delta equals consume logs minus refund logs', async () => {
    const w = await wallet();
    const consumed = (await DB.prepare('SELECT COALESCE(SUM(quota),0) AS q FROM logs WHERE user_id = ? AND type = 2').bind(user.id).first()).q;
    const refunded = (await DB.prepare('SELECT COALESCE(SUM(quota),0) AS q FROM logs WHERE user_id = ? AND type = ?').bind(user.id, LOG_TYPE_REFUND).first()).q;
    assert.equal(START_QUOTA - w.quota, consumed - refunded);
    assert.equal(w.used_quota, consumed - refunded);
    const k = await tok();
    assert.equal(TOKEN_QUOTA - k.remain_quota, consumed - refunded);
    assert.equal(k.used_quota, consumed - refunded);
  });
}

if (DatabaseSync) {
  await integration();
} else {
  skipped = 1;
  console.log('== engine (SQLite-backed D1 shim) ==');
  console.log('  SKIPPED - node:sqlite is not available in this Node build (needs >= 22.5)');
}

console.log(`\ntest_tasks_video: ${pass} passed, ${fail} failed${skipped ? ', integration SKIPPED' : ''}`);
if (fail > 0) process.exit(1);
