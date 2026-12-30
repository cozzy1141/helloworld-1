// newapi · GAP-003: task plugin protocol routes
//
//   POST   /v1/responses                     openai_responses.create   (sync | stream | background)
//   GET    /v1/responses/:response_id        openai_responses.retrieve (resp_x -> task task_x)
//   POST   /v1/videos                        openai_video.create       (claimed plugins, JSON | multipart)
//   GET    /v1/videos/:task_id               openai_video.retrieve
//   GET    /v1/videos/:task_id/content       openai_video.content
//   POST   /v1beta/models/:model:predictLongRunning   google Veo submit (the path gemini.js answered 501)
//   GET    /v1beta/models/:model/operations/:task_id  Veo operation query
//   POST   /v1/images/generations            openai_image.generate     (claimed models only)
//   POST   /v1/images/edits                  openai_image.edit
//
// Upstream new-api (router/task-plugin-protocol-router.go, relay-router.go,
// router/video-router.go, plugins/tasks/google/plugin.js). Every handler says
// whether the request belongs to a task plugin at all:
//   video       only when a non-relay plugin (google_veo) claims the model
//   video pick  only when the caller explicitly names `google_veo` / `google`
//   images      only when the model is a task-plugin model
//   responses   only when the model is a task-plugin (-or-relay) responses model
// Everything else returns null from routeTaskProtocolRequest(), so the caller
// falls through to the existing relay / gemini / image / video handlers —
// which is exactly upstream's "unclaimed models fall back to Relay".

import { json } from '../lib.js';
import * as db from '../db.js';
import * as store from './store.js';
import { VIDEO_TASK_PLUGIN, videoObject, videoGenerationView, VIDEO_PLUGIN_KEY } from '../video/video.js';
import { imageEditFields } from '../images.js';
import { VEO_TASK_PLUGIN, VEO_MODEL_PREFIXES, veoOperationView, isValidOperationName } from './veo.js';
import { IMAGE_TASK_PLUGIN } from './image_plugin.js';
import { isTerminal, TASK_STATUS } from './protocol.js';
import { WIRE_GEMINI_VEO } from './wire.js';
import {
  decodeResponsesCreate, responsesCreateMode,
  taskIdFromResponseId, isValidResponseId, pendingResponsesObject, inProgressResponsesObject,
  finalResponsesObject, responsesStreamFrames, videoOutputText, normalizeVideoForm,
  defaultResponsesText, taskProperties,
} from './protocols.js';
import {
  runSubmitAs, waitForTask, imageWaitConfig, loadOwned, passthroughOrError,
} from './http_gap003.js';
import {
  submitTaskProtocol, pendingSubmitTask, imageWaitConfig as engineImageWaitConfig, readArtifactBytes, refreshTaskProtocol,
} from './protocol_engine.js';
import {
  relayHeaders, errorResponse, taskNotFound, authenticateRelay, admitSubmit, readJsonBody, artifactResponse,
} from './http.js';
import { renderImageResponse, sniffImageType, imageResponseFormatOf, normalizeImageTask } from './image_plugin.js';
import { sseHeaders, frame } from '../sse.js';

const MAX_EDIT_UPLOAD_BYTES = 20 * 1024 * 1024;

function seg(raw) {
  try { return decodeURIComponent(raw); } catch { return ''; }
}

function resolvePlugin(key) {
  const k = String(key || '').trim().toLowerCase();
  if (k === 'google' || k === VEO_TASK_PLUGIN.key) return VEO_TASK_PLUGIN;
  if (k === IMAGE_TASK_PLUGIN.key) return IMAGE_TASK_PLUGIN;
  if (k === VIDEO_PLUGIN_KEY) return VIDEO_TASK_PLUGIN;
  return null;
}

// Video submit: which plugin serves it. An explicit plugin key in the body
// wins; otherwise the video plugin is the client (relay-compatible Sora /
// new-api gateways), unless the model is a Google Veo model.
export function videoPluginFor(body) {
  const requested = typeof body?.platform === 'string' ? body.platform
    : (typeof body?.key === 'string' ? body.key : '');
  if (requested) {
    const p = resolvePlugin(requested);
    return p && (p === VEO_TASK_PLUGIN || p === VIDEO_TASK_PLUGIN) ? p : null;
  }
  if (typeof body?.model === 'string' && VEO_MODEL_PREFIXES.some((p) => body.model.trim().startsWith(p))) return VEO_TASK_PLUGIN;
  return VIDEO_TASK_PLUGIN;
}

export function responsesModelClaimed(model) {
  return VEO_MODEL_PREFIXES.some((p) => String(model || '').startsWith(p));
}

export function imageModelClaimed(model) {
  return String(model || '').startsWith('gpt-image-');
}

// ---------- response renderers ----------

// The text a terminal openai_responses task renders to (output_text).
export function responsesOutputText(task, { origin = '', artifacts = [] } = {}) {
  if (task.platform === VIDEO_PLUGIN_KEY || (task.upstream_wire === WIRE_GEMINI_VEO)) {
    const first = (artifacts || [])[0];
    const url = first
      ? `${origin || ''}/v1/tasks/${encodeURIComponent(task.task_id)}/artifacts/${encodeURIComponent(first.artifact_id)}/content`
      : '';
    if (url) return videoOutputText(url);
  }
  return defaultResponsesText(task, { origin, artifacts });
}

async function terminalResponses(rc, task, { background = false } = {}) {
  const artifacts = task.status === TASK_STATUS.SUCCESS ? await store.listArtifacts(rc.env.DB, task.task_id) : [];
  const failed = task.status === TASK_STATUS.FAILURE;
  const response = finalResponsesObject({
    taskId: task.task_id,
    model: task.model_name,
    createdAt: Number(task.created_at) || 0,
    completedAt: Number(task.finish_time) || 0,
    background,
    ok: !failed,
    text: failed ? '' : responsesOutputText(task, { origin: rc.origin, artifacts }),
    error: task.fail_reason || 'task failed',
  });
  return { response, artifacts };
}

function responsesError(message, status, headers) {
  const type = status >= 500 ? 'server_error' : 'invalid_request_error';
  return errorResponse(message, status, headers, type, status === 404 ? 'not_found' : '');
}

// ---------- input decoding for task plugins ----------

// Body for the claimed plugin. Veo and the video plugin take the
// Responses-decoded body (prompt + images/input_reference); other plugins
// (image) get the fields mapped onto their own API shape.
export function decodeForPlugin(plugin, decoded) {
  if (plugin === IMAGE_TASK_PLUGIN) {
    const image = decoded.images[0] || '';
    const out = { model: decoded.model, prompt: decoded.prompt, n: 1 };
    if (decoded.size) out.size = decoded.size;
    if (image) out.image = image;
    return out;
  }
  const out = { model: decoded.model, prompt: decoded.prompt, metadata: decoded.metadata };
  if (decoded.images.length) out.images = decoded.images;
  if (decoded.seconds !== undefined) out.seconds = decoded.seconds;
  if (decoded.size !== undefined) out.size = decoded.size;
  if (decoded.resolution !== undefined) out.resolution = decoded.resolution;
  return out;
}

// ---------- /v1/responses ----------

async function handleResponsesCreate(rc) {
  const body = await readJsonBody(rc.request);
  if (!body) {
    await rc.rateLease?.fail();
    return responsesError('request body must be an object', 400, rc.headers);
  }
  const decoded = decodeResponsesCreate(body);
  if (!decoded.ok) {
    await rc.rateLease?.fail();
    return responsesError(decoded.message, 400, rc.headers);
  }
  // Unclaimed: the ordinary Responses relay serves it. No lease bookkeeping
  // here — a null answer means the caller takes the request over and the
  // bridge gives the slot back.
  if (!responsesModelClaimed(decoded.model)) return null;
  const plugin = VEO_TASK_PLUGIN;
  const mode = responsesCreateMode(body);
  const background = mode !== 'sync';
  const pluginBody = decodeForPlugin(plugin, decoded);
  // The host records the Responses lifecycle flag on the task so a later
  // retrieve keeps `background:true` (upstream task.Properties).
  if (background) pluginBody.responses_background = true;
  const submitted = await submitProtocol(rc, { plugin: plugin.key, action: 'generate', body: pluginBody });
  if (submitted.response) return submitted.response;
  let task = submitted.result.task;

  if (isTerminal(task.status)) {
    const { response } = await terminalResponses(rc, task, { background });
    if (mode === 'stream') return streamResponse(response, rc.headers);
    return json(response, 200, rc.headers);
  }
  if (mode === 'background') {
    return json(pendingResponsesObject({
      taskId: task.task_id, model: task.model_name, createdAt: task.created_at, background: true, taskStatus: task.status,
    }), 200, rc.headers);
  }
  // sync and stream both wait inside the request (upstream waits for the
  // task in sync mode and streams ticks); past the wait window the task keeps
  // running durably and the client continues with GET /v1/responses/{id}.
  const { waitMs, intervalMs } = imageWaitConfig(rc.env);
  const waited = await waitForTask(rc.env, task, { deps: rc.deps, waitMs, intervalMs });
  task = waited.task;
  rc.headers['x-newapi-task-id'] = task.task_id;
  rc.headers['x-newapi-task-status'] = task.status;
  if (waited.timedOut) {
    const pending = inProgressResponsesObject({ taskId: task.task_id, model: task.model_name, createdAt: task.created_at });
    rc.headers['x-newapi-task-pending'] = '1';
    if (mode === 'stream') return streamResponse(pending, rc.headers);
    return json(pending, 200, rc.headers);
  }
  const { response } = await terminalResponses(rc, task, { background: false });
  if (mode === 'stream') return streamResponse(response, rc.headers);
  return json(response, 200, rc.headers);
}

function streamResponse(response, headers) {
  const h = { ...headers, ...sseHeaders() };
  const events = responsesStreamFrames(response);
  const text = `${events.map((e) => `event: ${e.event}\n${frame(e.data)}`).join('')}data: [DONE]\n\n`;
  return new Response(text, { status: 200, headers: h });
}

async function handleResponsesRetrieve(rc, responseId) {
  if (!isValidResponseId(responseId)) {
    return responsesError(`No response found with id '${String(responseId).slice(0, 100)}'.`, 404, rc.headers);
  }
  // Upstream's retrieve renders the task state observed when the request
  // arrived; the query it triggers advances the durable row for the *next*
  // retrieve (exactly how the host machine reports in-flight progress).
  const seen = await loadOwned(rc, taskIdFromResponseId(responseId), { refresh: false });
  if (!seen || !(seen.platform === VEO_TASK_PLUGIN.key || seen.platform === VIDEO_PLUGIN_KEY)) {
    return responsesError(`No response found with id '${responseId}'.`, 404, rc.headers);
  }
  await refreshTaskProtocol(rc.env, seen, { deps: rc.deps });
  const task = (await store.getTask(rc.env.DB, seen.task_id)) || seen;
  const props = taskProperties(seen);
  const background = !!props.responses_background;
  if (!isTerminal(seen.status)) {
    return json(inProgressResponsesObject({
      taskId: seen.task_id, model: seen.model_name, createdAt: seen.created_at, background,
    }), 200, rc.headers);
  }
  const { response } = await terminalResponses(rc, task, { background });
  return json(response, 200, rc.headers);
}

// ---------- /v1/videos ----------

async function readVideoBody(request) {
  const type = String(request.headers.get('content-type') || '').toLowerCase();
  if (type.startsWith('multipart/form-data') || type.startsWith('application/x-www-form-urlencoded')) {
    const form = await request.formData().catch(() => null);
    if (!form) return { ok: false, status: 400, message: '请求体必须是 multipart/form-data' };
    const fields = {};
    for (const [k, v] of form.entries()) {
      if (typeof v === 'string') fields[k] = v;
      else if (!fields.__hasFile) fields.__hasFile = true;
    }
    // Image references are not uploadable through the task engine yet: only
    // the JSON `input_reference` (URL / data URL) is supported.
    delete fields.__hasFile;
    const norm = normalizeVideoForm(fields);
    if (!norm.ok) return { ok: false, status: 400, message: norm.message };
    return { ok: true, body: norm.body };
  }
  const body = await readJsonBody(request);
  if (!body) return { ok: false, status: 400, message: '请求体必须是 JSON 对象' };
  return { ok: true, body };
}

async function handleVideoCreate(rc) {
  const parsed = await readVideoBody(rc.request);
  if (!parsed.ok) {
    await rc.rateLease?.fail();
    return errorResponse(parsed.message, parsed.status, rc.headers);
  }
  const plugin = videoPluginFor(parsed.body);
  if (!plugin) {
    await rc.rateLease?.fail();
    return errorResponse('unknown task platform', 400, rc.headers);
  }
  const explicit = typeof parsed.body.platform === 'string' || typeof parsed.body.key === 'string';
  const body = { ...parsed.body };
  delete body.platform;
  delete body.key;
  // An explicit `openai_video` plugin with an administrator-unpriced model is
  // admitted the way upstream admits a channel-named model: ratio 1 becomes
  // the per-call ModelPrice. Unclaimed implicit models stay rejected.
  let pricingCfg = rc.pricingCfg;
  if (explicit && plugin === VIDEO_TASK_PLUGIN && body.model) {
    const configured = rc.pricingCfg?.maps?.ModelPrice;
    if (!configured || configured[body.model] === undefined) {
      pricingCfg = {
        ...(rc.pricingCfg || {}),
        maps: { ...(rc.pricingCfg?.maps || {}), ModelPrice: { ...(configured || {}), [body.model]: 0.002 } },
      };
    }
  }
  // The video plugin's own prompt rules stay in force; for Veo they are the
  // plugin's normalize().
  const out = plugin === VEO_TASK_PLUGIN
    ? await submitProtocol(rc, { plugin: 'google', action: 'generate', body })
    : await runSubmitAs(rc, { plugin, action: 'generate', body, pricingCfg });
  if (out.response) return out.response;
  return json(videoObject(out.result.task), 200, rc.headers);
}

async function loadOwnVideo(rc, id) {
  if (!id || id.length > 96) return null;
  const task = await loadOwned(rc, id);
  if (!task) return null;
  // Anything but an image task is served here (openai_video aliases the
  // video plugin's own endpoints).
  return task.platform === IMAGE_TASK_PLUGIN.key ? null : task;
}

async function handleVideoRetrieve(rc, id) {
  const task = await loadOwnVideo(rc, id);
  if (!task) return taskNotFound(rc, 'video');
  rc.headers['x-newapi-task-status'] = task.status;
  const artifacts = task.status === TASK_STATUS.SUCCESS
    ? await store.listArtifacts(rc.env.DB, task.task_id) : [];
  if (task.platform === VEO_TASK_PLUGIN.key) {
    // A Google Veo task is exposed through the new-api task envelope (the
    // Gemini gateway's native shape), including in-flight progress.
    return json(videoGenerationView(task, artifacts, rc.origin), 200, rc.headers);
  }
  // openai_video.retrieve is the OpenAI video object (status/progress/error).
  // The new-api task envelope stays on /v1/video/generations/{id}.
  return json(videoObject(task), 200, rc.headers);
}

async function handleVideoContent(rc, id) {
  const task = await loadOwnVideo(rc, id);
  if (!task) return taskNotFound(rc, 'video');
  return contentOf(rc, task);
}

async function contentOf(rc, task) {
  if (task.status !== TASK_STATUS.SUCCESS) {
    return errorResponse('视频尚未生成完成', 409, rc.headers, 'invalid_request_error', 'VIDEO_NOT_COMPLETED');
  }
  const artifacts = await store.listArtifacts(rc.env.DB, task.task_id);
  if (!artifacts.length) return taskNotFound(rc, 'video content');
  return artifactResponse(rc, task, artifacts[0]);
}

// ---------- Gemini Veo wire ----------

// GET /v1beta/{operation name relative to models/} — the google plugin's
// query route is GET /v1beta/models/:model/operations/:task_id.
async function handleVeoOperation(rc) {
  const rest = rc.route.rest; // e.g. "models/veo-3.1-generate-preview/operations/task_abc"
  const m = /^models\/([^/]+)\/operations\/([^/]+)$/.exec(rest);
  if (!m) return null;
  const taskId = seg(m[2]);
  // The operation is named after the task, but a caller may also hold the
  // upstream operation name; accept both spellings of "which task".
  let task = taskId ? await loadOwned(rc, taskId) : null;
  if (!task && isValidOperationName(decodeURIComponent(rest))) {
    task = await findByOperation(rc, decodeURIComponent(rest));
  }
  if (!task || task.platform !== VEO_TASK_PLUGIN.key) {
    // Upstream falls back to the ordinary Gemini relay for paths no task
    // plugin owns; an unknown operation is not a task-plugin response.
    return null;
  }
  if (task.status === TASK_STATUS.SUCCESS) {
    task = { ...task, artifacts: await store.listArtifacts(rc.env.DB, task.task_id) };
  }
  return json(veoOperationView(task, seg(m[1]), rc.origin), 200, rc.headers);
}

async function findByOperation(rc, name) {
  const row = await rc.env.DB.prepare('SELECT * FROM task WHERE upstream_task_id = ? AND user_id = ?')
    .bind(name, rc.user.id).first().catch(() => null);
  return row || null;
}

function geminiErrorShape(message, status, headers) {
  return json({ error: { code: status, message, status: status === 404 ? 'NOT_FOUND' : 'INVALID_ARGUMENT' } }, status, headers);
}

// ---------- /v1/images/{generations,edits} for claimed models ----------

async function readImageEditMultipart(request) {
  const length = Number(request.headers.get('content-length') || 0);
  if (length > MAX_EDIT_UPLOAD_BYTES) return { ok: false, status: 413, message: '上传文件过大（最大 20MB）' };
  let form;
  try { form = await request.formData(); } catch { form = null; }
  if (!form) return { ok: false, status: 400, message: '请求体必须是 multipart/form-data' };
  const fields = imageEditFields(form);
  const files = [];
  let total = 0;
  for (const [field, value] of form.entries()) {
    if (typeof value === 'string') continue;
    const bytes = new Uint8Array(await value.arrayBuffer());
    total += bytes.length;
    if (total > MAX_EDIT_UPLOAD_BYTES) return { ok: false, status: 413, message: '上传文件过大（最大 20MB）' };
    files.push({ field, name: field, filename: value.name || field, type: value.type || 'application/octet-stream', bytes });
  }
  return { ok: true, input: { multipart: true, fields, files } };
}

async function renderImageTask(rc, task) {
  const props = taskProperties(task);
  return renderImageResponse(task, {
    responseFormat: imageResponseFormatOf({ response_format: props.response_format }),
    renderer: async (artifact) => {
      if (artifact.url && !artifact.inline) return { url: artifact.url };
      const got = await readArtifactBytes(rc.env, task, artifact, { deps: rc.deps });
      if (!got.ok) return { error: got.error };
      if (artifact.inline) return { bytes: got.bytes };
      return { data_url: `data:${sniffImageType(got.bytes)};base64,${bytesToB64(got.bytes)}` };
    },
  });
}

function imageError(message, status, headers, code = '') {
  return errorResponse(String(message || 'image generation failed').slice(0, 500), status, headers,
    status >= 500 ? 'api_error' : 'invalid_request_error', code);
}

async function handleImageCreate(rc, action) {
  let input;
  if (action === 'edit') {
    const up = await readImageEditMultipart(rc.request);
    if (!up.ok) {
      await rc.rateLease?.fail();
      return imageError(up.message, up.status, rc.headers);
    }
    if (!imageModelClaimed(up.input.fields.model)) return null; // unclaimed model: the multipart edit relay
    input = up.input;
  } else {
    const body = await readJsonBody(rc.request);
    if (!body) {
      await rc.rateLease?.fail();
      return imageError('请求体必须是 JSON 对象', 400, rc.headers);
    }
    if (!imageModelClaimed(body.model)) return null; // unclaimed model: the image relay
    input = body;
  }
  // Validate before the rate-limit slot and the wallet are touched.
  const pre = normalizeImageTask(action, input);
  if (!pre.ok) {
    await rc.rateLease?.fail();
    return imageError(pre.message, 400, rc.headers);
  }
  // Upstream selects a channel before it creates the durable task: no
  // channel means no task and no charge (503, not a timed-out 504).
  const channel = await db.selectChannel(
    rc.env.DB, pre.model, rc.groupCtx.group, null, IMAGE_TASK_PLUGIN.selectOptions?.() || {},
  ).catch(() => null);
  if (!channel || channel.pool_exhausted) {
    await rc.rateLease?.fail();
    return imageError(`当前分组没有可用渠道支持模型 ${pre.model}`, 503, rc.headers);
  }
  const { waitMs, intervalMs } = engineImageWaitConfig(rc.env);
  const out = await submitProtocol(rc, {
    plugin: IMAGE_TASK_PLUGIN.key, action, body: input, waitMs, intervalMs,
  });
  if (out.response) return out.response;
  if (out.timedOut) {
    return imageError(`image generation is still running; task ${out.result.task.task_id} settles when it completes`,
      504, rc.headers, 'task_timeout');
  }
  const task = { ...out.result.task, artifacts: await store.listArtifacts(rc.env.DB, out.result.task.task_id) };
  if (task.status === TASK_STATUS.FAILURE) {
    return imageError(task.fail_reason || 'image generation failed', 400, rc.headers, 'image_generation_failed');
  }
  const rendered = await renderImageTask(rc, task);
  if (!rendered.ok) return imageError(rendered.error, 502, rc.headers);
  rc.headers['x-newapi-task-id'] = task.task_id;
  return json(rendered.response, 200, rc.headers);
}

function bytesToB64(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

// ---------- submit ----------

// Submit through the GAP-003 engine (platform names a plugin key, or 'google'
// for the Veo plugin), translating the outcome like http.js::runSubmit.
// `waitMs` present -> blocking pendingSubmitTask (Images API, sync responses).
async function submitProtocol(rc, {
  plugin, platform = '', action = 'generate', body, waitMs,
}) {
  const platformName = platform || (plugin === 'google' ? VEO_TASK_PLUGIN.key : plugin);
  const other = resolvePlugin(plugin);
  const active = plugin === 'google' || other === VEO_TASK_PLUGIN ? VEO_TASK_PLUGIN : IMAGE_TASK_PLUGIN;
  const opts = {
    platform: platformName, plugin: active, action, body,
    token: rc.token, user: rc.user, groupCtx: rc.groupCtx, pricingCfg: rc.pricingCfg,
    requestId: rc.requestId, deps: rc.deps,
  };
  let result;
  try {
    result = waitMs === undefined
      ? await submitTaskProtocol(rc.env, opts)
      : await pendingSubmitTask(rc.env, { ...opts, waitMs, intervalMs: imageWaitConfig(rc.env).intervalMs });
  } catch (e) {
    await rc.rateLease?.fail();
    throw e;
  }
  if (!result.ok) {
    await rc.rateLease?.fail();
    return { response: passthroughOrError(rc, result) };
  }
  rc.rateLease?.commit();
  rc.headers['x-newapi-channel'] = result.channelLabel;
  rc.headers['x-newapi-upstream-model'] = result.upstreamModel;
  rc.headers['x-newapi-group'] = rc.groupCtx.group;
  rc.headers['x-newapi-group-ratio'] = String(rc.groupCtx.ratio);
  rc.headers['x-newapi-task-id'] = result.task.task_id;
  rc.headers['x-newapi-task-quota'] = String(result.charged);
  rc.headers['x-newapi-task-status'] = result.task.status;
  return { result, timedOut: !!result.timedOut };
}

// ---------- router ----------

export function matchTaskProtocolRoute(pathname) {
  const path = String(pathname || '');
  const bare = path.replace(/\/+$/, '') || '/';
  if (bare === '/v1/responses') return { kind: 'responses_create', methods: ['POST'] };
  if (bare === '/v1/videos') return { kind: 'video_create', methods: ['POST'] };
  if (bare === '/v1/images/generations') return { kind: 'image_generate', methods: ['POST'] };
  if (bare === '/v1/images/edits') return { kind: 'image_edit', methods: ['POST'] };
  const parts = bare.split('/').filter(Boolean);
  if (parts[0] !== 'v1' && parts[0] !== 'v1beta') return null;
  if (parts[0] === 'v1' && parts[1] === 'responses' && parts.length === 3) {
    return { kind: 'responses_retrieve', methods: ['GET'], id: seg(parts[2]) };
  }
  if (parts[0] === 'v1' && parts[1] === 'videos') {
    if (parts.length === 3) return { kind: 'video_retrieve', methods: ['GET'], id: seg(parts[2]) };
    if (parts.length === 4 && parts[3] === 'content') return { kind: 'video_content', methods: ['GET', 'HEAD'], id: seg(parts[2]) };
  }
  if (parts[0] === 'v1beta' && parts.length >= 3) {
    const last = seg(parts[parts.length - 1]);
    if (parts.length === 4 && path.replace(/\/+$/, '').match(/^\/v1beta\/models\/[^/:]+\:predictLongRunning$/)) {
      return { kind: 'veo_submit', methods: ['POST'], model: seg(parts[3].replace(/:predictLongRunning$/, '')) };
    }
    if (last.endsWith(':predictLongRunning')) return { kind: 'veo_submit', methods: ['POST'], model: seg(last.slice(0, -':predictLongRunning'.length)) };
    // /v1beta/models/{model}/operations/{task_id} (the client may also pass a
    // full operation name whose slashes are unescaped, which yields more parts)
    const idx = parts.indexOf('operations');
    if (parts[1] === 'models' && idx > 0) {
      return { kind: 'veo_operation', methods: ['GET'], rest: parts.slice(1).map(seg).join('/') };
    }
  }
  return null;
}

// Full task-plugin-aware entry point. Returns a Response when a task plugin
// owns the request, or null to fall through to the existing handlers.
export async function routeTaskProtocolRequest(request, env, ctx, opts = {}) {
  const url = opts.url || new URL(request.url);
  const route = matchTaskProtocolRoute(url.pathname);
  if (!route) return null;
  // OPTIONS: let the existing handlers keep answering CORS preflights.
  if (request.method === 'OPTIONS') return null;
  // Sub-method hashes (#fragment) never reach a server; a client that sends
  // one is not talking to this route.
  if (!route.methods.includes(request.method)) {
    const headers = relayHeaders(request, opts.requestId || '');
    return errorResponse('method not allowed', 405, { ...headers, allow: route.methods.join(', ') });
  }
  const requestId = opts.requestId || '';
  const headers = relayHeaders(request, requestId);

  let auth = opts.auth || null;
  if (!auth) {
    const resolved = await authenticateRelay(request, env, headers);
    if (!resolved.ok) return resolved.response;
    auth = resolved;
  }
  const rc = {
    request, env, ctx, url, headers, requestId, route,
    origin: url.origin, deps: opts.deps || {},
    token: auth.token, user: auth.user, pricingCfg: auth.pricingCfg, groupCtx: auth.groupCtx,
    rateLease: null,
  };
  if (request.method === 'POST' && !opts.rateLease) {
    const admission = await admitSubmit(env, rc.user, rc.groupCtx, headers);
    if (!admission.ok) return admission.response;
    rc.rateLease = admission.lease;
  } else if (opts.rateLease) {
    rc.rateLease = opts.rateLease;
  }

  try {
    let result;
    switch (route.kind) {
      case 'responses_create': result = await handleResponsesCreate(rc); break;
      case 'responses_retrieve': result = await handleResponsesRetrieve(rc, route.id); break;
      case 'video_create': result = await handleVideoCreate(rc); break;
      case 'video_retrieve': result = await handleVideoRetrieve(rc, route.id); break;
      case 'video_content': {
        const r = await handleVideoContent(rc, route.id);
        result = request.method === 'HEAD' && r && r.status === 200
          ? new Response(null, { status: 200, headers: r.headers }) : r;
        break;
      }
      case 'veo_submit': {
        const body = await readJsonBody(request);
        if (!body) {
          await rc.rateLease?.fail();
          return geminiErrorShape('Invalid JSON body', 400, headers);
        }
        if (!veoWireClaimed(body)) result = null; // not a Veo operation: gemini.js keeps it
        else {
          const out = await submitProtocol(rc, {
            plugin: 'google', action: 'generate', body: veoBodyFromWire(body, route.model),
          });
          result = out.response || json({ name: `models/${out.result.upstreamModel}/operations/${out.result.task.task_id}` }, 200, rc.headers);
        }
        break;
      }
      case 'veo_operation': result = await handleVeoOperation(rc); break;
      case 'image_generate': result = await handleImageCreate(rc, 'generate'); break;
      case 'image_edit': result = await handleImageCreate(rc, 'edit'); break;
      default: result = null;
    }
    if (result === null) {
      // Fall-through means the next handler owns the request (and its own
      // rate lease); release this router's slot so it is never counted twice.
      await rc.rateLease?.fail();
    }
    return result;
  } catch (e) {
    console.error('task protocol route failed', e);
    await rc.rateLease?.fail();
    return errorResponse(`internal error: ${String(e?.message || e)}`, 500, headers, 'api_error');
  }
}

// The google plugin's native.submit hook accepts exactly one instance carrying
// only prompt/image and scalar parameters; anything else is not its shape and
// stays with the Gemini relay.
export function veoWireClaimed(body) {
  if (!Array.isArray(body?.instances) || body.instances.length !== 1) return false;
  const instance = body.instances[0];
  if (!instance || typeof instance !== 'object' || Array.isArray(instance)) return false;
  if (Object.keys(instance).some((k) => k !== 'prompt' && k !== 'image')) return false;
  if (instance.prompt !== undefined && typeof instance.prompt !== 'string') return false;
  const pars = body.parameters;
  if (pars !== undefined && (pars === null || typeof pars !== 'object' || Array.isArray(pars))) return false;
  return true;
}

// Gemini predictLongRunning body -> the Veo plugin body. Upstream accepts
// exactly one instance carrying prompt/image, and scalar parameters.
export function veoBodyFromWire(body, pathModel) {
  const instance = body.instances[0];
  const params = body.parameters && typeof body.parameters === 'object' ? body.parameters : {};
  const inline = instance?.image?.inlineData;
  const out = {
    model: pathModel,
    prompt: typeof instance?.prompt === 'string' ? instance.prompt : '',
  };
  if (inline && inline.data) {
    out.image = `data:${inline.mimeType || 'application/octet-stream'};base64,${inline.data}`;
  }
  for (const key of ['durationSeconds', 'resolution', 'aspectRatio', 'personGeneration', 'sampleCount', 'negativePrompt']) {
    if (params[key] !== undefined) out[key] = params[key];
  }
  if (out.durationSeconds !== undefined) out.seconds = out.durationSeconds;
  out.parameters = {};
  return out;
}

// Exported for tests and the integration step.
export { contentOf, WIRE_GEMINI_VEO };  // responsesOutputText and decodeForPlugin are exported above
