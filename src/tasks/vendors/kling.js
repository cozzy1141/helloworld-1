// newapi · GAP-033: Kuaishou Kling task plugin
//
// Verification note: this repository has no provider account/credential for
// this vendor. Everything below is verified offline against mocked upstream
// responses only (tests/test_tasks_vendor_plugins.mjs); it is NOT proof of a
// live integration.
//
// Upstream: `plugins/tasks/kling/plugin.js`, channel type 50
// (constant.ChannelTypeKling):
//
//   POST /v1/videos/text2video   {model_name, prompt, negative_prompt?, duration, mode, aspect_ratio?}
//   POST /v1/videos/image2video  {model_name, prompt, image, duration, mode, ...}
//   GET  /v1/videos/text2video/:task_id   -> {code, data:{task_status, task_result:{videos:[{url}]}}}
//   GET  /v1/videos/image2video/:task_id
//
// Auth: the vendor API signs every request with a short-lived HS256 JWT built
// from `ak|sk`; a channel pointing at another new-api gateway with a `sk-`
// key uses Bearer under `/kling`.
//
// Not covered: Kling 4.0 (`/text-to-video/kling-4.0`, `GET /tasks?task_ids=`)
// puts the model in the path and answers a list; it fails closed with an
// explicit message instead of silently using the wrong route.
//
// Billing: ModelPrice = USD per output second for (model, mode); the vendor
// bills credits that differ per mode, so per-mode model mapping is the
// administrator's lever.

import {
  planVendorCharge, vendorSelectOptions, upstreamArtifacts, localEchoArtifacts,
  isPlainObject, trimmed, parseSeconds, jwtHS256,
} from './shared.js';

export const KLING_PLUGIN_KEY = 'kling';
export const KLING_CHANNEL_TYPE = 50; // upstream constant.ChannelTypeKling
export const WIRE_KLING_JWT = 'kling_jwt';

export const KLING_ACTIONS = Object.freeze(['generate', 'text_to_video', 'image_to_video']);

export const KLING_MODELS = Object.freeze([
  'kling-v2-5-turbo', 'kling-v2-6', 'kling-v3',
]);
export const KLING_UNSUPPORTED_MODELS = Object.freeze(['kling-4.0']);

export const KLING_MODES = Object.freeze(['std', 'pro']);
export const KLING_ASPECT_RATIOS = Object.freeze(['16:9', '9:16', '1:1']);
export const KLING_DEFAULT_SECONDS = 5;

export function normalizeKlingRequest(body, { action: requested = 'generate' } = {}) {
  if (!isPlainObject(body)) return { ok: false, message: '请求体必须是 JSON 对象' };
  if (!KLING_ACTIONS.includes(requested)) {
    return { ok: false, message: `不支持的任务动作: ${String(requested)}` };
  }
  const model = trimmed(body.model);
  if (!model) return { ok: false, message: '缺少必填参数 model' };
  if (KLING_UNSUPPORTED_MODELS.includes(model)) {
    return {
      ok: false,
      message: `可灵 ${model} 使用 model-in-path 提交（/text-to-video/${model} + GET /tasks），本插件暂未覆盖；请改用 kling-v2-6 / kling-v3 或在渠道映射到兼容模型`,
    };
  }
  if (!KLING_MODELS.includes(model)) {
    return { ok: false, message: `不支持的 model: ${model}（支持 ${KLING_MODELS.join(' / ')}）` };
  }

  const prompt = typeof body.prompt === 'string' ? body.prompt : '';
  if (!prompt.trim()) return { ok: false, message: '缺少必填参数 prompt（非空字符串）' };
  if (prompt.length > 2500) return { ok: false, message: 'prompt 过长（最多 2500 字符）' };

  const images = Array.isArray(body.images) ? body.images.filter((u) => typeof u === 'string' && u.trim()) : [];
  const image = trimmed(body.image || body.image_url || body.first_frame_image || images[0]);
  const action = requested === 'generate'
    ? (image ? 'image_to_video' : 'text_to_video')
    : requested;
  if (action === 'image_to_video' && !image) {
    return { ok: false, message: '图生视频需要 image（或 image_url / images[0]）' };
  }

  const seconds = parseSeconds(body.seconds ?? body.duration, { min: 5, max: 10 });
  if (body.seconds === undefined && body.duration === undefined) {
    // vendor default
  } else if (!seconds.ok || (seconds.value !== 5 && seconds.value !== 10)) {
    return { ok: false, message: 'duration 必须是 5 或 10 秒' };
  }
  const mode = trimmed(body.mode).toLowerCase() || 'std';
  if (!KLING_MODES.includes(mode)) return { ok: false, message: `mode 必须是 ${KLING_MODES.join(' / ')}` };
  const aspectRatio = trimmed(body.aspect_ratio || body.ratio);
  if (aspectRatio && !KLING_ASPECT_RATIOS.includes(aspectRatio)) {
    return { ok: false, message: `aspect_ratio 必须是 ${KLING_ASPECT_RATIOS.join(' / ')}` };
  }
  if (body.cfg_scale !== undefined && body.cfg_scale !== null) {
    const cfg = Number(body.cfg_scale);
    if (!(cfg >= 0 && cfg <= 1)) return { ok: false, message: 'cfg_scale 必须在 0..1 之间' };
  }

  return {
    ok: true,
    action,
    model,
    prompt,
    negativePrompt: typeof body.negative_prompt === 'string' ? body.negative_prompt : '',
    image,
    imageTail: trimmed(body.image_tail || body.last_frame_image),
    seconds: seconds.value || KLING_DEFAULT_SECONDS,
    mode,
    aspectRatio,
    cfgScale: body.cfg_scale === undefined || body.cfg_scale === null ? null : Number(body.cfg_scale),
    callbackUrl: '',
  };
}

export function klingPlan({ norm, groupRatio, cfg }) {
  return planVendorCharge({
    model: norm.model,
    units: norm.seconds,
    groupRatio,
    cfg,
    note: `可灵: ${norm.mode} ${norm.seconds}秒`,
    unit: '按秒',
  });
}

function viaGateway(authKey) {
  return String(authKey || '').startsWith('sk-');
}

const SUBMIT_PATHS = Object.freeze({
  text_to_video: '/v1/videos/text2video',
  image_to_video: '/v1/videos/image2video',
});

export async function buildKlingSubmit({ norm, upstreamModel, authKey }) {
  const gateway = viaGateway(authKey);
  const path = `${gateway ? '/kling' : ''}${SUBMIT_PATHS[norm.action]}`;
  const body = {
    model_name: upstreamModel,
    prompt: norm.prompt,
    duration: String(norm.seconds),
    mode: norm.mode,
  };
  if (norm.negativePrompt) body.negative_prompt = norm.negativePrompt;
  if (norm.aspectRatio) body.aspect_ratio = norm.aspectRatio;
  if (norm.cfgScale !== null) body.cfg_scale = norm.cfgScale;
  if (norm.action === 'image_to_video') {
    body.image = norm.image;
    if (norm.imageTail) body.image_tail = norm.imageTail;
  }
  if (gateway) return { path, body, auth: `Bearer ${authKey}` };
  const parts = String(authKey || '').split('|');
  if (parts.length !== 2) {
    throw new Error("可灵直连密钥格式应为 'ak|sk'（网关渠道使用 sk- 前缀）");
  }
  const now = Math.floor(Date.now() / 1000);
  const token = await jwtHS256({
    iss: parts[0].trim(), exp: now + 1800, nbf: now - 5,
  }, parts[1].trim());
  return { path, body, auth: `Bearer ${token}` };
}

export function klingPollPath({ upstreamTaskId, action, authKey, properties }) {
  // The engine row's action is the public one (`generate`); the resolved
  // vendor action is persisted in properties at submit.
  const resolved = properties?.action || action;
  const kind = resolved === 'image_to_video' ? 'image2video' : 'text2video';
  const prefix = viaGateway(authKey) ? '/kling' : '';
  return `${prefix}/v1/videos/${kind}/${encodeURIComponent(upstreamTaskId)}`;
}

const KLING_STATUS = Object.freeze({
  submitted: 'SUBMITTED',
  processing: 'IN_PROGRESS',
  succeed: 'SUCCESS',
  failed: 'FAILURE',
});

function klingError(payload, fallback) {
  const code = Number(payload?.code);
  if (Number.isFinite(code) && code !== 0) {
    return trimmed(payload?.message || payload?.data?.task_status_msg || `${fallback} (code ${code})`);
  }
  return trimmed(payload?.data?.task_status_msg);
}

export function parseKlingSubmit(payload) {
  const error = klingError(payload, 'kling submit failed');
  if (error) return { id: '', status: 'FAILURE', progress: null, error, urls: [], softError: error };
  const id = trimmed(payload?.data?.task_id);
  return {
    id,
    status: KLING_STATUS[trimmed(payload?.data?.task_status)] || 'SUBMITTED',
    progress: null,
    error: id ? '' : 'kling 未返回 task_id',
    urls: [],
    softError: '',
  };
}

export function parseKlingPoll(payload) {
  const raw = trimmed(payload?.data?.task_status);
  const status = KLING_STATUS[raw] || '';
  const videos = Array.isArray(payload?.data?.task_result?.videos) ? payload.data.task_result.videos : [];
  const urls = [];
  for (const video of videos) {
    const url = trimmed(video?.url);
    if (url && /^https?:\/\//i.test(url) && !urls.includes(url)) urls.push(url);
  }
  return {
    id: trimmed(payload?.data?.task_id),
    status,
    progress: null,
    error: status === 'FAILURE' ? (klingError(payload, 'kling task failed') || 'kling task failed') : '',
    urls: status === 'SUCCESS' ? urls : [],
    softError: '',
  };
}

export function klingArtifacts({ parsed }) {
  return upstreamArtifacts(Array.isArray(parsed?.urls) ? parsed.urls : [], { authRequired: 0 });
}

export const KLING_TASK_PLUGIN = Object.freeze({
  key: KLING_PLUGIN_KEY,
  actions: KLING_ACTIONS,
  normalize: (body, ctx) => normalizeKlingRequest(body, { action: ctx?.action }),
  plan: (args) => klingPlan(args),
  selectOptions: () => vendorSelectOptions(KLING_CHANNEL_TYPE),
  wireFor: () => WIRE_KLING_JWT,
  buildSubmit: (args) => buildKlingSubmit(args),
  pollPath: (args) => klingPollPath(args),
  parseSubmit: (payload) => parseKlingSubmit(payload),
  parsePoll: (payload) => parseKlingPoll(payload),
  artifactsFor: (args) => klingArtifacts(args),
  localArtifacts: () => localEchoArtifacts('video/mp4'),
  properties: (norm) => ({
    prompt: String(norm.prompt || '').slice(0, 2000),
    seconds: norm.seconds || 0,
    mode: norm.mode || '',
    aspect_ratio: norm.aspectRatio || '',
    action: norm.action,
  }),
  logLabel: 'kling',
  channelTypes: Object.freeze([KLING_CHANNEL_TYPE]),
  models: KLING_MODELS,
});
