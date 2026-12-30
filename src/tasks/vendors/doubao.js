// newapi · GAP-033: Volcengine Ark (Doubao Seedance) task plugin
//
// Verification note: this repository has no provider account/credential for
// this vendor. Everything below is verified offline against mocked upstream
// responses only (tests/test_tasks_vendor_plugins.mjs); it is NOT proof of a
// live integration.
//
// Upstream: `plugins/tasks/doubao/plugin.js` (task wire, not Seedream images
// which `openai_image` already covers as their own protocol):
//
//   POST /api/v3/contents/generations/tasks
//        {model, content:[{type:"image_url",image_url:{url}},{type:"text",text}],
//         duration?, resolution?, ratio?}
//   GET  /api/v3/contents/generations/tasks/:task_id
//        {id, status: queued|running|succeeded|failed, content:{video_url}, error}
//
// Channel type 54 (upstream constant.ChannelTypeDoubaoVideo). Billing per
// output second via the administrator's ModelPrice; no invented prices.

import {
  planVendorCharge, vendorSelectOptions, vendorStatus, upstreamArtifacts, localEchoArtifacts,
  isPlainObject, trimmed, parseSeconds, sizeToRatio,
} from './shared.js';

export const DOUBAO_PLUGIN_KEY = 'doubao';
export const DOUBAO_CHANNEL_TYPE = 54; // upstream constant.ChannelTypeDoubaoVideo
export const WIRE_DOUBAO_SEEDANCE = 'doubao_seedance';

export const DOUBAO_ACTIONS = Object.freeze(['generate', 'text_to_video', 'image_to_video']);

export const DOUBAO_MODELS = Object.freeze([
  'doubao-seedance-1-0-pro-250528',
  'doubao-seedance-1-0-lite-t2v',
  'doubao-seedance-1-0-lite-i2v',
  'doubao-seedance-1-5-pro-251215',
  'doubao-seedance-2-0-260128',
  'doubao-seedance-2-0-fast-260128',
  'doubao-seedance-2-0-mini-260615',
  'doubao-seedance-2-5-260628',
]);

export const DOUBAO_RESOLUTIONS = Object.freeze(['480p', '720p', '1080p', '4k']);
export const DOUBAO_RATIOS = Object.freeze(['16:9', '9:16', '1:1', '4:3', '3:4', '21:9', 'adaptive']);
export const DOUBAO_DEFAULT_RESOLUTION = '720p';
export const DOUBAO_DEFAULT_SECONDS = 5;
export const DOUBAO_MAX_SECONDS = 30;

const SUBMIT_PATH = '/api/v3/contents/generations/tasks';

export function normalizeDoubaoRequest(body, { action: requested = 'generate' } = {}) {
  if (!isPlainObject(body)) return { ok: false, message: '请求体必须是 JSON 对象' };
  if (!DOUBAO_ACTIONS.includes(requested)) {
    return { ok: false, message: `不支持的任务动作: ${String(requested)}` };
  }
  const model = trimmed(body.model);
  if (!model) return { ok: false, message: '缺少必填参数 model' };
  if (model.length > 200 || /[\u0000-\u001f\u007f]/.test(model)) return { ok: false, message: 'model 无效' };

  const prompt = typeof body.prompt === 'string' ? body.prompt : '';
  if (!prompt.trim()) return { ok: false, message: '缺少必填参数 prompt（非空字符串）' };
  if (prompt.length > 32000) return { ok: false, message: 'prompt 过长（最多 32000 字符）' };

  const images = [];
  const declared = Array.isArray(body.images) ? body.images : [];
  for (const item of [body.image, body.image_url, body.first_frame_image, ...declared]) {
    const url = trimmed(item);
    if (url && !images.includes(url)) images.push(url);
  }
  const action = requested === 'generate'
    ? (images.length ? 'image_to_video' : 'text_to_video')
    : requested;
  if (action === 'image_to_video' && !images.length) {
    return { ok: false, message: '图生视频需要 image（或 image_url / images[0]）' };
  }

  const seconds = parseSeconds(body.seconds ?? body.duration, { min: 1, max: DOUBAO_MAX_SECONDS, allowAuto: true });
  if (!seconds.ok) return { ok: false, message: `duration 必须是 1..${DOUBAO_MAX_SECONDS}（或 -1 表示自动）` };
  const resolution = trimmed(body.resolution).toLowerCase() || DOUBAO_DEFAULT_RESOLUTION;
  if (!DOUBAO_RESOLUTIONS.includes(resolution)) {
    return { ok: false, message: `resolution 必须是 ${DOUBAO_RESOLUTIONS.join(' / ')}` };
  }
  const ratio = trimmed(body.ratio || body.aspect_ratio) || sizeToRatio(body.size, DOUBAO_RATIOS) || '';
  if (ratio && !DOUBAO_RATIOS.includes(ratio)) {
    return { ok: false, message: `ratio 必须是 ${DOUBAO_RATIOS.join(' / ')}` };
  }

  return {
    ok: true,
    action,
    model,
    prompt,
    seconds: seconds.value || DOUBAO_DEFAULT_SECONDS,
    resolution,
    ratio,
    images,
  };
}

export function doubaoPlan({ norm, groupRatio, cfg }) {
  return planVendorCharge({
    model: norm.model,
    units: norm.seconds,
    groupRatio,
    cfg,
    note: `视频: ${norm.seconds}秒 @${norm.resolution}`,
    unit: '按秒',
  });
}

export function buildDoubaoSubmit({ norm, upstreamModel }) {
  const content = norm.images.map((url) => ({ type: 'image_url', image_url: { url } }));
  content.push({ type: 'text', text: norm.prompt });
  const body = { model: upstreamModel, content };
  if (norm.seconds) body.duration = norm.seconds;
  if (norm.resolution) body.resolution = norm.resolution;
  if (norm.ratio) body.ratio = norm.ratio;
  return { path: SUBMIT_PATH, body };
}

export function parseDoubaoSubmit(payload) {
  const status = vendorStatus(payload?.status);
  return {
    id: trimmed(payload?.id || payload?.task_id),
    status: status === 'QUEUED' ? 'SUBMITTED' : status,
    progress: null,
    error: '',
    urls: [],
    softError: '',
  };
}

export function parseDoubaoPoll(payload) {
  const status = vendorStatus(payload?.status);
  const video = trimmed(payload?.content?.video_url);
  return {
    id: trimmed(payload?.id || payload?.task_id),
    status,
    progress: null,
    error: status === 'FAILURE'
      ? trimmed(payload?.error?.message || payload?.message || 'task failed')
      : '',
    urls: video && /^https?:\/\//i.test(video) ? [video] : [],
    softError: '',
  };
}

export function doubaoArtifacts({ parsed }) {
  return upstreamArtifacts(Array.isArray(parsed?.urls) ? parsed.urls : []);
}

export const DOUBAO_TASK_PLUGIN = Object.freeze({
  key: DOUBAO_PLUGIN_KEY,
  actions: DOUBAO_ACTIONS,
  normalize: (body, ctx) => normalizeDoubaoRequest(body, { action: ctx?.action }),
  plan: (args) => doubaoPlan(args),
  selectOptions: () => vendorSelectOptions(DOUBAO_CHANNEL_TYPE),
  wireFor: () => WIRE_DOUBAO_SEEDANCE,
  buildSubmit: (args) => buildDoubaoSubmit(args),
  pollPath: ({ upstreamTaskId }) => `${SUBMIT_PATH}/${encodeURIComponent(upstreamTaskId)}`,
  parseSubmit: (payload) => parseDoubaoSubmit(payload),
  parsePoll: (payload) => parseDoubaoPoll(payload),
  artifactsFor: (args) => doubaoArtifacts(args),
  localArtifacts: () => localEchoArtifacts('video/mp4'),
  properties: (norm) => ({
    prompt: String(norm.prompt || '').slice(0, 2000),
    seconds: norm.seconds || 0,
    resolution: norm.resolution || '',
    ratio: norm.ratio || '',
  }),
  logLabel: 'doubao',
  channelTypes: Object.freeze([DOUBAO_CHANNEL_TYPE]),
  models: DOUBAO_MODELS,
});
