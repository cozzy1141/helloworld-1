// GAP-003 unit tests (pure logic): Veo request/pricing/operation mapping, the
// per-wire poll/artifact rules, the openai_image plugin, the Responses
// decoder / object shapes and the route table.
//
//   node tests/test_gap003_module.mjs
import assert from 'node:assert/strict';
import { normalizeVeoRequest, planVeoCharge, resolveVeoPrice, buildVeoSubmit, veoOperationView, isValidOperationName, veoImageInput, VEO_TASK_PLUGIN, DEFAULT_VEO_MODEL_PRICES } from '../src/tasks/veo.js';
import { parseVeoOperation, artifactsForWire, artifactAuthHeaders, buildPollRequest, mergeOpenAIVideoSnapshot, openaiVideoDownloadUrl, WIRE_GEMINI_VEO, WIRE_OPENAI_VIDEOS } from '../src/tasks/wire.js';
import { normalizeImageTask, parseImageSubmitResult, renderImageResponse, sniffImageType, buildMultipartBody, renderImageResponse as render } from '../src/tasks/image_plugin.js';
import { decodeResponsesCreate, decodeResponsesInput, responsesCreateMode, responseIdFor, taskIdFromResponseId, pendingResponsesObject, finalResponsesObject, responsesStreamFrames, videoOutputText, normalizeVideoForm } from '../src/tasks/protocols.js';
import { parseUpstreamTask, TASK_STATUS } from '../src/tasks/protocol.js';
import { matchTaskProtocolRoute, videoPluginFor, responsesModelClaimed, imageModelClaimed, veoBodyFromWire } from '../src/tasks/routes_gap003.js';
import { defaultPricingMaps, OPTION_MODEL_PRICE } from '../src/model_pricing.js';

let pass = 0; let fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); } catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + (e?.message || e)); }
}
const cfg = (extra = {}) => ({ maps: { ...defaultPricingMaps(), [OPTION_MODEL_PRICE]: { ...defaultPricingMaps()[OPTION_MODEL_PRICE], ...extra } } });

console.log('== veo plugin ==');
await t('normalize: model/prompt required, durations 4/6/8, resolutions', () => {
  assert.equal(normalizeVeoRequest({ prompt: 'x' }).ok, false);
  assert.equal(normalizeVeoRequest({ model: 'veo-3.1-generate-preview' }).ok, false);
  const ok = normalizeVeoRequest({ model: 'veo-3.1-generate-preview', prompt: 'a cat' });
  assert.equal(ok.ok, true);
  assert.equal(ok.seconds, 8); // upstream default
  assert.equal(ok.resolution, '720p');
  assert.equal(ok.action, 'text_to_video');
  assert.equal(normalizeVeoRequest({ model: 'veo-3', prompt: 'x', seconds: 5 }).ok, false);
  assert.equal(normalizeVeoRequest({ model: 'veo-3', prompt: 'x', duration: 4 }).seconds, 4);
  assert.equal(normalizeVeoRequest({ model: 'veo-3', prompt: 'x', resolution: '8k' }).ok, false);
  assert.equal(normalizeVeoRequest({ model: 'veo-3', prompt: 'x', size: '1080x1920' }).resolution, '1080p');
  assert.equal(normalizeVeoRequest({ model: 'veo-3', prompt: 'x', size: '1080x1920' }).aspectRatio, '9:16');
});

await t('normalize: inline image -> image_to_video, data URL and base64', () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=';
  const a = normalizeVeoRequest({ model: 'veo-3', prompt: 'x', image: png });
  assert.equal(a.action, 'image_to_video');
  assert.equal(a.image.inlineData.mimeType, 'image/png');
  const b = normalizeVeoRequest({ model: 'veo-3', input_reference: `data:image/jpeg;base64,${png}` });
  assert.equal(b.ok, true);
  assert.equal(b.image.inlineData.mimeType, 'image/jpeg');
  assert.equal(normalizeVeoRequest({ model: 'veo-3', prompt: 'x', image: 'https://example.com/a.png' }).ok, false);
});

await t('pricing: per-second defaults, admin ModelPrice wins, fail closed', () => {
  const p = planVeoCharge({ model: 'veo-3.1-fast-generate-preview', seconds: 8, resolution: '720p', cfg: cfg() });
  assert.equal(p.ok, true);
  assert.equal(p.quota, Math.round(0.15 * 500000 * 8));
  const admin = planVeoCharge({ model: 'veo-3.1-fast-generate-preview', seconds: 4, cfg: cfg({ 'veo-3.1-fast-generate-preview': 1 }) });
  assert.equal(admin.quota, 2_000_000);
  assert.equal(admin.price_source, 'option');
  const x2 = planVeoCharge({ model: 'veo-3.1-fast-generate-preview', seconds: 8, groupRatio: 2, cfg: cfg() });
  assert.equal(x2.quota, 2 * Math.round(0.15 * 500000 * 8));
  const unknown = planVeoCharge({ model: 'veo-9', seconds: 8, cfg: cfg() });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'MODEL_PRICE_NOT_CONFIGURED');
  assert.equal(resolveVeoPrice('veo-3.0-generate-001', cfg()).price, DEFAULT_VEO_MODEL_PRICES['veo-3.0-generate-001']);
});

await t('upstream body: Gemini predictLongRunning shape', () => {
  const norm = normalizeVeoRequest({ model: 'veo-3.1-generate-preview', prompt: 'a cat', seconds: 6, aspectRatio: '9:16' });
  const sub = buildVeoSubmit({ norm, upstreamModel: 'veo-3.1-generate-preview' });
  assert.equal(sub.path, '/v1beta/models/veo-3.1-generate-preview:predictLongRunning');
  assert.deepEqual(sub.body, {
    instances: [{ prompt: 'a cat' }],
    parameters: { durationSeconds: 6, resolution: '720p', aspectRatio: '9:16', numberOfVideos: 1 },
  });
});

await t('gemini wire body -> plugin body', () => {
  const b = veoBodyFromWire({ instances: [{ prompt: 'p', image: { inlineData: { mimeType: 'image/png', data: 'AAAA' } } }], parameters: { durationSeconds: 4, resolution: '1080p' } }, 'veo-3.1-generate-preview');
  assert.equal(b.model, 'veo-3.1-generate-preview');
  assert.equal(b.seconds, 4);
  assert.equal(b.image, 'data:image/png;base64,AAAA');
  assert.equal(normalizeVeoRequest(b).ok, true);
});

console.log('== veo operation ==');
await t('parse: pending (no done) -> IN_PROGRESS + progressPercent; done -> SUCCESS + uris', () => {
  const op = { name: 'models/veo-3.1/operations/abc', metadata: { progressPercent: 42 } };
  assert.deepEqual(parseVeoOperation(op), { id: op.name, status: TASK_STATUS.IN_PROGRESS, progress: 42, error: '', urls: [], softError: '' });
  const done = { name: op.name, done: true, response: { generateVideoResponse: { generatedSamples: [{ video: { uri: 'https://files.test/v.mp4' } }] } } };
  const d = parseVeoOperation(done);
  assert.equal(d.status, TASK_STATUS.SUCCESS);
  assert.deepEqual(d.urls, ['https://files.test/v.mp4']);
  const err = parseVeoOperation({ name: op.name, done: true, error: { code: 3, message: 'bad prompt' } });
  assert.equal(err.status, TASK_STATUS.FAILURE);
  assert.equal(err.error, 'bad prompt');
  assert.equal(parseVeoOperation({ not: 'an operation' }), null);
  assert.equal(isValidOperationName(op.name), true);
  assert.equal(isValidOperationName('models/../x/operations/y'), false);
});

await t('client operation view: renamed after the task, never leaks the upstream name', () => {
  const base = { task_id: 'task_1', model_name: 'veo-3', upstream_model: 'veo-3', properties: { seconds: 8, resolution: '720p' }, submit_time: 10, progress: 50 };
  const pendingView = veoOperationView({ ...base, status: TASK_STATUS.IN_PROGRESS, data: { name: 'models/veo-3/operations/xyz' } });
  assert.equal(pendingView.name, 'models/veo-3/operations/task_1');
  assert.equal(pendingView.done, undefined);
  assert.equal(pendingView.metadata.progressPercent, 50);
  const done = veoOperationView({ ...base, status: TASK_STATUS.SUCCESS, artifacts: [{ url: 'https://gw/v1/tasks/task_1/artifacts/a/content' }] });
  assert.equal(done.done, true);
  assert.equal(done.response.generateVideoResponse.generatedSamples[0].video.uri, 'https://gw/v1/tasks/task_1/artifacts/a/content');
  const failed = veoOperationView({ ...base, status: TASK_STATUS.FAILURE, fail_reason: 'quota' });
  assert.deepEqual(failed.error, { code: 13, message: 'quota', status: 'INTERNAL' });
  assert.equal(JSON.stringify(failed).includes('operations/xyz'), false);
});

console.log('== wire rules ==');
await t('veo poll URL, gemini key header, artifacts auth-required', () => {
  assert.deepEqual(buildPollRequest({ wire: WIRE_GEMINI_VEO, upstreamTaskId: 'models/veo/operations/abc' }), { path: '/v1beta/models/veo/operations/abc', headers: {} });
  assert.equal(buildPollRequest({ wire: 'newapi_video', upstreamTaskId: 'x' }), null);
  assert.deepEqual(artifactAuthHeaders(WIRE_GEMINI_VEO, 'k'), { 'x-goog-api-key': 'k' });
  assert.deepEqual(artifactAuthHeaders('newapi_video', 'k'), { authorization: 'Bearer k' });
  const a = artifactsForWire({ wire: WIRE_GEMINI_VEO, parsed: { urls: ['https://files.test/v.mp4'] } });
  assert.equal(a[0].auth_required, 1);
});

await t('openai_videos: download_url snapshot survives the completed object', () => {
  const snap = mergeOpenAIVideoSnapshot(JSON.stringify({ download_url: 'https://x/v.mp4' }), { status: 'completed' });
  assert.equal(openaiVideoDownloadUrl(snap), 'https://x/v.mp4');
  const a = artifactsForWire({ wire: WIRE_OPENAI_VIDEOS, parsed: { urls: [], raw: { status: 'completed' } }, base: 'https://up.test', upstreamTaskId: 'v1', previousData: JSON.stringify(snap) });
  assert.equal(a[0].url, 'https://x/v.mp4');
  const b = artifactsForWire({ wire: WIRE_OPENAI_VIDEOS, parsed: { urls: [] }, base: 'https://up.test', upstreamTaskId: 'v1', previousData: '{}' });
  assert.equal(b[0].url, 'https://up.test/v1/videos/v1/content');
  assert.equal(b[0].auth_required, 1);
  assert.equal(artifactsForWire({ wire: 'newapi_video', parsed: {} }), null);
});

console.log('== openai_image plugin ==');
await t('generate validation reuses the image relay rules', () => {
  assert.equal(normalizeImageTask('generate', { model: 'gpt-image-1', prompt: 'x' }).ok, true);
  assert.equal(normalizeImageTask('generate', { model: 'gpt-image-1' }).ok, false);
  assert.equal(normalizeImageTask('generate', { model: 'gpt-image-1', prompt: 'x', n: 0 }).n, 1);
});

await t('edit multipart requires image; files forwarded', () => {
  const bytes = new Uint8Array([137, 80, 78, 71]);
  const ok = normalizeImageTask('edit', { multipart: true, fields: { model: 'gpt-image-1', prompt: 'p', n: '2' }, files: [{ field: 'image', bytes }] });
  assert.equal(ok.ok, true);
  assert.equal(ok.n, 2);
  assert.equal(ok.files.length, 1);
  assert.equal(normalizeImageTask('edit', { multipart: true, fields: { model: 'gpt-image-1', prompt: 'p' }, files: [] }).ok, false);
  const m = buildMultipartBody([{ name: 'prompt', value: 'hi' }], [{ field: 'image', filename: 'a.png', type: 'image/png', bytes }]);
  const text = new TextDecoder().decode(m.body);
  assert.ok(m.contentType.startsWith('multipart/form-data; boundary='));
  assert.ok(text.includes('name="prompt"') && text.includes('filename="a.png"'));
});

await t('upstream image payload parsing', () => {
  const r = parseImageSubmitResult({ created: 1, data: [{ url: 'https://img/x.png' }, { b64_json: 'AAA' }] });
  assert.equal(r.images[0].url, 'https://img/x.png');
  assert.equal(r.images[1].data_url, 'data:image/png;base64,AAA');
  assert.ok(parseImageSubmitResult({ error: { message: 'bad' } }).error);
  assert.ok(parseImageSubmitResult({ created: 1 }).error);
});

await t('render: url mode keeps provider urls; b64 mode inlines bytes', async () => {
  const task = { created_at: 5, artifacts: [{ inline_data: 'data:image/png;base64,QUJD' }, { url: 'https://img/y.png', auth_required: 1 }] };
  const asUrl = await render(task, { renderer: async (a) => (a.inline ? { bytes: new Uint8Array([1]) } : { url: a.url }) });
  assert.deepEqual(asUrl.response, { created: 5, data: [{ b64_json: 'QUJD' }, { url: 'https://img/y.png' }] });
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x42]);
  const asB64 = await render(task, {
    responseFormat: 'b64_json',
    renderer: async (a) => ({ bytes: a.inline ? new Uint8Array([1]) : pngBytes }),
  });
  assert.equal(asB64.response.data[0].b64_json, 'QUJD');
  assert.equal(asB64.response.data[1].b64_json, btoa('\x89PNG\r\n\x1a\nB'));
  const none = await render({ artifacts: [] }, { renderer: async () => ({ error: 'x' }) });
  assert.equal(none.ok, false);
  assert.equal(sniffImageType(new Uint8Array([0xff, 0xd8, 0xff])), 'image/jpeg');
});

console.log('== responses protocol ==');
await t('decode: string and message-array inputs, images', () => {
  assert.equal(decodeResponsesInput('hello').prompt, 'hello');
  const d = decodeResponsesInput([
    { role: 'user', content: [{ type: 'input_text', text: 'draw' }, { type: 'input_image', image_url: 'https://i/1.png' }] },
    { role: 'user', content: 'a flower' },
  ]);
  assert.equal(d.prompt, 'draw\na flower');
  assert.deepEqual(d.images, ['https://i/1.png']);
  const bad = decodeResponsesCreate({ model: 'veo-3', input: 5 });
  assert.equal(bad.ok, false);
  assert.equal(decodeResponsesCreate({ model: 'veo-3' }).ok, false);
  const ok = decodeResponsesCreate({ model: 'veo-3', input: 'x', seconds: 4, size: '1280x720' });
  assert.equal(ok.seconds, 4);
});

await t('mode: stream / background / sync', () => {
  assert.equal(responsesCreateMode({ stream: true }), 'stream');
  assert.equal(responsesCreateMode({ background: true }), 'background');
  assert.equal(responsesCreateMode({}), 'sync');
});

await t('ids: resp_<x> <-> task_<x>', () => {
  assert.equal(taskIdFromResponseId('resp_abc-1'), 'task_abc-1');
  assert.equal(taskIdFromResponseId('task_abc'), '');
  assert.equal(responseIdFor('task_abc'), 'resp_abc');
});

await t('pending + final responses objects; SSE frames', () => {
  const p = pendingResponsesObject({ taskId: 'task_x', model: 'veo-3', createdAt: 7, taskStatus: TASK_STATUS.SUCCESS });
  assert.equal(p.id, 'resp_x');
  assert.equal(p.status, 'in_progress'); // terminal coerced for pending
  assert.deepEqual(p.output, []);
  const f = finalResponsesObject({ taskId: 'task_x', model: 'veo-3', createdAt: 7, completedAt: 9, text: videoOutputText('https://gw/a?b=1&c=2') });
  assert.equal(f.status, 'completed');
  assert.equal(f.metadata.task_id, 'task_x');
  assert.equal(f.output[0].content[0].text, '<video controls src="https://gw/a?b=1&amp;c=2"></video>');
  const events = responsesStreamFrames(f).map((e) => e.event);
  assert.deepEqual(events, ['response.created', 'response.output_item.added', 'response.content_part.added',
    'response.output_text.delta', 'response.output_text.done', 'response.content_part.done',
    'response.output_item.done', 'response.completed']);
  const failed = finalResponsesObject({ taskId: 'task_x', model: 'veo-3', ok: false, error: 'boom' });
  assert.equal(responsesStreamFrames(failed).at(-1).event, 'response.failed');
  assert.equal(failed.error.message, 'boom');
});

await t('video form -> JSON body (seconds numeric, metadata parsed)', () => {
  const r = normalizeVideoForm({ model: 'veo-3', prompt: 'p', seconds: '4', metadata: '{"resolution":"1080p"}' });
  assert.equal(r.body.seconds, 4);
  assert.equal(r.body.metadata.resolution, '1080p');
  assert.equal(normalizeVideoForm({ a: ['1', '2'] }).ok, false);
  assert.equal(normalizeVideoForm({ metadata: '[1]' }).ok, false);
});

console.log('== route table ==');
await t('GAP-003 routes match exactly', () => {
  assert.equal(matchTaskProtocolRoute('/v1/responses').kind, 'responses_create');
  assert.equal(matchTaskProtocolRoute('/v1/responses/resp_1').kind, 'responses_retrieve');
  assert.equal(matchTaskProtocolRoute('/v1/videos').kind, 'video_create');
  assert.equal(matchTaskProtocolRoute('/v1/videos/task_1').kind, 'video_retrieve');
  assert.equal(matchTaskProtocolRoute('/v1/videos/task_1/content').kind, 'video_content');
  assert.equal(matchTaskProtocolRoute('/v1/images/generations').kind, 'image_generate');
  assert.equal(matchTaskProtocolRoute('/v1/images/edits').kind, 'image_edit');
  const veo = matchTaskProtocolRoute('/v1beta/models/veo-3.1-generate-preview:predictLongRunning');
  assert.equal(veo.kind, 'veo_submit');
  assert.equal(veo.model, 'veo-3.1-generate-preview');
  const op = matchTaskProtocolRoute('/v1beta/models/veo-3/operations/task_abc');
  assert.equal(op.kind, 'veo_operation');
  assert.equal(op.rest, 'models/veo-3/operations/task_abc');
  assert.equal(matchTaskProtocolRoute('/v1/videos/task_1/remix'), null);
  assert.equal(matchTaskProtocolRoute('/v1/chat/completions'), null);
  assert.equal(matchTaskProtocolRoute('/v1beta/models/gemini-2.5-pro:generateContent'), null);
});

await t('claim rules: veo / gpt-image-* only, video plugin by body', () => {
  assert.equal(responsesModelClaimed('veo-3.1-generate-preview'), true);
  assert.equal(responsesModelClaimed('gpt-4o'), false);
  assert.equal(imageModelClaimed('gpt-image-1'), true);
  assert.equal(imageModelClaimed('dall-e-3'), false);
  assert.equal(videoPluginFor({ model: 'veo-3' }).key, 'google_veo');
  assert.equal(videoPluginFor({ model: 'sora-2' }).key, 'openai_video');
  assert.equal(videoPluginFor({ model: 'sora-2', platform: 'google' }).key, 'google_veo');
  assert.equal(videoPluginFor({ model: 'x', platform: 'nope' }), null);
  assert.equal(VEO_TASK_PLUGIN.localArtifacts()[0].inline_data.length > 0, true);
  // the generic parser can read a raw operation only through parseVeoOperation
  assert.equal(parseUpstreamTask({ name: 'models/x/operations/y' }).status, '');
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
