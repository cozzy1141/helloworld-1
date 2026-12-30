// newapi · GAP-033: Alibaba DashScope (Wan) task plugin
//
// Verification note: this repository has no provider account/credential for
// this vendor. Everything below is verified offline against mocked upstream
// responses only (tests/test_tasks_vendor_plugins.mjs); it is NOT proof of a
// live integration.
//
// Upstream: QuantumNous/new-api `plugins/tasks/alibaba/plugin.js` +
// `relay/channel/task/jsplugin` host protocol. This is the vendor-native wire
// for text-to-video / image-to-video on DashScope, not the OpenAI compatible
// chat relay (channel type 17 stays usable for chat independently):
//
//   POST /api/v1/services/aigc/video-generation/video-synthesis
//        header X-DashScope-Async: enable
//        {model, input:{prompt, img_url?}, parameters:{resolution, ratio, duration, prompt_extend}}
//   GET  /api/v1/tasks/:task_id
//        {output:{task_id, task_status: PENDING|RUNNING|SUCCEEDED|FAILED, video_url}}
//
// Billing: DashScope bills per output second. The administrator's ModelPrice
// is USD per second for these models; without one the call fails closed.

import {
  planVendorCharge, vendorSelectOptions, vendorStatus, upstreamArtifacts, localEchoArtifacts,
  isPlainObject, trimmed, parseSeconds, sizeToRatio,
} from './shared.js';

export const ALIBABA_PLUGIN_KEY = 'alibaba';
export const ALIBABA_CHANNEL_TYPE = 17; // upstream constant.ChannelTypeAli
export const WIRE_ALIBABA_WAN = 'alibaba_wan';

export const ALIBABA_ACTIONS = Object.freeze(['generate', 'text_to_video', 'image_to_video']);

// Vendor model catalog (upstream plugins/tasks/alibaba/plugin.js WAN_MODELS).
export const ALIBABA_MODELS = Object.freeze([
  'wan3.0-video', 'wan3.0-video-prime', 'happywan',
  'wan2.7-t2v', 'wan2.7-i2v',
  'wan2.6-t2v', 'wan2.6-t2v-us', 'wan2.6-i2v', 'wan2.6-i2v-flash', 'wan2.6-i2v-us',
  'wan2.5-t2v-preview', 'wan2.5-i2v-preview',
  'wan2.2-t2v-plus', 'wan2.2-i2v-flash', 'wan2.2-i2v-plus', 'wan2.2-kf2v-flash', 'wan2.2-s2v',
  'wanx2.1-t2v-plus',
]);

export const ALIBABA_RESOLUTIONS = Object.freeze(['480P', '720P', '1080P']);
export const ALIBABA_RATIOS = Object.freeze(['16:9', '9:16', '1:1', '4:3', '3:4', '21:9', 'adaptive']);
export const ALIBABA_DEFAULT_RESOLUTION = '1080P';
export const ALIBABA_DEFAULT_SECONDS = 5;
export const ALIBABA_MAX_SECONDS = 45;

const VIDEO_PATH = '/api/v1/services/aigc/video-generation/video-synthesis';

export function normalizeAlibabaRequest(body, { action: requested = 'generate' } = {}) {
  if (!isPlainObject(body)) return { ok: false, message: '请求体必须是 JSON 对象' };
  if (!ALIBABA_ACTIONS.includes(requested)) {
    return { ok: false, message: `不支持的任务动作: ${String(requested)}` };
  }
  const model = trimmed(body.model);
  if (!model) return { ok: false, message: '缺少必填参数 model' };
  if (model.length > 200 || /[\u0000-\u001f\u007f]/.test(model)) return { ok: false, message: 'model 无效' };

  const prompt = typeof body.prompt === 'string' ? body.prompt : '';
  if (!prompt.trim()) return { ok: false, message: '缺少必填参数 prompt（非空字符串）' };
  if (prompt.length > 32000) return { ok: false, message: 'prompt 过长（最多 32000 字符）' };

  const images = Array.isArray(body.images) ? body.images.filter((u) => typeof u === 'string' && u.trim()) : [];
  const image = trimmed(body.img_url || body.image_url || body.first_frame_url || body.image || images[0]);
  const action = requested === 'generate'
    ? (image ? 'image_to_video' : 'text_to_video')
    : requested;
  if (action === 'image_to_video' && !image) {
    return { ok: false, message: '图生视频需要 img_url（或 image / first_frame_url / images[0]）' };
  }

  const seconds = parseSeconds(body.seconds ?? body.duration, { min: 1, max: ALIBABA_MAX_SECONDS });
  if (!seconds.ok) return { ok: false, message: `duration 必须是 1..${ALIBABA_MAX_SECONDS} 的整数` };

  let resolution = trimmed(body.resolution).toUpperCase();
  let ratio = trimmed(body.ratio || body.aspect_ratio);
  if (!resolution) {
    const m = /^\d{2,5}x(\d{2,5})$/i.exec(trimmed(body.size));
    const height = m ? Number(m[1]) : 0;
    if (height) resolution = height >= 1000 ? '1080P' : (height >= 700 ? '720P' : '480P');
  }
  if (!resolution) resolution = ALIBABA_DEFAULT_RESOLUTION;
  if (!ALIBABA_RESOLUTIONS.includes(resolution)) {
    return { ok: false, message: `resolution 必须是 ${ALIBABA_RESOLUTIONS.join(' / ')}` };
  }
  if (!ratio) ratio = sizeToRatio(body.size, ALIBABA_RATIOS) || '16:9';
  if (!ALIBABA_RATIOS.includes(ratio)) {
    return { ok: false, message: `ratio 必须是 ${ALIBABA_RATIOS.join(' / ')}` };
  }

  return {
    ok: true,
    action,
    model,
    prompt,
    seconds: seconds.value || ALIBABA_DEFAULT_SECONDS,
    resolution,
    ratio,
    image,
    images: image ? [image, ...images.filter((u) => u !== image)] : images,
  };
}

export function alibabaPlan({ norm, groupRatio, cfg }) {
  return planVendorCharge({
    model: norm.model,
    units: norm.seconds,
    groupRatio,
    cfg,
    note: `视频: ${norm.seconds}秒 @${norm.resolution}`,
    unit: '按秒',
  });
}

export function buildAlibabaSubmit({ norm, upstreamModel }) {
  const input = { prompt: norm.prompt };
  if (norm.image) input.img_url = norm.image;
  return {
    path: VIDEO_PATH,
    headers: { 'X-DashScope-Async': 'enable' },
    body: {
      model: upstreamModel,
      input,
      parameters: {
        resolution: norm.resolution,
        ratio: norm.ratio,
        duration: norm.seconds,
        prompt_extend: true,
      },
    },
  };
}

function outputOf(payload) {
  return isPlainObject(payload?.output) ? payload.output : {};
}

export function parseAlibabaSubmit(payload) {
  const output = outputOf(payload);
  const status = vendorStatus(output.task_status);
  return {
    id: trimmed(output.task_id),
    status: status === 'QUEUED' ? 'SUBMITTED' : status,
    progress: null,
    error: status === 'FAILURE' ? trimmed(output.message || payload?.message || output.code) : '',
    urls: [],
    softError: '',
  };
}

export function parseAlibabaPoll(payload) {
  const output = outputOf(payload);
  const mapped = vendorStatus(output.task_status);
  return {
    id: trimmed(output.task_id),
    status: mapped,
    progress: null,
    error: mapped === 'FAILURE'
      ? trimmed(output.message || payload?.message || output.code || 'task failed')
      : '',
    urls: upstreamUrls(output),
    softError: '',
  };
}

function upstreamUrls(output) {
  const out = [];
  for (const key of ['video_url', 'url', 'output_url']) {
    const url = trimmed(output?.[key]);
    if (url && /^https?:\/\//i.test(url)) out.push(url);
  }
  const results = Array.isArray(output?.results) ? output.results : [];
  for (const item of results) {
    const url = trimmed(item?.url || item?.video_url);
    if (url && /^https?:\/\//i.test(url) && !out.includes(url)) out.push(url);
  }
  return out;
}

export function alibabaArtifacts({ parsed }) {
  return upstreamArtifacts(Array.isArray(parsed?.urls) ? parsed.urls : []);
}

export const ALIBABA_TASK_PLUGIN = Object.freeze({
  key: ALIBABA_PLUGIN_KEY,
  actions: ALIBABA_ACTIONS,
  normalize: (body, ctx) => normalizeAlibabaRequest(body, { action: ctx?.action }),
  plan: (args) => alibabaPlan(args),
  selectOptions: () => vendorSelectOptions(ALIBABA_CHANNEL_TYPE),
  wireFor: () => WIRE_ALIBABA_WAN,
  buildSubmit: (args) => buildAlibabaSubmit(args),
  pollPath: ({ upstreamTaskId }) => `/api/v1/tasks/${encodeURIComponent(upstreamTaskId)}`,
  parseSubmit: (payload) => parseAlibabaSubmit(payload),
  parsePoll: (payload) => parseAlibabaPoll(payload),
  artifactsFor: (args) => alibabaArtifacts(args),
  localArtifacts: () => localEchoArtifacts('video/mp4'),
  properties: (norm) => ({
    prompt: String(norm.prompt || '').slice(0, 2000),
    seconds: norm.seconds || 0,
    resolution: norm.resolution || '',
    ratio: norm.ratio || '',
  }),
  logLabel: 'alibaba',
  channelTypes: Object.freeze([ALIBABA_CHANNEL_TYPE]),
  models: ALIBABA_MODELS,
});
