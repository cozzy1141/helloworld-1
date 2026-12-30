// newapi · iteration D: task + video router
//
//   POST /v1/tasks/{key}                              submit a task to plugin {key}
//   GET  /v1/tasks/{task_id}                          query a task
//   GET  /v1/tasks/{task_id}/artifacts                list its outputs
//   GET  /v1/tasks/{task_id}/artifacts/{id}/content   download one output
//   + the video endpoints in src/video/routes.js
//
// Wiring (deliberately NOT done here: src/index.js belongs to other sessions).
// In routeRequest(), before the generic `/v1/` branch:
//
//   import { routeTaskRequest } from './tasks/routes.js';
//   const taskResponse = await routeTaskRequest(request, env, ctx, { requestId });
//   if (taskResponse) return taskResponse;
//
// routeTaskRequest returns null for every path it does not own, so adding it
// cannot change the behaviour of any existing endpoint.

import { json, corsHeaders } from '../lib.js';
import { newRequestId } from '../request_id.js';
import * as db from '../db.js';
import * as store from './store.js';
import { getTaskPlugin, taskPluginKeys } from './plugins.js';
import { taskView, artifactView, isValidTaskId, isPlainObject, TASK_STATUS } from './protocol.js';
import {
  artifactSecret, readArtifactAccess, verifyArtifactAccess, withSignedContentUrls,
} from './artifact_access.js';
import {
  relayHeaders, errorResponse, authenticateRelay, admitSubmit, readJsonBody, runSubmit,
  loadOwnedTask, taskNotFound, loadRemixParent, artifactResponse,
} from './http.js';
import {
  handleVideoGenerate, handleVideoQuery, handleVideoRetrieve, handleVideoContent, handleVideoRemix,
} from '../video/routes.js';

function segment(raw) {
  try { return decodeURIComponent(raw); } catch { return ''; }
}

// Pure path matcher. Returns {kind, methods, ...params} or null.
export function matchTaskRoute(pathname) {
  const path = String(pathname || '').replace(/\/+$/, '');
  const parts = path.split('/').filter(Boolean);
  if (parts[0] !== 'v1') return null;

  if (parts[1] === 'tasks') {
    if (parts.length === 3) return { kind: 'task', methods: ['GET', 'POST'], id: segment(parts[2]) };
    if (parts.length === 4 && parts[3] === 'artifacts') {
      return { kind: 'artifacts', methods: ['GET'], id: segment(parts[2]) };
    }
    if (parts.length === 6 && parts[3] === 'artifacts' && parts[5] === 'content') {
      return { kind: 'artifact_content', methods: ['GET', 'HEAD'], id: segment(parts[2]), artifactId: segment(parts[4]) };
    }
    return null;
  }
  if (parts[1] === 'video' && parts[2] === 'generations') {
    if (parts.length === 3) return { kind: 'video_generations', methods: ['POST'] };
    if (parts.length === 4) return { kind: 'video_generation', methods: ['GET'], id: segment(parts[3]) };
    return null;
  }
  if (parts[1] === 'videos') {
    if (parts.length === 2) return { kind: 'videos', methods: ['POST'] };
    if (parts.length === 3) return { kind: 'video', methods: ['GET'], id: segment(parts[2]) };
    if (parts.length === 4 && parts[3] === 'content') {
      return { kind: 'video_content', methods: ['GET'], id: segment(parts[2]) };
    }
    if (parts.length === 4 && parts[3] === 'remix') {
      return { kind: 'video_remix', methods: ['POST'], id: segment(parts[2]) };
    }
    return null;
  }
  return null;
}

// ---------------- /v1/tasks handlers ----------------

// POST /v1/tasks/{key}. Body is either flat ({model, prompt, ...}) or the
// plugin envelope ({model, action, input:{prompt, ...}}); `action: "remix"`
// needs `parent_task_id` (or input.video_id).
async function handleTaskSubmit(rc, key) {
  const plugin = getTaskPlugin(key);
  if (!plugin) {
    await rc.rateLease?.fail();
    return errorResponse(
      `task plugin not found: ${String(key).slice(0, 64)}（可用: ${taskPluginKeys().join(', ')}）`,
      404, rc.headers, 'invalid_request_error', 'TASK_PLUGIN_NOT_FOUND');
  }
  const body = await readJsonBody(rc.request);
  if (!body) {
    await rc.rateLease?.fail();
    return errorResponse('请求体必须是 JSON 对象', 400, rc.headers);
  }
  const action = body.action === undefined || body.action === null ? 'generate' : String(body.action);
  if (!plugin.actions.includes(action)) {
    await rc.rateLease?.fail();
    return errorResponse(`不支持的任务动作: ${action.slice(0, 32)}`, 400, rc.headers);
  }
  const input = isPlainObject(body.input)
    ? { ...body.input, model: body.model ?? body.input.model }
    : body;

  let parent = null;
  if (action === 'remix') {
    const parentId = body.parent_task_id ?? input.parent_task_id ?? input.video_id;
    if (typeof parentId !== 'string' || !isValidTaskId(parentId)) {
      await rc.rateLease?.fail();
      return errorResponse('remix 需要 parent_task_id', 400, rc.headers);
    }
    const src = await loadRemixParent(rc, parentId, plugin);
    if (src.response) {
      await rc.rateLease?.fail();
      return src.response;
    }
    parent = src.parent;
  }

  const out = await runSubmit(rc, { plugin, action, body: input, parent });
  if (out.response) return out.response;
  return json(taskView(out.result.task, [], rc.origin), 200, rc.headers);
}

// GET /v1/tasks/{task_id}
async function handleTaskGet(rc, taskId) {
  const task = await loadOwnedTask(rc, taskId);
  if (!task) return taskNotFound(rc);
  const artifacts = await store.listArtifacts(rc.env.DB, task.task_id);
  rc.headers['x-newapi-task-status'] = task.status;
  const view = taskView(task, artifacts, rc.origin);
  // Upstream artifacts carry a capability `content_url` next to the
  // authenticated gateway `url` (controller/task.go::writeTaskArtifacts).
  view.artifacts = await withSignedContentUrls(view.artifacts, {
    origin: rc.origin, taskId: task.task_id, secret: artifactSecret(rc.env),
  });
  return json(view, 200, rc.headers);
}

// GET /v1/tasks/{task_id}/artifacts
async function handleArtifactList(rc, taskId) {
  const task = await loadOwnedTask(rc, taskId);
  if (!task) return taskNotFound(rc);
  const artifacts = await store.listArtifacts(rc.env.DB, task.task_id);
  const data = await withSignedContentUrls(
    artifacts.map((a) => artifactView(a, rc.origin)),
    { origin: rc.origin, taskId: task.task_id, secret: artifactSecret(rc.env) },
  );
  return json({ object: 'list', task_id: task.task_id, data }, 200, rc.headers);
}

// GET|HEAD /v1/tasks/{task_id}/artifacts/{artifact_id}/content
// With a verified ?access capability there is no rc.user: look up the task by
// id, insist on a completed task with an active owner (upstream
// controller/task.go::getTaskForArtifactRequest), and never expose existence
// to an unauthorised caller. Without a capability the normal owner check runs.
async function handleArtifactContent(rc, taskId, artifactId, { capability = false } = {}) {
  // No provider refresh here: an artifact only exists once the task is done.
  let task;
  let artifact;
  if (capability) {
    task = await store.getTask(rc.env.DB, taskId);
    if (!task || task.status !== TASK_STATUS.SUCCESS) return taskNotFound(rc, 'artifact');
    const owner = await db.getUserById(rc.env.DB, task.user_id);
    if (!owner || Number(owner.status) !== 1) return taskNotFound(rc, 'artifact');
  } else {
    task = await loadOwnedTask(rc, taskId, { refresh: false });
    if (!task) return taskNotFound(rc);
  }
  if (!isValidTaskId(artifactId)) return taskNotFound(rc, 'artifact');
  artifact = await store.getArtifact(rc.env.DB, task.task_id, artifactId);
  if (!artifact) return taskNotFound(rc, 'artifact');
  return artifactResponse(rc, task, artifact, { head: rc.request.method === 'HEAD' });
}

// ---------------- entry point ----------------

// Returns a Response for the task/video paths, or null for anything else.
//   opts.requestId  correlation id minted by index.js (one is minted if absent)
//   opts.auth       {token, user, pricingCfg, groupCtx} already resolved by the
//                   caller; when absent the same admission pipeline runs here
//   opts.rateLease  rate-limit lease already taken by the caller
//   opts.deps       {fetch, now} injection for tests
export async function routeTaskRequest(request, env, ctx, opts = {}) {
  const url = opts.url || new URL(request.url);
  const route = matchTaskRoute(url.pathname);
  if (!route) return null;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }
  const requestId = opts.requestId || newRequestId();
  const headers = relayHeaders(request, requestId);
  if (!route.methods.includes(request.method)) {
    return errorResponse('method not allowed', 405, { ...headers, allow: route.methods.join(', ') });
  }
  if (route.id !== undefined && !isValidTaskId(route.id)) {
    return errorResponse('invalid id', 400, headers);
  }

  // Content downloads accept either the normal Bearer key or a signed
  // capability (upstream TokenOrTaskArtifactAccessAuth). Presence of the
  // query parameter commits to that path: invalid signatures never fall
  // back to a token, and are answered like a missing artifact.
  let capability = false;
  if (route.kind === 'artifact_content') {
    const access = readArtifactAccess(request);
    if (access.present) {
      const valid = !access.invalid && await verifyArtifactAccess(
        access.value, route.id, route.artifactId, artifactSecret(env),
      );
      if (!valid) {
        return errorResponse('Task or artifact not found', 404,
          { ...headers, 'cache-control': 'private, no-store' },
          'artifact_not_found', 'artifact_not_found');
      }
      capability = true;
      headers['cache-control'] = 'private, no-store';
    }
  }

  let auth = opts.auth || null;
  if (!auth && !capability) {
    const resolved = await authenticateRelay(request, env, headers);
    if (!resolved.ok) return resolved.response;
    auth = resolved;
  } else if (!auth && capability) {
    // The capability replaces the API key; the content handler uses the
    // task's owner row instead of the caller's token.
    auth = { token: null, user: null, pricingCfg: null, groupCtx: null };
  }

  const rc = {
    request, env, ctx, url, headers, requestId, route,
    origin: url.origin,
    deps: opts.deps || {},
    token: auth.token, user: auth.user, pricingCfg: auth.pricingCfg, groupCtx: auth.groupCtx,
    rateLease: opts.rateLease || null,
  };

  // Submissions count against the model request rate limit like every relay
  // POST; queries and downloads are read-only and are not throttled.
  if (request.method === 'POST' && !opts.rateLease) {
    const admission = await admitSubmit(env, rc.user, rc.groupCtx, headers);
    if (!admission.ok) return admission.response;
    rc.rateLease = admission.lease;
  }

  try {
    switch (route.kind) {
      case 'task':
        return request.method === 'POST'
          ? await handleTaskSubmit(rc, route.id)
          : await handleTaskGet(rc, route.id);
      case 'artifacts': return await handleArtifactList(rc, route.id);
      case 'artifact_content': return await handleArtifactContent(rc, route.id, route.artifactId, { capability });
      case 'video_generations':
      case 'videos': return await handleVideoGenerate(rc);
      case 'video_generation': return await handleVideoQuery(rc, route.id);
      case 'video': return await handleVideoRetrieve(rc, route.id);
      case 'video_content': return await handleVideoContent(rc, route.id);
      case 'video_remix': return await handleVideoRemix(rc, route.id);
      default: return null;
    }
  } catch (e) {
    console.error('task route failed', e);
    await rc.rateLease?.fail();
    return errorResponse(`internal error: ${String(e?.message || e)}`, 500, headers, 'api_error');
  }
}

export { scheduledTaskPoll, pollDueTasks } from './service.js';
