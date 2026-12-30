// GAP-004 part 2 · Midjourney task polling and terminal settlement.
//
// Upstream reference: QuantumNous/new-api @185e1e5
//   controller/midjourney.go::runMidjourneyTaskUpdateOnce  (one polling pass)
//   controller/system_task_handlers.go::midjourneyPollHandler (15s scheduler)
//   service/midjourney.go::RefundMidjourneyQuota            (failure refund)
//   model/midjourney.go::UpdateWithStatus                   (conditional claim)
//
// There is deliberately NO new cron and NO new D1 lease here. Upstream drives
// MJ polling from its system-task scheduler; this worker already has the same
// mechanism (scheduledTaskPoll -> pollDueTasks, leased on `options`), so
// src/tasks/service.js dispatches Midjourney rows to refreshMjTask() from that
// existing pass. The GET /mj/task/:id/fetch client route stays a pure local
// read, exactly like upstream's RelayMidjourneyTask.

import * as db from '../db.js';
import * as billing from '../billing.js';
import * as channelKeys from '../channel_keys.js';
import { nowSec } from '../lib.js';
import { validateUrl, loadSsrfConfig } from '../security/ssrf.js';
import { relayFetch } from './http.js';
import * as store from '../tasks/store.js';
import { writeMjConsumeLog } from './mj_billing.js';
import {
  TASK_STATUS, BILLING_STATE, isTerminal, mapUpstreamStatus, parseProgress,
  cleanReason, nextPollDelay, isPlainObject, safeJsonParse, taskConfig,
} from '../tasks/protocol.js';
import {
  POLL_CLASS, classifyPollHttp, classifyTransport, pollDecision,
  pollFailureOutcome, pollingConfig,
} from '../tasks/poll_policy.js';

const UPSTREAM_TIMEOUT_MS = 20_000;
const POLLABLE = new Set([TASK_STATUS.SUBMITTED, TASK_STATUS.QUEUED]);

function nowOf(deps) {
  return typeof deps?.now === 'function' ? Math.trunc(Number(deps.now())) : nowSec();
}

function fetchOf(deps) {
  return typeof deps?.fetch === 'function' ? deps.fetch : (...args) => fetch(...args);
}

function signal() {
  try {
    return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) : undefined;
  } catch { return undefined; }
}

// The key stored at submit time owns the provider job. A disabled key is kept
// for polling: disabling new traffic must not orphan a job the user reserved.
function keyForTask(channel, keyIndex) {
  const pool = channelKeys.channelKeyPool(channel);
  const i = Math.trunc(Number(keyIndex));
  if (Number.isInteger(i) && i >= 0 && i < pool.count) {
    return String(pool.keys[i] || '').replace(/^Bearer\s+/i, '');
  }
  const selected = channelKeys.selectChannelKey(channel);
  return String(selected.ok ? selected.key || '' : '').replace(/^Bearer\s+/i, '');
}

async function resolveUpstream(env, task) {
  if (!(Number(task.channel_id) > 0)) return null;
  const channel = await db.getChannelById(env.DB, Number(task.channel_id));
  if (!channel) return null;
  const base = String(channel.base_url || '').trim().replace(/\/+$/, '');
  if (!base) return null;
  const checked = validateUrl(base, loadSsrfConfig(env));
  if (!checked.ok) return null;
  return { channel, base, key: keyForTask(channel, task.key_index) };
}

// A fetch response can be a bare MidjourneyDto (midjourney-proxy /fetch), the
// new-api envelope {code, result, description}, or {code, data: dto}. Never
// treat an unrelated JSON body as a terminal state.
function unwrapDto(payload) {
  if (!isPlainObject(payload)) return {};
  const looksLikeDto = (v) => isPlainObject(v) && (
    v.status !== undefined || v.progress !== undefined || v.failReason !== undefined
    || v.imageUrl !== undefined || v.videoUrl !== undefined || v.mjId !== undefined
  );
  if (looksLikeDto(payload)) return payload;
  for (const key of ['data', 'result']) {
    if (looksLikeDto(payload[key])) return payload[key];
  }
  const code = Number(payload.code);
  if (Number.isFinite(code) && code !== 0 && code !== 1 && code !== 21 && code !== 22) {
    return { failReason: String(payload.description || payload.message || '') };
  }
  return {};
}

function firstString(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return '';
}

function normalizeSnapshot(payload) {
  const dto = unwrapDto(payload);
  const status = mapUpstreamStatus(firstString(dto.status, dto.state));
  const progress = parseProgress(dto.progress ?? dto.percent);
  const rawReason = firstString(
    dto.failReason, dto.fail_reason, dto.error?.message, dto.error?.msg,
    isPlainObject(payload) ? payload.description : '',
  );
  const failReason = rawReason ? cleanReason(rawReason) : '';
  const urls = Array.isArray(dto.videoUrls) ? dto.videoUrls.map(String) : [];
  return {
    dto,
    status,
    progress,
    failReason,
    imageUrl: firstString(dto.imageUrl, dto.image_url),
    videoUrl: firstString(dto.videoUrl, dto.video_url, urls[0]),
    videoUrls: urls,
    promptEn: firstString(dto.promptEn, dto.prompt_en),
    state: firstString(dto.state),
    buttons: dto.buttons ?? null,
    recognized: !!status || progress !== null || !!failReason || !!dto.imageUrl || !!dto.videoUrl,
  };
}

// Merge the upstream snapshot onto the earlier submit snapshot. "upstream" is
// always the raw body, so a later fetch can never lose what the submit saw.
function mergedData(task, payload, snap, force = {}) {
  const previous = safeJsonParse(task.data, {});
  const prev = isPlainObject(previous) ? previous : {};
  const out = { ...prev, upstream: payload };
  const set = (key, value, fallback = '') => {
    if (value !== undefined && value !== null && value !== '') out[key] = value;
    else if (!(key in out)) out[key] = fallback;
  };
  set('status', snap.status || prev.status || '');
  set('progress', snap.progress !== null ? String(snap.progress) + '%' : (prev.progress || '0%'));
  set('imageUrl', snap.imageUrl || prev.imageUrl || '');
  set('videoUrl', snap.videoUrl || prev.videoUrl || '');
  set('videoUrls', snap.videoUrls.length ? snap.videoUrls : (prev.videoUrls || []));
  set('promptEn', snap.promptEn || prev.promptEn || '');
  set('state', snap.state || prev.state || '');
  set('buttons', snap.buttons ?? prev.buttons ?? null, null);
  if (snap.failReason) out.failReason = snap.failReason;
  return { ...out, ...force };
}

// Charge the reserved quota exactly once. The claim is conditional on the row
// still being active and still RESERVED, so racing pollers/refreshers cannot
// double-charge or double-log. Settlement failures release the hold and mark
// the row RELEASED rather than leaving money stranded.
export async function chargeMjTask(env, task, { now = nowSec() } = {}) {
  const quota = Math.max(0, Math.trunc(Number(task.quota) || 0));
  if (String(task.billing_state || '') !== BILLING_STATE.RESERVED || !(quota > 0)) {
    return { charged: 0 };
  }
  const claimed = await store.claimCharge(env.DB, task.task_id, { now });
  if (!claimed) return { charged: 0, raced: true };
  try {
    await billing.settleForRelay(env.DB, {
      tokenId: Number(task.token_id) || 0,
      userId: Number(task.user_id) || 0,
      reserved: quota,
      actual: quota,
    });
  } catch (e) {
    console.error(`MJ task ${task.task_id} charge failed`, e);
    await store.setBillingState(env.DB, task.task_id, BILLING_STATE.RELEASED, { quota: 0 }).catch((se) => {
      console.error(`MJ task ${task.task_id} billing state update failed`, se);
    });
    return { charged: 0, error: String(e?.message || e) };
  }
  await writeMjConsumeLog(env.DB, task, { now }).catch((e) => {
    console.error(`MJ task ${task.task_id} consume log failed`, e);
  });
  return { charged: quota };
}

// Fail a task and give its money back exactly once. This deliberately calls
// the same store/billing primitives as tasks/service.js::failTask instead of
// adding a second accounting implementation. claimFailure() is the gate:
// whoever flips status + billing_state owns the release/refund.
export async function failMjTask(env, task, reason, { now = nowSec() } = {}) {
  const DB = env.DB;
  let current = task;
  for (let attempt = 0; attempt < 3 && current; attempt += 1) {
    if (isTerminal(current.status)) return { changed: false, refunded: 0, released: 0 };
    const state = String(current.billing_state || BILLING_STATE.NONE);
    const quota = Math.max(0, Math.trunc(Number(current.quota) || 0));
    const charged = state === BILLING_STATE.CHARGED;
    const reserved = state === BILLING_STATE.RESERVED;
    const next = charged ? BILLING_STATE.REFUNDED
      : (reserved ? BILLING_STATE.RELEASED : state);
    const claimed = await store.claimFailure(DB, current.task_id, {
      reason, expectBillingState: state, nextBillingState: next,
      refundedQuota: charged ? quota : 0, now,
    });
    if (!claimed) {
      current = await store.getTask(DB, current.task_id);
      continue;
    }
    if (charged) {
      try {
        await store.refundTaskQuota(DB, current, { reason });
      } catch (e) {
        console.error(`MJ task ${current.task_id} refund failed`, e);
        await store.markRefundFailed(DB, current.task_id).catch(() => {});
        return { changed: true, refunded: 0, released: 0, error: String(e?.message || e) };
      }
      return { changed: true, refunded: quota, released: 0 };
    }
    if (reserved) {
      await billing.releaseForRelay(DB, {
        tokenId: Number(current.token_id) || 0,
        userId: Number(current.user_id) || 0,
        reserved: quota,
      });
      return { changed: true, refunded: 0, released: quota };
    }
    return { changed: true, refunded: 0, released: 0 };
  }
  return { changed: false, refunded: 0, released: 0 };
}

async function countFailure(env, task, { cls, httpStatus, payload, policy, cfg, now, deps }) {
  const decision = pollDecision({ class: cls, httpStatus });
  const outcome = pollFailureOutcome(task.poll_failures, policy.maxFailures);
  if (decision.kind === 'fail' || outcome.giveUp) {
    const reason = decision.kind === 'fail' ? decision.reason : outcome.reason;
    await failMjTask(env, task, reason, { now });
    return (await store.getTask(env.DB, task.task_id)) || task;
  }
  await store.recordPoll(env.DB, task.task_id, {
    data: mergedData(task, payload, normalizeSnapshot(payload)),
    nextPollAt: now + nextPollDelay(task.poll_count, cfg),
    pollFailures: outcome.count,
    now,
  });
  return (await store.getTask(env.DB, task.task_id)) || task;
}

/**
 * One Midjourney refresh. Called only by the existing leased task poller.
 * The upstream fetch is always `GET /mj/task/:id/fetch` on the channel that
 * submitted the job, with the mj-api-secret header (midjourney-proxy wire).
 */
export async function refreshMjTask(env, task, { deps = {}, now = nowSec(), cfg } = {}) {
  if (!task || isTerminal(task.status) || !POLLABLE.has(String(task.status))) return task;
  const DB = env.DB;
  const reload = async () => (await store.getTask(DB, task.task_id)) || task;
  const config = cfg || taskConfig(env);
  const policy = pollingConfig(env);
  const at = now || nowSec();
  await store.ensureTaskSchema(DB);

  // Upstream's sweepTimedOutTasks: part 1 stores a per-task deadline, so use
  // it before the global task timeout and never call a dead provider.
  if (Number(task.timeout_at) > 0 && at >= Number(task.timeout_at)) {
    await failMjTask(env, task, `${cleanReason('Upstream task timed out')}，已退款`, { now: at });
    return reload();
  }

  const up = await resolveUpstream(env, task);
  if (!up) {
    // Missing channel / bad base URL: keep the row alive until its deadline,
    // then the timeout sweep refunds it (upstream fails the whole channel).
    await store.recordPoll(DB, task.task_id, {
      nextPollAt: at + nextPollDelay(task.poll_count, config),
      pollFailures: Math.max(0, Math.trunc(Number(task.poll_failures) || 0) + 1),
      now: at,
    });
    return reload();
  }

  const id = String(task.upstream_task_id || task.task_id || '');
  const url = `${up.base}/mj/task/${encodeURIComponent(id)}/fetch`;
  let status = 0;
  let payload = null;
  let transportError = '';
  try {
    const r = await relayFetch(url, {
      method: 'GET',
      headers: { accept: 'application/json', 'mj-api-secret': up.key },
      signal: signal(),
    }, { env, fetchImpl: fetchOf(deps) });
    status = Number(r.status) || 0;
    if (r.ok) {
      const text = await r.text();
      try { payload = JSON.parse(text); } catch { payload = null; }
    } else {
      await r.body?.cancel?.().catch?.(() => {});
    }
  } catch (e) {
    transportError = String(e?.message || e);
  }

  if (transportError || !status) {
    return countFailure(env, task, {
      cls: classifyTransport(), httpStatus: status, payload, policy, cfg: config, now: at, deps,
    });
  }
  const cls = classifyPollHttp(status);
  if (cls !== POLL_CLASS.OK) {
    return countFailure(env, task, {
      cls, httpStatus: status, payload, policy, cfg: config, now: at, deps,
    });
  }

  const snap = normalizeSnapshot(payload);
  if (!snap.recognized) {
    return countFailure(env, task, {
      cls: POLL_CLASS.UNRECOGNIZED, httpStatus: status, payload, policy, cfg: config, now: at, deps,
    });
  }

  // Re-read: another poller may have settled this row while the fetch was in
  // flight. Every terminal/write below is conditional as well, so this is a
  // safety net, not the only guard.
  const current = await reload();
  if (isTerminal(current.status)) return current;

  const failed = snap.status === TASK_STATUS.FAILURE
    || (!!snap.failReason && snap.progress !== 100)
    || (snap.progress === 100 && snap.status === TASK_STATUS.FAILURE);
  const succeeded = !failed && (snap.status === TASK_STATUS.SUCCESS || snap.progress === 100);
  const data = mergedData(current, payload, snap, succeeded
    ? { status: 'SUCCESS', progress: '100%' }
    : failed ? { status: 'FAILURE', failReason: snap.failReason } : {});

  if (failed) {
    await store.recordPoll(DB, current.task_id, {
      data, progress: 100, nextPollAt: at + nextPollDelay(current.poll_count, config),
      pollFailures: 0, now: at,
    });
    await failMjTask(env, await reload(), snap.failReason || '上游任务失败', { now: at });
    return reload();
  }

  if (succeeded) {
    await store.recordPoll(DB, current.task_id, {
      data, progress: 100, nextPollAt: at, pollFailures: 0, now: at,
    });
    await chargeMjTask(env, await reload(), { now: at });
    await store.claimSuccess(DB, current.task_id, { data, now: at });
    return reload();
  }

  await store.recordPoll(DB, current.task_id, {
    status: snap.status || '',
    progress: snap.progress === null ? -1 : snap.progress,
    data,
    nextPollAt: at + nextPollDelay(current.poll_count, config),
    pollFailures: 0,
    now: at,
  });
  return reload();
}
