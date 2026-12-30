// newapi · GAP-033: xAI Grok Imagine video task plugin
//
// Verification note: this repository has no provider account/credential for
// this vendor. Everything below is verified offline against mocked upstream
// responses only (tests/test_tasks_vendor_plugins.mjs); it is NOT proof of a
// live integration.
//
// Upstream: `plugins/tasks/xai/plugin.js`, channel type 48
// (constant.ChannelTypeXai):
//
//   POST /v1/videos/generations
//        {model, prompt, duration, resolution, aspect_ratio?, image?, reference_images?}
//        -> {request_id, status:"pending"}  (HTTP 202 semantics)
//   GET  /v1/videos/:request_id
//        -> {status:"pending"|"done"|"failed", progress?, video:{url, respect_moderation}, usage}
//
// A video the provider moderated is not deliverable: `respect_moderation:
// false` fails the task (upstream videoURL/data.status === "done" check).
//
// Billing: xAI reports `usage.cost_in_usd_ticks` per job; this gateway
// pre-charges a fixed ModelPrice (USD per output second) like every other
// task plugin, so actual-cost reconciliation stays a provider-side concern.

import {
  planVendorCharge, vendorSelectOptions, upstreamArtifacts, localEchoArtifacts,
  isPlainObject, trimmed, parseSeconds, sizeToRatio,
} from './shared.js';

export const XAI_PLUGIN_KEY = 'xai';
export const XAI_CHANNEL_TYPE = 48; // upstream constant.ChannelTypeXai
export const WIRE_XAI_VIDEOS = 'xai_videos';

export const XAI_ACTIONS = Object.freeze(['generate', 'text_to_video', 'image_to_video']);

export const XAI_MODELS = Object.freeze([
  'grok-imagine-video', 'grok-imagine-video-1.5', 'grok-imagine-video-1.5-lite',
]);
export const XAI_RESOLUTIONS = Object.freeze(['480p', '720p', '1080p']);
export const XAI_ASPECT_RATIOS = Object.freeze(['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9', '5:2']);
export const XAI_DEFAULT_RESOLUTION = '480p';
export const XAI_DEFAULT_SECONDS = 8;
export const XAI_MAX_SECONDS = 15;

export function normalizeXaiRequest(body, { action: requested = 'generate' } = {}) {
  if (!isPlainObject(body)) return { ok: false, message: '请求体必须是 JSON 对象' };
  if (!XAI_ACTIONS.includes(requested)) {
    return { ok: false, message: `不支持的任务动作: ${String(requested)}（视频编辑/续写未覆盖，请用 /v1/videos/generations）` };
  }
  const model = trimmed(body.model);
  if (!model) return { ok: false, message: '缺少必填参数 model' };
  if (!XAI_MODELS.includes(model)) {
    return { ok: false, message: `不支持的 model: ${model}（支持 ${XAI_MODELS.join(' / ')}）` };
  }

  const prompt = typeof body.prompt === 'string' ? body.prompt : '';
  const images = Array.isArray(body.images) ? body.images.filter((u) => typeof u === 'string' && u.trim()) : [];
  const image = trimmed(body.image || body.image_url || images[0]);
  const action = requested === 'generate'
    ? (image ? 'image_to_video' : 'text_to_video')
    : requested;
  if (!prompt.trim() && !image) return { ok: false, message: '缺少必填参数 prompt（或 image）' };
  if (prompt.length > 8000) return { ok: false, message: 'prompt 过长（最多 8000 字符）' };
  if (action === 'image_to_video' && !image) return { ok: false, message: '图生视频需要 image' };

  const seconds = parseSeconds(body.seconds ?? body.duration, { min: 1, max: XAI_MAX_SECONDS });
  if (!seconds.ok) return { ok: false, message: `duration 必须是 1..${XAI_MAX_SECONDS} 的整数` };
  const resolution = trimmed(body.resolution).toLowerCase() || XAI_DEFAULT_RESOLUTION;
  if (!XAI_RESOLUTIONS.includes(resolution)) {
    return { ok: false, message: `resolution 必须是 ${XAI_RESOLUTIONS.join(' / ')}` };
  }
  const aspectRatio = trimmed(body.aspect_ratio || body.ratio) || sizeToRatio(body.size, XAI_ASPECT_RATIOS);
  if (aspectRatio && !XAI_ASPECT_RATIOS.includes(aspectRatio)) {
    return { ok: false, message: `aspect_ratio 必须是 ${XAI_ASPECT_RATIOS.join(' / ')}` };
  }

  return {
    ok: true,
    action,
    model,
    prompt,
    image,
    seconds: seconds.value || XAI_DEFAULT_SECONDS,
    resolution,
    aspectRatio,
  };
}

export function xaiPlan({ norm, groupRatio, cfg }) {
  return planVendorCharge({
    model: norm.model,
    units: norm.seconds,
    groupRatio,
    cfg,
    note: `xAI: ${norm.seconds}秒 @${norm.resolution}`,
    unit: '按秒',
  });
}

export function buildXaiSubmit({ norm, upstreamModel }) {
  const body = {
    model: upstreamModel,
    prompt: norm.prompt,
    duration: norm.seconds,
    resolution: norm.resolution,
  };
  if (norm.aspectRatio) body.aspect_ratio = norm.aspectRatio;
  if (norm.image) body.image = norm.image;
  return { path: '/v1/videos/generations', body };
}

export function parseXaiSubmit(payload) {
  const id = trimmed(payload?.request_id || payload?.id);
  return {
    id,
    status: 'SUBMITTED',
    progress: null,
    error: id ? '' : 'xAI 未返回 request_id',
    urls: [],
    softError: '',
  };
}

const XAI_STATUS = Object.freeze({
  pending: 'IN_PROGRESS',
  done: 'SUCCESS',
  failed: 'FAILURE',
  expired: 'FAILURE',
});

export function parseXaiPoll(payload) {
  const raw = trimmed(payload?.status);
  const status = XAI_STATUS[raw] || '';
  const video = isPlainObject(payload?.video) ? payload.video : null;
  const moderated = video && video.respect_moderation === false;
  const url = video ? trimmed(video.url) : '';
  return {
    id: trimmed(payload?.request_id),
    status: moderated ? 'FAILURE' : status,
    progress: Number.isFinite(Number(payload?.progress)) ? Number(payload.progress) : null,
    error: moderated ? '视频未通过 xAI 内容审核'
      : (status === 'FAILURE' ? (trimmed(payload?.error?.message) || 'xAI 任务失败') : ''),
    urls: status === 'SUCCESS' && !moderated && url && /^https?:\/\//i.test(url) ? [url] : [],
    softError: '',
  };
}

export function xaiArtifacts({ parsed }) {
  return upstreamArtifacts(Array.isArray(parsed?.urls) ? parsed.urls : [], { authRequired: 0 });
}

export const XAI_TASK_PLUGIN = Object.freeze({
  key: XAI_PLUGIN_KEY,
  actions: XAI_ACTIONS,
  normalize: (body, ctx) => normalizeXaiRequest(body, { action: ctx?.action }),
  plan: (args) => xaiPlan(args),
  selectOptions: () => vendorSelectOptions(XAI_CHANNEL_TYPE),
  wireFor: () => WIRE_XAI_VIDEOS,
  buildSubmit: (args) => buildXaiSubmit(args),
  pollPath: ({ upstreamTaskId }) => `/v1/videos/${encodeURIComponent(upstreamTaskId)}`,
  parseSubmit: (payload) => parseXaiSubmit(payload),
  parsePoll: (payload) => parseXaiPoll(payload),
  artifactsFor: (args) => xaiArtifacts(args),
  localArtifacts: () => localEchoArtifacts('video/mp4'),
  properties: (norm) => ({
    prompt: String(norm.prompt || '').slice(0, 2000),
    seconds: norm.seconds || 0,
    resolution: norm.resolution || '',
    aspect_ratio: norm.aspectRatio || '',
  }),
  logLabel: 'xai',
  channelTypes: Object.freeze([XAI_CHANNEL_TYPE]),
  models: XAI_MODELS,
});
