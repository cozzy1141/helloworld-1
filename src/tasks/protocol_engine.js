// newapi · GAP-003: engine-side additions for the wider task protocol family
//
// src/tasks/service.js is the task engine (submit → poll → settle/refund).
// Widening it to the whole protocol family needs a few capabilities it does
// not have yet; they live here as *overlays* so the existing engine and its
// tests stay untouched:
//
//   * platform override   — the openai_video surface may be served by a plugin
//                           whose own key differs (google_veo).
//   * binary bodies       — openai_image.edit forwards the caller's
//                           multipart bytes, not JSON.
//   * synchronous tasks   — an Images call is terminal when the provider
//                           answers; it is stored SUCCESS with its images in
//                           `data` (no poll, no artifacts).
//   * wire-aware polling  — Gemini Veo operations (GET /v1beta/{name},
//                           progressPercent, generateVideoResponse) and the
//                           OpenAI videos download_url snapshot live in
//                           src/tasks/wire.js.
//
// The module drives the engine's own building blocks — channel selection, key
// pool, reserve / settle / release, conditional-UPDATE terminal claims and the
// refund path (store.js, billing.js) — with the same ordering as
// service.submitTask: validate → select → reserve → insert row → provider →
// settle + consume log; provider rejection → release, nothing charged.
//
// pendingSubmitTask(): blocking wait for the openai_image / sync openai_responses
// routes (upstream controller/plugin_protocol_image.go waits in-request).

import * as db from '../db.js';
import * as billing from '../billing.js';
import * as channelKeys from '../channel_keys.js';
import { tokenModelAllowsModel } from '../model_limit.js';
import { upstreamRequestIdFromHeaders } from '../request_id.js';
import * as store from './store.js';
import { getTaskPlugin } from './plugins.js';
import { VEO_TASK_PLUGIN } from './veo.js';
import { IMAGE_TASK_PLUGIN } from './image_plugin.js';
import {
  TASK_STATUS, BILLING_STATE, WIRE_LOCAL, LOG_TYPE_CONSUME,
  taskConfig, newTaskId, artifactIdFor, isTerminal, parseUpstreamTask,
} from './protocol.js';
import { logExtraFields } from '../log_fields.js';
import { failTask } from './service.js';
import { VEO_PLUGIN_KEY } from './veo.js';
import {
  WIRE_GEMINI_VEO, WIRE_OPENAI_VIDEOS, buildPollRequest, parseVeoOperation, artifactsForWire, artifactAuthHeaders,
  artifactFetchUrl,
} from './wire.js';

// The gate for one synchronous Images call (upstream imagePollInterval x N).
// Reads TASK_IMAGE_WAIT_MS / TASK_IMAGE_POLL_INTERVAL_MS; defaults 28 s / 1 s
// keep the request under the Workers wall-clock limit and the gateway timeout.
export function imageWaitConfig(env = {}) {
  const int = (v, d, lo, hi) => {
    const n = Math.trunc(Number(v));
    return Number.isFinite(n) && n > 0 ? Math.min(hi, Math.max(lo, n)) : d;
  };
  return {
    waitMs: int(env.TASK_IMAGE_WAIT_MS, 28000, 0, 120000),
    intervalMs: int(env.TASK_IMAGE_POLL_INTERVAL_MS, 1000, 50, 10000),
  };
}

const UPSTREAM_TIMEOUT_MS = 20000;

const reject = (status, message, type = 'invalid_request_error', code = '') => ({ ok: false, status, message, type, code });

// Wall clock for "how long have I been waiting"; injected as deps.monoMs in
// tests so a simulated clock can stand in for it.
function monoOf(deps) { return typeof deps?.monoMs === 'function' ? Number(deps.monoMs()) : Date.now(); }

// Task timestamps. PoWorker time; a dependency object that only *starts* from
// a different epoch (tests) overrides it through deps.now.
function nowOf(deps) {
  return typeof deps?.now === 'function' ? Math.trunc(Number(deps.now())) : Math.trunc(Date.now() / 1000);
}
function fetchOf(deps) { return typeof deps?.fetch === 'function' ? deps.fetch : (...a) => fetch(...a); }

function timeoutSignal(ms = UPSTREAM_TIMEOUT_MS) {
  try { return AbortSignal.timeout(ms); } catch { return undefined; }
}

function upstreamBase(env, channel) {
  return String((channel && channel.base_url) || env?.UPSTREAM_BASE_URL || '').trim().replace(/\/+$/, '');
}

function applyModelMapping(channel, model) {
  if (!channel?.model_mapping) return model;
  try {
    const mm = JSON.parse(channel.model_mapping);
    if (mm && typeof mm === 'object' && mm[model]) return String(mm[model]);
  } catch { /* malformed mapping: use the original model */ }
  return model;
}

function keyForTask(env, channel, keyIndex) {
  if (channel) {
    const pool = channelKeys.channelKeyPool(channel);
    const i = Math.trunc(Number(keyIndex));
    if (Number.isInteger(i) && i >= 0 && i < pool.count) return pool.keys[i];
    const sel = channelKeys.selectChannelKey(channel);
    if (sel.ok && sel.key) return sel.key;
  }
  return String(env?.UPSTREAM_API_KEY || '');
}

// The plugin behind a platform. google_veo is not in the iteration-D
// registry (src/tasks/plugins.js is an existing file this change may not
// edit); the GAP-003 layer adds it here, and submission stores it under the
// plugin key so the existing video endpoints keep routing it to the relay
// video plugin.
export function pluginFor(platform) {
  const name = String(platform || '').trim().toLowerCase();
  if (name === 'google' || name === 'google_veo') return VEO_TASK_PLUGIN;
  if (name === 'openai_image') return IMAGE_TASK_PLUGIN;
  return getTaskPlugin(name);
}

function bodyEncoding(plugin, action, wire) {
  if (wire === WIRE_GEMINI_VEO) return 'json';
  if (wire === WIRE_OPENAI_VIDEOS) return 'json';
  if (plugin.key === 'openai_image' && action === 'edit') return 'multipart';
  return 'json';
}

// Multipart edits are rebuilt with the mapped upstream model.
function encodeUpstreamBody(sub, encoding, norm) {
  if (encoding === 'multipart') return { body: sub.body, contentType: sub.contentType || 'application/octet-stream' };
  return { body: JSON.stringify(sub.body), contentType: 'application/json' };
}

// Does this task need the poller? Local echo: no. Synchronous task plugins
// (Images API): the submit answer is the final answer.
function isSynchronous(plugin, action, body) {
  return typeof plugin.synchronous === 'function' ? !!plugin.synchronous(action, body) : !!plugin.synchronous;
}

// ---------------------------------------------------------------- submit ----

export async function submitTaskProtocol(env, {
  platform = '', plugin, action = 'generate', body, token, user, groupCtx, pricingCfg,
  requestId = '', parent = null, deps = {},
} = {}) {
  const DB = env.DB;
  const taskPlatform = String(platform || plugin?.key || '');
  const active = plugin || pluginFor(taskPlatform);
  if (!active) return reject(404, 'task plugin not found', 'invalid_request_error', 'TASK_PLUGIN_NOT_FOUND');
  await store.ensureTaskSchema(DB);
  const cfg = taskConfig(env);
  const now = nowOf(deps);
  const doFetch = fetchOf(deps);

  const norm = active.normalize(body, { action, parent });
  if (!norm.ok) return reject(400, norm.message);
  const model = norm.model;
  if (!tokenModelAllowsModel(token.model_limits, model)) {
    return reject(403, 'model not allowed for this token', 'permission_error');
  }
  const plan = active.plan({ norm, groupRatio: groupCtx.ratio, cfg: pricingCfg });
  if (!plan.ok) return reject(400, plan.message, 'invalid_request_error', plan.code || 'MODEL_PRICE_NOT_CONFIGURED');

  const channel = await db.selectChannel(DB, model, groupCtx.group, null, typeof active.selectOptions === 'function' ? active.selectOptions({ model, action }) : {});
  if (channel?.pool_exhausted) return reject(503, `渠道 ${channel.name}#${channel.id} 没有可用密钥`, 'service_unavailable');
  let base = upstreamBase(env, channel);
  const usedChannel = base ? channel : null;
  if (!base) base = '';
  // A local echo is only for image/video-shaped plugins; the Responses bridge
  // would otherwise charge for an answer without any content.
  if (!base && !active.localArtifacts) {
    return reject(503, `no upstream channel configured for model ${model}`, 'service_unavailable');
  }
  const upstreamModel = applyModelMapping(usedChannel, model);
  const wire = base ? active.wireFor(usedChannel, upstreamModel) : WIRE_LOCAL;
  const channelLabel = usedChannel ? `${usedChannel.name}#${usedChannel.id}` : 'direct';
  const synchronous = !!base && isSynchronous(active, action, body);

  let upstreamKey = String(env.UPSTREAM_API_KEY || '');
  let keyIndex = -1;
  let keyNote = '';
  if (usedChannel) {
    const sel = channelKeys.selectChannelKey(usedChannel);
    if (!sel.ok) return reject(503, `渠道 ${channelLabel} 没有可用密钥`, 'service_unavailable');
    if (sel.key) upstreamKey = sel.key;
    keyIndex = sel.empty ? -1 : sel.index;
    if (sel.isMulti) keyNote = ` | 密钥: #${sel.index + 1}/${sel.count}`;
    if (sel.nextPollingIndex !== null && sel.nextPollingIndex !== undefined) {
      await db.touchChannelPollingIndex(DB, usedChannel.id, sel.nextPollingIndex).catch((e) => {
        console.error('task key polling cursor update failed', e);
      });
    }
  }

  const reservation = await billing.reserveForRelay(DB, {
    token, user, model, body, groupRatio: groupCtx.ratio, cfg: pricingCfg, quota: plan.quota,
  });
  if (!reservation.ok) {
    return reject(429,
      reservation.reason === 'user_quota' ? 'insufficient user quota' : 'insufficient quota',
      'insufficient_quota');
  }

  const taskId = newTaskId();
  let task;
  try {
    task = await store.insertTask(DB, {
      task_id: taskId, platform: taskPlatform, action, user_id: user.id, token_id: token.id,
      token_name: token.name, group_name: groupCtx.group, group_ratio: groupCtx.ratio,
      channel_id: usedChannel?.id || 0, key_index: keyIndex, model_name: model,
      upstream_model: upstreamModel, upstream_wire: wire, parent_task_id: parent?.task_id || '',
      quota: reservation.reserved, billing_state: BILLING_STATE.RESERVED, request_id: requestId,
      properties: active.properties(norm), next_poll_at: now + cfg.submitGraceSec,
      timeout_at: now + cfg.timeoutSec, now,
    });
  } catch (e) {
    await billing.releaseForRelay(DB, {
      tokenId: token.id, userId: user.id, reserved: reservation.reserved,
    }).catch((re) => console.error('task reservation release failed', re));
    throw e;
  }

  async function rollback(reason) {
    await failTask(env, task, reason, { now }).catch((e) => {
      console.error('task submit rollback failed', e);
      return { changed: false };
    });
  }

  let status = TASK_STATUS.SUBMITTED;
  let upstreamTaskId = '';
  let upstreamRequestId = '';
  let progress = 0;
  let payload = { local_echo: true };
  let terminalNow = false;

  if (base) {
    const sub = active.buildSubmit({
      wire, action, norm, body, upstreamModel, parentUpstreamId: parent?.upstream_task_id || '', editInput: body,
    });
    const enc = encodeUpstreamBody(sub, bodyEncoding(active, action, wire), norm);
    let r;
    try {
      r = await doFetch(`${base}${sub.path}`, {
        method: 'POST',
        headers: { 'content-type': enc.contentType, ...(upstreamKey ? { authorization: `Bearer ${upstreamKey}` } : {}) },
        body: enc.body,
        signal: timeoutSignal(),
      });
    } catch (e) {
      const msg = `upstream error: ${String(e?.message || e)}`;
      await rollback(msg);
      return reject(502, msg, 'api_error');
    }
    upstreamRequestId = upstreamRequestIdFromHeaders(r.headers);
    const text = await r.text().catch(() => '');
    if (!r.ok) {
      await rollback(`upstream HTTP ${r.status}`);
      return {
        ...reject(r.status, `upstream HTTP ${r.status}`, 'api_error'),
        passthrough: {
          text,
          contentType: r.headers?.get?.('content-type') || 'application/json',
          retryAfter: r.headers?.get?.('retry-after') || '',
        },
      };
    }
    try { payload = JSON.parse(text); } catch { payload = null; }

    if (synchronous) {
      const parsed = active.parseSubmit ? active.parseSubmit(payload) : null;
      if (!parsed || parsed.error) {
        const msg = parsed?.error || 'upstream returned no image data';
        await rollback(msg);
        return reject(502, `upstream error: ${msg}`, 'api_error');
      }
      payload = parsed;
      terminalNow = true;
    } else {
      const veo = wire === WIRE_GEMINI_VEO ? parseVeoOperation(payload) : null;
      const parsed = veo || parseUpstreamTask(payload);
      if (parsed.softError || !parsed.id) {
        const msg = parsed.softError || 'upstream returned no task id';
        await rollback(msg);
        return reject(502, `upstream error: ${msg}`, 'api_error');
      }
      if (parsed.status === TASK_STATUS.FAILURE) {
        const msg = parsed.error || 'upstream rejected the task';
        await rollback(msg);
        return reject(502, `upstream error: ${msg}`, 'api_error');
      }
      upstreamTaskId = parsed.id;
      // Upstream new-api stores a freshly submitted task as SUBMITTED/QUEUED.
      // A progress hint in the submit answer is not a status transition: the
      // first query (or the polling worker) advances it to IN_PROGRESS.
      status = TASK_STATUS.SUBMITTED;
      progress = 0;
      // An operation answered "done" already: the first poll collects it.
      if (parsed.status === TASK_STATUS.SUCCESS) terminalNow = false;
    }
  }

  const firstPollAt = base && !terminalNow
    ? now + cfg.pollIntervalSec
    : now + cfg.localEchoDelaySec;
  let stored = false;
  try {
    stored = await store.markSubmitted(DB, taskId, {
      status: terminalNow ? TASK_STATUS.SUCCESS : status,
      upstreamTaskId, progress: terminalNow ? 100 : progress, data: payload,
      billingState: BILLING_STATE.CHARGED, nextPollAt: firstPollAt, timeoutAt: now + cfg.timeoutSec, now,
    });
  } catch (e) {
    console.error('task submit state update failed', e);
  }
  if (!stored) {
    await rollback('task state update failed');
    return reject(500, 'failed to persist task', 'api_error');
  }
  if (terminalNow) {
    // markSubmitted has no finish_time; claimSuccess is a no-op UPDATE for an
    // already-terminal row, so the terminal fields are written directly.
    await DB.prepare(`UPDATE task SET finish_time = ?, start_time = CASE WHEN start_time = 0 THEN ? ELSE start_time END, updated_at = ? WHERE task_id = ?`)
      .bind(now, now, now, taskId).run();
    const n = Math.max(1, Number(payload?.images?.length) || 1);
    await store.insertArtifacts(DB, task, Array.from({ length: n }, (_, i) => ({
      ...imageArtifactOf(payload.images[i] || {}), artifact_id: artifactIdFor(taskId, i),
    })), now);
  } else if (!base && typeof active.localArtifacts === 'function') {
    // Local echo (offline Sora/images): the bytes are available immediately,
    // but the task only becomes terminal on the first query, like upstream.
    const local = active.localArtifacts(payload) || [];
    if (local.length) {
      await store.insertArtifacts(DB, task, local.map((a, i) => ({ ...a, artifact_id: artifactIdFor(taskId, i) })), now);
    }
  }

  let charged = reservation.reserved;
  try {
    await billing.settleForRelay(DB, {
      tokenId: token.id, userId: user.id, reserved: reservation.reserved, actual: plan.quota,
    });
    charged = plan.quota;
  } catch (e) {
    console.error('task quota settlement failed', e);
    charged = 0;
    await store.setBillingState(DB, taskId, BILLING_STATE.RELEASED, { quota: 0 }).catch((se) => {
      console.error('task billing state update failed', se);
    });
  }
  await db.addLog(DB, {
    user_id: user.id, token_id: token.id, token_name: token.name, model_name: model,
    type: LOG_TYPE_CONSUME,
    content: `模型: ${model} | 协议: tasks/${taskPlatform}${taskPlatform !== active.key ? `(${active.key})` : ''} | 动作: ${action} | 渠道: ${channelLabel} | 分组: ${groupCtx.group}(x${groupCtx.ratio}) | ${plan.note || '任务'} | 任务: ${taskId}${keyNote}${base ? '' : ' | 离线回显'}`,
    quota: charged,
    prompt_tokens: Math.max(1, Math.ceil(String(norm.prompt || '').length / 4)),
    completion_tokens: 0,
    group_name: groupCtx.group,
    channel_id: usedChannel?.id || 0,
    request_id: requestId,
    upstream_request_id: upstreamRequestId,
    ...logExtraFields({
      user, startedAt: Number(task.submit_time) || now, now,
      isStream: false, ip: '',
      other: { task_id: task.task_id, platform: taskPlatform, action, wire },
    }),
  }).catch((e) => console.error('task consume log failed', e));

  task = await withArtifactRows(DB, (await store.getTask(DB, taskId)) || task);
  return { ok: true, task, plan, channelLabel, upstreamModel, charged };
}

// A few openai_image rows per user (fallback when the caller asked for
// b64_json and the provider file cannot be read through the gateway).
const RECENT_IMAGES_KEPT = 6;

// Attach `artifacts` to a task row. Image tasks carry the image payload in
// the artifact row itself (data_url / provider url) rather than an inline
// blob, so a terminal image task reads back without a D1 blob copy.
async function withArtifactRows(DB, task) {
  if (!task) return task;
  const artifacts = (await store.listArtifacts(DB, task.task_id)).map((a) => ({
    ...a,
    // Provider-side images are peerable through the gateway so a client that
    // asked for b64_json can still get bytes (services/openArtifactContent
    // fetches them with the channel key); the listing never exposes this.
    content_path: a.kind === 'image'
      ? `/v1/tasks/${encodeURIComponent(a.task_id)}/artifacts/${encodeURIComponent(a.artifact_id)}/content` : '',
  }));
  return { ...task, artifacts };
}

function imageArtifactOf(image) {
  return {
    kind: 'image', content_type: 'image/png', filename: 'image.png',
    url: image.url || '', auth_required: image.url ? 1 : 0,
    inline_data: image.data_url ? String(image.data_url) : '', size_bytes: 0,
    revised_prompt: image.revised_prompt || '',
  };
}

// ---------------------------------------------------------------- wait ------

const realSleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

// Submit and wait for a terminal task in one call (sync openai_responses,
// openai_image). The wait is bounded; past it the caller still holds the task
// id and the cron poller finishes it.
export async function pendingSubmitTask(env, opts) {
  const { deps = {}, waitMs = 28000, intervalMs = 1000 } = opts;
  const out = await submitTaskProtocol(env, opts);
  if (!out.ok) return out;
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : realSleep;
  const started = Date.now();
  let task = out.task;
  while (!isTerminal(task.status) && monoOf(deps) - started < waitMs) {
    await sleep(intervalMs);
    task = await refreshTaskProtocol(env, task, { deps });
  }
  return { ...out, task, timedOut: !isTerminal(task.status) };
}

// --------------------------------------------------------------- polling ----

function authHeadersForWire(wire) {
  return (key) => artifactAuthHeaders(wire, key);
}

// One wire-aware refresh of a single task. Same terminal claims as the engine.
export async function refreshTaskProtocol(env, task, { deps = {} } = {}) {
  if (!task || isTerminal(task.status)) return task;
  const DB = env.DB;
  const now = nowOf(deps);
  const plugin = pluginFor(task.platform);
  const reload = async () => (await store.getTask(DB, task.task_id)) || task;
  if (!plugin) return task;
  if (!task.upstream_task_id || task.upstream_wire === WIRE_LOCAL) {
    // An offline echo settles on the first query: no provider job to poll.
    // The task engine stores the bytes only after the first query, so fill
    // them from the plugin's local echo when the row has none yet.
    let local = await store.listArtifacts(DB, task.task_id);
    if (!local.length && typeof plugin.localArtifacts === 'function') {
      const built = plugin.localArtifacts(task) || [];
      if (built.length) {
        await store.insertArtifacts(DB, task, built.map((a, i) => ({ ...a, artifact_id: artifactIdFor(task.task_id, i) })), now);
        local = await store.listArtifacts(DB, task.task_id);
      }
    }
    if (local.length && !isTerminal(task.status)) {
      await store.claimSuccess(DB, task.task_id, { data: task.data || { local_echo: true }, now });
      return reload();
    }
    return task;
  }

  const channel = Number(task.channel_id) > 0 ? await db.getChannelById(DB, Number(task.channel_id)) : null;
  if (Number(task.channel_id) > 0 && !channel) return task; // provider job orphaned
  const base = upstreamBase(env, channel);
  if (!base) return task;
  const key = keyForTask(env, channel, task.key_index);
  const special = buildPollRequest({ wire: task.upstream_wire, upstreamTaskId: task.upstream_task_id });
  const path = special
    ? special.path
    : (typeof plugin.pollPath === 'function'
      ? plugin.pollPath({ wire: task.upstream_wire, upstreamTaskId: task.upstream_task_id })
      : '');
  const headers = { ...(special ? special.headers : {}) };
  Object.assign(headers, artifactAuthHeaders(task.upstream_wire, key));
  let payload;
  try {
    const r = await fetchOf(deps)(`${base}${path}`, { method: 'GET', headers, signal: timeoutSignal() });
    if (!r.ok) return task;
    payload = await r.json().catch(() => null);
  } catch {
    return task;
  }
  const parsed = (task.upstream_wire === WIRE_GEMINI_VEO ? parseVeoOperation(payload) : null) || parseUpstreamTask(payload);
  const current = await reload();
  if (isTerminal(current.status)) return current;
  if (parsed.status === TASK_STATUS.SUCCESS) {
    const built = artifactsForWire({
      wire: task.upstream_wire, parsed, base, upstreamTaskId: task.upstream_task_id, previousData: current.data,
    }) || plugin.artifactsFor({ wire: task.upstream_wire, parsed, base, upstreamTaskId: task.upstream_task_id });
    const rows = (built || []).map((a, i) => ({ ...a, artifact_id: artifactIdFor(task.task_id, i) }));
    await store.insertArtifacts(DB, current, rows, now);
    await store.claimSuccess(DB, task.task_id, { data: payload, now });
  } else if (parsed.status === TASK_STATUS.FAILURE) {
    await failTask(env, current, parsed.error || '上游任务失败', { now });
  } else if (parsed.id || parsed.status) {
    await store.recordPoll(DB, task.task_id, {
      status: parsed.status || '', progress: parsed.progress, data: payload, nextPollAt: now + 15, pollFailures: 0, now,
    });
  }
  return reload();
}

// Tasks stored terminal at submit (Images API) never need a poll.
// One pass over every due task using the wire-aware refresh. A wiring step
// can call this from the cron alongside service.pollDueTasks; the two never
// settle twice because every terminal claim is a conditional UPDATE.
export async function pollDueProtocolTasks(env, { deps = {}, limit = 20 } = {}) {
  await store.ensureTaskSchema(env.DB);
  const due = await store.listDueTasks(env.DB, { now: nowOf(deps), limit });
  let succeeded = 0; let failed = 0;
  for (const t of due) {
    // Only the Google Veo wire is owned here. Images settle synchronously and
    // every other platform stays with GAP-002's leased poller, so the two
    // cron polls can never fetch (or settle) the same task twice.
    if (t.platform !== VEO_PLUGIN_KEY) continue;
    const after = await refreshTaskProtocol(env, t, { deps });
    if (after?.status === TASK_STATUS.SUCCESS) succeeded += 1;
    else if (after?.status === TASK_STATUS.FAILURE) failed += 1;
  }
  return { scanned: due.length, succeeded, failed };
}


// Bytes of one artifact with the key of the channel that produced it. Google
// (Gemini) files take `x-goog-api-key`; every other provider gets Bearer,
// which is what service.openArtifactContent does itself. Returns
// {ok, bytes, contentType} or {error}.
export async function readArtifactBytes(env, task, artifact, { deps = {}, maxBytes = 8 * 1024 * 1024 } = {}) {
  if (!artifact) return { error: 'artifact not found' };
  const contentType = artifact.content_type || 'application/octet-stream';
  if (artifact.inline_data) {
    const bytes = base64ToBody(artifact.inline_data);
    return { ok: true, bytes, contentType };
  }
  const url = String(artifact.url || '');
  if (!/^https?:\/\//i.test(url)) return { error: 'artifact has no content' };
  const headers = {};
  if (Number(artifact.auth_required) === 1) {
    const channel = Number(task.channel_id) > 0 ? await db.getChannelById(env.DB, Number(task.channel_id)) : null;
    if (Number(task.channel_id) > 0 && !channel) return { error: 'artifact upstream is no longer available' };
    Object.assign(headers, artifactAuthHeaders(task.upstream_wire, keyForTask(env, channel, task.key_index)));
  }
  const fetchUrl = task.platform === 'openai_image' || task.upstream_wire === WIRE_GEMINI_VEO
    ? artifactFetchUrl(url) : url;
  let r;
  try {
    r = await fetchOf(deps)(fetchUrl, { method: 'GET', headers, signal: timeoutSignal(60000) });
  } catch (e) {
    return { error: `artifact fetch failed: ${String(e?.message || e)}` };
  }
  // A mock (or a gateway-level shim) may answer with the body itself rather
  // than a Response; treat it exactly like a successful fetch.
  if (!r || typeof r.ok !== 'boolean') {
    if (r instanceof ArrayBuffer) r = new Uint8Array(r);
    if (typeof r === 'string') r = new TextEncoder().encode(r);
    if (!(r instanceof Uint8Array) && r && typeof r.arrayBuffer === 'function') {
      r = new Uint8Array(await r.arrayBuffer());
    }
    if (!(r instanceof Uint8Array)) return { error: 'artifact upstream returned no content' };
    if (r.length > maxBytes) return { error: 'artifact too large to inline' };
    return { ok: true, bytes: r, contentType };
  }
  if (!r.ok && r.status !== 206) {
    await r.body?.cancel?.().catch?.(() => {});
    return { error: `artifact upstream HTTP ${r.status}` };
  }
  const bytes = new Uint8Array(await r.arrayBuffer());
  if (bytes.length > maxBytes) return { error: 'artifact too large to inline' };
  return { ok: true, bytes, contentType: r.headers?.get?.('content-type') || contentType };
}

function base64ToBody(text) {
  const bin = atob(String(text || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
