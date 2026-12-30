// GAP-033: bundled vendor task plugins (alibaba / doubao / hailuo / jimeng /
// kling / sunoapi / vidu / xai).
//   node tests/test_tasks_vendor_plugins.mjs
//
// Part 1 is pure logic: normalize / plan / wire description / envelope parsing
// for every vendor, including the signing helpers.
// Part 2 drives the REAL engine (src/tasks/service.js + routes contract) against
// an in-memory SQLite D1 shim with an injected fetch + clock, for the vendor
// wires whose parsing/polling differ most from the OpenAI video shape:
// DashScope (output envelope), MiniMax (file_id -> retrieve hop), Jimeng
// (gateway Bearer + req_key replay, plus V4 signing shape), Kling (JWT) and
// SunoAPI (audio artifacts). No provider account and no network is used: every
// upstream answer is a mock annotated as such.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { TASK_STATUS, BILLING_STATE } from '../src/tasks/protocol.js';
import { getTaskPlugin, taskPluginKeys, taskPluginCatalog } from '../src/tasks/plugins.js';
import * as store from '../src/tasks/store.js';
import { submitTask, refreshTask } from '../src/tasks/service.js';
import { defaultPricingMaps } from '../src/model_pricing.js';
import * as db from '../src/db.js';

import { normalizeAlibabaRequest, buildAlibabaSubmit, parseAlibabaSubmit, parseAlibabaPoll, ALIBABA_TASK_PLUGIN } from '../src/tasks/vendors/alibaba.js';
import { normalizeDoubaoRequest, buildDoubaoSubmit, parseDoubaoPoll, DOUBAO_TASK_PLUGIN } from '../src/tasks/vendors/doubao.js';
import { normalizeHailuoRequest, parseHailuoPoll, hailuoArtifacts, HAILUO_TASK_PLUGIN } from '../src/tasks/vendors/hailuo.js';
import {
  normalizeJimengRequest, buildJimengSubmit, jimengPollRequest, parseJimengPoll, convertedReqKey,
  JIMENG_TASK_PLUGIN,
} from '../src/tasks/vendors/jimeng.js';
import { volcSignV4, canonicalQuery } from '../src/tasks/vendors/volc_sign.js';
import { normalizeKlingRequest, buildKlingSubmit, parseKlingPoll, KLING_TASK_PLUGIN } from '../src/tasks/vendors/kling.js';
import { normalizeSunoRequest, parseSunoSubmit, parseSunoPoll, sunoArtifacts } from '../src/tasks/vendors/sunoapi.js';
import { normalizeViduRequest, buildViduSubmit, parseViduPoll, VIDU_TASK_PLUGIN } from '../src/tasks/vendors/vidu.js';
import { normalizeXaiRequest, parseXaiPoll, XAI_TASK_PLUGIN } from '../src/tasks/vendors/xai.js';

const here = dirname(fileURLToPath(import.meta.url));

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + (e?.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e)); }
}

const PRICES = {
  'wan2.6-t2v': 0.5,
  'doubao-seedance-1-0-pro-250528': 0.4,
  'MiniMax-Hailuo-02': 0.35,
  'jimeng_vgfm_t2v_l20': 0.3,
  'kling-v2-6': 0.6,
  suno_music: 0.1,
  suno_lyrics: 0.02,
  viduq2: 0.3,
  'grok-imagine-video': 0.25,
};
const pricingCfg = { maps: { ...defaultPricingMaps(), ModelPrice: PRICES } };

// ---------------------------------------------------------------------------
console.log('== registry & catalog ==');

t('all eight vendor plugins are registered next to the original three', () => {
  const keys = taskPluginKeys();
  for (const key of ['openai_video', 'openai_image', 'google_veo', 'alibaba', 'doubao', 'hailuo', 'jimeng', 'kling', 'sunoapi', 'vidu', 'xai']) {
    assert.ok(keys.includes(key), `missing ${key}: ${keys.join(',')}`);
  }
  for (const key of ['alibaba', 'doubao', 'hailuo', 'jimeng', 'kling', 'sunoapi', 'vidu', 'xai']) {
    const plugin = getTaskPlugin(key);
    assert.ok(plugin, key);
    assert.equal(plugin.key, key);
    assert.ok(Array.isArray(plugin.actions) && plugin.actions.includes('generate'), key);
    assert.ok(Array.isArray(plugin.models) && plugin.models.length > 0, key);
    assert.ok(Array.isArray(plugin.channelTypes) && plugin.channelTypes.length === 1, key);
    assert.equal(typeof plugin.plan, 'function');
    assert.equal(typeof plugin.selectOptions, 'function');
    assert.equal(typeof plugin.localArtifacts, 'function');
  }
});

t('vendor aliases resolve to the canonical plugin key', () => {
  assert.equal(getTaskPlugin('seedance').key, 'doubao');
  assert.equal(getTaskPlugin('minimax').key, 'hailuo');
  assert.equal(getTaskPlugin('kuaishou').key, 'kling');
  assert.equal(getTaskPlugin('suno').key, 'sunoapi');
  assert.equal(getTaskPlugin('shengshu').key, 'vidu');
  assert.equal(getTaskPlugin('grok').key, 'xai');
  assert.equal(getTaskPlugin('dashscope').key, 'alibaba');
  // protocol/old aliases keep working
  assert.equal(getTaskPlugin('google').key, 'google_veo');
  assert.equal(getTaskPlugin('openai-video').key, 'openai_video');
});

t('catalog lists the eight vendors with channel types and price units', () => {
  const catalog = taskPluginCatalog();
  assert.equal(catalog.length, 8);
  const byKey = Object.fromEntries(catalog.map((e) => [e.key, e]));
  assert.equal(byKey.alibaba.channel_type, 17);
  assert.equal(byKey.doubao.channel_type, 54);
  assert.equal(byKey.hailuo.channel_type, 35);
  assert.equal(byKey.jimeng.channel_type, 51);
  assert.equal(byKey.kling.channel_type, 50);
  assert.equal(byKey.sunoapi.channel_type, 36);
  assert.equal(byKey.vidu.channel_type, 52);
  assert.equal(byKey.xai.channel_type, 48);
  assert.equal(byKey.sunoapi.price_unit, 'USD/次');
  assert.ok(byKey.kling.price_unit.includes('秒'));
});

t('every vendor selectOptions pins its own channel type', () => {
  assert.deepEqual(ALIBABA_TASK_PLUGIN.selectOptions(), { types: [17] });
  assert.deepEqual(DOUBAO_TASK_PLUGIN.selectOptions(), { types: [54] });
  assert.deepEqual(HAILUO_TASK_PLUGIN.selectOptions(), { types: [35] });
  assert.deepEqual(JIMENG_TASK_PLUGIN.selectOptions(), { types: [51] });
  assert.deepEqual(KLING_TASK_PLUGIN.selectOptions(), { types: [50] });
  assert.deepEqual(VIDU_TASK_PLUGIN.selectOptions(), { types: [52] });
  assert.deepEqual(XAI_TASK_PLUGIN.selectOptions(), { types: [48] });
});

// ---------------------------------------------------------------------------
console.log('== pricing: fail closed without ModelPrice ==');

for (const [key, body] of [
  ['alibaba', { model: 'wan2.6-t2v', prompt: 'x' }],
  ['doubao', { model: 'doubao-seedance-1-0-pro-250528', prompt: 'x' }],
  ['hailuo', { model: 'MiniMax-Hailuo-02', prompt: 'x' }],
  ['jimeng', { model: 'jimeng_vgfm_t2v_l20', prompt: 'x' }],
  ['kling', { model: 'kling-v2-6', prompt: 'x' }],
  ['sunoapi', { model: 'suno_music', prompt: 'x' }],
  ['vidu', { model: 'viduq2', prompt: 'x' }],
  ['xai', { model: 'grok-imagine-video', prompt: 'x' }],
]) {
  t(`${key}: unconfigured ModelPrice is refused, never guessed`, () => {
    const plugin = getTaskPlugin(key);
    const norm = plugin.normalize(body, { action: 'generate' });
    assert.equal(norm.ok, true, norm.message);
    const plan = plugin.plan({ norm, groupRatio: 1, cfg: { maps: defaultPricingMaps() } });
    assert.equal(plan.ok, false);
    assert.equal(plan.code, 'MODEL_PRICE_NOT_CONFIGURED');
  });
}

t('configured ModelPrice becomes quota (price x 500000 x units x group ratio)', () => {
  const norm = ALIBABA_TASK_PLUGIN.normalize({ model: 'wan2.6-t2v', prompt: 'x', duration: 5 }, { action: 'generate' });
  const plan = ALIBABA_TASK_PLUGIN.plan({ norm, groupRatio: 1, cfg: pricingCfg });
  assert.equal(plan.ok, true);
  assert.equal(plan.quota, Math.round(0.5 * 500000 * 5));
  const suno = getTaskPlugin('sunoapi').normalize({ model: 'suno_lyrics', prompt: 'x' }, { action: 'generate' });
  assert.equal(getTaskPlugin('sunoapi').plan({ norm: suno, groupRatio: 1, cfg: pricingCfg }).quota, 10000);
});

// ---------------------------------------------------------------------------
console.log('== per-vendor request normalisation ==');

t('alibaba wan: text vs image, resolution/ratio/duration validation', () => {
  const t2v = normalizeAlibabaRequest({ model: 'wan2.6-t2v', prompt: 'x' });
  assert.equal(t2v.action, 'text_to_video');
  assert.equal(t2v.resolution, '1080P');
  assert.equal(t2v.seconds, 5);
  const i2v = normalizeAlibabaRequest({ model: 'wan2.6-i2v', prompt: 'x', img_url: 'https://img.test/a.png' });
  assert.equal(i2v.action, 'image_to_video');
  assert.equal(normalizeAlibabaRequest({ model: 'wan2.6-i2v', prompt: 'x' }, { action: 'image_to_video' }).ok, false);
  assert.equal(normalizeAlibabaRequest({ model: 'wan2.6-i2v', prompt: 'x' }).action, 'text_to_video');
  assert.equal(normalizeAlibabaRequest({ model: 'wan2.6-t2v' }).ok, false);
  assert.equal(normalizeAlibabaRequest({ model: 'wan2.6-t2v', prompt: 'x', duration: 99 }).ok, false);
  assert.equal(normalizeAlibabaRequest({ model: 'wan2.6-t2v', prompt: 'x', resolution: '4k' }).ok, false);
  assert.equal(normalizeAlibabaRequest({ model: 'wan2.6-t2v', prompt: 'x', size: '1280x720' }).ratio, '16:9');
  const sub = buildAlibabaSubmit({ norm: t2v, upstreamModel: 'wan2.6-t2v' });
  assert.equal(sub.path, '/api/v1/services/aigc/video-generation/video-synthesis');
  assert.equal(sub.headers['X-DashScope-Async'], 'enable');
  assert.deepEqual(sub.body.input, { prompt: 'x' });
  assert.equal(sub.body.parameters.duration, 5);
});

t('alibaba: DashScope output envelope parses submit + poll', () => {
  assert.deepEqual(parseAlibabaSubmit({ output: { task_id: 'a1', task_status: 'PENDING' } }), {
    id: 'a1', status: 'SUBMITTED', progress: null, error: '', urls: [], softError: '',
  });
  const done = parseAlibabaPoll({ output: { task_id: 'a1', task_status: 'SUCCEEDED', video_url: 'https://cdn.test/a.mp4' } });
  assert.equal(done.status, 'SUCCESS');
  assert.deepEqual(done.urls, ['https://cdn.test/a.mp4']);
  assert.equal(parseAlibabaPoll({ output: { task_status: 'FAILED', message: 'nsfw' } }).error, 'nsfw');
  assert.equal(parseAlibabaPoll({ output: { task_status: 'weird' } }).status, '');
});

t('doubao seedance: content array, duration -1, strict resolution', () => {
  const norm = normalizeDoubaoRequest({
    model: 'doubao-seedance-1-0-pro-250528', prompt: 'x', images: ['https://img.test/a.png'], resolution: '1080p',
  });
  assert.equal(norm.action, 'image_to_video');
  const sub = buildDoubaoSubmit({ norm, upstreamModel: 'doubao-seedance-1-0-pro-250528' });
  assert.equal(sub.path, '/api/v3/contents/generations/tasks');
  assert.equal(sub.body.content[0].type, 'image_url');
  assert.equal(sub.body.content[1].type, 'text');
  assert.equal(sub.body.resolution, '1080p');
  assert.equal(normalizeDoubaoRequest({ model: 'm', prompt: 'x', duration: -1 }).seconds, -1);
  assert.equal(normalizeDoubaoRequest({ model: 'm', prompt: 'x', resolution: '8k' }).ok, false);
  assert.equal(parseDoubaoPoll({ id: 'd', status: 'succeeded', content: { video_url: 'https://cdn.test/d.mp4' } }).status, 'SUCCESS');
  assert.equal(parseDoubaoPoll({ id: 'd', status: 'failed', error: { message: 'bad' } }).error, 'bad');
});

t('hailuo minimax: first/last frame, base_resp, status words', () => {
  const norm = normalizeHailuoRequest({
    model: 'MiniMax-Hailuo-02', prompt: 'x', first_frame_image: 'https://img.test/a.png',
    last_frame_image: 'https://img.test/b.png', duration: 10, resolution: '1080P',
  });
  assert.equal(norm.action, 'image_to_video');
  assert.equal(norm.lastFrame, 'https://img.test/b.png');
  assert.equal(normalizeHailuoRequest({ model: 'm', prompt: 'x', duration: 11 }).ok, false);
  const done = parseHailuoPoll({ task_id: 'h', status: 'Success', file_id: 'f1' });
  assert.equal(done.status, 'SUCCESS');
  assert.equal(done.fileId, 'f1');
  assert.equal(parseHailuoPoll({ status: 'Fail', base_resp: { status_msg: 'boom' } }).error, 'boom');
});

t('hailuo artifacts: async /v1/files/retrieve hop with the channel key', async () => {
  const seen = [];
  const artifacts = await hailuoArtifacts({
    parsed: { fileId: 'f1' },
    base: 'https://api.minimax.test',
    upstreamTaskId: 'h1',
    authKey: 'hk',
    fetch: async (url, init) => {
      seen.push({ url, auth: init.headers.authorization });
      return new Response(JSON.stringify({ file: { download_url: 'https://cdn.test/h.mp4', filename: 'h.mp4' } }), { status: 200 });
    },
  });
  assert.deepEqual(seen, [{ url: 'https://api.minimax.test/v1/files/retrieve?file_id=f1', auth: 'Bearer hk' }]);
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0].url, 'https://cdn.test/h.mp4');
  assert.equal(artifacts[0].auth_required, 0);
  const empty = await hailuoArtifacts({ parsed: {}, base: 'https://x', fetch: async () => { throw new Error('no'); } });
  assert.deepEqual(empty, []);
});

t('jimeng: req_key conversion, image-count/action consistency, frames', () => {
  assert.equal(convertedReqKey('jimeng_vgfm_t2v_l20', 1), 'jimeng_vgfm_i2v_l20');
  assert.equal(convertedReqKey('jimeng_v30', 0), 'jimeng_t2v_v30');
  assert.equal(convertedReqKey('jimeng_v30_1080p', 1), 'jimeng_i2v_first_v30_1080');
  assert.equal(convertedReqKey('jimeng_v30', 2), 'jimeng_i2v_first_tail_v30');
  const norm = normalizeJimengRequest({
    model: 'jimeng_v30', prompt: 'x', seconds: 10, aspect_ratio: '9:16',
  });
  assert.equal(norm.reqKey, 'jimeng_t2v_v30');
  assert.equal(norm.frames, 241);
  assert.equal(norm.seconds, 10);
  assert.equal(normalizeJimengRequest({ model: 'jimeng_vgfm_t2v_l20', prompt: 'x', seconds: 10 }).ok, false);
  assert.equal(normalizeJimengRequest({ model: 'jimeng_v30', prompt: 'x', frames: 200 }).ok, false);
  assert.equal(normalizeJimengRequest({ model: 'mystery_model', prompt: 'x' }).ok, false);
  assert.equal(normalizeJimengRequest({
    model: 'jimeng_v30', prompt: 'x', images: ['https://a.test/1.png', 'https://a.test/2.png'],
  }).action, 'first_tail_to_video');
});

t('jimeng: gateway mode is Bearer under /jimeng, V4 mode signs the same body', async () => {
  const norm = normalizeJimengRequest({ model: 'jimeng_vgfm_t2v_l20', prompt: 'x' });
  const gateway = await buildJimengSubmit({ norm, upstreamModel: norm.reqKey, authKey: 'sk-gw', base: 'https://gw.test' });
  assert.equal(gateway.path, '/jimeng/api/common/v3/submit_task_v2');
  assert.equal(gateway.auth, 'Bearer sk-gw');
  assert.equal(gateway.body.req_key, 'jimeng_vgfm_t2v_l20');

  const vendor = await buildJimengSubmit({ norm, upstreamModel: norm.reqKey, authKey: 'AK|SK', base: 'https://open.volcengineapi.com' });
  assert.equal(vendor.path, '/?Action=CVSync2AsyncSubmitTask&Version=2022-08-31');
  assert.match(vendor.headers['X-Date'], /^\d{8}T\d{6}Z$/);
  assert.match(vendor.headers.Authorization, /^HMAC-SHA256 Credential=AK\/\d{8}\/cn-north-1\/cv\/request, SignedHeaders=content-type;host;x-content-sha256;x-date, Signature=[0-9a-f]{64}$/);
  assert.equal(vendor.headers['X-Content-Sha256'].length, 64);

  const poll = await jimengPollRequest({
    upstreamTaskId: 'j1', properties: { req_key: 'jimeng_vgfm_i2v_l20' }, authKey: 'sk-gw', base: 'https://gw.test',
  });
  assert.equal(poll.path, '/jimeng/api/common/v3/get_result_v2');
  assert.deepEqual(poll.body, { req_key: 'jimeng_vgfm_i2v_l20', task_id: 'j1' });
  await assert.rejects(() => buildJimengSubmit({ norm, upstreamModel: norm.reqKey, authKey: 'only-ak', base: 'https://x.test' }));
});

t('volc V4: canonical query is sorted and percent-encoded', async () => {
  const u = new URL('https://open.volcengineapi.com/?Version=2022-08-31&Action=CVSync2AsyncSubmitTask');
  assert.equal(canonicalQuery(u), 'Action=CVSync2AsyncSubmitTask&Version=2022-08-31');
  const signed = await volcSignV4({
    method: 'POST', url: u, body: '{}', accessKey: 'AK', secretKey: 'SK',
    now: new Date('2026-12-14T03:04:05.000Z'),
  });
  assert.equal(signed['X-Date'], '20261214T030405Z');
  assert.match(signed.Authorization, /Credential=AK\/20261214\/cn-north-1\/cv\/request/);
  const again = await volcSignV4({
    method: 'POST', url: u, body: '{}', accessKey: 'AK', secretKey: 'SK',
    now: new Date('2026-12-14T03:04:05.000Z'),
  });
  assert.equal(again.Authorization, signed.Authorization, 'signature must be deterministic');
});

t('jimeng: result envelope statuses', () => {
  assert.equal(parseJimengPoll({ code: 10000, data: { status: 'in_queue' } }).status, 'QUEUED');
  assert.equal(parseJimengPoll({ code: 10000, data: { status: 'generating' } }).status, 'IN_PROGRESS');
  const done = parseJimengPoll({ code: 10000, data: { status: 'done', video_url: 'https://cdn.test/j.mp4' } });
  assert.equal(done.status, 'SUCCESS');
  assert.deepEqual(done.urls, ['https://cdn.test/j.mp4']);
  assert.equal(parseJimengPoll({ code: 10000, data: { status: 'expired' } }).error, '任务已过期');
  assert.equal(parseJimengPoll({ code: 50400, message: 'denied' }).status, 'FAILURE');
});

t('kling: mode/duration validation, JWT header, task_status mapping', async () => {
  const norm = normalizeKlingRequest({
    model: 'kling-v2-6', prompt: 'x', duration: 10, mode: 'pro', aspect_ratio: '9:16',
  });
  assert.equal(norm.seconds, 10);
  const sub = await buildKlingSubmit({ norm, upstreamModel: 'kling-v2-6', authKey: 'ak|sk' });
  assert.equal(sub.path, '/v1/videos/text2video');
  assert.match(sub.auth, /^Bearer eyJ/);
  const [, payload] = sub.auth.split(' ')[1].split('.');
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
  assert.equal(claims.iss, 'ak');
  assert.equal(sub.body.duration, '10');
  assert.equal(sub.body.mode, 'pro');
  assert.equal(sub.body.aspect_ratio, '9:16');

  const gw = await buildKlingSubmit({ norm, upstreamModel: 'kling-v2-6', authKey: 'sk-gw' });
  assert.equal(gw.path, '/kling/v1/videos/text2video');
  assert.equal(gw.auth, 'Bearer sk-gw');

  assert.equal(normalizeKlingRequest({ model: 'kling-4.0', prompt: 'x' }).ok, false);
  assert.equal(normalizeKlingRequest({ model: 'kling-v2-6', prompt: 'x', duration: 7 }).ok, false);
  assert.equal(normalizeKlingRequest({ model: 'kling-v2-6', prompt: 'x', mode: 'ultra' }).ok, false);
  assert.equal(parseKlingPoll({ code: 0, data: { task_status: 'processing' } }).status, 'IN_PROGRESS');
  const done = parseKlingPoll({ code: 0, data: { task_status: 'succeed', task_result: { videos: [{ url: 'https://cdn.test/k.mp4' }] } } });
  assert.equal(done.status, 'SUCCESS');
  assert.deepEqual(done.urls, ['https://cdn.test/k.mp4']);
  assert.equal(parseKlingPoll({ code: 0, data: { task_status: 'failed', task_status_msg: 'bad' } }).error, 'bad');
});

t('sunoapi: music/lyrics actions, submit envelope, audio artifacts', () => {
  const music = normalizeSunoRequest({ model: 'suno_music', gpt_description_prompt: 'jazz' });
  assert.equal(music.action, 'music');
  assert.equal(music.fields.mv, 'chirp-v3-0');
  assert.equal(music.clips, 2);
  const lyrics = normalizeSunoRequest({ model: 'suno_lyrics', prompt: 'la la' });
  assert.equal(lyrics.action, 'lyrics');
  assert.equal(lyrics.clips, 1);
  assert.equal(normalizeSunoRequest({ model: 'suno_lyrics', prompt: '' }).ok, false);
  assert.equal(normalizeSunoRequest({ model: 'suno_music', prompt: '' }).ok, false);
  assert.equal(parseSunoSubmit({ code: 'success', data: 's1' }).id, 's1');
  assert.equal(parseSunoSubmit({ code: 'error', message: 'quota' }).status, 'FAILURE');
  const poll = parseSunoPoll({ code: 200, data: [{ task_id: 's1', status: 'SUCCESS', audio_url: 'https://cdn.test/a.mp3', image_url: 'https://cdn.test/c.png' }] });
  assert.equal(poll.status, 'SUCCESS');
  const arts = sunoArtifacts({ parsed: poll });
  assert.equal(arts.length, 1);
  assert.equal(arts[0].kind, 'audio');
  assert.equal(arts[0].content_type, 'audio/mpeg');
});

t('vidu: four routes, Token auth, creations polling', () => {
  const t2v = normalizeViduRequest({ model: 'viduq2', prompt: 'x', duration: 8, resolution: '720p' });
  assert.equal(t2v.action, 'text_to_video');
  const sub = buildViduSubmit({ norm: t2v, upstreamModel: 'viduq2', authKey: 'vk' });
  assert.equal(sub.path, '/ent/v2/text2video');
  assert.equal(sub.auth, 'Token vk');
  const i2v = normalizeViduRequest({ model: 'viduq2', prompt: 'x', images: ['https://i.test/1.png'] });
  assert.equal(i2v.action, 'image_to_video');
  assert.equal(buildViduSubmit({ norm: i2v, upstreamModel: 'viduq2', authKey: 'vk' }).path, '/ent/v2/img2video');
  const tail = normalizeViduRequest({ model: 'viduq2', prompt: 'x', images: ['https://i.test/1.png', 'https://i.test/2.png'] });
  assert.equal(tail.action, 'first_tail_to_video');
  assert.equal(buildViduSubmit({ norm: tail, upstreamModel: 'viduq2', authKey: 'vk' }).path, '/ent/v2/start-end2video');
  assert.equal(normalizeViduRequest({ model: 'viduq2', prompt: 'x', images: ['bad'] }).ok, false);
  assert.equal(parseViduPoll({ state: 'processing' }).status, 'IN_PROGRESS');
  assert.equal(parseViduPoll({ state: 'failed', err_code: 'E1' }).error, 'E1');
  const done = parseViduPoll({ state: 'success', creations: [{ url: 'https://cdn.test/v.mp4' }] });
  assert.deepEqual(done.urls, ['https://cdn.test/v.mp4']);
});

t('xai: request shape, pending status, moderation failure', () => {
  const norm = normalizeXaiRequest({ model: 'grok-imagine-video', prompt: 'x', duration: 8, resolution: '720p' });
  assert.equal(norm.seconds, 8);
  assert.equal(norm.resolution, '720p');
  assert.equal(normalizeXaiRequest({ model: 'grok-imagine-video', prompt: 'x', duration: 16 }).ok, false);
  assert.equal(normalizeXaiRequest({ model: 'grok-imagine-video', prompt: 'x', resolution: '4k' }).ok, false);
  assert.equal(parseXaiPoll({ status: 'pending' }).status, 'IN_PROGRESS');
  const done = parseXaiPoll({ status: 'done', video: { url: 'https://cdn.test/x.mp4', respect_moderation: true } });
  assert.equal(done.status, 'SUCCESS');
  const moderated = parseXaiPoll({ status: 'done', video: { url: 'https://cdn.test/x.mp4', respect_moderation: false } });
  assert.equal(moderated.status, 'FAILURE');
  assert.deepEqual(moderated.urls, []);
});

// ---------------------------------------------------------------------------
// Part 2: engine integration (injected fetch + clock, SQLite D1 shim).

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

const jsonResponse = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json' },
});

async function integration() {
  console.log('== engine integration (mocked upstreams, SQLite D1 shim) ==');
  const DB = makeD1();
  DB.execRaw(readFileSync(join(here, '..', 'schema.sql'), 'utf8'));
  const user = await db.createUser(DB, { username: 'vendor-tasker', password_hash: 'x', quota: 100000000 });
  const { record: token } = await db.createToken(DB, user.id, {
    name: 'vt', remain_quota: -1, unlimited_quota: true, model_limits: '', allow_ips: '',
  });
  const groupCtx = { ok: true, group: 'default', ratio: 1 };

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
  const freshToken = async () => DB.prepare('SELECT * FROM tokens WHERE id = ?').bind(token.id).first();
  const submit = async (env, key, body, extra = {}) => submitTask(env, {
    plugin: getTaskPlugin(key), body, token: await freshToken(), user, groupCtx, pricingCfg,
    requestId: 'req-vendor', deps, ...extra,
  });

  await store.ensureTaskSchema(DB);

  await ta('unpriced vendor model fails closed before a wallet reservation', async () => {
    const before = await DB.prepare('SELECT quota FROM users WHERE id = ?').bind(user.id).first();
    const r = await submit({ DB }, 'hailuo', { model: 'T2V-01', prompt: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'MODEL_PRICE_NOT_CONFIGURED');
    assert.deepEqual(await DB.prepare('SELECT quota FROM users WHERE id = ?').bind(user.id).first(), before);
  });

  // ---- DashScope lifecycle -------------------------------------------------
  await ta('alibaba: DashScope submit -> poll -> artifact through the real engine', async () => {
    const env = { DB, UPSTREAM_BASE_URL: 'https://dashscope.test', UPSTREAM_API_KEY: 'ali-key' };
    handler = (url, init) => {
      assert.equal(url, 'https://dashscope.test/api/v1/services/aigc/video-generation/video-synthesis');
      assert.equal(init.method, 'POST');
      assert.equal(init.headers.authorization, 'Bearer ali-key');
      assert.equal(init.headers['X-DashScope-Async'], 'enable');
      const sent = JSON.parse(init.body);
      assert.equal(sent.model, 'wan2.6-t2v');
      assert.equal(sent.parameters.duration, 5);
      return jsonResponse({ output: { task_id: 'ali-1', task_status: 'PENDING' } });
    };
    const r = await submit(env, 'alibaba', { model: 'wan2.6-t2v', prompt: 'a bird' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.task.platform, 'alibaba');
    assert.equal(r.task.upstream_task_id, 'ali-1');
    assert.equal(r.task.status, TASK_STATUS.SUBMITTED);
    assert.equal(r.charged, Math.round(0.5 * 500000 * 5));

    handler = (url) => {
      assert.equal(url, 'https://dashscope.test/api/v1/tasks/ali-1');
      return jsonResponse({ output: { task_id: 'ali-1', task_status: 'SUCCEEDED', video_url: 'https://cdn.test/ali.mp4' } });
    };
    clock += 60;
    const done = await refreshTask(env, r.task, { deps, force: true });
    assert.equal(done.status, TASK_STATUS.SUCCESS);
    const arts = await store.listArtifacts(DB, done.task_id);
    assert.equal(arts.length, 1);
    assert.equal(arts[0].url, 'https://cdn.test/ali.mp4');
  });

  // ---- MiniMax two-hop ----------------------------------------------------
  await ta('hailuo: poll file_id, retrieve download_url, then complete', async () => {
    const env = { DB, UPSTREAM_BASE_URL: 'https://minimax.test', UPSTREAM_API_KEY: 'mm-key' };
    handler = (url) => {
      if (url.endsWith('/v1/video_generation')) {
        return jsonResponse({ task_id: 'mm-1', base_resp: { status_code: 0, status_msg: 'ok' } });
      }
      throw new Error(`unexpected ${url}`);
    };
    const r = await submit(env, 'hailuo', { model: 'MiniMax-Hailuo-02', prompt: 'x', duration: 6 });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.task.upstream_task_id, 'mm-1');

    handler = (url) => {
      if (url === 'https://minimax.test/v1/query/video_generation?task_id=mm-1') {
        return jsonResponse({ task_id: 'mm-1', status: 'Success', file_id: 'file-9' });
      }
      if (url === 'https://minimax.test/v1/files/retrieve?file_id=file-9') {
        return jsonResponse({ file: { download_url: 'https://cdn.test/mm.mp4', filename: 'mm.mp4' } });
      }
      throw new Error(`unexpected ${url}`);
    };
    clock += 60;
    const done = await refreshTask(env, r.task, { deps, force: true });
    assert.equal(done.status, TASK_STATUS.SUCCESS);
    const arts = await store.listArtifacts(DB, done.task_id);
    assert.equal(arts.length, 1);
    assert.equal(arts[0].url, 'https://cdn.test/mm.mp4');
    assert.equal(arts[0].auth_required, 0);
  });

  // ---- Jimeng gateway -----------------------------------------------------
  await ta('jimeng: gateway Bearer submit, req_key persisted and replayed on POST poll', async () => {
    const env = { DB, UPSTREAM_BASE_URL: 'https://gw.test', UPSTREAM_API_KEY: 'sk-gw-key' };
    handler = (url, init) => {
      assert.equal(url, 'https://gw.test/jimeng/api/common/v3/submit_task_v2');
      assert.equal(init.headers.authorization, 'Bearer sk-gw-key');
      const sent = JSON.parse(init.body);
      assert.equal(sent.req_key, 'jimeng_vgfm_t2v_l20');
      return jsonResponse({ code: 10000, message: 'ok', data: { task_id: 'jm-1' } });
    };
    const r = await submit(env, 'jimeng', { model: 'jimeng_vgfm_t2v_l20', prompt: 'x' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.task.upstream_task_id, 'jm-1');
    const props = JSON.parse(r.task.properties);
    assert.equal(props.req_key, 'jimeng_vgfm_t2v_l20');

    handler = (url, init) => {
      assert.equal(url, 'https://gw.test/jimeng/api/common/v3/get_result_v2');
      assert.equal(init.method, 'POST');
      assert.deepEqual(JSON.parse(init.body), { req_key: 'jimeng_vgfm_t2v_l20', task_id: 'jm-1' });
      return jsonResponse({ code: 10000, data: { status: 'done', video_url: 'https://cdn.test/jm.mp4' } });
    };
    clock += 60;
    const done = await refreshTask(env, r.task, { deps, force: true });
    assert.equal(done.status, TASK_STATUS.SUCCESS);
    assert.equal((await store.listArtifacts(DB, done.task_id))[0].url, 'https://cdn.test/jm.mp4');
  });

  // ---- Kling JWT ----------------------------------------------------------
  await ta('kling: JWT submit + vendor poll path (ak|sk channel)', async () => {
    const env = { DB, UPSTREAM_BASE_URL: 'https://kling.test', UPSTREAM_API_KEY: 'ak-1|sk-1' };
    handler = (url, init) => {
      assert.equal(url, 'https://kling.test/v1/videos/image2video');
      assert.match(init.headers.authorization, /^Bearer eyJ/);
      const sent = JSON.parse(init.body);
      assert.equal(sent.model_name, 'kling-v2-6');
      assert.equal(sent.image, 'https://img.test/a.png');
      return jsonResponse({ code: 0, data: { task_id: 'kl-1', task_status: 'submitted' } });
    };
    const r = await submit(env, 'kling', { model: 'kling-v2-6', prompt: 'x', images: ['https://img.test/a.png'], duration: 10 });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.task.upstream_task_id, 'kl-1');

    handler = (url) => {
      assert.equal(url, 'https://kling.test/v1/videos/image2video/kl-1');
      return jsonResponse({ code: 0, data: { task_id: 'kl-1', task_status: 'succeed', task_result: { videos: [{ url: 'https://cdn.test/kl.mp4' }] } } });
    };
    clock += 60;
    const done = await refreshTask(env, r.task, { deps, force: true });
    assert.equal(done.status, TASK_STATUS.SUCCESS);
    assert.equal((await store.listArtifacts(DB, done.task_id))[0].url, 'https://cdn.test/kl.mp4');
  });

  // ---- Suno ---------------------------------------------------------------
  await ta('sunoapi: MUSIC submit -> fetch list -> audio artifact', async () => {
    const env = { DB, UPSTREAM_BASE_URL: 'https://suno.test', UPSTREAM_API_KEY: 'suno-key' };
    handler = (url, init) => {
      assert.equal(url, 'https://suno.test/suno/submit/MUSIC');
      const sent = JSON.parse(init.body);
      assert.equal(sent.make_instrumental, false);
      assert.equal(sent.mv, 'chirp-v3-0');
      return jsonResponse({ code: 'success', data: 'su-1', message: 'ok' });
    };
    const r = await submit(env, 'sunoapi', { model: 'suno_music', prompt: 'jazz', title: 't' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.charged, Math.round(0.1 * 500000));

    handler = (url) => {
      assert.equal(url, 'https://suno.test/suno/fetch/su-1');
      return jsonResponse({ code: 200, data: [{ task_id: 'su-1', status: 'SUCCESS', audio_url: 'https://cdn.test/a.mp3' }] });
    };
    clock += 60;
    const done = await refreshTask(env, r.task, { deps, force: true });
    assert.equal(done.status, TASK_STATUS.SUCCESS);
    const arts = await store.listArtifacts(DB, done.task_id);
    assert.equal(arts.length, 1);
    assert.equal(arts[0].kind, 'audio');
    assert.equal(arts[0].content_type, 'audio/mpeg');
  });

  // ---- provider failure refunds ------------------------------------------
  await ta('vendor failure status refunds exactly once', async () => {
    const env = { DB, UPSTREAM_BASE_URL: 'https://xai.test', UPSTREAM_API_KEY: 'x-key' };
    handler = () => jsonResponse({ request_id: 'xa-1', status: 'pending' });
    const before = await DB.prepare('SELECT quota FROM users WHERE id = ?').bind(user.id).first();
    const r = await submit(env, 'xai', { model: 'grok-imagine-video', prompt: 'x', duration: 8 });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.task.status, TASK_STATUS.SUBMITTED);

    handler = () => jsonResponse({ status: 'failed', error: { message: 'moderation' } });
    clock += 60;
    const failed = await refreshTask(env, r.task, { deps, force: true });
    assert.equal(failed.status, TASK_STATUS.FAILURE);
    assert.equal(failed.billing_state, BILLING_STATE.REFUNDED);
    const after = await DB.prepare('SELECT quota FROM users WHERE id = ?').bind(user.id).first();
    assert.equal(after.quota, before.quota);
  });
}

if (!DatabaseSync) {
  console.log('  SKIPPED - node:sqlite is not available in this Node build (needs >= 22.5)');
} else {
  await integration();
}

console.log(`\ntest_tasks_vendor_plugins: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
