// newapi · GAP-004 part 1: Midjourney proxy relay + route table.
//
// Upstream reference: QuantumNous/new-api @185e1e5
//   router/relay-router.go::registerMjRouterGroup
//   relay/mjproxy_handler.go, controller/midjourney.go, dto/midjourney.go
//
// This module owns the submission/query half of the MJ surface. Poll-based
// status updates and per-call billing (GAP-004 part 2) and the /api/mj/*
// management views (part 3) deliberately live elsewhere: submitted jobs are
// persisted in the shared `task` table with enough data/properties for those
// later passes to finish the job without a second table.

import { json, corsHeaders, nowSec } from '../lib.js';
import * as db from '../db.js';
import * as billing from '../billing.js';
import * as pricing from '../model_pricing.js';
import * as groups from '../groups.js';
import * as store from '../tasks/store.js';
import { TASK_STATUS, BILLING_STATE } from '../tasks/protocol.js';
import { planMjCharge } from './mj_billing.js';
import { channelKeyForRelay } from './pipeline.js';
import { validateUrl, loadSsrfConfig } from '../security/ssrf.js';
import { relayFetch } from './http.js';
import { checkIpAllowlist, clientIpFromRequest } from '../ip_acl.js';
import { REQUEST_ID_HEADER } from '../request_id.js';
// GAP-035: /mj/* is a second relay entry point. Upstream mounts it with the
// same TokenAuth + Distribute middleware as /v1 (router/relay-router.go),
// so the token model allowlist must be checked here too. Reuse the shared
// matcher instead of writing an MJ-specific split/includes check.
import { effectiveModelLimits, tokenModelAllowsModel } from '../model_limit.js';

// constant/channel.go: ChannelTypeMidjourney / ChannelTypeMidjourneyPlus.
export const MJ_CHANNEL_TYPES = Object.freeze([2, 5]);
export const MJ_PLATFORM = 'midjourney';

export const MJ_ACTIONS = Object.freeze({
  IMAGINE: 'IMAGINE', DESCRIBE: 'DESCRIBE', BLEND: 'BLEND', UPSCALE: 'UPSCALE',
  VARIATION: 'VARIATION', REROLL: 'REROLL', INPAINT: 'INPAINT', MODAL: 'MODAL',
  ZOOM: 'ZOOM', CUSTOM_ZOOM: 'CUSTOM_ZOOM', SHORTEN: 'SHORTEN',
  HIGH_VARIATION: 'HIGH_VARIATION', LOW_VARIATION: 'LOW_VARIATION', PAN: 'PAN',
  SWAP_FACE: 'SWAP_FACE', UPLOAD: 'UPLOAD', VIDEO: 'VIDEO', EDITS: 'EDITS',
});

const SUBMIT_ROUTES = new Set([
  'action', 'shorten', 'modal', 'imagine', 'change', 'simple-change',
  'describe', 'blend', 'edits', 'video',
]);
const ACCEPTED_CODES = new Set([1, 21, 22]);
const MAX_BODY = 2 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 60_000;

const decode = (raw) => {
  try { return decodeURIComponent(raw); } catch { return raw; }
};

const plain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const asObject = (v) => (plain(v) ? v : {});

function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

/**
 * Claim only the upstream MJ route shapes. `/:mode/mj/*` mirrors the second
 * gin group in relay-router.go. `mode=api` is reserved for the later
 * /api/mj/* management views (GAP-004 part 3), so it is never claimed here.
 * Returns null for every other path — exactly like the router fall-through.
 */
export function matchMjPath(path) {
  const p = String(path || '').replace(/\/+$/, '') || '/';
  let rest = null;
  if (p.startsWith('/mj/')) rest = p.slice(4);
  else {
    const m = /^\/([^/]+)\/mj\/(.+)$/.exec(p);
    if (m && m[1] !== 'api') rest = m[2];
  }
  if (rest === null) return null;

  let m;
  if ((m = /^image\/([^/]+)$/.exec(rest))) return { kind: 'image', id: decode(m[1]) };
  if ((m = /^task\/([^/]+)\/fetch$/.exec(rest))) return { kind: 'fetch', id: decode(m[1]) };
  if ((m = /^task\/([^/]+)\/image-seed$/.exec(rest))) return { kind: 'image-seed', id: decode(m[1]) };
  if (rest === 'task/list-by-condition') return { kind: 'list' };
  if (rest === 'insight-face/swap') return { kind: 'swap' };
  if (rest === 'submit/upload-discord-images') return { kind: 'upload' };
  if ((m = /^submit\/([^/]+)$/.exec(rest)) && SUBMIT_ROUTES.has(m[1])) {
    return { kind: 'submit', actionRoute: m[1] };
  }
  return null;
}

export function isMjPath(path) {
  return matchMjPath(path) !== null;
}

function headersFor(request, requestId, extra = {}) {
  const h = corsHeaders(request);
  if (requestId) h[REQUEST_ID_HEADER] = requestId;
  return { ...h, ...extra };
}

function mjError(code, description, headers, status = 400, result = '') {
  return json({ description: String(description || ''), result: String(result || ''), type: 'upstream_error', code }, status, headers);
}

function authError(message, status, headers) {
  return json({ error: { message, type: status === 403 ? 'access_denied' : 'invalid_request_error' } }, status, headers);
}

// Upstream service.DoMidjourneyHttpRequest: the caller's body is decoded and
// re-marshalled; private routing hints are removed unless explicitly enabled.
function upstreamBody(body, env) {
  const out = plain(body) ? { ...body } : {};
  if (String(env.MJ_ACCOUNT_FILTER_ENABLED ?? 'false') !== 'true') delete out.accountFilter;
  if (String(env.MJ_NOTIFY_ENABLED ?? 'false') !== 'true') delete out.notifyHook;
  if (String(env.MJ_MODE_CLEAR_ENABLED ?? 'false') === 'true' && typeof out.prompt === 'string') {
    out.prompt = out.prompt.replace(/--(fast|relax|turbo)/g, '').trim();
  }
  return out;
}

async function readJson(request, headers) {
  const text = await request.text();
  if (text.length > MAX_BODY) return { error: mjError(4, 'request_body_too_large', headers, 413) };
  if (!text) return { body: {} };
  const value = parseJson(text);
  if (!plain(value)) return { error: mjError(4, 'bind_request_body_failed', headers) };
  return { body: value };
}

// ---- auth (upstream middleware.TokenAuth + Distribute group resolution) ----

async function authenticate(request, env, headers) {
  const auth = request.headers.get('authorization') || '';
  let key = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!key) key = (request.headers.get('x-api-key') || '').trim();
  if (!key) return { error: authError('missing API key', 401, headers) };
  const token = await db.getTokenByKey(env.DB, key, env.KV);
  if (!token) return { error: authError('invalid API key', 401, headers) };
  const exp = token.expired_time ?? -1;
  if (exp !== -1 && exp < nowSec()) return { error: authError('the access token has expired', 401, headers) };
  const user = await db.getUserById(env.DB, token.user_id);
  if (!user || Number(user.status) !== 1) return { error: authError('user disabled', 403, headers) };
  const ip = checkIpAllowlist(token.allow_ips, clientIpFromRequest(request));
  if (ip.enforced && !ip.allowed) return { error: authError('This token has no access to this IP', 403, headers) };
  const group = String(token.group_name || user.group_name || 'default') || 'default';
  return { token, user, group };
}

// ---- channel / key resolution ----

function baseUrlOf(channel) {
  return String(channel?.base_url || '').trim().replace(/\/+$/, '');
}

function checkBaseUrl(channel, env, headers) {
  const url = baseUrlOf(channel);
  if (!url) return { error: mjError(4, 'channel_base_url_not_configured', headers) };
  const v = validateUrl(url, loadSsrfConfig(env));
  if (!v.ok) return { error: mjError(4, `invalid channel base_url: ${v.reason}`, headers, 403) };
  return { url };
}

async function keyFor(env, channel, headers) {
  const selected = await channelKeyForRelay(env, channel, headers);
  if (!selected.ok) return { error: mjError(4, selected.reason || 'no_enabled_key', headers, 503) };
  return { key: String(selected.key || '').replace(/^Bearer\s+/i, ''), index: selected.index };
}

async function selectChannel(env, deps, { group, task, modelName, headers }) {
  let channel = null;
  // Actions on an existing job must go to the channel that owns the job:
  // midjourney-proxy keeps the prompt/channel pairing for upscale & friends.
  if (task && Number(task.channel_id) > 0) channel = await db.getChannelById(env.DB, task.channel_id);
  let selected = false;
  if (!channel) {
    // selectChannel already filters `status = 1`; its projection omits status.
    channel = await db.selectChannel(env.DB, modelName || 'midjourney', group || 'default', null, { types: MJ_CHANNEL_TYPES });
    selected = true;
  }
  if (!channel) return { error: mjError(4, 'no_available_channel', headers, 503) };
  if (!selected && Number(channel.status) !== 1) return { error: mjError(4, 'channel_disabled', headers, 503) };
  const checked = checkBaseUrl(channel, env, headers);
  if (checked.error) return checked;
  const k = await keyFor(env, channel, headers);
  if (k.error) return k;
  return { channel, url: checked.url, key: k.key, keyIndex: k.index };
}

function fetchImpl(env, deps) {
  return deps?.fetch || env.fetch || globalThis.fetch;
}

async function callUpstream(env, deps, method, url, { headers, body, timeoutMs = UPSTREAM_TIMEOUT_MS } = {}) {
  const fetchFn = fetchImpl(env, deps);
  const init = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
  if (body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body);
  const r = await relayFetch(url, init, { env, fetchImpl: fetchFn });
  const text = await r.text();
  let value = null;
  try { value = JSON.parse(text); } catch { /* non-JSON upstream answer */ }
  return { status: r.status, text, value, headers: r.headers };
}

// ---- action normalisation (upstream service/midjourney.go) ----

export function parseCustomId(customId) {
  const id = String(customId || '');
  if (!id) return null;
  const s = id.split('::');
  const action = s[1] === 'JOB' ? s[2] : s[1];
  if (!action) return null;
  const index = Number(s[3]);
  if (/upsample/i.test(action)) return /^\d+$/.test(s[3] || '') ? { action: MJ_ACTIONS.UPSCALE, index } : null;
  if (/variation/i.test(action)) {
    if (action === 'variation') return /^\d+$/.test(s[3] || '') ? { action: MJ_ACTIONS.VARIATION, index } : null;
    if (action === 'low_variation') return { action: MJ_ACTIONS.LOW_VARIATION, index: 1 };
    if (action === 'high_variation') return { action: MJ_ACTIONS.HIGH_VARIATION, index: 1 };
    return null;
  }
  if (/pan/i.test(action)) return { action: MJ_ACTIONS.PAN, index: 1 };
  if (/reroll/i.test(action)) return { action: MJ_ACTIONS.REROLL, index: 1 };
  if (action === 'Outpaint') return { action: MJ_ACTIONS.ZOOM, index: 1 };
  if (action === 'CustomZoom') return { action: MJ_ACTIONS.CUSTOM_ZOOM, index: 1 };
  if (action === 'Inpaint') return { action: MJ_ACTIONS.INPAINT, index: 1 };
  return null;
}

export function parseSimpleChange(content) {
  const split = String(content || '').split(' ');
  if (split.length !== 2) return null;
  const [taskId, word] = split;
  const suffix = String(word || '').toLowerCase();
  if (suffix[0] === 'u' || suffix[0] === 'v') {
    const index = Number(suffix.slice(1, 2));
    if (!Number.isInteger(index) || index < 1 || index > 4) return null;
    return { taskId, action: suffix[0] === 'u' ? MJ_ACTIONS.UPSCALE : MJ_ACTIONS.VARIATION, index };
  }
  if (suffix === 'r') return { taskId, action: MJ_ACTIONS.REROLL, index: 0 };
  return null;
}

const ROUTE_ACTION = Object.freeze({
  imagine: MJ_ACTIONS.IMAGINE, describe: MJ_ACTIONS.DESCRIBE, blend: MJ_ACTIONS.BLEND,
  edits: MJ_ACTIONS.EDITS, shorten: MJ_ACTIONS.SHORTEN, modal: MJ_ACTIONS.MODAL,
});

function normalizeSubmit(route, body, headers) {
  const out = { ...body };
  let derived = false;
  if (route === 'action') {
    const parsed = parseCustomId(out.customId);
    if (!parsed) return { error: mjError(4, out.customId ? 'unknown_action' : 'custom_id_is_required', headers) };
    out.action = parsed.action;
    out.index = parsed.index;
    derived = true;
  } else if (route === 'simple-change') {
    const parsed = parseSimpleChange(out.content);
    if (!parsed) return { error: mjError(4, 'content_parse_failed', headers) };
    out.taskId = parsed.taskId;
    out.action = parsed.action;
    out.index = parsed.index;
    derived = true;
  } else if (route === 'change') {
    if (!out.taskId) return { error: mjError(4, 'task_id_is_required', headers) };
    if (!out.action) return { error: mjError(4, 'action_is_required', headers) };
    if (!Number(out.index)) return { error: mjError(4, 'index_is_required', headers) };
    out.action = String(out.action).toUpperCase();
    derived = true;
  } else if (route === 'video') {
    out.action = MJ_ACTIONS.VIDEO;
    derived = !!out.taskId;
  } else if (ROUTE_ACTION[route]) {
    out.action = ROUTE_ACTION[route];
    if (route === 'imagine' && !String(out.prompt || '')) {
      return { error: mjError(4, 'prompt_is_required', headers) };
    }
  }
  if (!out.action || !Object.values(MJ_ACTIONS).includes(String(out.action).toUpperCase())) {
    return { error: mjError(4, 'action_is_required', headers) };
  }
  out.action = String(out.action).toUpperCase();
  return { body: out, derived };
}

function modelNameFor(action) {
  return action === MJ_ACTIONS.SWAP_FACE ? 'swap_face' : `mj_${String(action).toLowerCase()}`;
}

// GAP-034's effectiveModelLimits() keeps the `model_limits_enabled` switch in
// sync with the map in upstream's Distribute middleware; the matcher itself is
// the same one every /v1 relay uses (GAP-035).
function tokenAllowsMjModel(token, modelName) {
  return tokenModelAllowsModel(effectiveModelLimits(token), modelName);
}

// ---- per-call reservation (GAP-004 part 2) ----
//
// Upstream ModelPriceHelperPerCall prices each MJ action before dialling the
// provider and persists the reserved quota on the task. The hold is released
// if the provider rejects the submit; the task row then carries it until a
// poll writes SUCCESS (settle) or FAILURE (refund). No consume/refund log is
// written here: those belong to the terminal transitions in mjpoll.js.
async function prepareSubmitBilling(env, auth, modelName, headers) {
  const [cfg, maps] = await Promise.all([
    pricing.loadModelPricing(env.DB, env.KV), groups.getRatioMaps(env.DB),
  ]);
  const groupRatio = groups.billingRatio(auth.user, auth.group, maps);
  const plan = planMjCharge({ model: modelName, groupRatio, cfg });
  const reserved = plan.quota > 0 ? await billing.reserveForRelay(env.DB, {
    token: auth.token, user: auth.user, model: modelName, body: {},
    groupRatio, cfg, quota: plan.quota,
  }) : { ok: true, reserved: 0 };
  if (!reserved.ok) {
    const description = reserved.reason === 'user_quota' ? 'quota_not_enough' : 'token_quota_not_enough';
    return { error: mjError(4, description, headers) };
  }
  return {
    quota: reserved.reserved,
    billingState: reserved.reserved > 0 ? BILLING_STATE.RESERVED : BILLING_STATE.NONE,
    groupRatio,
    cfg,
  };
}

async function releaseSubmitBilling(env, auth, bill) {
  if (!(bill?.quota > 0)) return;
  await billing.releaseForRelay(env.DB, {
    tokenId: Number(auth.token?.id) || 0,
    userId: Number(auth.user?.id) || 0,
    reserved: bill.quota,
  });
}

// ---- task row -> upstream dto.MidjourneyDto ----

export function taskToDto(task) {
  const data = asObject(parseJson(task.data));
  const props = asObject(parseJson(task.properties));
  const status = data.status || (
    task.status === TASK_STATUS.SUCCESS ? 'SUCCESS'
      : task.status === TASK_STATUS.FAILURE ? 'FAILURE' : ''
  );
  return {
    id: task.task_id,
    action: task.action || props.action || '',
    customId: props.customId || '',
    botType: props.botType || '',
    prompt: props.prompt || '',
    promptEn: data.promptEn || '',
    description: props.description || '',
    state: data.state || '',
    submitTime: Number(task.submit_time) || 0,
    startTime: Number(task.start_time) || 0,
    finishTime: Number(task.finish_time) || 0,
    imageUrl: data.imageUrl || '',
    videoUrl: data.videoUrl || '',
    videoUrls: Array.isArray(data.videoUrls) ? data.videoUrls : [],
    status,
    progress: data.progress || '0%',
    failReason: task.fail_reason || data.failReason || '',
    buttons: data.buttons ?? null,
    properties: props.finalPrompt ? { finalPrompt: props.finalPrompt, finalZhPrompt: props.finalZhPrompt || '' } : null,
  };
}

async function persistSubmission(env, deps, { ctx, taskId, body, response, channel, token, user, group, keyIndex, requestId, bill }) {
  const now = deps?.now ? Number(deps.now()) : nowSec();
  const properties = {
    action: body.action,
    prompt: String(body.prompt || ''),
    customId: String(body.customId || ''),
    botType: String(body.botType || ''),
    description: String(response.description || ''),
    code: Number(response.code) || 0,
  };
  const data = {
    upstream: response,
    request: body,
    status: '',
    progress: '0%',
    imageUrl: '',
    videoUrl: '',
    videoUrls: [],
  };
  // code 21 (task already exists) may already carry the final result.
  if (Number(response.code) === 21 && plain(response.properties)) {
    const p = response.properties;
    data.status = typeof p.status === 'string' ? p.status : '';
    if (p.imageUrl) data.imageUrl = String(p.imageUrl);
    if (p.status === 'SUCCESS') data.progress = '100%';
  }
  const status = Number(response.code) === 22 ? TASK_STATUS.QUEUED : TASK_STATUS.SUBMITTED;
  await store.insertTask(env.DB, {
    task_id: String(taskId),
    quota: bill?.quota || 0,
    billing_state: bill?.billingState || BILLING_STATE.NONE,
    group_ratio: bill?.groupRatio || 1,
    platform: MJ_PLATFORM,
    action: body.action,
    user_id: user.id,
    token_id: token.id || 0,
    token_name: token.name || '',
    group_name: group,
    channel_id: channel.id,
    key_index: Number.isInteger(keyIndex) ? keyIndex : -1,
    model_name: modelNameFor(body.action),
    upstream_model: modelNameFor(body.action),
    upstream_task_id: String(taskId),
    status,
    request_id: requestId || '',
    properties,
    data,
    next_poll_at: now + 30,
    timeout_at: now + 600,
    now,
  });
  await store.markSubmitted(env.DB, String(taskId), {
    status, upstreamTaskId: String(taskId), data,
    billingState: bill?.billingState || BILLING_STATE.NONE,
    nextPollAt: now + 30, timeoutAt: now + 600, now,
  });
}

// ---- handlers ----

async function handleImage(ctx, request, env, deps, match, headers) {
  await store.ensureTaskSchema(env.DB);
  let task = await store.getTask(env.DB, match.id);
  if (!task || task.platform !== MJ_PLATFORM) {
    task = await env.DB.prepare(
      "SELECT * FROM task WHERE upstream_task_id = ? AND platform = 'midjourney' LIMIT 1"
    ).bind(match.id).first();
  }
  if (!task) return json({ error: 'midjourney_task_not_found' }, 400, headers);
  const data = asObject(parseJson(task.data));
  const imageUrl = String(data.imageUrl || '');
  if (!imageUrl) return json({ error: 'midjourney_task_image_unavailable' }, 400, headers);
  // Upstream RelayMidjourneyImage validates the stored URL before fetching it
  // (the channel proxy case is validated here too, before dialling).
  const v = validateUrl(imageUrl, loadSsrfConfig(env));
  if (!v.ok) return json({ error: `request blocked: ${v.reason}` }, 403, headers);
  try {
    const r = await relayFetch(imageUrl, { signal: AbortSignal.timeout(30_000) }, { env, fetchImpl: fetchImpl(env, deps) });
    if (r.status !== 200) {
      const text = await r.text();
      return json({ error: text }, r.status, headers);
    }
    const type = r.headers?.get?.('content-type') || 'image/jpeg';
    return new Response(r.body, { status: 200, headers: { ...headers, 'content-type': type } });
  } catch {
    return json({ error: 'http_get_image_failed' }, 500, headers);
  }
}

async function handleFetch(env, match, auth, headers) {
  await store.ensureTaskSchema(env.DB);
  const task = await store.getTaskForUser(env.DB, auth.user.id, match.id);
  if (!task || task.platform !== MJ_PLATFORM) return mjError(4, 'task_no_found', headers);
  return json(taskToDto(task), 200, headers);
}

async function handleList(request, env, auth, headers) {
  const parsed = await readJson(request, headers);
  if (parsed.error) return parsed.error;
  const ids = Array.isArray(parsed.body.ids) ? parsed.body.ids.map(String).slice(0, 1000) : [];
  await store.ensureTaskSchema(env.DB);
  if (!ids.length) return json([], 200, headers);
  const out = [];
  for (const id of ids) {
    const task = await store.getTaskForUser(env.DB, auth.user.id, id);
    if (task && task.platform === MJ_PLATFORM) out.push(taskToDto(task));
  }
  return json(out, 200, headers);
}

async function handleImageSeed(request, env, deps, match, auth, headers) {
  await store.ensureTaskSchema(env.DB);
  const task = await store.getTaskForUser(env.DB, auth.user.id, match.id);
  if (!task || task.platform !== MJ_PLATFORM) return mjError(4, 'task_no_found', headers);
  let channel = await db.getChannelById(env.DB, task.channel_id);
  if (!channel) return mjError(4, 'get_channel_info_failed', headers);
  if (Number(channel.status) !== 1) return mjError(4, 'relay_task_channel_disabled', headers);
  const checked = checkBaseUrl(channel, env, headers);
  if (checked.error) return checked.error;
  const k = await keyFor(env, channel, headers);
  if (k.error) return k.error;
  const url = `${checked.url}/mj/task/${encodeURIComponent(match.id)}/image-seed`;
  let r;
  try {
    r = await callUpstream(env, deps, 'GET', url, {
      headers: { 'content-type': 'application/json', accept: 'application/json', 'mj-api-secret': k.key },
      timeoutMs: 30_000,
    });
  } catch {
    return mjError(5, 'do_request_failed', headers, 500);
  }
  if (r.value !== null) return json(r.value, r.status, headers);
  return json({ code: 5, description: 'unmarshal_response_body_failed', result: r.text.slice(0, 500) }, r.status, headers);
}

async function handleSubmit(request, env, deps, ctx, match, auth, headers, requestId) {
  const parsed = await readJson(request, headers);
  if (parsed.error) return parsed.error;
  const normalized = normalizeSubmit(match.actionRoute, parsed.body, headers);
  if (normalized.error) return normalized.error;
  const body = upstreamBody(normalized.body, env);
  const action = body.action;
  const modelName = modelNameFor(action);
  // Upstream Distribute gates before channel selection; keep that order so a
  // forbidden action never reserves quota or dials an MJ channel.
  if (!tokenAllowsMjModel(auth.token, modelName)) {
    return mjError(4, 'model not allowed for this token', headers, 403);
  }

  let originTask = null;
  if (normalized.derived && body.taskId) {
    originTask = await store.getTaskForUser(env.DB, auth.user.id, String(body.taskId));
    if (!originTask || originTask.platform !== MJ_PLATFORM) return mjError(4, 'task_not_found', headers);
    if (Number(originTask.channel_id) > 0 && String(originTask.user_id) !== String(auth.user.id)) {
      return mjError(4, 'task_not_found', headers);
    }
    // Upstream carries the original prompt into follow-up actions.
    const props = asObject(parseJson(originTask.properties));
    if (props.prompt && !body.prompt) body.prompt = props.prompt;
  }

  const picked = await selectChannel(env, deps, {
    group: auth.group, task: originTask, modelName, headers,
  });
  if (picked.error) return picked.error;
  const bill = await prepareSubmitBilling(env, auth, modelName, headers);
  if (bill.error) return bill.error;

  const url = `${picked.url}/mj/submit/${match.actionRoute}`;
  let r;
  try {
    r = await callUpstream(env, deps, 'POST', url, {
      headers: {
        'content-type': 'application/json', accept: 'application/json',
        'mj-api-secret': picked.key, 'new-api-user': String(auth.user.id),
      },
      body,
    });
  } catch {
    await releaseSubmitBilling(env, auth, bill);
    return mjError(5, 'do_request_failed', headers, 500);
  }
  const response = plain(r.value) ? r.value : {};
  const code = Number(response.code);
  if (r.status !== 200 || !ACCEPTED_CODES.has(code)) {
    await releaseSubmitBilling(env, auth, bill);
    return mjError(code || 5, response.description || 'do_request_failed', headers, 400, response.result || '');
  }
  const taskId = String(response.result || '').trim();
  if (!taskId) {
    await releaseSubmitBilling(env, auth, bill);
    return mjError(4, 'empty_task_id', headers);
  }
  const existing = await store.getTask(env.DB, taskId);
  if (existing) {
    await releaseSubmitBilling(env, auth, bill);
    if (String(existing.user_id) !== String(auth.user.id)) return mjError(4, 'task_not_found', headers);
    return json({ ...response, code: 21, description: response.description || '任务已存在' }, 200, headers);
  }
  try {
    await persistSubmission(env, deps, {
      ctx, taskId, body, response, channel: picked.channel, token: auth.token, user: auth.user,
      group: auth.group, keyIndex: picked.keyIndex, requestId, bill,
    });
  } catch (e) {
    await releaseSubmitBilling(env, auth, bill);
    console.error('MJ task insert failed', e);
    return mjError(4, 'insert_midjourney_task_failed', headers, 500);
  }
  return json(response, r.status, headers);
}

async function handleSwap(request, env, deps, auth, headers, requestId) {
  const parsed = await readJson(request, headers);
  if (parsed.error) return parsed.error;
  if (!parsed.body.sourceBase64 || !parsed.body.targetBase64) {
    return mjError(4, 'sour_base64_and_target_base64_is_required', headers);
  }
  const body = upstreamBody(parsed.body, env);
  const modelName = modelNameFor(MJ_ACTIONS.SWAP_FACE);
  if (!tokenAllowsMjModel(auth.token, modelName)) {
    return mjError(4, 'model not allowed for this token', headers, 403);
  }
  const picked = await selectChannel(env, deps, {
    group: auth.group, task: null, modelName, headers,
  });
  if (picked.error) return picked.error;
  const bill = await prepareSubmitBilling(env, auth, modelName, headers);
  if (bill.error) return bill.error;
  let r;
  try {
    r = await callUpstream(env, deps, 'POST', `${picked.url}/mj/insight-face/swap`, {
      headers: {
        'content-type': 'application/json', accept: 'application/json',
        'mj-api-secret': picked.key, 'new-api-user': String(auth.user.id),
      },
      body,
    });
  } catch {
    await releaseSubmitBilling(env, auth, bill);
    return mjError(5, 'do_request_failed', headers, 500);
  }
  const response = plain(r.value) ? r.value : {};
  const code = Number(response.code);
  if (r.status !== 200 || !ACCEPTED_CODES.has(code) || !response.result) {
    await releaseSubmitBilling(env, auth, bill);
    return mjError(code || 5, response.description || 'do_request_failed', headers, 400, response.result || '');
  }
  const taskId = String(response.result);
  if (!await store.getTask(env.DB, taskId)) {
    await persistSubmission(env, deps, {
      taskId,
      body: { ...body, action: MJ_ACTIONS.SWAP_FACE, prompt: 'InsightFace' },
      response, channel: picked.channel, token: auth.token, user: auth.user,
      group: auth.group, keyIndex: picked.keyIndex, requestId, bill,
    });
  } else {
    await releaseSubmitBilling(env, auth, bill);
  }
  return json(response, r.status, headers);
}

async function handleUpload(request, env, deps, auth, headers) {
  const parsed = await readJson(request, headers);
  if (parsed.error) return parsed.error;
  const body = upstreamBody(parsed.body, env);
  const modelName = modelNameFor(MJ_ACTIONS.UPLOAD);
  if (!tokenAllowsMjModel(auth.token, modelName)) {
    return mjError(4, 'model not allowed for this token', headers, 403);
  }
  const picked = await selectChannel(env, deps, {
    group: auth.group, task: null, modelName, headers,
  });
  if (picked.error) return picked.error;
  let r;
  try {
    r = await callUpstream(env, deps, 'POST', `${picked.url}/mj/submit/upload-discord-images`, {
      headers: {
        'content-type': 'application/json', accept: 'application/json',
        'mj-api-secret': picked.key, 'new-api-user': String(auth.user.id),
      },
      body,
    });
  } catch {
    return mjError(5, 'do_request_failed', headers, 500);
  }
  if (!plain(r.value)) return mjError(5, 'unmarshal_response_body_failed', headers, 502);
  return json(r.value, r.status, headers);
}

/**
 * Entry point used by src/index.js::routeRequest. Returns null when the path is
 * not part of the MJ router, so the caller falls through as upstream does.
 */
export async function routeMjRequest(request, env, ctx, opts = {}) {
  const url = new URL(request.url);
  const match = matchMjPath(url.pathname);
  if (!match) return null;
  const headers = headersFor(request, opts.requestId);
  // Upstream registers GET /mj/image/:id before TokenAuth().
  if (match.kind === 'image') {
    if (request.method !== 'GET') return mjError(4, 'method_not_allowed', headers, 405);
    return handleImage(ctx, request, env, opts.deps || {}, match, headers);
  }
  const expected = match.kind === 'fetch' || match.kind === 'image-seed' ? 'GET' : 'POST';
  if (request.method !== expected) return mjError(4, 'method_not_allowed', headers, 405);
  const auth = await authenticate(request, env, headers);
  if (auth.error) return auth.error;
  switch (match.kind) {
    case 'fetch': return handleFetch(env, match, auth, headers);
    case 'list': return handleList(request, env, auth, headers);
    case 'image-seed': return handleImageSeed(request, env, opts.deps || {}, match, auth, headers);
    case 'submit': return handleSubmit(request, env, opts.deps || {}, ctx, match, auth, headers, opts.requestId);
    case 'swap': return handleSwap(request, env, opts.deps || {}, auth, headers, opts.requestId);
    case 'upload': return handleUpload(request, env, opts.deps || {}, auth, headers);
    default: return null;
  }
}
