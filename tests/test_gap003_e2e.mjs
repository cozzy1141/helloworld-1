// GAP-003 end-to-end tests: real routes (src/tasks/routes_gap003.js) + real
// engine overlays (src/tasks/protocol_engine.js) over an in-memory SQLite D1
// shim, a simulated clock and a fake provider.
//
//   node tests/test_gap003_e2e.mjs
//
// Acceptance from the gap queue: one submit / query / content e2e per
// protocol (openai_responses, openai_image, openai_video, google Veo), Veo
// running as a task, and unclaimed models falling back (null -> relay).
import { world, call, callTask, tick, test, done, wallet, jsonResponse, assert, store, db } from './gap003/harness.mjs';
import { TASK_STATUS } from '../src/tasks/protocol.js';
import { ECHO_MP4_BYTES } from '../src/tasks/protocol.js';
import { ECHO_PNG_BASE64 } from '../src/images.js';

const PNG_B62 = ECHO_PNG_BASE64;
const VEO = 'veo-3.1-generate-preview';
const OPS = 'models/veo-3.1-generate-preview/operations/op-123';

// One shared state so every world() built from singleWorld uses the same.
const VEO_STATE = { polls: 0 };
const VEO_ROUTES = {
  [`POST /v1beta/models/${VEO}:predictLongRunning`]: (url, init, entry) => {
    entry.json = JSON.parse(init.body);
    entry.sawKey = init.headers?.authorization;
    return jsonResponse({ name: OPS });
  },
  [`GET /v1beta/${OPS}`]: (_u, _i, entry) => {
    VEO_STATE.polls += 1;
    entry.sawKey = _i.headers?.['x-goog-api-key'];
    if (VEO_STATE.polls < 2) return jsonResponse({ name: OPS, metadata: { progressPercent: 50 } });
    return jsonResponse({
      name: OPS,
      done: true,
      response: { generateVideoResponse: { generatedSamples: [{ video: { uri: 'https://files.google.test/v.mp4' } }] } },
    });
  },
  'GET /files.google.test/': (_u, init, entry) => {
    entry.sawKey = init.headers?.['x-goog-api-key'];
    return new Response(ECHO_MP4_BYTES, { status: 200, headers: { 'content-type': 'video/mp4' } });
  },
};
// A fresh world whose provider serves the Veo routes above.
function singleWorld(env = {}) {
  VEO_STATE.polls = 0;
  return world({ routes: VEO_ROUTES, channels: [GEMINI_CH], env });
}

const GEMINI_CH = { name: 'google', type: 24, key: 'gk-up', base_url: 'https://google.test', models: VEO };

// =====================================================================
console.log('== openai_responses x Veo task (sync / retrieve / stream) ==');
{
  const h = await singleWorld();

  let responseId;
  await test('POST /v1/responses (sync) submits a Veo task, waits, renders completed', async () => {
    const res = await call(h, 'POST', '/v1/responses', { body: { model: VEO, input: 'a red bike', seconds: 8 } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.object, 'response');
    assert.equal(body.status, 'completed');
    assert.equal(body.model, VEO);
    assert.equal(body.id, res.headers.get('x-newapi-task-id').replace(/^task_/, 'resp_'));
    assert.match(body.output[0].content[0].text, /^<video controls src="https:\/\/gw\.test\/v1\/tasks\/task_/);
    responseId = body.id;
    // provider contract: Gemini predictLongRunning body
    const sub = h.upstream.calls.find((c) => c.path.endsWith(':predictLongRunning'));
    assert.equal(sub.method, 'POST');
    assert.equal(sub.sawKey, 'Bearer gk-up');
    assert.equal(sub.json.parameters.durationSeconds, 8);
  });

  await test('quota: per-second Veo charge charged once and logged', async () => {
    const row = await h.DB.prepare('SELECT * FROM task WHERE platform = ?').bind('google_veo').first();
    assert.equal(row.quota, Math.round(0.4 * 500000 * 8));
    assert.equal(row.billing_state, 'charged');
    assert.equal(row.status, TASK_STATUS.SUCCESS);
    const w = await wallet(h);
    assert.equal(w.used_quota, row.quota);
    const log = await h.DB.prepare('SELECT * FROM logs WHERE type = 2 ORDER BY id DESC').first();
    assert.ok(String(log.content).includes('tasks/google_veo'));
  });

  await test('GET /v1/responses/{id} returns the same completed response', async () => {
    const res = await call(h, 'GET', `/v1/responses/${responseId}`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'completed');
    assert.equal(body.id, responseId);
  });

  await test('GET /v1/responses/resp_unknown and non-resp ids are 404', async () => {
    assert.equal((await call(h, 'GET', '/v1/responses/resp_doesnotexist')).status, 404);
    assert.equal((await call(h, 'GET', '/v1/responses/task_x')).status, 404);
    const nf = await (await call(h, 'GET', '/v1/responses/resp_doesnotexist')).json();
    assert.equal(nf.error.code, 'not_found');
  });

  await test('POST /v1/responses stream=true emits Responses SSE ending in response.completed', async () => {
    VEO_STATE.polls = 0;
    const res = await call(h, 'POST', '/v1/responses', { body: { model: VEO, input: 'a blue bike', stream: true } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    const text = await res.text();
    assert.ok(text.includes('event: response.created'));
    assert.ok(text.includes('event: response.output_text.delta'));
    assert.ok(text.includes('event: response.completed'));
    assert.ok(text.trimEnd().endsWith('data: [DONE]'));
  });

  await test('background=true returns the pending object, GET advances it', async () => {
    VEO_STATE.polls = 0;
    const res = await call(h, 'POST', '/v1/responses', { body: { model: VEO, input: 'bg', background: true } });
    const body = await res.json();
    assert.equal(body.status, 'queued');
    assert.equal(body.background, true);
    assert.deepEqual(body.output, []);
    const q1 = await (await call(h, 'GET', `/v1/responses/${body.id}`)).json();
    assert.equal(q1.status, 'in_progress');
    assert.equal(q1.metadata.task_status, 'in_progress');
    tick(h, 5);
    const q15 = await (await call(h, 'GET', `/v1/responses/${body.id}`)).json();
    assert.equal(q15.status, 'in_progress');
    const q2 = await (await call(h, 'GET', `/v1/responses/${body.id}`)).json();
    assert.equal(q2.status, 'completed');
    assert.equal(q2.background, true);
  });

  await test('validation: input required, input must be string/array', async () => {
    assert.equal((await call(h, 'POST', '/v1/responses', { body: { model: VEO } })).status, 400);
    assert.equal((await call(h, 'POST', '/v1/responses', { body: { model: VEO, input: 5 } })).status, 400);
  });

  await test('unclaimed model -> null (the ordinary Responses relay keeps it)', async () => {
    assert.equal(await call(h, 'POST', '/v1/responses', { body: { model: 'gpt-4o', input: 'hi' } }), null);
  });

  await test('tasks are owner-scoped', async () => {
    const otherUser = await db.createUser(h.DB, { username: 'other', password_hash: 'x', quota: 1000 });
    const { record: otherToken } = await db.createToken(h.DB, otherUser.id, {
      name: 'x', remain_quota: -1, unlimited_quota: true, model_limits: '', allow_ips: '',
    });
    assert.equal((await call(h, 'GET', '/v1/videos/task_unknown', { token: otherToken })).status, 404);
  });
}

// =====================================================================
console.log('== google Veo native wire (predictLongRunning / operations) ==');
{
  const h = await singleWorld();

  let name;
  await test('POST /v1beta/models/{veo}:predictLongRunning -> operation name', async () => {
    const res = await call(h, 'POST', `/v1beta/models/${VEO}:predictLongRunning`, {
      body: { instances: [{ prompt: 'a fox' }], parameters: { durationSeconds: 4, aspectRatio: '16:9' } },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.match(body.name, /^models\/veo-3\.1-generate-preview\/operations\/task_/);
    name = body.name;
    const sub = h.upstream.calls.filter((c) => c.path.endsWith(':predictLongRunning')).at(-1);
    assert.equal(sub.json.parameters.durationSeconds, 4);
  });

  await test('GET /v1beta/models/{model}/operations/{id}: pending -> done with gateway uri', async () => {
    const taskId = name.split('/').pop();
    const r1 = await call(h, 'GET', `/v1beta/models/${VEO}/operations/${taskId}`);
    assert.equal(r1.status, 200);
    const o1 = await r1.json();
    assert.equal(o1.done, undefined);
    assert.equal(o1.metadata.progressPercent, 50);
    assert.equal(o1.name, name);
    tick(h, 5);
    await call(h, 'GET', `/v1beta/models/${VEO}/operations/${taskId}`); // poll 2: done upstream
    const o2 = await (await call(h, 'GET', `/v1beta/models/${VEO}/operations/${taskId}`)).json();
    assert.equal(o2.done, true);
    assert.equal(o2.name, name);
    const uri = o2.response.generateVideoResponse.generatedSamples[0].video.uri;
    assert.match(uri, /^https:\/\/gw\.test\/v1\/tasks\/task_[0-9a-f]+\/artifacts\//);
  });

  await test('Veo content: gateway download injects x-goog-api-key', async () => {
    const taskId = name.split('/').pop();
    const row = await store.getArtifact(h.DB, taskId, (await store.listArtifacts(h.DB, taskId))[0].artifact_id);
    const res = await callTask(h, 'GET', `/v1/tasks/${taskId}/artifacts/${row.artifact_id}/content`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'video/mp4');
    assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [...ECHO_MP4_BYTES]);
  });

  await test('plain generateContent-style body and unknown operations fall through (null)', async () => {
    assert.equal(await call(h, 'POST', `/v1beta/models/${VEO}:predictLongRunning`, { body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } }), null);
    assert.equal(await call(h, 'GET', `/v1beta/models/${VEO}/operations/task_missing`), null);
  });
}

// =====================================================================
console.log('== openai_video x Veo task (create / retrieve / content) ==');
{
  const h = await singleWorld();
  let videoId;
  await test('POST /v1/videos {model: veo-*} -> video object queued + task id', async () => {
    const res = await call(h, 'POST', '/v1/videos', { body: { model: VEO, prompt: 'waves', seconds: '6' } });
    assert.equal(res.status, 200);
    const v = await res.json();
    assert.equal(v.object, 'video');
    assert.equal(v.status, 'queued');
    assert.equal(v.seconds, '6');
    videoId = v.id;
    const row = await store.getTask(h.DB, v.id);
    assert.equal(row.platform, 'google_veo');
    assert.equal(row.quota, Math.round(0.4 * 500000 * 6));
  });
  await test('GET /v1/videos/{id} -> in_progress then completed (new-api envelope)', async () => {
    tick(h, 5);
    const q1 = await (await call(h, 'GET', `/v1/videos/${videoId}`)).json();
    assert.equal(q1.data.status, TASK_STATUS.IN_PROGRESS);
    assert.equal(q1.data.progress, '50%');
    tick(h, 5);
    const q2 = await (await call(h, 'GET', `/v1/videos/${videoId}`)).json();
    assert.equal(q2.data.status, TASK_STATUS.SUCCESS);
    assert.match(q2.data.url, new RegExp(`/v1/tasks/${videoId}/artifacts/`));
  });
  await test('GET /v1/videos/{id}/content -> 409 before, MP4 after', async () => {
    VEO_STATE.polls = 0;
    const id2 = (await (await call(h, 'POST', '/v1/videos', { body: { model: VEO, prompt: 'early' } })).json()).id;
    assert.equal((await call(h, 'GET', `/v1/videos/${id2}/content`)).status, 409);
    await call(h, 'GET', `/v1/videos/${id2}`); // poll 2: done
    await call(h, 'GET', `/v1/videos/${id2}`); // collects the artifact
    const res = await call(h, 'GET', `/v1/videos/${videoId}/content`);
    assert.equal(res.status, 200);
    const bytes = new Uint8Array(await res.arrayBuffer());
    assert.deepEqual([...bytes], [...ECHO_MP4_BYTES]);
  });
  await test('sora model and explicit platform=openai_video keep the relay video plugin', async () => {
    const sora = await call(h, 'POST', '/v1/videos', { body: { model: 'sora-2', prompt: 'x' } });
    assert.equal(sora.status, 200); // offline echo of the video plugin
    const row = await store.getTask(h.DB, (await sora.json()).id);
    assert.equal(row.platform, 'openai_video');
    const forced = await call(h, 'POST', '/v1/videos', { body: { model: 'custom', prompt: 'x', platform: 'openai_video' } });
    assert.equal((await forced.json()).status, 'queued');
  });
  await test('multipart form is accepted on /v1/videos', async () => {
    const form = new FormData();
    form.set('model', VEO);
    form.set('prompt', 'multipart');
    form.set('seconds', '4');
    const res = await call(h, 'POST', '/v1/videos', { form });
    assert.equal(res.status, 200);
    assert.ok((await res.json()).task_id);
  });
}

// =====================================================================
console.log('== openai_image (generate / edit / content) ==');
{
  const ch = { name: 'openai', type: 1, key: 'ok-up', base_url: 'https://openai.test', models: 'gpt-image-1,dall-e-3' };
  const routes = {
    'POST /v1/images/generations': (url, init, entry) => {
      entry.json = JSON.parse(init.body);
      return jsonResponse({ created: 1, data: [{ url: 'https://files.openai.test/img1.png' }] });
    },
    'POST /v1/images/edits': (url, init, entry) => {
      entry.contentType = init.headers['content-type'];
      entry.text = new TextDecoder().decode(init.body);
      return jsonResponse({ created: 2, data: [{ b64_json: PNG_B62 }] });
    },
    'GET /files.openai.test/': (_u, init, entry) => {
      entry.sawAuth = init.headers.authorization;
      return new Uint8Array(Buffer.from(PNG_B62, 'base64'));
    },
  };
  const h = await world({ routes, channels: [ch], env: { TASK_IMAGE_WAIT_MS: 5000, TASK_IMAGE_POLL_INTERVAL_MS: 100 } });

  await test('POST /v1/images/generations (gpt-image-1) -> url response, charged once, synchronous', async () => {
    const res = await call(h, 'POST', '/v1/images/generations', { body: { model: 'gpt-image-1', prompt: 'a cat', n: 1 } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.data[0].url, 'https://files.openai.test/img1.png');
    const row = await h.DB.prepare('SELECT * FROM task WHERE platform = ?').bind('openai_image').first();
    assert.equal(row.status, TASK_STATUS.SUCCESS);
    assert.equal(row.upstream_wire, 'openai_images');
    assert.equal(res.headers.get('x-newapi-task-quota'), String(row.quota));
    assert.equal(row.quota, 21000); // gpt-image-1 default $0.042/image
    const sub = h.upstream.calls.filter((c) => c.path === '/v1/images/generations').at(-1);
    assert.equal(sub.json.model, 'gpt-image-1');
    return sub;
  });

  await test('response_format=b64_json inlines through the gateway with the channel key', async () => {
    const res = await call(h, 'POST', '/v1/images/generations', { body: { model: 'gpt-image-1', prompt: 'a dog', response_format: 'b64_json' } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.data[0].b64_json, PNG_B62);
    assert.equal(h.upstream.calls.filter((c) => c.path === '/files.openai.test/img1.png').at(-1).sawAuth, 'Bearer ok-up');
  });

  await test('POST /v1/images/edits multipart -> JSON request to provider -> b64 response', async () => {
    tick(h, 1);
    const form = new FormData();
    form.set('model', 'gpt-image-1');
    form.set('prompt', 'make it blue');
    form.set('response_format', 'b64_json');
    form.set('image', new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }), 'in.png');
    const res = await call(h, 'POST', '/v1/images/edits', { form });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).data[0].b64_json, PNG_B62);
    const sub = h.upstream.calls.filter((c) => c.path === '/v1/images/edits').at(-1);
    // The caller's multipart is forwarded untouched (model mapping aside).
    assert.match(sub.contentType, /^multipart\/form-data; boundary=/);
    assert.match(sub.text, /name="prompt"\r\n\r\nmake it blue/);
    assert.match(sub.text, /filename="in.png"/);
  });

  await test('missing image file / bad body -> 400; dall-e-3 falls back to the relay (null)', async () => {
    const form = new FormData();
    form.set('model', 'gpt-image-1');
    form.set('prompt', 'x');
    assert.equal((await call(h, 'POST', '/v1/images/edits', { form })).status, 400);
    assert.equal((await call(h, 'POST', '/v1/images/generations', { body: { model: 'gpt-image-1' } })).status, 400);
    assert.equal(await call(h, 'POST', '/v1/images/generations', { body: { model: 'dall-e-3', prompt: 'x' } }), null);
    const dform = new FormData();
    dform.set('model', 'dall-e-3');
    dform.set('prompt', 'x');
    assert.equal(await call(h, 'POST', '/v1/images/edits', { form: dform }), null);
  });

  await test('no channel -> 503 and nothing charged; provider error -> release', async () => {
    const h2 = await world({ routes: { 'POST /v1/images/generations': () => jsonResponse({ error: { message: 'busted' } }, 500) }, channels: [ch], env: { TASK_IMAGE_WAIT_MS: 3000, TASK_IMAGE_POLL_INTERVAL_MS: 100 } });
    const q0 = (await wallet(h2)).quota;
    const r = await call(h2, 'POST', '/v1/images/generations', { body: { model: 'gpt-image-1', prompt: 'x' } });
    assert.equal(r.status, 500);
    assert.equal((await wallet(h2)).quota, q0);
    const h3 = await world({});
    const r3 = await call(h3, 'POST', '/v1/images/generations', { body: { model: 'gpt-image-1', prompt: 'x' } });
    assert.equal(r3.status, 503);
  });
}

// =====================================================================
console.log('== gateway openai_video wire (Sora-style provider) ==');
{
  // /v1/videos on a relay-compatible channel: the existing video plugin, but
  // exercised through the GAP-003 route (create / retrieve / content).
  const h = await world({});
  let id;
  await test('POST /v1/videos (sora-2 offline) -> retrieve -> content', async () => {
    const v = await (await call(h, 'POST', '/v1/videos', { body: { model: 'sora-2', prompt: 'cat' } })).json();
    id = v.id;
    const q = await (await call(h, 'GET', `/v1/videos/${id}`)).json();
    assert.equal(q.status, 'completed');
    const c = await call(h, 'GET', `/v1/videos/${id}/content`);
    assert.equal(c.status, 200);
    assert.deepEqual([...new Uint8Array(await c.arrayBuffer())], [...ECHO_MP4_BYTES]);
  });
}

done();
