// newapi · GAP-003: Google Veo as a task plugin (Gemini API wire)
//
// Upstream new-api serves Veo through the bundled `google` task plugin
// (plugins/tasks/google/plugin.js, channelTypes [24]):
//   submit : POST {base}/v1beta/models/{model}:predictLongRunning
//            {instances:[{prompt, image?}], parameters:{durationSeconds,...}}
//            -> {name: "models/{model}/operations/{id}"}
//   query  : GET  {base}/v1beta/{name}
//            -> {name, done?, metadata.progressPercent,
//                response.generateVideoResponse.generatedSamples[].video.uri}
//   content: GET the video.uri with `x-goog-api-key` (gateway-side only)
// The host routes `POST /v1beta/models/:model:predictLongRunning` to the plugin
// and answers `GET /v1beta/models/:model/operations/:task_id` with the
// operation renamed after the task (see OPERATION_REPLACED_FIELDS below).
//
// It also declares the openai_video and openai_responses protocols; those
// are rendered generically by src/tasks/protocols.js from the same task rows.
//
// Billing: Veo is billed per second of output at a resolution tier
// (720p / 1080p / 4k). The per-second list prices below are defaults in the
// task layer; an administrator `ModelPrice` (USD per second) always wins. The
// shared catalog cannot be edited from this iteration (see reports).

import { QUOTA_PER_DOLLAR } from '../lib.js';
import { resolveModelPricing, lookupRatio, MAX_SETTLED_QUOTA } from '../model_pricing.js';
import {
  TASK_STATUS, WIRE_LOCAL, ECHO_MP4_BYTES, bytesToBase64, isPlainObject,
} from './protocol.js';
import { WIRE_GEMINI_VEO } from './wire.js';

export const VEO_PLUGIN_KEY = 'google_veo';
export const GEMINI_CHANNEL_TYPE = 24; // upstream constant.ChannelTypeGemini

export const VEO_MODELS = Object.freeze([
  'veo-3.0-generate-001',
  'veo-3.0-fast-generate-001',
  'veo-3.1-generate-preview',
  'veo-3.1-fast-generate-preview',
]);
// Upstream model_fold.go also accepts the alias `veo-3`; the plugin's
// meta.models lists only the explicit ids above.
export const VEO_MODEL_PREFIXES = Object.freeze(['veo-']);

export const VEO_DURATIONS = Object.freeze([4, 6, 8]);
export const DEFAULT_VEO_SECONDS = 8; // upstream extractUsage default
export const VEO_RESOLUTIONS = Object.freeze(['720p', '1080p', '4k']);
export const DEFAULT_VEO_RESOLUTION = '720p';

// USD per second of video when the administrator configured no ModelPrice.
export const DEFAULT_VEO_MODEL_PRICES = Object.freeze({
  'veo-3.0-generate-001': 0.4,
  'veo-3.0-fast-generate-001': 0.15,
  'veo-3.1-generate-preview': 0.4,
  'veo-3.1-fast-generate-preview': 0.15,
});

export const VEO_ACTIONS = Object.freeze(['generate', 'image_to_video', 'text_to_video']);
export const MAX_VEO_PROMPT_CHARS = 32000;
export const MAX_VEO_IMAGE_CHARS = 8 * 1024 * 1024; // ~6MB inline image
const MAX_PARAM_KEYS = 24;

export function isVeoModel(name) {
  const m = String(name || '');
  return VEO_MODEL_PREFIXES.some((p) => m.startsWith(p));
}

function resolutionForSize(size) {
  const parts = String(size || '').toLowerCase().split('x').map(Number);
  if (parts.length !== 2 || !parts.every((n) => n > 0)) return DEFAULT_VEO_RESOLUTION;
  const max = Math.max(parts[0], parts[1]);
  if (max >= 3840) return '4k';
  if (max >= 1920) return '1080p';
  return '720p';
}

function aspectForSize(size) {
  const parts = String(size || '').toLowerCase().split('x').map(Number);
  if (parts.length !== 2 || !parts.every((n) => n > 0)) return '16:9';
  return parts[1] > parts[0] ? '9:16' : '16:9';
}

// Image input: a data URL or raw base64 (upstream imageInput). Returns
// {inlineData:{mimeType,data}} or null.
export function veoImageInput(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (!v) return null;
  if (v.startsWith('data:')) {
    const comma = v.indexOf(',');
    if (comma < 0 || !v.slice(comma + 1)) return null;
    const mediaType = v.slice(5, comma).split(';')[0] || 'application/octet-stream';
    return { inlineData: { mimeType: mediaType, data: v.slice(comma + 1) } };
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(v)) return null; // URLs are not fetched server-side
  let mime = 'application/octet-stream';
  if (v.startsWith('iVBORw0KGgo')) mime = 'image/png';
  else if (v.startsWith('/9j/')) mime = 'image/jpeg';
  else if (v.startsWith('R0lGOD')) mime = 'image/gif';
  else if (v.startsWith('UklGR')) mime = 'image/webp';
  return { inlineData: { mimeType: mime, data: v } };
}

function firstImage(body) {
  const list = [];
  if (typeof body.image === 'string') list.push(body.image);
  if (typeof body.input_reference === 'string') list.push(body.input_reference);
  if (Array.isArray(body.images)) for (const x of body.images) if (typeof x === 'string') list.push(x);
  return list.find((x) => String(x || '').trim()) || '';
}

// Normalise a Veo request (POST body, /v1/tasks/google_veo body, or the
// responses-decoded body from protocols.js — both share this shape).
// Returns {ok:true, model, prompt, seconds, resolution, aspect_ratio, size,
// parameters, image, action} or {ok:false, message}.
export function normalizeVeoRequest(body, { action = 'generate' } = {}) {
  if (!isPlainObject(body)) return { ok: false, message: '请求体必须是 JSON 对象' };
  if (!VEO_ACTIONS.includes(action)) return { ok: false, message: `不支持的任务动作: ${String(action)}` };
  const model = typeof body.model === 'string' ? body.model.trim() : '';
  if (!model) return { ok: false, message: '缺少必填参数 model' };
  if (model.length > 200 || /[\u0000-\u001f\u007f]/.test(model)) return { ok: false, message: 'model 无效' };

  const prompt = typeof body.prompt === 'string' ? body.prompt : '';
  const imageRaw = firstImage(body);
  if (!prompt.trim() && !imageRaw) return { ok: false, message: '缺少必填参数 prompt（或图片 image）' };
  if (prompt.length > MAX_VEO_PROMPT_CHARS) return { ok: false, message: `prompt 过长（最多 ${MAX_VEO_PROMPT_CHARS} 字符）` };
  let image = null;
  if (imageRaw) {
    image = veoImageInput(imageRaw);
    if (!image) return { ok: false, message: 'image 必须是 data URL 或 base64 图片' };
    if (image.inlineData.data.length > MAX_VEO_IMAGE_CHARS) return { ok: false, message: 'image 过大（最大约 6MB）' };
  }

  const declared = body.seconds ?? body.duration ?? body.durationSeconds;
  let seconds = DEFAULT_VEO_SECONDS;
  if (declared !== undefined && declared !== null && declared !== '') {
    const n = Number(declared);
    if (!VEO_DURATIONS.includes(n)) return { ok: false, message: 'seconds 必须是 4、6 或 8' };
    seconds = n;
  }

  const size = typeof body.size === 'string' ? body.size.trim().toLowerCase() : '';
  const parameters = isPlainObject(body.parameters) ? { ...body.parameters } : {};
  if (isPlainObject(body.metadata)) {
    for (const [k, v] of Object.entries(body.metadata)) if (!(k in parameters)) parameters[k] = v;
  }
  let resolution = String(body.resolution ?? parameters.resolution ?? '').toLowerCase();
  if (!resolution && size) resolution = resolutionForSize(size);
  if (!resolution) resolution = DEFAULT_VEO_RESOLUTION;
  if (!VEO_RESOLUTIONS.includes(resolution)) return { ok: false, message: 'resolution 必须是 720p、1080p 或 4k' };
  delete parameters.resolution;
  let aspect = String(body.aspectRatio ?? parameters.aspectRatio ?? '');
  if (!aspect && size) aspect = aspectForSize(size);
  delete parameters.aspectRatio;
  if (Object.keys(parameters).length > MAX_PARAM_KEYS) return { ok: false, message: 'parameters 字段过多' };
  for (const [k, v] of Object.entries(parameters)) {
    if (typeof v === 'object' && v !== null) return { ok: false, message: `parameters.${k} 必须是标量` };
  }

  return {
    ok: true,
    action: image ? 'image_to_video' : 'text_to_video',
    model,
    prompt,
    seconds,
    resolution,
    aspectRatio: aspect,
    size,
    parameters,
    image,
    // Host-side Responses bookkeeping; never sent to the provider.
    responses_background: body.responses_background === true,
  };
}

// ---------- pricing ----------

export function resolveVeoPrice(model, cfg) {
  const p = resolveModelPricing(model, cfg);
  if (p.use_price) return { found: true, price: Number(p.model_price), source: 'option', pricing: p };
  const hit = lookupRatio(DEFAULT_VEO_MODEL_PRICES, model);
  if (hit.found) return { found: true, price: Number(hit.value), source: 'default', pricing: p };
  return { found: false, price: 0, source: '', pricing: p };
}

// quota = USD/s x QUOTA_PER_DOLLAR x seconds x group ratio.
export function planVeoCharge({ model, seconds, resolution, groupRatio = 1, cfg } = {}) {
  const resolved = resolveVeoPrice(model, cfg);
  if (!resolved.found) {
    return {
      ok: false, code: 'MODEL_PRICE_NOT_CONFIGURED',
      message: `视频模型 ${String(model || '')} 未配置每秒价格（ModelPrice，单位 USD/秒），请管理员在 /api/option/ 设置后再调用`,
    };
  }
  const price = resolved.price;
  if (!Number.isFinite(price) || price < 0) {
    return { ok: false, code: 'MODEL_PRICE_NOT_CONFIGURED', message: '模型按秒价格无效' };
  }
  const secs = VEO_DURATIONS.includes(Number(seconds)) ? Number(seconds) : DEFAULT_VEO_SECONDS;
  const gr = Number.isFinite(Number(groupRatio)) && Number(groupRatio) >= 0 ? Number(groupRatio) : 1;
  const raw = price * QUOTA_PER_DOLLAR * secs * gr;
  let quota = Math.round(raw);
  if (raw > 0 && quota < 1) quota = 1;
  if (quota > MAX_SETTLED_QUOTA) quota = MAX_SETTLED_QUOTA;
  return {
    ok: true,
    quota,
    model_price: price,
    price_source: resolved.source,
    per_second: true,
    billed_seconds: secs,
    resolution,
    group_ratio: gr,
    note: `视频(Veo): ${secs}秒 ${resolution || DEFAULT_VEO_RESOLUTION}`,
  };
}

// ---------- upstream wire ----------

// Veo speaks the Gemini wire: only native Gemini channels (type 24). An
// OpenAI-compatible channel is never sent a predictLongRunning body.
export function veoChannelSelectOptions() {
  return { types: [GEMINI_CHANNEL_TYPE] };
}

export function veoPredictPath(model) {
  return `/v1beta/models/${encodeURIComponent(model)}:predictLongRunning`;
}

export function buildVeoSubmit({ norm, body, upstreamModel }) {
  const instance = { prompt: norm.prompt };
  if (norm.image) instance.image = norm.image;
  const parameters = { ...norm.parameters, durationSeconds: norm.seconds, resolution: norm.resolution };
  if (norm.aspectRatio) parameters.aspectRatio = norm.aspectRatio;
  parameters.numberOfVideos = 1;
  // `sampleCount` / `personGeneration` etc. stay as the caller sent them.
  void body;
  return {
    path: veoPredictPath(upstreamModel),
    body: { instances: [instance], parameters },
  };
}

// The upstream task id is the operation name (models/../operations/..); it is
// too long for the generic task-id rule, so it gets its own validator.
export function isValidOperationName(name) {
  const s = String(name || '');
  return s.length <= 400
    && /^[A-Za-z0-9_\-\/.:]+$/.test(s)
    && s.includes('/operations/')
    && !s.includes('..');
}

// ---------- client views ----------

// A Google long-running operation as the caller sees it. An unfinished
// operation keeps upstream's own name; a terminal one is renamed after the
// task so GET /v1beta/models/:model/operations/:task_id keeps resolving
// (upstream google plugin `native.operation`).
export function veoOperationView(task, pathModel = '', origin = '') {
  const data = isPlainObject(task.data) ? task.data : {};
  const named = /^models\/([^/]+)\/operations\//.exec(String(data.name || ''));
  const model = named ? named[1] : String(pathModel || task.upstream_model || '');
  const properties = isPlainObject(task.properties) ? task.properties : {};
  const failed = task.status === TASK_STATUS.FAILURE;
  const done = [TASK_STATUS.SUCCESS, TASK_STATUS.FAILURE].includes(task.status);
  const out = {
    name: `models/${model}/operations/${task.task_id}`,
    metadata: {
      model,
      task_id: task.task_id,
      createTime: new Date((Number(task.submit_time) || 0) * 1000).toISOString(),
      progressPercent: failed ? Number(task.progress) || 100 : (done ? 100 : Number(task.progress) || 0),
      parameters: { durationSeconds: properties.seconds, resolution: properties.resolution },
    },
  };
  if (failed) {
    out.done = true;
    // Sanitised: the stored reason is already cleaned by the engine, and the
    // upstream operation name is never echoed to the client.
    out.error = { code: 13, message: String(task.fail_reason || 'task failed'), status: 'INTERNAL' };
    return out;
  }
  if (!done) return out;
  const artifacts = Array.isArray(task.artifacts) ? task.artifacts : [];
  // Upstream renames the operation after the gateway task and serves the
  // video through /v1/tasks/{id}/artifacts/{id}/content (with the caller's
  // key), never through a bare provider URI.
  const videos = artifacts.map((a) => {
    let uri = String(a.content_path || '');
    if (!uri && a.artifact_id) {
      uri = `/v1/tasks/${encodeURIComponent(a.task_id || task.task_id)}/artifacts/${encodeURIComponent(a.artifact_id)}/content`;
    }
    if (!uri) uri = String(a.url || '');
    if (uri.startsWith('/v1/tasks/')) uri = `${origin || ''}${uri}`;
    return { video: { uri, mimeType: a.content_type || 'video/mp4' } };
  });
  out.done = true;
  out.response = { generateVideoResponse: { generatedSamples: videos } };
  return out;
}

// ---------- task plugin ----------

export const VEO_TASK_PLUGIN = Object.freeze({
  key: VEO_PLUGIN_KEY,
  actions: VEO_ACTIONS,
  capabilities: Object.freeze({ responses: true, openaiVideo: true }),
  wire: WIRE_GEMINI_VEO,
  models: VEO_MODELS,
  normalize: (body, ctx = {}) => normalizeVeoRequest(body, ctx),
  plan: ({ norm, groupRatio, cfg }) => planVeoCharge({
    model: norm.model, seconds: norm.seconds, resolution: norm.resolution, groupRatio, cfg,
  }),
  selectOptions: () => veoChannelSelectOptions(),
  // A Google channel may be configured with any model name; the plugin claims
  // only Veo models, so wireFor decides the client's openai_video requests too.
  claims: (model) => isVeoModel(model),
  wireFor: () => WIRE_GEMINI_VEO,
  buildSubmit: (args) => buildVeoSubmit(args),
  // src/tasks/wire.js builds the Gemini poll URL from upstreamTaskId.
  pollPath: () => '',
  artifactsFor: () => null, // src/tasks/wire.js owns the Veo artifact rules
  // Offline echo: the shared 24-byte `ftyp isom mp41` MP4 stub.
  localArtifacts: () => [{
    kind: 'video', content_type: 'video/mp4', filename: 'video.mp4',
    url: '', auth_required: 0, inline_data: bytesToBase64(ECHO_MP4_BYTES), size_bytes: ECHO_MP4_BYTES.length,
  }],
  properties: (norm) => ({
    prompt: String(norm.prompt || '').slice(0, 2000),
    seconds: norm.seconds || 0,
    resolution: norm.resolution || '',
    aspect_ratio: norm.aspectRatio || '',
    image: norm.image ? 'inline' : '',
    task_action: norm.action,
    responses_background: norm.responses_background ? true : undefined,
  }),
  logLabel: 'video',
  wireLocal: WIRE_LOCAL,
});

