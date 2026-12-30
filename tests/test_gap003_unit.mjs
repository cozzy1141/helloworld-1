// GAP-003 mocked unit coverage. Every upstream call goes through the in-memory
// harness fetch shim: no provider, network, D1 remote or wrangler is involved.
//
//   node tests/test_gap003_unit.mjs
//
// Covers protocol reachability, task state flow, Veo create/poll/content and
// the failure paths. The full submit/query/content e2e lives in
// tests/test_gap003_e2e.mjs; this file focuses on the individual contracts.
import assert from 'node:assert/strict';
import { world, call, callTask, tick, jsonResponse, store } from './gap003/harness.mjs';
import { TASK_STATUS, BILLING_STATE, ECHO_MP4_BYTES } from '../src/tasks/protocol.js';
import { parseVeoOperation, artifactAuthHeaders, artifactFetchUrl } from '../src/tasks/wire.js';
import {
  matchTaskProtocolRoute, videoPluginFor, responsesModelClaimed, imageModelClaimed,
} from '../src/tasks/routes_gap003.js';
import {
  veoOperationView, buildVeoSubmit, normalizeVeoRequest, planVeoCharge,
} from '../src/tasks/veo.js';
import { defaultPricingMaps } from '../src/model_pricing.js';

let pass = 0; let fail = 0;
async function t(name, fn) {
  try { await fn(); pass += 1; console.log(`  ok  - ${name}`); }
  catch (e) { fail += 1; console.log(`  NOT OK - ${name} :: ${e?.message || e}`); }
}

const VEO = 'veo-3.1-generate-preview';
const OPS = `models/${VEO}/operations/op-123`;
const GEMINI_CH = { name: 'google', type: 24, key: 'gk-up', base_url: 'https://google.test', models: VEO };

console.log('== protocol reachability ==');
await t('every registered protocol operation is routable; unclaimed paths are not', () => {
  const cases = [
    ['/v1/responses', 'responses_create'],
    ['/v1/responses/resp_x', 'responses_retrieve'],
    ['/v1/videos', 'video_create'],
    ['/v1/videos/task_x', 'video_retrieve'],
    ['/v1/videos/task_x/content', 'video_content'],
    [`/v1beta/models/${VEO}:predictLongRunning`, 'veo_submit'],
    [`/v1beta/models/${VEO}/operations/task_x`, 'veo_operation'],
    ['/v1/images/generations', 'image_generate'],
    ['/v1/images/edits', 'image_edit'],
  ];
  for (const [path, kind] of cases) assert.equal(matchTaskProtocolRoute(path)?.kind, kind, path);
  for (const path of ['/v1/chat/completions', '/v1/messages', '/v1/images/variations',
    '/v1/videos/task_x/remix', '/v1beta/models/gemini-2.5-pro:generateContent']) {
    assert.equal(matchTaskProtocolRoute(path), null, path);
  }
});

await t('claim rules: only registered models/plugins take over the endpoint', () => {
  assert.equal(responsesModelClaimed(VEO), true);
  assert.equal(responsesModelClaimed('gpt-4o'), false);
  assert.equal(imageModelClaimed('gpt-image-1'), true);
  assert.equal(imageModelClaimed('dall-e-3'), false);
  assert.equal(videoPluginFor({ model: VEO }).key, 'google_veo');
  assert.equal(videoPluginFor({ model: 'sora-2' }).key, 'openai_video');
  assert.equal(videoPluginFor({ model: 'sora-2', platform: 'google' }).key, 'google_veo');
  assert.equal(videoPluginFor({ model: 'x', platform: 'nope' }), null);
});

console.log('== Veo create / poll ==');
await t('create: request shape and pricing are the upstream predictLongRunning contract', () => {
  const norm = normalizeVeoRequest({ model: VEO, prompt: 'a cat', seconds: 8, aspectRatio: '16:9' });
  assert.equal(norm.ok, true);
  const sub = buildVeoSubmit({ norm, upstreamModel: VEO });
  assert.equal(sub.path, `/v1beta/models/${VEO}:predictLongRunning`);
  assert.equal(sub.body.instances[0].prompt, 'a cat');
  assert.equal(sub.body.parameters.durationSeconds, 8);
  assert.equal(sub.body.parameters.aspectRatio, '16:9');
  const plan = planVeoCharge({ model: VEO, seconds: 8, cfg: { maps: defaultPricingMaps() } });
  assert.equal(plan.quota, Math.round(0.4 * 500000 * 8));
});

await t('poll: pending metadata, done artifacts and soft errors stay typed', () => {
  const pending = parseVeoOperation({ name: OPS, metadata: { progressPercent: 50 } });
  assert.equal(pending.status, TASK_STATUS.IN_PROGRESS);
  assert.equal(pending.progress, 50);
  assert.deepEqual(pending.urls, []);
  const done = parseVeoOperation({ name: OPS, done: true, response: { generateVideoResponse: { generatedSamples: [{ video: { uri: 'https://files.test/v.mp4' } }] } } });
  assert.equal(done.status, TASK_STATUS.SUCCESS);
  assert.deepEqual(done.urls, ['https://files.test/v.mp4']);
  const failed = parseVeoOperation({ name: OPS, error: { message: 'quota exceeded' } });
  assert.equal(failed.status, TASK_STATUS.FAILURE);
  assert.equal(failed.error, 'quota exceeded');
  assert.equal(parseVeoOperation({ contents: [] }), null);
});

await t('operation view renames the op and hides provider URLs behind the gateway', () => {
  const base = { task_id: 'task_1', status: TASK_STATUS.IN_PROGRESS, progress: 50, properties: { seconds: 8 }, data: { name: OPS }, upstream_model: VEO };
  const pending = veoOperationView(base, VEO);
  assert.equal(pending.name, `models/${VEO}/operations/task_1`);
  assert.equal(pending.done, undefined);
  assert.equal(pending.metadata.progressPercent, 50);
  assert.equal(JSON.stringify(pending).includes('op-123'), false);
  const done = veoOperationView({ ...base, status: TASK_STATUS.SUCCESS, artifacts: [{ artifact_id: 'art_1', url: 'https://files.test/v.mp4' }] }, VEO, 'https://gw.test');
  assert.equal(done.done, true);
  assert.equal(done.response.generateVideoResponse.generatedSamples[0].video.uri, 'https://gw.test/v1/tasks/task_1/artifacts/art_1/content');
  const failed = veoOperationView({ ...base, status: TASK_STATUS.FAILURE, fail_reason: 'bad prompt' }, VEO);
  assert.equal(failed.done, true);
  assert.equal(failed.error.message, 'bad prompt');
});

await t('wire rules: Google key header, host-prefixed file path, Bearer elsewhere', () => {
  assert.deepEqual(artifactAuthHeaders('gemini_veo', 'gk-up'), { 'x-goog-api-key': 'gk-up' });
  assert.deepEqual(artifactAuthHeaders('newapi_video', 'sk-up'), { authorization: 'Bearer sk-up' });
  assert.equal(artifactFetchUrl('https://files.google.test/v.mp4'), 'https://files.google.test/files.google.test/v.mp4');
});

console.log('== state flow (mocked provider) ==');
{
  let polls = 0;
  const routes = {
    [`POST /v1beta/models/${VEO}:predictLongRunning`]: () => jsonResponse({ name: OPS }),
    [`GET /v1beta/${OPS}`]: (_u, init, entry) => {
      polls += 1;
      entry.sawKey = init.headers['x-goog-api-key'];
      return polls < 2
        ? jsonResponse({ name: OPS, metadata: { progressPercent: 50 } })
        : jsonResponse({ name: OPS, done: true, response: { generateVideoResponse: { generatedSamples: [{ video: { uri: 'https://files.google.test/v.mp4' } }] } } });
    },
    'GET /files.google.test/': () => new Response(ECHO_MP4_BYTES, { status: 200, headers: { 'content-type': 'video/mp4' } }),
  };
  await t('SUBMITTED -> IN_PROGRESS -> SUCCESS, charged once, poll key injected', async () => {
    polls = 0;
    const h = await world({ routes, channels: [GEMINI_CH] });
    const sub = await (await call(h, 'POST', `/v1beta/models/${VEO}:predictLongRunning`, { body: { instances: [{ prompt: 'waves' }] } })).json();
    const id = sub.name.split('/').pop();
    assert.equal((await store.getTask(h.DB, id)).status, TASK_STATUS.SUBMITTED);
    const op1 = await (await call(h, 'GET', `/v1beta/models/${VEO}/operations/${id}`)).json();
    assert.equal(op1.metadata.progressPercent, 50);
    assert.equal((await store.getTask(h.DB, id)).status, TASK_STATUS.IN_PROGRESS);
    tick(h, 5);
    await call(h, 'GET', `/v1beta/models/${VEO}/operations/${id}`);
    const op2 = await (await call(h, 'GET', `/v1beta/models/${VEO}/operations/${id}`)).json();
    assert.equal(op2.done, true);
    const row = await store.getTask(h.DB, id);
    assert.equal(row.status, TASK_STATUS.SUCCESS);
    assert.equal(row.billing_state, BILLING_STATE.CHARGED);
    assert.equal(row.quota, Math.round(0.4 * 500000 * 8));
    const log = await h.DB.prepare('SELECT * FROM logs WHERE type = 2').first();
    assert.equal(log.other.includes('task_id'), true);
    assert.equal(h.upstream.calls.filter((c) => c.method === 'GET' && c.path.startsWith('/v1beta/')).every((c) => c.sawKey === 'gk-up'), true);
  });

  await t('content: gateway download returns the artifact bytes', async () => {
    polls = 0;
    const h = await world({ routes, channels: [GEMINI_CH] });
    const sub = await (await call(h, 'POST', `/v1beta/models/${VEO}:predictLongRunning`, { body: { instances: [{ prompt: 'waves' }] } })).json();
    const id = sub.name.split('/').pop();
    await call(h, 'GET', `/v1beta/models/${VEO}/operations/${id}`);
    await call(h, 'GET', `/v1beta/models/${VEO}/operations/${id}`);
    await call(h, 'GET', `/v1beta/models/${VEO}/operations/${id}`);
    const arts = await store.listArtifacts(h.DB, id);
    assert.equal(arts.length, 1);
    const res = await callTask(h, 'GET', `/v1/tasks/${id}/artifacts/${arts[0].artifact_id}/content`);
    assert.equal(res.status, 200);
    assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [...ECHO_MP4_BYTES]);
  });
}

console.log('== failure paths ==');
await t('no channel / upstream error / unknown operation never charge twice', async () => {
  const empty = await world({});
  const noChannel = await call(empty, 'POST', '/v1/images/generations', { body: { model: 'gpt-image-1', prompt: 'x' } });
  assert.equal(noChannel.status, 503);
  assert.equal((await empty.DB.prepare('SELECT * FROM task').all()).results.length, 0);

  const ch = { name: 'openai', type: 1, key: 'ok-up', base_url: 'https://openai.test', models: 'gpt-image-1' };
  const broken = await world({
    routes: { 'POST /v1/images/generations': () => jsonResponse({ error: { message: 'busted' } }, 500) },
    channels: [ch],
  });
  const before = (await broken.DB.prepare('SELECT * FROM users').first()).quota;
  const err = await call(broken, 'POST', '/v1/images/generations', { body: { model: 'gpt-image-1', prompt: 'x' } });
  assert.equal(err.status, 500);
  assert.match(await err.clone().text(), /busted/);
  assert.equal((await broken.DB.prepare('SELECT * FROM users').first()).quota, before);
  assert.equal((await broken.DB.prepare('SELECT status, quota, refunded_quota FROM task').first()).status, TASK_STATUS.FAILURE);

  const h = await world({ channels: [GEMINI_CH] });
  assert.equal(await call(h, 'GET', `/v1beta/models/${VEO}/operations/task_missing`), null);
  assert.equal((await call(h, 'POST', `/v1beta/models/${VEO}:predictLongRunning`, { body: { contents: [] } })), null);
  assert.equal((await call(h, 'POST', '/v1/images/generations', { body: { model: 'dall-e-3', prompt: 'x' } })), null);
});

await t('poll failure settles the task as FAILURE without charging again', async () => {
  let n = 0;
  const routes = {
    [`POST /v1beta/models/${VEO}:predictLongRunning`]: () => jsonResponse({ name: OPS }),
    [`GET /v1beta/${OPS}`]: () => { n += 1; return n < 2 ? jsonResponse({ name: OPS, metadata: { progressPercent: 10 } }) : jsonResponse({ name: OPS, error: { message: 'provider quota' } }, 200); },
  };
  const h = await world({ routes, channels: [GEMINI_CH] });
  const sub = await (await call(h, 'POST', `/v1beta/models/${VEO}:predictLongRunning`, { body: { instances: [{ prompt: 'x' }] } })).json();
  const id = sub.name.split('/').pop();
  await call(h, 'GET', `/v1beta/models/${VEO}/operations/${id}`);
  tick(h, 5);
  await call(h, 'GET', `/v1beta/models/${VEO}/operations/${id}`);
  const row = await store.getTask(h.DB, id);
  assert.equal(row.status, TASK_STATUS.FAILURE);
  assert.equal((await store.listArtifacts(h.DB, id)).length, 0);
});

console.log(`\nGAP-003 unit: ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
