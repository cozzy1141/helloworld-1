// newapi · GAP-033: MiniMax Hailuo task plugin
//
// Verification note: this repository has no provider account/credential for
// this vendor. Everything below is verified offline against mocked upstream
// responses only (tests/test_tasks_vendor_plugins.mjs); it is NOT proof of a
// live integration.
//
// Upstream: `plugins/tasks/hailuo/plugin.js`, channel type 35
// (constant.ChannelTypeMiniMax). Vendor-native v1 wire (MiniMax-Hailuo-02/2.3,
// T2V/I2V/S2V-01):
//
//   POST /v1/video_generation
//        {model, prompt, duration?, resolution?, first_frame_image?}
//        -> {task_id, base_resp:{status_code,status_msg}}
//   GET  /v1/query/video_generation?task_id=:id
//        -> {task_id, status: Queueing|Processing|Success|Fail, file_id}
//   GET  /v1/files/retrieve?file_id=:file_id
//        -> {file:{download_url, filename}}
//
// MiniMax has no public video URL: the last hop is a second authenticated
// call, so `artifactsFor` is async and runs it with the channel key (the
// engine awaits the hook; the existing sync hooks are untouched).
//
// Billing per output second (administrator ModelPrice = USD/second).

import {
  planVendorCharge, vendorSelectOptions, vendorStatus, upstreamArtifacts, localEchoArtifacts,
  isPlainObject, trimmed, parseSeconds,
} from './shared.js';

export const HAILUO_PLUGIN_KEY = 'hailuo';
export const HAILUO_CHANNEL_TYPE = 35; // upstream constant.ChannelTypeMiniMax
export const WIRE_HAILUO_V1 = 'hailuo_v1';

export const HAILUO_ACTIONS = Object.freeze(['generate', 'text_to_video', 'image_to_video']);

export const HAILUO_MODELS = Object.freeze([
  'MiniMax-Hailuo-2.3',
  'MiniMax-Hailuo-2.3-Fast',
  'MiniMax-Hailuo-02',
  'T2V-01-Director',
  'T2V-01',
  'I2V-01-Director',
  'I2V-01-live',
  'I2V-01',
  'S2V-01',
]);

export const HAILUO_RESOLUTIONS = Object.freeze(['512P', '720P', '768P', '1080P']);
export const HAILUO_DEFAULT_RESOLUTION = '768P';
export const HAILUO_DEFAULT_SECONDS = 6;
export const HAILUO_MAX_SECONDS = 10;

const SUBMIT_PATH = '/v1/video_generation';
const QUERY_PATH = '/v1/query/video_generation';
const FILE_PATH = '/v1/files/retrieve';

export function normalizeHailuoRequest(body, { action: requested = 'generate' } = {}) {
  if (!isPlainObject(body)) return { ok: false, message: '请求体必须是 JSON 对象' };
  if (!HAILUO_ACTIONS.includes(requested)) {
    return { ok: false, message: `不支持的任务动作: ${String(requested)}` };
  }
  const model = trimmed(body.model);
  if (!model) return { ok: false, message: '缺少必填参数 model' };
  if (model.length > 200 || /[\u0000-\u001f\u007f]/.test(model)) return { ok: false, message: 'model 无效' };

  const prompt = typeof body.prompt === 'string' ? body.prompt : '';
  if (!prompt.trim()) return { ok: false, message: '缺少必填参数 prompt（非空字符串）' };
  if (prompt.length > 32000) return { ok: false, message: 'prompt 过长（最多 32000 字符）' };

  const images = Array.isArray(body.images) ? body.images.filter((u) => typeof u === 'string' && u.trim()) : [];
  const image = trimmed(body.first_frame_image || body.image || body.image_url || images[0]);
  const lastFrame = trimmed(body.last_frame_image || body.last_frame || images[1]);
  const action = requested === 'generate'
    ? (image ? 'image_to_video' : 'text_to_video')
    : requested;
  if (action === 'image_to_video' && !image) {
    return { ok: false, message: '图生视频需要 first_frame_image（或 image / images[0]）' };
  }

  const seconds = parseSeconds(body.seconds ?? body.duration, { min: 1, max: HAILUO_MAX_SECONDS });
  if (!seconds.ok) return { ok: false, message: `duration 必须是 1..${HAILUO_MAX_SECONDS} 的整数` };
  const resolution = trimmed(body.resolution).toUpperCase() || HAILUO_DEFAULT_RESOLUTION;
  if (!HAILUO_RESOLUTIONS.includes(resolution)) {
    return { ok: false, message: `resolution 必须是 ${HAILUO_RESOLUTIONS.join(' / ')}` };
  }

  return {
    ok: true,
    action,
    model,
    prompt,
    seconds: seconds.value || HAILUO_DEFAULT_SECONDS,
    resolution,
    image,
    lastFrame,
  };
}

export function hailuoPlan({ norm, groupRatio, cfg }) {
  return planVendorCharge({
    model: norm.model,
    units: norm.seconds,
    groupRatio,
    cfg,
    note: `视频: ${norm.seconds}秒 @${norm.resolution}`,
    unit: '按秒',
  });
}

export function buildHailuoSubmit({ norm, upstreamModel }) {
  const body = { model: upstreamModel, prompt: norm.prompt };
  if (norm.action === 'image_to_video' && norm.image) body.first_frame_image = norm.image;
  if (norm.action === 'image_to_video' && norm.lastFrame) body.last_frame_image = norm.lastFrame;
  if (norm.seconds) body.duration = norm.seconds;
  if (norm.resolution) body.resolution = norm.resolution;
  return { path: SUBMIT_PATH, body };
}

export function parseHailuoSubmit(payload) {
  const code = Number(payload?.base_resp?.status_code);
  const failed = Number.isFinite(code) && code !== 0;
  return {
    id: trimmed(payload?.task_id),
    status: 'SUBMITTED',
    progress: null,
    error: failed ? trimmed(payload?.base_resp?.status_msg || 'submit failed') : '',
    urls: [],
    softError: failed ? trimmed(payload?.base_resp?.status_msg || 'submit failed') : '',
  };
}

export function parseHailuoPoll(payload) {
  const status = vendorStatus(payload?.status);
  return {
    id: trimmed(payload?.task_id),
    status,
    progress: null,
    error: status === 'FAILURE' ? trimmed(payload?.base_resp?.status_msg || 'task failed') : '',
    urls: [],
    softError: '',
    fileId: trimmed(payload?.file_id),
  };
}

export function hailuoPollPath({ upstreamTaskId }) {
  return `${QUERY_PATH}?task_id=${encodeURIComponent(upstreamTaskId)}`;
}

// MiniMax needs a second call for the actual download URL. The retrieve call
// is authenticated with the same channel key the engine uses for polling.
export async function hailuoArtifacts({
  wire, parsed, base, upstreamTaskId, authKey, fetch: fetchImpl,
} = {}) {
  void wire;
  const fileId = trimmed(parsed?.fileId);
  if (!fileId || !base || typeof fetchImpl !== 'function') return [];
  const url = `${String(base).replace(/\/+$/, '')}${FILE_PATH}?file_id=${encodeURIComponent(fileId)}`;
  let resp;
  try {
    resp = await fetchImpl(url, {
      method: 'GET',
      headers: authKey ? { authorization: `Bearer ${authKey}` } : {},
    });
  } catch {
    return [];
  }
  if (!resp || !resp.ok) { await resp?.body?.cancel?.().catch?.(() => {}); return []; }
  const payload = await resp.json().catch(() => null);
  const download = trimmed(payload?.file?.download_url);
  if (!download || !/^https?:\/\//i.test(download)) return [];
  const filename = trimmed(payload?.file?.filename) || `${upstreamTaskId || 'video'}.mp4`;
  return upstreamArtifacts([download], { filename, authRequired: 0 });
}

export const HAILUO_TASK_PLUGIN = Object.freeze({
  key: HAILUO_PLUGIN_KEY,
  actions: HAILUO_ACTIONS,
  normalize: (body, ctx) => normalizeHailuoRequest(body, { action: ctx?.action }),
  plan: (args) => hailuoPlan(args),
  selectOptions: () => vendorSelectOptions(HAILUO_CHANNEL_TYPE),
  wireFor: () => WIRE_HAILUO_V1,
  buildSubmit: (args) => buildHailuoSubmit(args),
  pollPath: (args) => hailuoPollPath(args),
  parseSubmit: (payload) => parseHailuoSubmit(payload),
  parsePoll: (payload) => parseHailuoPoll(payload),
  artifactsFor: (args) => hailuoArtifacts(args),
  localArtifacts: () => localEchoArtifacts('video/mp4'),
  properties: (norm) => ({
    prompt: String(norm.prompt || '').slice(0, 2000),
    seconds: norm.seconds || 0,
    resolution: norm.resolution || '',
  }),
  logLabel: 'hailuo',
  channelTypes: Object.freeze([HAILUO_CHANNEL_TYPE]),
  models: HAILUO_MODELS,
});
