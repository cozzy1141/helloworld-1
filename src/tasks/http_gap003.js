// newapi · GAP-003: shared create / wait helpers for the task protocol routes
//
// src/tasks/http.js owns the ones the iteration-D routes use unchanged
// (runSubmit, readJsonBody, artifactResponse …). The GAP-003 routes also need:
//   * an `openai_video` task for a plugin whose own key differs (google_veo);
//   * a synchronous Images call: submit, then wait in-request until the task
//     is terminal (upstream controller/plugin_protocol_image.go), with the
//     rate-limit lease released first so the wait does not hold a slot;
//   * provider file download with the task's own key (upstream builds the
//     content request from the artifact the plugin listed).
//
// Every endpoint here returns null for paths it does not own, so wiring it in
// front of the existing relay cannot change any existing response.

import { json } from '../lib.js';
import * as store from './store.js';
import {
  submitTask, openArtifactContent,
} from './service.js';
import {
  relayHeaders, errorResponse, taskNotFound,
} from './http.js';
import { TASK_STATUS, isTerminal } from './protocol.js';
import { refreshTaskProtocol } from './protocol_engine.js';

// Submit through the engine for an explicit task platform (the stored
// `platform` column is the caller's, while `plugin.key` is the capability
// owner). Same translation as http.js::runSubmit.
export async function runSubmitAs(rc, { plugin, platform = plugin.key, action = 'generate', body, parent = null, pricingCfg }) {
  let result;
  try {
    result = await submitTask(rc.env, {
      plugin, action, body, parent,
      token: rc.token, user: rc.user, groupCtx: rc.groupCtx, pricingCfg: pricingCfg || rc.pricingCfg,
      requestId: rc.requestId, deps: rc.deps, platform,
    });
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
  return { result };
}

// Upstream errors are relayed verbatim (status + body) like the image relay.
export function passthroughOrError(rc, result) {
  if (result.passthrough) {
    const upHeaders = { ...rc.headers, 'content-type': result.passthrough.contentType || 'application/json' };
    if (result.passthrough.retryAfter) upHeaders['retry-after'] = result.passthrough.retryAfter;
    const payload = result.passthrough.text || JSON.stringify({
      error: { message: result.message, type: 'api_error' },
    });
    return new Response(payload, { status: result.status, headers: upHeaders });
  }
  return errorResponse(result.message, result.status, rc.headers, result.type, result.code);
}

export const IMAGE_WAIT_DEFAULT_MS = 28000;
export const IMAGE_POLL_INTERVAL_DEFAULT_MS = 1000;

export function imageWaitConfig(env = {}) {
  const int = (v, d, lo, hi) => {
    const n = Math.trunc(Number(v));
    return Number.isFinite(n) && n > 0 ? Math.min(hi, Math.max(lo, n)) : d;
  };
  return {
    waitMs: int(env.TASK_IMAGE_WAIT_MS, IMAGE_WAIT_DEFAULT_MS, 0, 120000),
    intervalMs: int(env.TASK_IMAGE_POLL_INTERVAL_MS, IMAGE_POLL_INTERVAL_DEFAULT_MS, 50, 10000),
  };
}

function realSleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

// Poll one task inside the request until it is terminal or the wait window
// closes (wire-aware refresh: Veo operations, OpenAI video snapshots). The
// cron poller is the backstop: whatever this returns, the task settles exactly
// once (store.js conditional UPDATEs). Returns {task, timedOut}.
export async function waitForTask(env, task, { deps = {}, waitMs, intervalMs = IMAGE_POLL_INTERVAL_DEFAULT_MS } = {}) {
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : realSleep;
  const mono = () => (typeof deps.monoMs === 'function' ? Number(deps.monoMs()) : Date.now());
  const started = mono();
  let current = task;
  if (!isTerminal(current.status) && waitMs > 0) await sleep(intervalMs); // let the provider advance
  for (;;) {
    if (isTerminal(current.status)) return { task: current, timedOut: false };
    if (mono() - started >= waitMs) return { task: current, timedOut: true };
    current = await refreshTaskProtocol(env, current, { deps });
    current = (await store.getTask(env.DB, current.task_id)) || current;
    if (isTerminal(current.status)) return { task: current, timedOut: false };
    await sleep(intervalMs);
  }
}

// Fetch an artifact's bytes with the task's channel key (provider URL) or
// from D1 (offline echo); the engine injects the key of the recorded channel
// and key index. Returns {ok, bytes, contentType} or {error}.
export async function fetchArtifactBytes(env, task, artifact, { deps = {}, maxBytes = 8 * 1024 * 1024 } = {}) {
  if (!artifact.inline_data && !/^https?:\/\//i.test(String(artifact.url || ''))) {
    return { error: 'artifact has no content' };
  }
  const res = await openArtifactContent(env, task, artifact, { deps });
  if (!res.ok) return { error: res.message || 'artifact fetch failed' };
  if (res.body instanceof Uint8Array) return { ok: true, bytes: res.body, contentType: res.headers['content-type'] };
  const buf = new Uint8Array(await new Response(res.body).arrayBuffer());
  if (buf.length > maxBytes) return { error: 'artifact too large to inline' };
  return { ok: true, bytes: buf, contentType: res.headers['content-type'] };
}

// Owner-scoped lookup used by every GAP-003 route (refresh included).
// Uses the wire-aware refresh (Gemini Veo operations, OpenAI video snapshot),
// which falls back to the generic rules for every other wire and keeps the
// same per-request throttle as the iteration-D engine.
export async function loadOwned(rc, taskId, { refresh = true } = {}) {
  await store.ensureTaskSchema(rc.env.DB);
  const task = await store.getTaskForUser(rc.env.DB, rc.user.id, taskId);
  if (!task) return null;
  if (!refresh || isTerminal(task.status)) return task;
  const refreshed = await refreshTaskProtocol(rc.env, task, { deps: rc.deps });
  return (await store.getTask(rc.env.DB, taskId)) || refreshed;
}

export function withArtifacts(db, task) {
  return store.listArtifacts(db, task.task_id).then((artifacts) => ({ ...task, artifacts }));
}

export { json, relayHeaders, errorResponse, taskNotFound, TASK_STATUS };
