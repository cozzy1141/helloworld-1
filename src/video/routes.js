// newapi · iteration D: video endpoints
//
//   POST /v1/video/generations             submit (new-api video API)
//   GET  /v1/video/generations/{task_id}   query  (new-api task envelope)
//   POST /v1/videos                        submit (OpenAI videos API, JSON)
//   GET  /v1/videos/{video_id}             query  (OpenAI video object)
//   GET  /v1/videos/{video_id}/content     download the rendered video
//   POST /v1/videos/{video_id}/remix       remix a completed video
//
// Every handler receives the request context `rc` built by
// src/tasks/routes.js (auth, group, pricing, rate-limit lease already done).
// A video is just a task of the `openai_video` plugin, so it is also visible
// through GET /v1/tasks/{id} and its artifacts endpoints.

import { json } from '../lib.js';
import * as store from '../tasks/store.js';
import {
  errorResponse, readJsonBody, runSubmit, loadOwnedTask, taskNotFound, loadRemixParent,
  artifactResponse,
} from '../tasks/http.js';
import { TASK_STATUS } from '../tasks/protocol.js';
import { artifactSecret, signedContentUrl } from '../tasks/artifact_access.js';
import { VIDEO_TASK_PLUGIN, videoObject, videoGenerationView } from './video.js';

async function ownedVideo(rc, id, opts) {
  const task = await loadOwnedTask(rc, id, opts);
  return task && task.platform === VIDEO_TASK_PLUGIN.key ? task : null;
}

// POST /v1/video/generations and POST /v1/videos. Both answer with the OpenAI
// video object plus `task_id` (the field new-api clients poll with).
export async function handleVideoGenerate(rc) {
  const body = await readJsonBody(rc.request);
  if (!body) {
    await rc.rateLease?.fail();
    return errorResponse('请求体必须是 JSON 对象', 400, rc.headers);
  }
  const out = await runSubmit(rc, { plugin: VIDEO_TASK_PLUGIN, action: 'generate', body });
  if (out.response) return out.response;
  return json(videoObject(out.result.task), 200, rc.headers);
}

// GET /v1/video/generations/{task_id}
export async function handleVideoQuery(rc, taskId) {
  const task = await ownedVideo(rc, taskId);
  if (!task) return taskNotFound(rc, 'task');
  const artifacts = task.status === TASK_STATUS.SUCCESS
    ? await store.listArtifacts(rc.env.DB, task.task_id) : [];
  rc.headers['x-newapi-task-status'] = task.status;
  const view = videoGenerationView(task, artifacts, rc.origin);
  // Same capability field as GET /v1/tasks/{id}/artifacts; the plain `url`
  // keeps requiring the caller's Bearer key.
  if (view.data) {
    view.data.content_url = await signedContentUrl(
      rc.origin, task.task_id, artifacts[0]?.artifact_id, artifactSecret(rc.env),
    );
  }
  return json(view, 200, rc.headers);
}

// GET /v1/videos/{video_id}
export async function handleVideoRetrieve(rc, videoId) {
  const task = await ownedVideo(rc, videoId);
  if (!task) return taskNotFound(rc, 'video');
  rc.headers['x-newapi-task-status'] = task.status;
  return json(videoObject(task), 200, rc.headers);
}

// GET /v1/videos/{video_id}/content
export async function handleVideoContent(rc, videoId) {
  const task = await ownedVideo(rc, videoId);
  if (!task) return taskNotFound(rc, 'video');
  if (task.status !== TASK_STATUS.SUCCESS) {
    return errorResponse('视频尚未生成完成', 409, rc.headers, 'invalid_request_error', 'VIDEO_NOT_COMPLETED');
  }
  const artifacts = await store.listArtifacts(rc.env.DB, task.task_id);
  if (!artifacts.length) return taskNotFound(rc, 'video content');
  return artifactResponse(rc, task, artifacts[0]);
}

// POST /v1/videos/{video_id}/remix — body {prompt}. Model, duration and size
// are inherited from the source video and billed as a new generation.
export async function handleVideoRemix(rc, videoId) {
  const body = await readJsonBody(rc.request);
  if (!body) {
    await rc.rateLease?.fail();
    return errorResponse('请求体必须是 JSON 对象', 400, rc.headers);
  }
  const src = await loadRemixParent(rc, videoId, VIDEO_TASK_PLUGIN);
  if (src.response) {
    await rc.rateLease?.fail();
    return src.response;
  }
  const out = await runSubmit(rc, {
    plugin: VIDEO_TASK_PLUGIN, action: 'remix', body, parent: src.parent,
  });
  if (out.response) return out.response;
  return json(videoObject(out.result.task), 200, rc.headers);
}
