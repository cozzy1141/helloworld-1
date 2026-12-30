// newapi · GAP-033: Volcengine Jimeng (即梦) video task plugin
//
// Verification note: this repository has no provider account/credential for
// this vendor. Everything below is verified offline against mocked upstream
// responses only (tests/test_tasks_vendor_plugins.mjs); it is NOT proof of a
// live integration.
//
// Upstream: `plugins/tasks/jimeng/plugin.js`, channel type 51
// (constant.ChannelTypeJimeng). Two upstreams:
//
//   vendor  : POST https://open.volcengineapi.com/?Action=CVSync2AsyncSubmitTask&Version=2022-08-31
//             POST https://open.volcengineapi.com/?Action=CVSync2AsyncGetResult&Version=2022-08-31
//             signed with Volcengine V4 (ak|sk, region cn-north-1, service cv)
//   gateway : POST <base>/jimeng/api/common/v3/submit_task_v2
//             POST <base>/jimeng/api/common/v3/get_result_v2      (Bearer sk-...)
//
// Jimeng identifies the job by nothing but the caller's `req_key`, so the
// req_key is persisted in `task.properties` and replayed by the query body.
//
// Billing: Jimeng reports no usage; the request is the bill. ModelPrice is
// USD per output second for the req_key (S2.0 Pro fixed at 5s; 3.0 5s/10s).
// Unknown req_keys are refused before submit (upstream productForReqKey).

import {
  planVendorCharge, vendorSelectOptions, upstreamArtifacts, localEchoArtifacts,
  isPlainObject, trimmed, parseSeconds, sizeToRatio,
} from './shared.js';
import { volcSignV4 } from './volc_sign.js';

export const JIMENG_PLUGIN_KEY = 'jimeng';
export const JIMENG_CHANNEL_TYPE = 51; // upstream constant.ChannelTypeJimeng
export const WIRE_JIMENG_VENDOR = 'jimeng_volc_v4';
export const WIRE_JIMENG_GATEWAY = 'jimeng_gateway';

export const JIMENG_ACTIONS = Object.freeze([
  'generate', 'text_to_video', 'image_to_video', 'first_tail_to_video',
]);

export const JIMENG_MODELS = Object.freeze([
  'jimeng_vgfm_t2v_l20',
  'jimeng_vgfm_i2v_l20',
  'jimeng_t2v_v30',
  'jimeng_i2v_first_v30',
  'jimeng_i2v_first_tail_v30',
  'jimeng_t2v_v30_1080p',
  'jimeng_i2v_first_v30_1080p',
  'jimeng_ti2v_v30_pro',
]);

export const JIMENG_ASPECT_RATIOS = Object.freeze(['16:9', '9:16', '1:1', '4:3', '3:4', '21:9']);
const JIMENG_DEFAULT_MODEL = 'jimeng_vgfm_t2v_l20';

function isV3ReqKey(reqKey) {
  return String(reqKey || '').includes('v30');
}

// Mirrors upstream convertedReqKey: the base tier decides the req_key, the
// number of reference images selects t2v / i2v / first-tail.
export function convertedReqKey(reqKey, imageCount) {
  const key = String(reqKey || '');
  if (key === 'jimeng_vgfm_t2v_l20' && imageCount > 0) return 'jimeng_vgfm_i2v_l20';
  if (!key.includes('jimeng_v30')) return key;
  if (key === 'jimeng_v30_pro') return 'jimeng_ti2v_v30_pro';
  if (imageCount > 1) return key.replace('jimeng_v30', 'jimeng_i2v_first_tail_v30').replace(/p$/, '');
  if (imageCount === 1) return key.replace('jimeng_v30', 'jimeng_i2v_first_v30').replace(/p$/, '');
  return key.replace('jimeng_v30', 'jimeng_t2v_v30');
}

export function jimengProduct(reqKey) {
  const key = String(reqKey || '');
  if (key.includes('vgfm') && key.endsWith('_l20')) return 's2_pro';
  if (key === 'jimeng_ti2v_v30_pro' || key.includes('v30_pro')) return 'v30_pro';
  if (key.includes('1080')) return 'v30_1080p';
  if (key.includes('v30')) return 'v30_720p';
  return '';
}

export function normalizeJimengRequest(body, { action: requested = 'generate' } = {}) {
  if (!isPlainObject(body)) return { ok: false, message: '请求体必须是 JSON 对象' };
  if (!JIMENG_ACTIONS.includes(requested)) {
    return { ok: false, message: `不支持的任务动作: ${String(requested)}` };
  }
  const model = trimmed(body.req_key) || trimmed(body.model) || JIMENG_DEFAULT_MODEL;
  if (model.length > 200 || /[\u0000-\u001f\u007f]/.test(model)) return { ok: false, message: 'model/req_key 无效' };

  const prompt = typeof body.prompt === 'string' ? body.prompt : '';
  if (!prompt.trim()) return { ok: false, message: '缺少必填参数 prompt（非空字符串）' };
  if (prompt.length > 32000) return { ok: false, message: 'prompt 过长（最多 32000 字符）' };

  const imageUrls = [];
  for (const item of [body.image, body.image_url, ...(Array.isArray(body.images) ? body.images : [])]) {
    const url = trimmed(item);
    if (url && /^https?:\/\//i.test(url) && !imageUrls.includes(url)) imageUrls.push(url);
  }
  const binary = (Array.isArray(body.binary_data_base64) ? body.binary_data_base64 : [])
    .filter((v) => typeof v === 'string' && v.trim());
  if (Array.isArray(body.images)) {
    for (const item of body.images) {
      if (typeof item === 'string' && item.length > 2048 && !/^https?:\/\//i.test(item)) binary.push(item);
    }
  }
  const imageCount = imageUrls.length + binary.length;
  const inferred = imageCount > 1 ? 'first_tail_to_video' : (imageCount === 1 ? 'image_to_video' : 'text_to_video');
  const action = requested === 'generate' ? inferred : requested;
  if (action === 'image_to_video' && imageCount !== 1) {
    return { ok: false, message: '图生视频需要且仅需要 1 张参考图' };
  }
  if (action === 'first_tail_to_video' && imageCount !== 2) {
    return { ok: false, message: '首尾帧视频需要 2 张参考图' };
  }
  if (action === 'text_to_video' && imageCount > 0) {
    return { ok: false, message: '文生视频不接受参考图' };
  }

  const reqKey = convertedReqKey(model, imageCount);
  const product = jimengProduct(reqKey);
  if (!product) return { ok: false, message: `不支持的 req_key: ${reqKey}（无法定价，已拒绝）` };

  const seconds = parseSeconds(body.seconds ?? body.duration, { min: 5, max: 10 });
  let frames = 0;
  if (body.frames !== undefined && body.frames !== null && body.frames !== '') {
    const n = Number(body.frames);
    if (n !== 121 && n !== 241) return { ok: false, message: 'frames 只能是 121（5秒）或 241（10秒）' };
    frames = n;
  }
  if (isV3ReqKey(reqKey)) {
    const v = frames ? (frames === 241 ? 10 : 5) : (seconds.value || 5);
    if (v !== 5 && v !== 10) return { ok: false, message: '3.0 视频时长必须是 5 或 10 秒' };
    frames = frames || (v === 10 ? 241 : 121);
  } else {
    if (seconds.value && seconds.value !== 5) return { ok: false, message: 'S2.0 Pro 仅支持 5 秒' };
    if (frames) return { ok: false, message: 'S2.0 Pro 不支持自定义 frames' };
  }
  const totalSeconds = isV3ReqKey(reqKey) ? (frames === 241 ? 10 : 5) : 5;

  let aspectRatio = trimmed(body.aspect_ratio);
  if (!aspectRatio) aspectRatio = sizeToRatio(body.size, JIMENG_ASPECT_RATIOS);
  if (aspectRatio && !JIMENG_ASPECT_RATIOS.includes(aspectRatio)) {
    return { ok: false, message: `aspect_ratio 必须是 ${JIMENG_ASPECT_RATIOS.join(' / ')}` };
  }

  return {
    ok: true,
    action,
    model,
    reqKey,
    product,
    prompt,
    seconds: totalSeconds,
    frames,
    aspectRatio,
    imageUrls,
    binary,
  };
}

export function jimengPlan({ norm, groupRatio, cfg }) {
  return planVendorCharge({
    model: norm.model,
    units: norm.seconds,
    groupRatio,
    cfg,
    note: `即梦: ${norm.product} ${norm.seconds}秒`,
    unit: '按秒',
  });
}

function viaGateway(authKey) {
  return String(authKey || '').startsWith('sk-');
}

function submitBody(norm) {
  const body = { req_key: norm.reqKey };
  if (norm.binary.length) body.binary_data_base64 = norm.binary;
  if (norm.imageUrls.length) body.image_urls = norm.imageUrls;
  body.prompt = norm.prompt;
  if (norm.aspectRatio) body.aspect_ratio = norm.aspectRatio;
  if (norm.frames) body.frames = norm.frames;
  return body;
}

async function signedHeaders({ base, path, bodyText, authKey }) {
  if (viaGateway(authKey)) return { headers: {}, auth: `Bearer ${authKey}` };
  const parts = String(authKey || '').split('|');
  if (parts.length !== 2) {
    throw new Error("jimeng 直连密钥格式应为 'ak|sk'（网关渠道使用 sk- 前缀）");
  }
  const headers = await volcSignV4({
    method: 'POST',
    url: `${base}${path}`,
    headers: { 'Content-Type': 'application/json' },
    body: bodyText,
    accessKey: parts[0].trim(),
    secretKey: parts[1].trim(),
  });
  return { headers, auth: '' };
}

const SUBMIT_PATH = '/?Action=CVSync2AsyncSubmitTask&Version=2022-08-31';
const QUERY_PATH = '/?Action=CVSync2AsyncGetResult&Version=2022-08-31';
const GATEWAY_SUBMIT = '/jimeng/api/common/v3/submit_task_v2';
const GATEWAY_QUERY = '/jimeng/api/common/v3/get_result_v2';

export async function buildJimengSubmit({ norm, authKey, base }) {
  const body = submitBody(norm);
  const path = viaGateway(authKey) ? GATEWAY_SUBMIT : SUBMIT_PATH;
  const signed = await signedHeaders({ base, path, bodyText: JSON.stringify(body), authKey });
  return { path, body, headers: signed.headers, auth: signed.auth || undefined };
}

// The query body must repeat req_key.
export async function jimengPollRequest({
  upstreamTaskId, properties, authKey, base,
}) {
  const reqKey = trimmed(properties?.req_key) || JIMENG_DEFAULT_MODEL;
  const body = { req_key: reqKey, task_id: upstreamTaskId };
  const path = viaGateway(authKey) ? GATEWAY_QUERY : QUERY_PATH;
  const signed = await signedHeaders({ base, path, bodyText: JSON.stringify(body), authKey });
  return { path, method: 'POST', body, headers: signed.headers, auth: signed.auth || undefined };
}

const POLL_STATUS = Object.freeze({
  in_queue: 'QUEUED',
  generating: 'IN_PROGRESS',
  done: 'SUCCESS',
  not_found: 'FAILURE',
  expired: 'FAILURE',
});

export function parseJimengSubmit(payload) {
  if (Number(payload?.code) !== 10000) {
    const message = trimmed(payload?.message || payload?.Message) || 'jimeng submit failed';
    return { id: '', status: 'FAILURE', progress: null, error: message, urls: [], softError: message };
  }
  const id = trimmed(payload?.data?.task_id);
  return {
    id,
    status: 'SUBMITTED',
    progress: null,
    error: id ? '' : 'jimeng 未返回 task_id',
    urls: [],
    softError: '',
  };
}

export function parseJimengPoll(payload) {
  if (Number(payload?.code) !== 10000) {
    const message = trimmed(payload?.message || payload?.Message) || `jimeng error ${payload?.code || ''}`;
    return { id: '', status: 'FAILURE', progress: null, error: message, urls: [], softError: '' };
  }
  const data = isPlainObject(payload?.data) ? payload.data : {};
  const status = POLL_STATUS[trimmed(data.status)] || '';
  const video = trimmed(data.video_url);
  return {
    id: trimmed(data.task_id),
    status,
    progress: status === 'SUCCESS' || status === 'FAILURE' ? 100 : null,
    error: status === 'FAILURE'
      ? (trimmed(data.status) === 'expired' ? '任务已过期' : '任务不存在或已过期')
      : '',
    urls: video && /^https?:\/\//i.test(video) ? [video] : [],
    softError: '',
  };
}

export function jimengArtifacts({ parsed }) {
  return upstreamArtifacts(Array.isArray(parsed?.urls) ? parsed.urls : []);
}

export const JIMENG_TASK_PLUGIN = Object.freeze({
  key: JIMENG_PLUGIN_KEY,
  actions: JIMENG_ACTIONS,
  normalize: (body, ctx) => normalizeJimengRequest(body, { action: ctx?.action }),
  plan: (args) => jimengPlan(args),
  selectOptions: () => vendorSelectOptions(JIMENG_CHANNEL_TYPE),
  wireFor: () => WIRE_JIMENG_VENDOR,
  buildSubmit: (args) => buildJimengSubmit(args),
  pollRequest: (args) => jimengPollRequest(args),
  parseSubmit: (payload) => parseJimengSubmit(payload),
  parsePoll: (payload) => parseJimengPoll(payload),
  artifactsFor: (args) => jimengArtifacts(args),
  localArtifacts: () => localEchoArtifacts('video/mp4'),
  properties: (norm) => ({
    prompt: String(norm.prompt || '').slice(0, 2000),
    seconds: norm.seconds || 0,
    req_key: norm.reqKey,
    product: norm.product,
    frames: norm.frames || 0,
    aspect_ratio: norm.aspectRatio || '',
  }),
  logLabel: 'jimeng',
  channelTypes: Object.freeze([JIMENG_CHANNEL_TYPE]),
  models: JIMENG_MODELS,
});
