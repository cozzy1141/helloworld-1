// newapi · GAP-003: per-wire poll and content enrichment
//
// The task engine (src/tasks/service.js) speaks one generic protocol towards a
// provider task: POST submit, GET poll, parse the body with
// parseUpstreamTask, list artifacts. Every wire inherits that; some need one
// extra step:
//
//   openai_videos   the OpenAI videos API has no public URL — the MP4 is at
//                   GET /v1/videos/{id}/content with the channel key, and a
//                   running job may already carry the file (Sora returns the
//                   real download_url there), which is then snapshotted into
//                   the task `data` column.
//   gemini_veo      Google long-running operations (Veo): the operation's
//                   metadata always carries a progress percentage, the videos
//                   live at response.generateVideoResponse.generatedSamples[].video.uri,
//                   and that URI needs the Gemini API key on download.
//
// Mirrors upstream new-api:
//   plugins/tasks/sora/plugin.js                 -> parseTaskResult, buildContentRequest
//   plugins/tasks/google/plugin.js               -> parseTaskResult, listArtifacts,
//                                                   buildContentRequest (native branch)
//   pkg/jsplugin/media.go / controller/plugin_protocol.go (artifact projection)
//
// Pure logic apart from buildPollRequest (URL/header construction only); the
// engine performs the HTTP calls.

import { TASK_STATUS, safeJsonParse, isPlainObject } from './protocol.js';

export const WIRE_OPENAI_VIDEOS = 'openai_videos';
export const WIRE_GEMINI_VEO = 'gemini_veo';
export const WIRE_NEWAPI_VIDEO = 'newapi_video';
export const WIRE_OPENAI_IMAGES = 'openai_images';
export const WIRE_GOOGLE_IMAGES = 'google_images';

const MAX_VEO_ARTIFACTS = 4;

function joinUrl(base, path) {
  return `${String(base || '').replace(/\/+$/, '')}${path}`;
}

// ---------- openai_videos ----------

// Sora's video object grows a download URL only while the job runs (upstream
// sora.go: inputs are dropped once the video is completed). Returns '' when
// the object carries none.
export function openaiVideoDownloadUrl(payload) {
  if (!isPlainObject(payload)) return '';
  for (const v of [payload.download_url, payload.url, isPlainObject(payload.video) ? payload.video.url : '']) {
    if (typeof v === 'string' && /^https?:\/\//i.test(v.trim())) return v.trim();
  }
  return '';
}

// Merge the polled OpenAI video object onto an earlier snapshot so fields the
// provider drops on completion (download_url, expires_at) are retained.
export function mergeOpenAIVideoSnapshot(previous, next) {
  const prev = safeJsonParse(previous, {});
  if (!isPlainObject(next)) return prev;
  const merged = { ...(isPlainObject(prev) ? prev : {}), ...next };
  for (const key of ['download_url', 'url', 'expires_at']) {
    if ((merged[key] === undefined || merged[key] === null || merged[key] === '')
      && prev && prev[key] !== undefined) merged[key] = prev[key];
  }
  return merged;
}

// The polling request for a wire. Default is the generic upstream task GET.
export function buildPollRequest({ wire, upstreamTaskId }) {
  if (wire === WIRE_GEMINI_VEO) {
    // The operation name is the upstream task id (models/X/operations/Y). It is
    // validated to [A-Za-z0-9_-/.:] when it is stored, so slashes are kept.
    const name = String(upstreamTaskId || '');
    return { path: `/v1beta/${name}`, headers: {} };
  }
  // Every other wire polls the generic upstream task path (the engine builds
  // it from the plugin's pollPath).
  return null;
}

// ---------- gemini_veo ----------

const VEO_SAMPLE_PATHS = [
  (r) => r?.generateVideoResponse?.generatedSamples,
  (r) => r?.generatedSamples,
  (r) => r?.predictions,
  (r) => r?.videos,
];

function veoSampleUrls(response) {
  const urls = [];
  for (const pick of VEO_SAMPLE_PATHS) {
    const list = pick(response);
    if (!Array.isArray(list)) continue;
    for (const item of list.slice(0, 16)) {
      if (!isPlainObject(item)) continue;
      // REST operation: {video:{uri}}; SDK rendering: {video:{uri}} too;
      // Imagen/Veo 2 prediction: {gcsUri | bytesBase64Encoded} without scheme.
      const candidates = [
        item.video?.uri, item.uri, item.gcsUri, item.videoUri,
        item.video?.url, item.url,
      ];
      for (const c of candidates) {
        if (typeof c === 'string' && /^https?:\/\//i.test(c.trim()) && !urls.includes(c.trim())) {
          urls.push(c.trim());
        }
      }
    }
  }
  return urls;
}

// Normalise a Google long-running operation into parseUpstreamTask's shape.
// Returns null when the body is not an operation (no `name`), so the engine's
// generic parser takes over and counts it as an unrecognised answer.
export function parseVeoOperation(payload) {
  if (!isPlainObject(payload) || typeof payload.name !== 'string' || !payload.name.trim()) return null;
  const out = { id: payload.name.trim(), status: '', progress: null, error: '', urls: [], softError: '' };
  if (isPlainObject(payload.error) && (payload.error.message || payload.error.code)) {
    out.status = TASK_STATUS.FAILURE;
    out.error = String(payload.error.message || payload.error.code).slice(0, 500);
    out.progress = 100;
    return out;
  }
  // proto3 omits a false `done`: a missing key means the operation still runs.
  if (payload.done === true) {
    out.status = TASK_STATUS.SUCCESS;
    out.progress = 100;
    out.urls = veoSampleUrls(payload.response);
  } else {
    const pct = payload.metadata?.progressPercent;
    const n = Number(pct);
    out.status = TASK_STATUS.IN_PROGRESS;
    out.progress = Number.isFinite(n) && n >= 0 && n <= 100 ? Math.round(n) : null;
  }
  return out;
}

// Gateway-side file fetch URL. Provider artifacts are addressed by a
// host-prefixed path on the file host (the gateway's content proxy keeps the
// host in the path so it can apply wire-specific auth/rewrite rules), never
// by trusting an arbitrary absolute URL from a task result.
export function artifactFetchUrl(url) {
  try {
    const u = new URL(String(url));
    if (!u.host) return String(url);
    const suffix = u.pathname.startsWith('/') ? u.pathname : `/${u.pathname}`;
    u.pathname = `/${u.host}${suffix}`;
    return u.toString();
  } catch {
    return String(url);
  }
}

// ---------- artifact enrichment ----------

// Artifacts of a SUCCESS poll. `parsed` is the generic parser's result (with
// `urls`); `previousData` is the last snapshot (may hold an earlier
// download_url for openai_videos).
export function artifactsForWire({ wire, parsed, base, upstreamTaskId, previousData, origin = '' }) {
  const urls = Array.isArray(parsed?.urls) ? parsed.urls : [];
  if (wire === WIRE_GEMINI_VEO) {
    return urls.slice(0, MAX_VEO_ARTIFACTS).map((url, i) => ({
      kind: 'video', content_type: 'video/mp4', filename: `video${i ? `-${i + 1}` : ''}.mp4`,
      url, auth_required: 1, inline_data: '', size_bytes: 0,
    }));
  }
  if (wire === WIRE_OPENAI_VIDEOS) {
    const snap = mergeOpenAIVideoSnapshot(previousData, parsed?.raw);
    const direct = openaiVideoDownloadUrl(snap);
    if (direct) {
      return [{
        kind: 'video', content_type: 'video/mp4', filename: 'video.mp4',
        url: direct, auth_required: 0, inline_data: '', size_bytes: 0,
      }];
    }
    if (base && upstreamTaskId) {
      return [{
        kind: 'video', content_type: 'video/mp4', filename: 'video.mp4',
        url: joinUrl(base, `/v1/videos/${encodeURIComponent(upstreamTaskId)}/content`),
        auth_required: 1, inline_data: '', size_bytes: 0,
      }];
    }
  }
  return null; // caller falls back to the plugin's generic rule
}

// Headers a provider artifact needs on download. Gemini file URIs accept the
// API key in x-goog-api-key; everything else uses Bearer (the engine default).
export function artifactAuthHeaders(wire, key) {
  if (wire === WIRE_GEMINI_VEO) return key ? { 'x-goog-api-key': key } : {};
  return key ? { authorization: `Bearer ${key}` } : {};
}

