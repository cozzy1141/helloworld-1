// newapi · iteration D: task engine (submit, poll, settle, refund)
//
// Mirrors upstream new-api:
//   relay/relay_task.go        RelayTaskSubmit  -> charge at submit, store task
//   service/task_polling.go    TaskPollingLoop  -> fetch provider state, sweep
//                                                  timeouts, refund failures
//   service/task_billing.go    RefundTaskQuota  -> wallet + token + refund log
//
// Billing follows the conventions of iteration 20/29 exactly:
//   1. `billing.reserveForRelay(quota: plan)`  atomic pre-consume (429 if short)
//   2. provider accepts  -> `billing.settleForRelay(actual = plan)` + consume log
//      provider rejects  -> `billing.releaseForRelay` (nothing charged, no log)
//   3. task later fails or times out -> full refund (wallet + token) + refund log
// Every money movement is tied to a conditional UPDATE on the task row, so a
// cron tick racing an on-demand refresh can never settle or refund twice.

import * as db from '../db.js';
import { logExtraFields } from '../log_fields.js';
import * as billing from '../billing.js';
import * as channelKeys from '../channel_keys.js';
import { nowSec } from '../lib.js';
import { tokenModelAllowsModel } from '../model_limit.js';
import { upstreamRequestIdFromHeaders } from '../request_id.js';
import * as store from './store.js';
import { getTaskPlugin } from './plugins.js';
import {
  TASK_STATUS, BILLING_STATE, WIRE_LOCAL, LOG_TYPE_CONSUME,
  isTerminal, taskConfig, nextPollDelay, newTaskId, artifactIdFor, parseUpstreamTask,
  cleanReason, base64ToBytes,
} from './protocol.js';
import { refreshMjTask } from '../relay/mjpoll.js';
import { MJ_PLATFORM } from '../relay/mjproxy.js';
import { artifactAuthHeaders, artifactFetchUrl, WIRE_GEMINI_VEO } from './wire.js';
import { VEO_PLUGIN_KEY } from './veo.js';
import {
  POLL_CLASS, POLL_FAIL_REASON, TIMEOUT_REASON, classifyPollHttp, classifyTransport,
  pollFailureOutcome, pollDecision, isTimedOut, pollingConfig, planLease, leaseValue,
  leaseAcquireSql, leaseRenewSql, leaseReleaseSql, LEASE_OPTION_KEY, shouldRunOnSchedule,
} from './poll_policy.js';
import * as hotpath from '../hotpath_cache.js';

const UPSTREAM_TIMEOUT_MS = 20000;
const STATUS_RANK = Object.freeze({
  [TASK_STATUS.NOT_START]: 0,
  [TASK_STATUS.SUBMITTED]: 1,
  [TASK_STATUS.QUEUED]: 2,
  [TASK_STATUS.IN_PROGRESS]: 3,
});

function nowOf(deps) {
  return typeof deps?.now === 'function' ? Math.trunc(Number(deps.now())) : nowSec();
}

function fetchOf(deps) {
  return typeof deps?.fetch === 'function' ? deps.fetch : (...args) => fetch(...args);
}

function timeoutSignal(ms = UPSTREAM_TIMEOUT_MS) {
  try {
    return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(ms) : undefined;
  } catch {
    return undefined;
  }
}

function authHeaders(key, extra = {}) {
  const headers = { ...extra };
  if (key) headers.authorization = `Bearer ${key}`;
  return headers;
}

// GAP-033: vendor plugins may describe their own provider envelope
// (`parseSubmit` / `parsePoll`) instead of the OpenAI `{id,status}` shape.
// Plugins without those hooks keep using parseUpstreamTask unchanged.
function parsePluginReply(plugin, hook, payload) {
  const fn = plugin && typeof plugin[hook] === 'function' ? plugin[hook] : null;
  if (typeof fn !== 'function') return parseUpstreamTask(payload);
  try {
    const out = fn(payload);
    return out && typeof out === 'object' ? out : {};
  } catch (e) {
    console.error(`task plugin ${plugin?.key || '?'} ${hook} failed`, e);
    return {};
  }
}

// `task.properties` is a JSON column; vendor poll hooks (Jimeng needs the
// req_key) read it as an object.
function readTaskProperties(task) {
  if (!task) return {};
  if (task.properties && typeof task.properties === 'object' && !Array.isArray(task.properties)) {
    return task.properties;
  }
  try {
    const parsed = JSON.parse(String(task.properties || '{}'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function upstreamBase(env, channel) {
  return String((channel && channel.base_url) || env?.UPSTREAM_BASE_URL || '').trim().replace(/\/+$/, '');
}

function reject(status, message, type = 'invalid_request_error', code = '') {
  return { ok: false, status, message, type, code };
}

function applyModelMapping(channel, model) {
  if (!channel?.model_mapping) return model;
  try {
    const mm = JSON.parse(channel.model_mapping);
    if (mm && typeof mm === 'object' && mm[model]) return String(mm[model]);
  } catch { /* malformed mapping: use the original model */ }
  return model;
}

// The key a task was created with must also be the key that polls it and
// downloads its output: a provider job belongs to one account. The stored
// index wins even if that key was disabled meanwhile (disabling a key for new
// traffic must not orphan a job the user already paid for).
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

async function resolveTaskUpstream(env, task) {
  let channel = null;
  if (Number(task.channel_id) > 0) {
    channel = await db.getChannelById(env.DB, Number(task.channel_id));
    // The channel was deleted: do not fall back to an unrelated upstream that
    // has never heard of this provider task id.
    if (!channel) return { base: '', key: '', channel: null };
  }
  return { base: upstreamBase(env, channel), key: keyForTask(env, channel, task.key_index), channel };
}

// ---------------------------------------------------------------- submit ----

// Create a task. Returns {ok:true, task, plan, channelLabel, upstreamModel} or
// {ok:false, status, message, type, code, passthrough?}. Never throws for an
// expected failure; the caller only renders the envelope and settles the
// rate-limit lease.
export async function submitTask(env, {
  plugin, action = 'generate', body, token, user, groupCtx, pricingCfg,
  requestId = '', parent = null, deps = {},
} = {}) {
  const DB = env.DB;
  const cfg = taskConfig(env);
  const now = nowOf(deps);
  const doFetch = fetchOf(deps);
  if (!plugin) return reject(404, 'task plugin not found', 'invalid_request_error', 'TASK_PLUGIN_NOT_FOUND');
  await store.ensureTaskSchema(DB);

  // Validate everything before touching the wallet or a provider.
  const norm = plugin.normalize(body, { action, parent });
  if (!norm.ok) return reject(400, norm.message);
  const model = norm.model;
  if (!tokenModelAllowsModel(token.model_limits, model)) {
    return reject(403, 'model not allowed for this token', 'permission_error');
  }
  const plan = plugin.plan({ norm, groupRatio: groupCtx.ratio, cfg: pricingCfg });
  if (!plan.ok) return reject(400, plan.message, 'invalid_request_error', plan.code || 'MODEL_PRICE_NOT_CONFIGURED');

  // Channel: a remix must run on the channel (and account) that owns the
  // source video; a fresh job uses the same weighted selection as every relay.
  const localParent = action === 'remix' && (!parent?.upstream_task_id || parent.upstream_wire === WIRE_LOCAL);
  let channel = null;
  if (action === 'remix') {
    if (!localParent && Number(parent.channel_id) > 0) {
      channel = await db.getChannelById(DB, Number(parent.channel_id));
      if (!channel || Number(channel.status) !== 1) {
        return reject(503, '源视频所在渠道不可用，无法 remix', 'service_unavailable');
      }
    }
  } else {
    channel = await db.selectChannel(DB, model, groupCtx.group, null, plugin.selectOptions());
  }
  if (channel?.pool_exhausted) {
    return reject(503, `渠道 ${channel.name}#${channel.id} 没有可用密钥`, 'service_unavailable');
  }
  let base = localParent ? '' : upstreamBase(env, channel);
  if (!base) channel = null;
  if (action === 'remix' && !localParent && !base) {
    return reject(503, '源视频的上游不可用，无法 remix', 'service_unavailable');
  }
  const upstreamModel = action === 'remix'
    ? String(parent.upstream_model || model)
    : applyModelMapping(channel, model);
  const wire = base
    ? (action === 'remix' ? String(parent.upstream_wire || '') : plugin.wireFor(channel, upstreamModel))
    : WIRE_LOCAL;
  const channelLabel = channel ? `${channel.name}#${channel.id}` : 'direct';

  // Multi-key pool (iteration 28). Remix pins the source task's key.
  let upstreamKey = String(env.UPSTREAM_API_KEY || '');
  let keyIndex = -1;
  let keyNote = '';
  if (channel) {
    if (action === 'remix' && Number(parent.key_index) >= 0) {
      keyIndex = Math.trunc(Number(parent.key_index));
      upstreamKey = keyForTask(env, channel, keyIndex);
    } else {
      const sel = channelKeys.selectChannelKey(channel);
      if (!sel.ok) return reject(503, `渠道 ${channelLabel} 没有可用密钥`, 'service_unavailable');
      if (sel.key) upstreamKey = sel.key;
      keyIndex = sel.empty ? -1 : sel.index;
      if (sel.isMulti) keyNote = ` | 密钥: #${sel.index + 1}/${sel.count}`;
      if (sel.nextPollingIndex !== null && sel.nextPollingIndex !== undefined) {
        await db.touchChannelPollingIndex(DB, channel.id, sel.nextPollingIndex).catch((e) => {
          console.error('task key polling cursor update failed', e);
        });
      }
    }
  }

  // 1) atomic pre-consume of the exact planned amount.
  const reservation = await billing.reserveForRelay(DB, {
    token, user, model, body, groupRatio: groupCtx.ratio, cfg: pricingCfg, quota: plan.quota,
  });
  if (!reservation.ok) {
    return reject(429,
      reservation.reason === 'user_quota' ? 'insufficient user quota' : 'insufficient quota',
      'insufficient_quota');
  }

  // 2) persist the row before calling the provider: if the isolate dies
  // mid-submit, the poller finds a NOT_START row and releases the hold.
  const taskId = newTaskId();
  let task;
  try {
    task = await store.insertTask(DB, {
      task_id: taskId, platform: plugin.key, action, user_id: user.id, token_id: token.id,
      token_name: token.name, group_name: groupCtx.group, group_ratio: groupCtx.ratio,
      channel_id: channel?.id || 0, key_index: keyIndex, model_name: model,
      upstream_model: upstreamModel, upstream_wire: wire, parent_task_id: parent?.task_id || '',
      quota: reservation.reserved, billing_state: BILLING_STATE.RESERVED, request_id: requestId,
      properties: plugin.properties(norm), next_poll_at: now + cfg.submitGraceSec,
      timeout_at: now + cfg.timeoutSec, now,
    });
  } catch (e) {
    await billing.releaseForRelay(DB, {
      tokenId: token.id, userId: user.id, reserved: reservation.reserved,
    }).catch((re) => console.error('task reservation release failed', re));
    throw e;
  }

  // Release path for anything that goes wrong before the provider accepted.
  // claimFailure is the gate: only the caller that flips the row releases.
  async function failSubmit(reason) {
    const result = await failTask(env, task, reason, { now }).catch((e) => {
      console.error('task submit rollback failed', e);
      return { changed: false };
    });
    return result;
  }

  // 3) provider submit (or the deterministic offline echo).
  let status = TASK_STATUS.SUBMITTED;
  let upstreamTaskId = '';
  let upstreamRequestId = '';
  let progress = 0;
  let payload = { local_echo: true };
  if (base) {
    const sub = await plugin.buildSubmit({
      wire, action, norm, body, upstreamModel, parentUpstreamId: parent?.upstream_task_id || '',
      base, authKey: upstreamKey,
    });
    const submitHeaders = authHeaders(upstreamKey, { 'content-type': 'application/json', ...(sub.headers || {}) });
    if (sub.auth) submitHeaders.authorization = sub.auth;
    let r;
    try {
      r = await doFetch(`${base}${sub.path}`, {
        method: sub.method || 'POST',
        headers: submitHeaders,
        body: sub.body === undefined ? undefined : JSON.stringify(sub.body),
        signal: timeoutSignal(),
      });
    } catch (e) {
      const msg = `upstream error: ${String(e?.message || e)}`;
      await failSubmit(msg);
      return reject(502, msg, 'api_error');
    }
    upstreamRequestId = upstreamRequestIdFromHeaders(r.headers);
    const text = await r.text().catch(() => '');
    if (!r.ok) {
      await failSubmit(`upstream HTTP ${r.status}`);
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
    const parsed = parsePluginReply(plugin, 'parseSubmit', payload);
    if (parsed.softError || !parsed.id) {
      // HTTP 200 + error envelope, or no task id: the provider did not take the
      // job, so the user must not be charged.
      const msg = parsed.softError || 'upstream returned no task id';
      await failSubmit(msg);
      return reject(502, `upstream error: ${msg}`, 'api_error');
    }
    if (parsed.status === TASK_STATUS.FAILURE) {
      const msg = parsed.error || 'upstream rejected the task';
      await failSubmit(msg);
      return reject(502, `upstream error: ${msg}`, 'api_error');
    }
    upstreamTaskId = parsed.id;
    // A provider that answers "completed" synchronously is finished by the
    // first poll, which also collects its artifacts.
    status = parsed.status && parsed.status !== TASK_STATUS.SUCCESS ? parsed.status : TASK_STATUS.SUBMITTED;
    progress = parsed.status === TASK_STATUS.SUCCESS ? 0 : (parsed.progress ?? 0);
  }

  const firstPollAt = base
    ? (payload && parsePluginReply(plugin, 'parseSubmit', payload).status === TASK_STATUS.SUCCESS ? now : now + cfg.pollIntervalSec)
    : now + cfg.localEchoDelaySec;
  let stored = false;
  try {
    stored = await store.markSubmitted(DB, taskId, {
      status, upstreamTaskId, progress, data: payload, billingState: BILLING_STATE.CHARGED,
      nextPollAt: firstPollAt, timeoutAt: now + cfg.timeoutSec, now,
    });
  } catch (e) {
    console.error('task submit state update failed', e);
  }
  if (!stored) {
    await failSubmit('task state update failed');
    return reject(500, 'failed to persist task', 'api_error');
  }

  // 4) settle the reservation as a real charge + consume log (upstream charges
  // at submit; a later failure refunds).
  let charged = reservation.reserved;
  try {
    await billing.settleForRelay(DB, {
      tokenId: token.id, userId: user.id, reserved: reservation.reserved, actual: plan.quota,
    });
    charged = plan.quota;
  } catch (e) {
    // settleForRelay already released the hold; make the row say so, otherwise
    // a later failure would refund money that was never taken.
    console.error('task quota settlement failed', e);
    charged = 0;
    await store.setBillingState(DB, taskId, BILLING_STATE.RELEASED, { quota: 0 }).catch((se) => {
      console.error('task billing state update failed', se);
    });
  }
  await db.addLog(DB, {
    user_id: user.id, token_id: token.id, token_name: token.name, model_name: model,
    type: LOG_TYPE_CONSUME,
    content: `模型: ${model} | 协议: tasks/${plugin.key} | 动作: ${action} | 渠道: ${channelLabel} | 分组: ${groupCtx.group}(x${groupCtx.ratio}) | ${plan.note || '任务'} | 任务: ${taskId}${keyNote}${base ? '' : ' | 离线回显'}`,
    quota: charged,
    prompt_tokens: Math.max(1, Math.ceil(String(norm.prompt || '').length / 4)),
    completion_tokens: 0,
    group_name: groupCtx.group,
    channel_id: channel?.id || 0,
    request_id: requestId,
    upstream_request_id: upstreamRequestId,
    ...logExtraFields({
      user, startedAt: now, isStream: false,
      other: { protocol: `tasks/${plugin.key}`, task_id: taskId },
    }),
  }).catch((e) => console.error('task consume log failed', e));

  task = (await store.getTask(DB, taskId)) || task;
  return { ok: true, task, plan, channelLabel, upstreamModel, charged };
}

// ------------------------------------------------------ terminal states ----

// Mark a task failed and give the money back exactly once.
//   billing_state charged  -> refunded (wallet + token + refund log)
//   billing_state reserved -> released (pre-consume hold returned, no log)
// Returns {changed, refunded, released}.
export async function failTask(env, task, reason, { now = nowSec() } = {}) {
  const DB = env.DB;
  let current = task;
  for (let attempt = 0; attempt < 2 && current; attempt += 1) {
    if (isTerminal(current.status)) return { changed: false, refunded: 0, released: 0 };
    const state = current.billing_state;
    const quota = Math.max(0, Math.trunc(Number(current.quota) || 0));
    const charged = state === BILLING_STATE.CHARGED;
    const reserved = state === BILLING_STATE.RESERVED;
    const claimed = await store.claimFailure(DB, current.task_id, {
      reason,
      expectBillingState: state,
      nextBillingState: charged ? BILLING_STATE.REFUNDED : (reserved ? BILLING_STATE.RELEASED : state),
      refundedQuota: charged ? quota : 0,
      now,
    });
    if (claimed) {
      try {
        if (charged) await store.refundTaskQuota(DB, current, { reason });
        else if (reserved) {
          await billing.releaseForRelay(DB, {
            tokenId: current.token_id, userId: current.user_id, reserved: quota,
          });
        }
      } catch (e) {
        console.error(`task ${current.task_id} refund failed`, e);
        await store.markRefundFailed(DB, current.task_id).catch(() => {});
        return { changed: true, refunded: 0, released: 0, error: String(e?.message || e) };
      }
      return { changed: true, refunded: charged ? quota : 0, released: reserved ? quota : 0 };
    }
    // Lost the race or the billing state moved (submit just settled): re-read.
    current = await store.getTask(DB, current.task_id);
  }
  return { changed: false, refunded: 0, released: 0 };
}

// Mark a task successful. Artifacts are written first (idempotent ids) so a
// reader can never observe SUCCESS without its outputs.
export async function completeTask(env, task, artifacts, { now = nowSec(), data } = {}) {
  const rows = (artifacts || []).map((a, i) => ({ ...a, artifact_id: artifactIdFor(task.task_id, i) }));
  await store.insertArtifacts(env.DB, task, rows, now);
  return store.claimSuccess(env.DB, task.task_id, { data, now });
}

// --------------------------------------------------------------- polling ----

// Bring one task up to date. `force` skips the on-demand throttle (the cron
// uses it; a client GET does not, so hammering the query endpoint cannot be
// turned into provider traffic). Always returns the freshest row.
export async function refreshTask(env, task, { deps = {}, force = false } = {}) {
  if (!task || isTerminal(task.status)) return task;
  const DB = env.DB;
  const cfg = taskConfig(env);
  const now = nowOf(deps);
  const doFetch = fetchOf(deps);
  const reload = async () => (await store.getTask(DB, task.task_id)) || task;

  try {
    if (task.status === TASK_STATUS.NOT_START) {
      // Submit never completed (isolate died between reserve and provider
      // answer). After the grace period the hold is released.
      if (now >= Number(task.next_poll_at)) {
        await failTask(env, task, '任务提交中断，已释放预扣额度', { now });
        return reload();
      }
      return task;
    }

    // Timeout sweep (upstream sweepTimedOutTasks): anchored on submit time, so
    // a task that keeps being refreshed still expires.
    const anchor = Number(task.submit_time) || Number(task.created_at);
    if (isTimedOut({ timeoutSec: cfg.timeoutSec, now, anchor })) {
      await failTask(env, task, `${TIMEOUT_REASON}（${cfg.timeoutSec} 秒），已退款`, { now });
      return reload();
    }

    // GAP-004 part 2: Midjourney rows are refreshed by this very scheduler
    // pass (upstream's midjourney_poll system task), not by a second cron/lease.
    // Only SUBMITTED/QUEUED rows are eligible, as the wire contract requires.
    if (task.platform === MJ_PLATFORM) {
      if (![TASK_STATUS.SUBMITTED, TASK_STATUS.QUEUED].includes(String(task.status))) return reload();
      return refreshMjTask(env, task, { deps, now, cfg, force, doFetch });
    }

    const plugin = getTaskPlugin(task.platform);

    if (task.upstream_wire === WIRE_LOCAL) {
      if (now - Number(task.submit_time) < cfg.localEchoDelaySec) return task;
      await completeTask(env, task, plugin ? plugin.localArtifacts() : [], { now, data: { local_echo: true } });
      return reload();
    }

    if (!force && now - Number(task.updated_at) < cfg.queryRefreshSec) return task;

    const nextPollAt = now + nextPollDelay(task.poll_count, cfg);
    const up = (plugin && task.upstream_task_id) ? await resolveTaskUpstream(env, task) : { base: '', key: '' };
    if (!up.base) {
      // Unknown plugin, missing provider id or deleted channel: nothing to ask.
      // Keep the row alive; the timeout sweep refunds it.
      await store.recordPoll(DB, task.task_id, { nextPollAt, now });
      return reload();
    }

    const policy = pollingConfig(env);
    let status = 0;
    let transportError = '';
    let payload;
    try {
      const poll = typeof plugin.pollRequest === 'function'
        ? await plugin.pollRequest({
            wire: task.upstream_wire, upstreamTaskId: task.upstream_task_id, task, base: up.base,
            authKey: up.key, action: task.action, properties: readTaskProperties(task),
          })
        : {
            path: plugin.pollPath({
              wire: task.upstream_wire, upstreamTaskId: task.upstream_task_id, task,
              action: task.action, properties: readTaskProperties(task),
            }),
          };
      const pollHeaders = authHeaders(up.key, { ...(poll.headers || {}) });
      if (poll.auth) pollHeaders.authorization = poll.auth;
      if (poll.body !== undefined) pollHeaders['content-type'] = pollHeaders['content-type'] || 'application/json';
      const r = await doFetch(
        `${up.base}${poll.path}`,
        {
          method: poll.method || 'GET',
          headers: pollHeaders,
          body: poll.body === undefined ? undefined
            : (typeof poll.body === 'string' ? poll.body : JSON.stringify(poll.body)),
          signal: timeoutSignal(),
        }
      );
      status = Number(r.status) || 0;
      if (r.ok) payload = await r.json().catch(() => undefined);
      else await r.body?.cancel?.().catch?.(() => {});
    } catch (e) {
      transportError = String(e?.message || e);
      console.error(`task ${task.task_id} poll failed`, transportError);
    }

    // Failure classification (upstream classifyPollHTTP / recordPollFailure).
    const cls = transportError ? classifyTransport() : classifyPollHttp(status);
    if (cls !== POLL_CLASS.OK) {
      const decision = pollDecision({ class: cls, httpStatus: status });
      if (decision.kind === 'fail') {
        await failTask(env, task, decision.reason, { now });
        return reload();
      }
      const outcome = pollFailureOutcome(task.poll_failures, policy.maxFailures);
      if (outcome.giveUp) {
        console.warn(`task ${task.task_id} poll ${cls} http=${status} failures=${outcome.count}: giving up`);
        await failTask(env, task, outcome.reason, { now });
        return reload();
      }
      await store.recordPoll(DB, task.task_id, { nextPollAt, pollFailures: outcome.count, now });
      return reload();
    }

    // Upstream answered 2xx but the body has neither a task id nor a status
    // (gateway HTML, schema drift). Classified as `unrecognized`; the failure
    // counter decides between "kept giving unreadable answers" and a short
    // glitch, instead of failing on the first odd body.
    const parsed = parsePluginReply(plugin, 'parsePoll', payload);
    if (!parsed.id && !parsed.status) {
      const decision = pollDecision({ class: POLL_CLASS.UNRECOGNIZED, httpStatus: status });
      const outcome = pollFailureOutcome(task.poll_failures, policy.maxFailures);
      if (outcome.giveUp) {
        console.warn(`task ${task.task_id} poll ${decision.class} failures=${outcome.count}: giving up`);
        await failTask(env, task, POLL_FAIL_REASON, { now });
        return reload();
      }
      await store.recordPoll(DB, task.task_id, { nextPollAt, pollFailures: outcome.count, now });
      return reload();
    }

    if (parsed.status === TASK_STATUS.SUCCESS) {
      const artifacts = await plugin.artifactsFor({
        wire: task.upstream_wire, parsed, base: up.base, upstreamTaskId: task.upstream_task_id,
        payload, authKey: up.key, fetch: doFetch, task, properties: readTaskProperties(task),
      });
      await completeTask(env, task, artifacts, { now, data: payload });
    } else if (parsed.status === TASK_STATUS.FAILURE) {
      await failTask(env, task, parsed.error || '上游任务失败', { now });
    } else {
      // Status only moves forward (a provider retry may briefly report queued).
      const forward = parsed.status
        && (STATUS_RANK[parsed.status] ?? 0) > (STATUS_RANK[task.status] ?? 0);
      await store.recordPoll(DB, task.task_id, {
        status: forward ? parsed.status : '',
        progress: parsed.progress,
        data: payload,
        nextPollAt,
        pollFailures: 0,
        now,
      });
    }
  } catch (e) {
    console.error(`task ${task.task_id} refresh failed`, e);
  }
  return reload();
}

// One polling pass: every due task, bounded by TASK_POLL_BATCH per round
// (the cron may loop several rounds inside the lease budget). Rounds are also
// time-bounded: a pass never runs into the next tick's lease. Sequential on
// purpose: D1 writes are serialised anyway and it keeps provider load
// predictable. `predicate(task, now)` lets the caller stop early (lease).
export async function pollDueTasks(env, {
  deps = {}, limit, rounds = 1, maxDurationMs = 0, predicate,
} = {}) {
  const DB = env.DB;
  const cfg = taskConfig(env);
  const started = Date.now();
  await store.ensureTaskSchema(DB);
  const summary = {
    scanned: 0, succeeded: 0, failed: 0, pending: 0, refunded_quota: 0, rounds: 0, stopped: '',
  };
  for (let round = 0; round < Math.max(1, Math.trunc(Number(rounds) || 1)); round += 1) {
    if (typeof predicate === 'function' && !(await predicate())) {
      summary.stopped = 'predicate';
      break;
    }
    const now = nowOf(deps);
    const due = await store.listDueTasks(DB, { now, limit: limit || cfg.pollBatch });
    if (!due.length) break;
    summary.rounds += 1;
    summary.scanned += due.length;
    for (const task of due) {
      // GAP-003's protocol poller owns Veo: its wire needs x-goog-api-key and
      // the operation-name rewrite, which this generic poller cannot do.
      if (task.platform === VEO_PLUGIN_KEY) continue;
      if (maxDurationMs > 0 && Date.now() - started >= maxDurationMs) {
        summary.stopped = 'time';
        break;
      }
      const after = await refreshTask(env, task, { deps, force: true });
      if (after?.status === TASK_STATUS.SUCCESS) summary.succeeded += 1;
      else if (after?.status === TASK_STATUS.FAILURE) {
        summary.failed += 1;
        summary.refunded_quota += Number(after.refunded_quota) || 0;
      } else summary.pending += 1;
    }
    if (summary.stopped) break;
  }
  return summary;
}

// --------------------------------------------------------------- the lease ----

// Upstream runs polling from a system-task runner; several new-api instances
// coordinate through Redis/KV locks (model/system_task.go). A Worker has no
// such lock and Cloudflare may invoke several scheduled runs at once, so the
// D1 `options` table holds one lease row, claimed with a conditional UPSERT.
// Returns {acquired, token, until, budgetSec, release}.
export async function acquirePollLease(DB, { now = nowSec(), ttlSec, env = {}, deps = {} } = {}) {
  const policy = pollingConfig(env);
  const randomToken = (deps.token !== undefined && deps.token !== null)
    ? String(deps.token)
    : `poll_${crypto.getRandomValues(new Uint32Array(3)).reduce((s, b) => s + b.toString(16).padStart(8, '0'), '')}`;
  const existing = await DB.prepare('SELECT value FROM options WHERE key = ?')
    .bind(LEASE_OPTION_KEY).first().catch(() => null);
  const plan = planLease(existing?.value ?? null, {
    now, ttlSec: ttlSec || policy.leaseSec, token: randomToken,
  });
  if (!plan.acquired) return { acquired: false, holder: plan.holder, until: plan.until };
  const value = leaseValue(plan);
  const res = await DB.prepare(leaseAcquireSql())
    .bind(LEASE_OPTION_KEY, value, Math.trunc(Number(now))).run();
  // Another tick won the race between our read and this write.
  if ((res?.meta?.changes ?? 0) < 1) return { acquired: false, holder: '', until: 0 };
  await hotpath.invalidateOptionForDB(DB, LEASE_OPTION_KEY);
  return {
    acquired: true,
    token: plan.token,
    until: plan.until,
    budgetSec: plan.budgetSec,
    // Renewal: only valid while this run still owns the row.
    // The lease arithmetic is done directly instead of via planLease(): that
    // helper answers "may I take this lease over?", which says nothing about
    // the renewal. The WHERE on the old value keeps a lease taken over by a
    // later tick from being extended by a stale holder.
    async renew(at = nowSec(), ttl = plan.ttl) {
      const t = Math.min(600, Math.max(10, Math.trunc(Number(ttl)) || plan.ttl));
      const until = Math.trunc(Number(at)) + t;
      const r = await DB.prepare(leaseRenewSql())
        .bind(leaseValue({ token: plan.token, until }), LEASE_OPTION_KEY, value).run();
      if ((r?.meta?.changes ?? 0) > 0) await hotpath.invalidateOptionForDB(DB, LEASE_OPTION_KEY);
      return { renewed: (r?.meta?.changes ?? 0) >= 1, until };
    },
    async release() {
      await DB.prepare(leaseReleaseSql()).bind(LEASE_OPTION_KEY, value).run().catch((e) => {
        console.error('task polling lease release failed', e);
      });
      await hotpath.invalidateOptionForDB(DB, LEASE_OPTION_KEY);
    },
  };
}

// Entry point for the Worker `scheduled` handler (GAP-002). Wiring — src/
// index.js belongs to other sessions, see reports/iteration-d-tasks-polling.md:
//
//   import { scheduledTaskPoll } from './tasks/service.js';
//   async scheduled(event, env, ctx) {
//     ...existing daily cleanup...
//     scheduledTaskPoll(event, env, ctx);      // no-op for the daily cron
//   }
//   # wrangler.toml
//   crons = ["17 3 * * *", "* * * * *"]
//
// Returns a promise that resolves to the summary (and is registered with
// ctx.waitUntil when available). Never throws: a failed tick must not fail
// the scheduled event.
export function scheduledTaskPoll(event, env, ctx, { deps = {} } = {}) {
  const run = runScheduledPoll(event, env, { deps }).catch((e) => {
    console.error('task polling failed', e);
    return { scanned: 0, succeeded: 0, failed: 0, pending: 0, refunded_quota: 0, error: String(e?.message || e) };
  });
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(run);
  return run;
}

// The body of one scheduled invocation, before the waitUntil/catch wrapper:
//   - skip when this fire belongs to another schedule (daily maintenance);
//   - skip when another run holds the lease;
//   - otherwise poll until the batch is drained (up to 3 rounds), never past
//     the lease budget minus a safety margin, and always release the lease.
export async function runScheduledPoll(event, env, { deps = {} } = {}) {
  const policy = pollingConfig(env);
  if (!shouldRunOnSchedule(event?.cron, policy)) return { skipped: 'schedule', cron: event?.cron || '' };
  return runPollTick(env, { deps, rounds: 3 });
}

// One leased polling pass. Split out so tests (and an admin "poll now" action
// later) can drive it with explicit deps.
export async function runPollTick(env, { deps = {}, rounds = 3, limit } = {}) {
  const DB = env.DB;
  const now = nowOf(deps);
  await store.ensureTaskSchema(DB);
  const lease = await acquirePollLease(DB, { now, env, deps });
  if (!lease.acquired) {
    return { skipped: 'lease', holder: lease.holder, until: lease.until };
  }
  const startedAt = Date.now();
  const budgetMs = Math.max(1000, lease.budgetSec * 1000);
  try {
    const summary = await pollDueTasks(env, {
      deps,
      rounds,
      limit,
      maxDurationMs: budgetMs,
      predicate: async () => Date.now() - startedAt < budgetMs,
    });
    return { ...summary, lease_until: lease.until };
  } finally {
    await lease.release();
  }
}

// ------------------------------------------------------------- artifacts ----

// Open the bytes of one artifact. Inline (offline echo) payloads are served
// from D1; provider outputs are streamed through the gateway with the task's
// own channel key, so the client never sees the provider URL or credentials.
// Returns {ok:true, status, headers, body} or {ok:false, status, message}.
export async function openArtifactContent(env, task, artifact, { range = '', deps = {} } = {}) {
  const contentType = artifact.content_type || 'application/octet-stream';
  if (artifact.inline_data) {
    const bytes = base64ToBytes(artifact.inline_data);
    return {
      ok: true, status: 200, body: bytes,
      headers: { 'content-type': contentType, 'content-length': String(bytes.length) },
    };
  }
  const url = String(artifact.url || '');
  if (!/^https?:\/\//i.test(url)) return { ok: false, status: 404, message: 'artifact has no content' };

  const headers = {};
  if (Number(artifact.auth_required) === 1) {
    const up = await resolveTaskUpstream(env, task);
    if (!up.base) return { ok: false, status: 502, message: 'artifact upstream is no longer available' };
    // Google files need x-goog-api-key, not a Bearer token (upstream google
    // task plugin buildContentRequest); every other wire keeps Bearer.
    Object.assign(headers, task.upstream_wire === WIRE_GEMINI_VEO
      ? artifactAuthHeaders(WIRE_GEMINI_VEO, up.key) : authHeaders(up.key));
  }
  if (range && /^bytes=[\d,\s-]+$/.test(range)) headers.range = range;

  // Gemini task files use the gateway's host-prefixed content proxy path.
  const fetchUrl = task.upstream_wire === WIRE_GEMINI_VEO ? artifactFetchUrl(url) : url;
  let r;
  try {
    r = await fetchOf(deps)(fetchUrl, { method: 'GET', headers, signal: timeoutSignal(60000) });
  } catch (e) {
    return { ok: false, status: 502, message: cleanReason(`artifact fetch failed: ${String(e?.message || e)}`) };
  }
  if (!r.ok && r.status !== 206) {
    await r.body?.cancel?.().catch?.(() => {});
    return { ok: false, status: 502, message: `artifact upstream HTTP ${r.status}` };
  }
  const out = { 'content-type': r.headers?.get?.('content-type') || contentType };
  for (const name of ['content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const v = r.headers?.get?.(name);
    if (v) out[name] = v;
  }
  return { ok: true, status: r.status === 206 ? 206 : 200, headers: out, body: r.body };
}
