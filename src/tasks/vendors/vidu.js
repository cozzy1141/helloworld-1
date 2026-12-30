// newapi · GAP-033: Shengshu Vidu task plugin
//
// Verification note: this repository has no provider account/credential for
// this vendor. Everything below is verified offline against mocked upstream
// responses only (tests/test_tasks_vendor_plugins.mjs); it is NOT proof of a
// live integration.
//
// Upstream: `plugins/tasks/vidu/plugin.js`, channel type 52
// (constant.ChannelTypeVidu). Vendor API (`Authorization: Token <key>`):
//
//   POST /ent/v2/text2video      {model, prompt, duration?, resolution?, ...}
//   POST /ent/v2/img2video       {model, images:[url], prompt?, ...}
//   POST /ent/v2/start-end2video {model, images:[url,url], prompt, ...}
//   POST /ent/v2/reference2video {model, images:[url,...], prompt, ...}
//   GET  /ent/v2/tasks/:task_id/creations
//        -> {state: created|queueing|processing|success|failed, err_code, creations:[{url, watermarked_url}]}
//
// A channel pointing at another new-api gateway (key `sk-`) is the same wire
// under `/vidu` with Bearer auth.
//
// Billing: ModelPrice = USD per output second (model + resolution tier).

import {
  planVendorCharge, vendorSelectOptions, upstreamArtifacts, localEchoArtifacts,
  isPlainObject, trimmed, parseSeconds,
} from './shared.js';

export const VIDU_PLUGIN_KEY = 'vidu';
export const VIDU_CHANNEL_TYPE = 52; // upstream constant.ChannelTypeVidu
export const WIRE_VIDU_TOKEN = 'vidu_token';

export const VIDU_ACTIONS = Object.freeze([
  'generate', 'text_to_video', 'image_to_video', 'first_tail_to_video', 'reference_to_video',
]);

export const VIDU_MODELS = Object.freeze([
  'viduq3-pro', 'viduq3-turbo', 'viduq3-pro-fast', 'viduq3', 'viduq3-mix', 'viduq3-ad',
  'viduq3-drama', 'viduq4-preview',
  'viduq2-pro', 'viduq2-turbo', 'viduq2-pro-fast', 'viduq2',
  'viduq1-classic', 'viduq1', 'vidu2.0', 'vidu1.5',
]);

export const VIDU_RESOLUTIONS = Object.freeze(['360p', '540p', '720p', '1080p']);
export const VIDU_DEFAULT_SECONDS = 5;
export const VIDU_MAX_SECONDS = 16;

const PATHS = Object.freeze({
  text_to_video: '/ent/v2/text2video',
  image_to_video: '/ent/v2/img2video',
  first_tail_to_video: '/ent/v2/start-end2video',
  reference_to_video: '/ent/v2/reference2video',
});

function viaGateway(authKey) {
  return String(authKey || '').startsWith('sk-');
}

export function normalizeViduRequest(body, { action: requested = 'generate' } = {}) {
  if (!isPlainObject(body)) return { ok: false, message: '请求体必须是 JSON 对象' };
  if (!VIDU_ACTIONS.includes(requested)) {
    return { ok: false, message: `不支持的任务动作: ${String(requested)}` };
  }
  const model = trimmed(body.model);
  if (!model) return { ok: false, message: '缺少必填参数 model' };
  if (model.length > 200 || /[\u0000-\u001f\u007f]/.test(model)) return { ok: false, message: 'model 无效' };

  const prompt = typeof body.prompt === 'string' ? body.prompt : '';
  const images = [];
  for (const item of [body.image, body.input_reference, ...(Array.isArray(body.images) ? body.images : [])]) {
    const url = trimmed(item);
    if (url && /^https?:\/\//i.test(url) && !images.includes(url)) images.push(url);
  }
  if (!prompt.trim() && !images.length) {
    return { ok: false, message: '缺少 prompt 或参考图（至少提供一个）' };
  }
  if (prompt.length > 5000) return { ok: false, message: 'prompt 过长（最多 5000 字符）' };
  if (arrayHasInvalidUrl(body.images)) return { ok: false, message: 'images 必须是 http(s) 图片 URL' };

  const inferred = images.length > 2 ? 'reference_to_video'
    : (images.length === 2 ? 'first_tail_to_video' : (images.length === 1 ? 'image_to_video' : 'text_to_video'));
  const action = requested === 'generate' ? inferred : requested;
  if (action === 'text_to_video' && images.length) return { ok: false, message: '文生视频不接受参考图' };
  if (action === 'image_to_video' && images.length !== 1) return { ok: false, message: '图生视频需要 1 张参考图' };
  if (action === 'first_tail_to_video' && images.length !== 2) return { ok: false, message: '首尾帧视频需要 2 张参考图' };
  if (action === 'reference_to_video' && images.length < 1) return { ok: false, message: '参考生视频需要参考图' };

  const seconds = parseSeconds(body.seconds ?? body.duration, { min: 1, max: VIDU_MAX_SECONDS });
  if (!seconds.ok) return { ok: false, message: `duration 必须是 1..${VIDU_MAX_SECONDS} 的整数` };
  const resolution = trimmed(body.resolution).toLowerCase() || '';
  if (resolution && !VIDU_RESOLUTIONS.includes(resolution)) {
    return { ok: false, message: `resolution 必须是 ${VIDU_RESOLUTIONS.join(' / ')}` };
  }
  const seed = body.seed === undefined || body.seed === null || body.seed === '' ? null : Number(body.seed);
  if (seed !== null && (!Number.isInteger(seed) || seed < 0)) return { ok: false, message: 'seed 必须是非负整数' };

  return {
    ok: true,
    action,
    model,
    prompt,
    images,
    seconds: seconds.value || VIDU_DEFAULT_SECONDS,
    resolution,
    seed,
  };
}

function arrayHasInvalidUrl(value) {
  if (!Array.isArray(value)) return false;
  return value.some((item) => typeof item === 'string' && item.trim() && !/^https?:\/\//i.test(item.trim()));
}

export function viduPlan({ norm, groupRatio, cfg }) {
  return planVendorCharge({
    model: norm.model,
    units: norm.seconds,
    groupRatio,
    cfg,
    note: `Vidu: ${norm.seconds}秒${norm.resolution ? ` @${norm.resolution}` : ''}`,
    unit: '按秒',
  });
}

export function buildViduSubmit({ norm, upstreamModel, authKey }) {
  const gateway = viaGateway(authKey);
  const body = { model: upstreamModel };
  if (norm.prompt) body.prompt = norm.prompt;
  if (norm.images.length) body.images = norm.images;
  if (norm.seconds) body.duration = norm.seconds;
  if (norm.resolution) body.resolution = norm.resolution;
  if (norm.seed !== null) body.seed = norm.seed;
  return {
    path: `${gateway ? '/vidu' : ''}${PATHS[norm.action]}`,
    body,
    auth: gateway ? `Bearer ${authKey}` : `Token ${authKey}`,
  };
}

export function viduPollPath({ upstreamTaskId, authKey }) {
  return `${viaGateway(authKey) ? '/vidu' : ''}/ent/v2/tasks/${encodeURIComponent(upstreamTaskId)}/creations`;
}

const VIDU_STATUS = Object.freeze({
  created: 'SUBMITTED',
  queueing: 'SUBMITTED',
  processing: 'IN_PROGRESS',
  success: 'SUCCESS',
  failed: 'FAILURE',
});

export function parseViduSubmit(payload) {
  if (trimmed(payload?.state) === 'failed') {
    const error = trimmed(payload?.err_code) || 'vidu 创建任务失败';
    return { id: '', status: 'FAILURE', progress: null, error, urls: [], softError: error };
  }
  const id = trimmed(payload?.task_id);
  return {
    id,
    status: VIDU_STATUS[trimmed(payload?.state)] || 'SUBMITTED',
    progress: null,
    error: id ? '' : 'vidu 未返回 task_id',
    urls: [],
    softError: '',
  };
}

export function parseViduPoll(payload) {
  const raw = trimmed(payload?.state);
  const status = VIDU_STATUS[raw] || '';
  const creations = Array.isArray(payload?.creations) ? payload.creations : [];
  const urls = [];
  for (const item of creations) {
    const url = trimmed(item?.url || item?.watermarked_url);
    if (url && /^https?:\/\//i.test(url) && !urls.includes(url)) urls.push(url);
  }
  return {
    id: trimmed(payload?.task_id),
    status,
    progress: null,
    error: status === 'FAILURE' ? (trimmed(payload?.err_code) || 'vidu task failed') : '',
    urls: status === 'SUCCESS' ? urls : [],
    softError: '',
  };
}

export function viduArtifacts({ parsed }) {
  return upstreamArtifacts(Array.isArray(parsed?.urls) ? parsed.urls : [], { authRequired: 0 });
}

export const VIDU_TASK_PLUGIN = Object.freeze({
  key: VIDU_PLUGIN_KEY,
  actions: VIDU_ACTIONS,
  normalize: (body, ctx) => normalizeViduRequest(body, { action: ctx?.action }),
  plan: (args) => viduPlan(args),
  selectOptions: () => vendorSelectOptions(VIDU_CHANNEL_TYPE),
  wireFor: () => WIRE_VIDU_TOKEN,
  buildSubmit: (args) => buildViduSubmit(args),
  pollPath: (args) => viduPollPath(args),
  parseSubmit: (payload) => parseViduSubmit(payload),
  parsePoll: (payload) => parseViduPoll(payload),
  artifactsFor: (args) => viduArtifacts(args),
  localArtifacts: () => localEchoArtifacts('video/mp4'),
  properties: (norm) => ({
    prompt: String(norm.prompt || '').slice(0, 2000),
    seconds: norm.seconds || 0,
    resolution: norm.resolution || '',
    images: norm.images.length,
  }),
  logLabel: 'vidu',
  channelTypes: Object.freeze([VIDU_CHANNEL_TYPE]),
  models: VIDU_MODELS,
});
