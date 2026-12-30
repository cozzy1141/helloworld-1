// newapi · iteration D: video generation (pure logic)
//
// Mirrors upstream new-api:
//   router/video-router.go            -> POST /v1/video/generations,
//                                        GET  /v1/video/generations/:task_id,
//                                        POST /v1/videos, GET /v1/videos/:id,
//                                        POST /v1/videos/:video_id/remix
//   relay/channel/task/sora/adaptor.go -> OpenAI videos wire (/v1/videos)
//   relay/relay_task.go               -> per-call ModelPrice x OtherRatios
//                                        (seconds, size) x group ratio
//   dto/openai_video.go               -> OpenAI video object
//
// This file owns request normalisation, the deterministic charge plan, the
// upstream request shapes and the client-facing views. It has no D1/network
// dependency; the task engine (src/tasks/service.js) drives it through the
// VIDEO_TASK_PLUGIN object at the bottom.

import { QUOTA_PER_DOLLAR } from '../lib.js';
import { resolveModelPricing, lookupRatio, MAX_SETTLED_QUOTA } from '../model_pricing.js';
import { OPENAI_INCOMPATIBLE_CHANNEL_TYPES } from '../channel_types.js';
import {
  TASK_STATUS, WIRE_LOCAL, ECHO_MP4_BYTES, bytesToBase64, safeJsonParse, isPlainObject,
} from '../tasks/protocol.js';

export const VIDEO_PLUGIN_KEY = 'openai_video';
export const WIRE_OPENAI_VIDEOS = 'openai_videos';   // POST /v1/videos (Sora)
export const WIRE_NEWAPI_VIDEO = 'newapi_video';     // POST /v1/video/generations

// upstream constant.ChannelTypeSora. It is listed as OpenAI-incompatible for
// chat traffic, but it is exactly the channel a video task wants.
export const CHANNEL_TYPE_SORA = 55;

export const MAX_VIDEO_PROMPT_CHARS = 32000;
export const MIN_VIDEO_SECONDS = 1;
export const MAX_VIDEO_SECONDS = 120;
export const DEFAULT_VIDEO_SECONDS = 4;       // OpenAI videos default
export const MAX_VIDEO_SIZE_CHARS = 32;
export const VIDEO_ACTIONS = Object.freeze(['generate', 'remix']);

// Per-second list prices (USD) used when the administrator has not configured
// ModelPrice for the model. The shared catalog cannot be edited from this
// iteration, so the task layer carries its own default layer; an explicit
// ModelPrice (PUT /api/option/) always wins.
export const DEFAULT_VIDEO_MODEL_PRICES = Object.freeze({
  'sora-2': 0.1,
  'sora-2-pro': 0.3,
});

// Models billed per second of output (upstream OtherRatios["seconds"]). Every
// other video model is billed per call.
export const PER_SECOND_MODEL_PREFIXES = Object.freeze(['sora-']);

export function isPerSecondModel(model) {
  const name = String(model || '');
  return PER_SECOND_MODEL_PREFIXES.some((p) => name.startsWith(p));
}

// ---------- request validation ----------

function parseSeconds(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: 0 };
  let n;
  if (typeof raw === 'number') n = raw;
  else if (typeof raw === 'string' && /^\d{1,4}$/.test(raw.trim())) n = Number(raw.trim());
  else return { ok: false };
  if (!Number.isInteger(n) || n < MIN_VIDEO_SECONDS || n > MAX_VIDEO_SECONDS) return { ok: false };
  return { ok: true, value: n };
}

// Normalise a video request. Returns
//   {ok:true, model, prompt, seconds, secondsDeclared, size, action}
// or {ok:false, message}. Strict on purpose: a malformed request must never
// reserve quota or reach a provider. `seconds` accepts the OpenAI string form
// ("8") and the new-api numeric `duration`.
//
// For `remix` the model/seconds/size are inherited from the source video
// (`parent`), exactly like the OpenAI remix endpoint which only takes a prompt.
export function normalizeVideoRequest(body, { action = 'generate', parent = null } = {}) {
  if (!isPlainObject(body)) return { ok: false, message: '请求体必须是 JSON 对象' };
  if (!VIDEO_ACTIONS.includes(action)) return { ok: false, message: `不支持的任务动作: ${String(action)}` };

  const rawPrompt = body.prompt;
  if (typeof rawPrompt !== 'string' || rawPrompt.trim() === '') {
    return { ok: false, message: '缺少必填参数 prompt（非空字符串）' };
  }
  if (rawPrompt.length > MAX_VIDEO_PROMPT_CHARS) {
    return { ok: false, message: `prompt 过长（最多 ${MAX_VIDEO_PROMPT_CHARS} 字符）` };
  }

  if (action === 'remix') {
    if (!parent) return { ok: false, message: 'remix 需要一个已完成的源视频' };
    const props = safeJsonParse(parent.properties, {});
    const seconds = Number(props.seconds) || 0;
    return {
      ok: true,
      action,
      model: String(parent.model_name || ''),
      prompt: rawPrompt,
      seconds: seconds || (isPerSecondModel(parent.model_name) ? DEFAULT_VIDEO_SECONDS : 0),
      secondsDeclared: seconds > 0,
      size: String(props.size || ''),
    };
  }

  const model = typeof body.model === 'string' ? body.model.trim() : '';
  if (!model) return { ok: false, message: '缺少必填参数 model' };
  if (model.length > 200 || /[\u0000-\u001f\u007f]/.test(model)) {
    return { ok: false, message: 'model 无效' };
  }

  const sec = parseSeconds(body.seconds ?? body.duration);
  if (!sec.ok) {
    return { ok: false, message: `seconds 必须是 ${MIN_VIDEO_SECONDS}..${MAX_VIDEO_SECONDS} 的整数` };
  }

  let size = '';
  if (body.size !== undefined && body.size !== null && body.size !== '') {
    if (typeof body.size !== 'string') return { ok: false, message: 'size 必须是字符串' };
    size = body.size.trim().toLowerCase();
    if (size.length > MAX_VIDEO_SIZE_CHARS || !/^[1-9]\d{1,4}x[1-9]\d{1,4}$/.test(size)) {
      return { ok: false, message: 'size 格式应为 WIDTHxHEIGHT（例如 1280x720）' };
    }
  }

  if (body.n !== undefined && body.n !== null && body.n !== 1) {
    return { ok: false, message: '视频任务一次只生成 1 个视频（n 必须为 1）' };
  }

  return {
    ok: true,
    action,
    model,
    prompt: rawPrompt,
    // Per-second models bill the provider default when the caller is silent;
    // per-call models keep 0 ("unspecified") and send nothing upstream.
    seconds: sec.value || (isPerSecondModel(model) ? DEFAULT_VIDEO_SECONDS : 0),
    secondsDeclared: sec.value > 0,
    size,
  };
}

// ---------- fixed-price billing ----------

// OpenAI bills sora-2-pro's large canvas at $0.50/s instead of $0.30/s
// (upstream sora adaptor: OtherRatios["size"] = 1.666667).
export function videoSizeRatio({ model, size } = {}) {
  if (String(model || '').startsWith('sora-2-pro')
    && (size === '1792x1024' || size === '1024x1792')) {
    return 1.666667;
  }
  return 1;
}

// Effective per-unit USD price: administrator ModelPrice first, then the task
// layer defaults. Ratio-only models are rejected (no token usage exists for a
// video), mirroring the image path's fail-closed rule.
export function resolveVideoPrice(model, cfg) {
  const p = resolveModelPricing(model, cfg);
  if (p.use_price) return { found: true, price: Number(p.model_price), source: 'option', pricing: p };
  const hit = lookupRatio(DEFAULT_VIDEO_MODEL_PRICES, model);
  if (hit.found) return { found: true, price: Number(hit.value), source: 'default', pricing: p };
  return { found: false, price: 0, source: '', pricing: p };
}

export function isKnownVideoModel(model, cfg) {
  return resolveVideoPrice(model, cfg).found;
}

// Plan the exact charge before contacting the provider. The reservation equals
// the settlement: quota = price x QUOTA_PER_DOLLAR x seconds x size x group.
export function planVideoCharge({ model, seconds, size, groupRatio = 1, cfg } = {}) {
  const resolved = resolveVideoPrice(model, cfg);
  if (!resolved.found) {
    return {
      ok: false,
      reason: 'model_price_required',
      code: 'MODEL_PRICE_NOT_CONFIGURED',
      message: `视频模型 ${String(model || '')} 未配置按次价格（ModelPrice），请管理员在 /api/option/ 设置后再调用`,
    };
  }
  const price = resolved.price;
  if (!Number.isFinite(price) || price < 0) {
    return { ok: false, reason: 'model_price_invalid', code: 'MODEL_PRICE_NOT_CONFIGURED', message: '模型按次价格无效' };
  }
  const gr = Number.isFinite(Number(groupRatio)) && Number(groupRatio) >= 0 ? Number(groupRatio) : 1;
  const perSecond = isPerSecondModel(model);
  const secs = perSecond
    ? Math.min(MAX_VIDEO_SECONDS, Math.max(MIN_VIDEO_SECONDS, Math.trunc(Number(seconds)) || DEFAULT_VIDEO_SECONDS))
    : 1;
  const sizeRatio = videoSizeRatio({ model, size });
  const raw = price * QUOTA_PER_DOLLAR * secs * sizeRatio * gr;
  let quota = Math.round(raw);
  if (raw > 0 && quota < 1) quota = 1; // a billable task is never free
  if (quota > MAX_SETTLED_QUOTA) quota = MAX_SETTLED_QUOTA;
  return {
    ok: true,
    quota,
    model_price: price,
    price_source: resolved.source,
    per_second: perSecond,
    billed_seconds: secs,
    size_ratio: sizeRatio,
    group_ratio: gr,
    note: perSecond
      ? `视频: ${secs}秒${sizeRatio !== 1 ? ` x 尺寸${sizeRatio}` : ''}`
      : '视频: 按次',
  };
}

// ---------- upstream wire ----------

// Channels allowed to serve a video task: everything that already speaks the
// OpenAI wire format, plus native Sora channels.
export function videoChannelSelectOptions() {
  return {
    excludeTypes: OPENAI_INCOMPATIBLE_CHANNEL_TYPES.filter((t) => t !== CHANNEL_TYPE_SORA),
  };
}

// Sora-family models and Sora channels use the OpenAI videos API; anything
// else is assumed to sit behind a new-api compatible gateway.
export function videoWireFor(channel, model) {
  if (Number(channel?.type) === CHANNEL_TYPE_SORA) return WIRE_OPENAI_VIDEOS;
  if (String(model || '').startsWith('sora')) return WIRE_OPENAI_VIDEOS;
  return WIRE_NEWAPI_VIDEO;
}

// Request to create the provider task. `body` is the caller's original JSON:
// unknown fields (image, input_reference URL, metadata, ...) are forwarded
// untouched so provider-specific options keep working.
export function buildVideoSubmit({ wire, action, norm, body, upstreamModel, parentUpstreamId }) {
  if (action === 'remix') {
    return {
      path: `/v1/videos/${encodeURIComponent(parentUpstreamId)}/remix`,
      body: { prompt: norm.prompt },
    };
  }
  const payload = { ...(isPlainObject(body) ? body : {}), model: upstreamModel, prompt: norm.prompt };
  if (wire === WIRE_OPENAI_VIDEOS) {
    delete payload.duration;
    delete payload.n;
    // The OpenAI videos API takes seconds as a string enum.
    if (norm.seconds > 0) payload.seconds = String(norm.seconds);
    else delete payload.seconds;
    if (norm.size) payload.size = norm.size; else delete payload.size;
    return { path: '/v1/videos', body: payload };
  }
  if (norm.seconds > 0) {
    payload.seconds = norm.seconds;
    payload.duration = norm.seconds;
  }
  if (norm.size) payload.size = norm.size;
  return { path: '/v1/video/generations', body: payload };
}

export function videoPollPath({ wire, upstreamTaskId }) {
  const id = encodeURIComponent(upstreamTaskId);
  return wire === WIRE_OPENAI_VIDEOS ? `/v1/videos/${id}` : `/v1/video/generations/${id}`;
}

// Artifacts of a finished provider task. The OpenAI videos API has no public
// URL: bytes come from GET /v1/videos/{id}/content with the channel key, so the
// artifact records that it needs gateway-side authentication.
export function videoArtifacts({ wire, parsed, base, upstreamTaskId }) {
  const urls = Array.isArray(parsed?.urls) ? parsed.urls : [];
  if (urls.length) {
    return urls.slice(0, 4).map((url, i) => ({
      kind: 'video', content_type: 'video/mp4', filename: `video${i ? `-${i + 1}` : ''}.mp4`,
      url, auth_required: 0, inline_data: '', size_bytes: 0,
    }));
  }
  if (wire === WIRE_OPENAI_VIDEOS && base && upstreamTaskId) {
    return [{
      kind: 'video', content_type: 'video/mp4', filename: 'video.mp4',
      url: `${String(base).replace(/\/+$/, '')}/v1/videos/${encodeURIComponent(upstreamTaskId)}/content`,
      auth_required: 1, inline_data: '', size_bytes: 0,
    }];
  }
  return [];
}

export function localVideoArtifacts() {
  return [{
    kind: 'video', content_type: 'video/mp4', filename: 'video.mp4',
    url: '', auth_required: 0, inline_data: bytesToBase64(ECHO_MP4_BYTES),
    size_bytes: ECHO_MP4_BYTES.length,
  }];
}

// ---------- client views ----------

export function openaiVideoStatus(status) {
  switch (String(status || '')) {
    case TASK_STATUS.SUCCESS: return 'completed';
    case TASK_STATUS.FAILURE: return 'failed';
    case TASK_STATUS.IN_PROGRESS: return 'in_progress';
    default: return 'queued';
  }
}

// OpenAI video object (dto/openai_video.go). `task_id` is kept alongside `id`
// because new-api clients read task_id from the submit response.
export function videoObject(task) {
  const props = safeJsonParse(task.properties, {});
  const failed = task.status === TASK_STATUS.FAILURE;
  return {
    id: task.task_id,
    task_id: task.task_id,
    object: 'video',
    model: task.model_name,
    status: openaiVideoStatus(task.status),
    progress: Math.min(100, Math.max(0, Number(task.progress) || 0)),
    created_at: Number(task.submit_time) || Number(task.created_at) || 0,
    completed_at: task.status === TASK_STATUS.SUCCESS ? (Number(task.finish_time) || 0) : null,
    seconds: props.seconds ? String(props.seconds) : '',
    size: props.size || '',
    remixed_from_video_id: task.parent_task_id || null,
    error: failed ? { code: 'video_generation_failed', message: task.fail_reason || 'task failed' } : null,
  };
}

// new-api task fetch envelope (GET /v1/video/generations/{task_id}):
//   {code:'success', message:'', data:{task_id, status:'SUCCESS', progress:'100%', url, ...}}
// `url` is the gateway download path of the first artifact, never the raw
// provider URL (it may need the channel key, and must stay owner-scoped).
export function videoGenerationView(task, artifacts = [], origin = '') {
  const first = (artifacts || [])[0];
  const url = first
    ? `${origin || ''}/v1/tasks/${encodeURIComponent(task.task_id)}/artifacts/${encodeURIComponent(first.artifact_id)}/content`
    : '';
  const props = safeJsonParse(task.properties, {});
  return {
    code: 'success',
    message: '',
    data: {
      task_id: task.task_id,
      action: task.action,
      model: task.model_name,
      status: task.status,
      fail_reason: task.status === TASK_STATUS.FAILURE ? (task.fail_reason || 'task failed') : '',
      progress: `${Math.min(100, Math.max(0, Number(task.progress) || 0))}%`,
      submit_time: Number(task.submit_time) || 0,
      start_time: Number(task.start_time) || 0,
      finish_time: Number(task.finish_time) || 0,
      url,
      format: first ? 'mp4' : '',
      metadata: { seconds: props.seconds || 0, size: props.size || '' },
      quota: Number(task.quota) || 0,
      refunded_quota: Number(task.refunded_quota) || 0,
    },
  };
}

// ---------- task plugin ----------

// The contract the task engine drives (src/tasks/service.js). A new async
// modality (image jobs, music, ...) is one more object of this shape.
export const VIDEO_TASK_PLUGIN = Object.freeze({
  key: VIDEO_PLUGIN_KEY,
  actions: VIDEO_ACTIONS,
  normalize: (body, ctx) => normalizeVideoRequest(body, ctx),
  plan: ({ norm, groupRatio, cfg }) => planVideoCharge({
    model: norm.model, seconds: norm.seconds, size: norm.size, groupRatio, cfg,
  }),
  selectOptions: () => videoChannelSelectOptions(),
  wireFor: (channel, model) => videoWireFor(channel, model),
  buildSubmit: (args) => buildVideoSubmit(args),
  pollPath: (args) => videoPollPath(args),
  artifactsFor: (args) => videoArtifacts(args),
  localArtifacts: () => localVideoArtifacts(),
  properties: (norm) => ({
    prompt: String(norm.prompt || '').slice(0, 2000),
    seconds: norm.seconds || 0,
    size: norm.size || '',
  }),
  logLabel: 'video',
  wireLocal: WIRE_LOCAL,
});
