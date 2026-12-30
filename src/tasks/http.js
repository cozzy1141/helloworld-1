// newapi · iteration D: HTTP plumbing shared by the task and video routes
//
// src/index.js cannot be edited from this iteration, so this module carries
// its own copy of the /v1 admission pipeline (handleV1 in index.js): API key
// -> token -> expiry -> user -> IP allowlist -> pricing -> group -> rate limit.
// Keep it in lockstep with handleV1; when the router is wired in, index.js can
// instead pass its already-resolved context through `opts.auth` (see
// routeTaskRequest in routes.js) and this copy is skipped.

import { json, corsHeaders, nowSec } from '../lib.js';
import * as db from '../db.js';
import * as pricing from '../model_pricing.js';
import * as groups from '../groups.js';
import * as modelRateLimit from '../model_rate_limit.js';
import { checkIpAllowlist, clientIpFromRequest } from '../ip_acl.js';
import { REQUEST_ID_HEADER, messageWithRequestId, relayRequestId } from '../request_id.js';
import * as store from './store.js';
import { submitTask, refreshTask, openArtifactContent } from './service.js';
import { TASK_STATUS } from './protocol.js';

export const TASK_EXPOSE_HEADERS = Object.freeze([
  'x-newapi-task-id', 'x-newapi-task-quota', 'x-newapi-task-status',
]);

// CORS + correlation id header bag, same shape handleV1 hands to its handlers.
export function relayHeaders(request, requestId = '') {
  const headers = corsHeaders(request);
  if (requestId) headers[REQUEST_ID_HEADER] = requestId;
  headers['access-control-allow-headers'] =
    'content-type, authorization, x-api-key, anthropic-version, new-api-user, '
    + 'x-goog-api-key, x-goog-api-client, x-requested-with, range';
  const exposed = String(headers['access-control-expose-headers'] || '');
  headers['access-control-expose-headers'] = [exposed, ...TASK_EXPOSE_HEADERS,
    'content-range', 'accept-ranges', 'content-length'].filter(Boolean).join(', ');
  return headers;
}

// OpenAI error envelope; the correlation id is appended to the message like
// upstream common.MessageWithRequestId so a pasted error is traceable.
export function errorResponse(message, status, headers = {}, type = 'invalid_request_error', code = '') {
  const error = { message: messageWithRequestId(message, relayRequestId(headers)), type: type || 'invalid_request_error' };
  if (code) error.code = code;
  return json({ error }, status, headers);
}

// Resolve the caller. Returns {ok:true, token, user, pricingCfg, groupCtx} or
// {ok:false, response}.
export async function authenticateRelay(request, env, headers) {
  const auth = request.headers.get('authorization') || '';
  let key = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!key) key = (request.headers.get('x-api-key') || '').trim();
  if (!key) return { ok: false, response: errorResponse('missing API key', 401, headers) };

  const token = await db.getTokenByKey(env.DB, key);
  if (!token) return { ok: false, response: errorResponse('invalid API key', 401, headers, 'authentication_error') };
  const exp = token.expired_time ?? -1;
  if (exp !== -1 && exp < nowSec()) {
    return {
      ok: false,
      response: errorResponse('Unauthorized, the access token has expired', 401, headers,
        'invalid_request_error', 'ACCESS_TOKEN_EXPIRED'),
    };
  }
  const user = await db.getUserById(env.DB, token.user_id);
  if (!user || user.status !== 1) {
    return { ok: false, response: errorResponse('user disabled', 403, headers) };
  }
  const ipDecision = checkIpAllowlist(token.allow_ips, clientIpFromRequest(request));
  if (ipDecision.enforced && !ipDecision.allowed) {
    const ipMsg = ipDecision.reason === 'unresolved_client_ip'
      ? 'Unable to resolve client IP'
      : 'This token has no access to this IP';
    return { ok: false, response: errorResponse(ipMsg, 403, headers, 'access_denied', 'ACCESS_DENIED') };
  }
  const pricingCfg = await pricing.loadModelPricing(env.DB, env.KV);
  const ratioMaps = await groups.getRatioMaps(env.DB);
  const groupCtx = groups.resolveRequestGroup(user, token, ratioMaps);
  if (!groupCtx.ok) {
    return { ok: false, response: errorResponse(groupCtx.error, 403, headers, 'permission_error', 'ACCESS_DENIED') };
  }
  return { ok: true, token, user, pricingCfg, groupCtx };
}

// Model request rate limiting (iteration 22) for task submissions. Returns
// {ok:true, lease} or {ok:false, response}.
export async function admitSubmit(env, user, groupCtx, headers) {
  const admission = await modelRateLimit.admitModelRequest(env.DB, {
    userId: user.id, group: groupCtx.group, env,
  });
  if (admission.allowed) return { ok: true, lease: admission.lease || null };
  const limit = admission.reason === 'total' ? admission.limits.total : admission.limits.success;
  const minutes = admission.config.duration_minutes;
  const message = admission.reason === 'total'
    ? `请求速率限制：每 ${minutes} 分钟最多 ${limit} 次请求`
    : `请求速率限制：每 ${minutes} 分钟最多 ${limit} 次成功请求`;
  return {
    ok: false,
    response: errorResponse(message, 429, {
      ...headers,
      'retry-after': String(admission.retry_after),
      'x-newapi-ratelimit-reason': admission.reason,
    }, 'rate_limit_error', 'RATE_LIMIT_EXCEEDED'),
  };
}

export async function readJsonBody(request) {
  const body = await request.json().catch(() => null);
  return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
}

// Submit through the engine and translate the outcome. Returns {result} on
// success or {response} with the rendered error; the rate-limit lease is
// committed/failed here so no handler can forget it.
export async function runSubmit(rc, { plugin, action = 'generate', body, parent = null }) {
  let result;
  try {
    result = await submitTask(rc.env, {
      plugin, action, body, parent,
      token: rc.token, user: rc.user, groupCtx: rc.groupCtx, pricingCfg: rc.pricingCfg,
      requestId: rc.requestId, deps: rc.deps,
    });
  } catch (e) {
    await rc.rateLease?.fail();
    throw e;
  }
  if (!result.ok) {
    await rc.rateLease?.fail();
    if (result.passthrough) {
      // Provider error status/body are relayed verbatim, like the image relay.
      const upHeaders = { ...rc.headers, 'content-type': result.passthrough.contentType || 'application/json' };
      if (result.passthrough.retryAfter) upHeaders['retry-after'] = result.passthrough.retryAfter;
      const payload = result.passthrough.text || JSON.stringify({
        error: { message: messageWithRequestId(result.message, relayRequestId(rc.headers)), type: 'api_error' },
      });
      return { response: new Response(payload, { status: result.status, headers: upHeaders }) };
    }
    return { response: errorResponse(result.message, result.status, rc.headers, result.type, result.code) };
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

// Owner-scoped task lookup, refreshed from the provider when it is still
// running. Returns null when the task does not exist or belongs to someone
// else (indistinguishable on purpose).
export async function loadOwnedTask(rc, taskId, { refresh = true } = {}) {
  await store.ensureTaskSchema(rc.env.DB);
  const task = await store.getTaskForUser(rc.env.DB, rc.user.id, taskId);
  if (!task) return null;
  return refresh ? refreshTask(rc.env, task, { deps: rc.deps }) : task;
}

export function taskNotFound(rc, what = 'task') {
  return errorResponse(`${what} not found`, 404, rc.headers, 'invalid_request_error', 'TASK_NOT_FOUND');
}

// Source video of a remix: must be the caller's own, same plugin, completed.
export async function loadRemixParent(rc, parentId, plugin) {
  const parent = await loadOwnedTask(rc, parentId);
  if (!parent || parent.platform !== plugin.key) return { response: taskNotFound(rc, 'video') };
  if (parent.status !== TASK_STATUS.SUCCESS) {
    return {
      response: errorResponse('只有已完成的视频才能 remix', 400, rc.headers,
        'invalid_request_error', 'VIDEO_NOT_COMPLETED'),
    };
  }
  return { parent };
}

// Stream one artifact to the client. HEAD keeps status/headers but omits the
// body (upstream registers GET and HEAD on the same content route).
export async function artifactResponse(rc, task, artifact, { head = false } = {}) {
  const content = await openArtifactContent(rc.env, task, artifact, {
    range: rc.request.headers.get('range') || '', deps: rc.deps,
  });
  if (!content.ok) return errorResponse(content.message, content.status, rc.headers, 'api_error');
  const headers = { ...rc.headers, ...content.headers, 'cache-control': 'private, max-age=300' };
  const filename = String(artifact.filename || '').replace(/[^A-Za-z0-9._-]/g, '');
  if (filename) headers['content-disposition'] = `inline; filename="${filename}"`;
  return new Response(head ? null : content.body, { status: content.status, headers });
}
