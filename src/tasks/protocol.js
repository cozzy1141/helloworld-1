// newapi · iteration D: asynchronous task protocol (pure logic)
//
// Mirrors upstream new-api:
//   model/task.go              -> TaskStatus* state machine, progress, fail_reason
//   relay/relay_task.go        -> submit / fetch split, quota charged at submit
//   service/task_polling.go    -> polling loop, timeout sweep, failure refund
//
// Everything in this file is side-effect free (no D1, no network) so the state
// machine, the upstream reply parser and the public views are unit tested
// outside the Worker runtime (tests/test_tasks_video.mjs).

export const TASK_STATUS = Object.freeze({
  NOT_START: 'NOT_START',
  SUBMITTED: 'SUBMITTED',
  QUEUED: 'QUEUED',
  IN_PROGRESS: 'IN_PROGRESS',
  SUCCESS: 'SUCCESS',
  FAILURE: 'FAILURE',
});

export const TERMINAL_STATUSES = Object.freeze([TASK_STATUS.SUCCESS, TASK_STATUS.FAILURE]);
export const ACTIVE_STATUSES = Object.freeze([
  TASK_STATUS.NOT_START, TASK_STATUS.SUBMITTED, TASK_STATUS.QUEUED, TASK_STATUS.IN_PROGRESS,
]);

export const BILLING_STATE = Object.freeze({
  NONE: 'none',
  RESERVED: 'reserved',
  CHARGED: 'charged',
  RELEASED: 'released',
  REFUNDED: 'refunded',
  REFUND_FAILED: 'refund_failed',
});

// Upstream model/log.go LogTypeRefund. Refund rows are deliberately not type 2
// (consume): every statistic in this build sums `type = 2`, so a refund never
// inflates usage dashboards.
export const LOG_TYPE_CONSUME = 2;
export const LOG_TYPE_REFUND = 6;

export const WIRE_LOCAL = 'local';

export const MAX_FAIL_REASON = 500;
export const MAX_TASK_DATA_CHARS = 16000;
export const MAX_TASK_ID_CHARS = 96;

const isPlainObject = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
export { isPlainObject };

export function isTerminal(status) {
  return TERMINAL_STATUSES.includes(String(status || ''));
}

// ---------- configuration ----------

function envInt(value, fallback, min, max) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// All knobs are optional env vars so the feature needs no wrangler.toml edit:
//   TASK_TIMEOUT_SEC          a task not finished after this long is failed and
//                             refunded (default 3600, 60..604800)
//   TASK_POLL_INTERVAL_SEC    base delay between upstream polls (default 15)
//   TASK_POLL_BATCH           tasks handled per cron tick (default 20, max 40 to
//                             stay under the Worker subrequest budget)
//   TASK_QUERY_REFRESH_SEC    a GET refreshes a non-terminal task from upstream
//                             at most this often (default 3)
//   TASK_SUBMIT_GRACE_SEC     a row still NOT_START after this long is treated
//                             as an interrupted submit and released (default 600)
//   TASK_LOCAL_ECHO_DELAY_SEC offline-echo tasks complete after this many
//                             seconds (default 0 = on first query/poll)
export function taskConfig(env = {}) {
  return {
    timeoutSec: envInt(env.TASK_TIMEOUT_SEC, 3600, 60, 604800),
    pollIntervalSec: envInt(env.TASK_POLL_INTERVAL_SEC, 15, 1, 3600),
    pollBatch: envInt(env.TASK_POLL_BATCH, 20, 1, 40),
    queryRefreshSec: envInt(env.TASK_QUERY_REFRESH_SEC, 3, 0, 3600),
    submitGraceSec: envInt(env.TASK_SUBMIT_GRACE_SEC, 600, 10, 86400),
    localEchoDelaySec: envInt(env.TASK_LOCAL_ECHO_DELAY_SEC, 0, 0, 86400),
  };
}

// Linear backoff: long-running tasks are polled less often so a backlog of
// slow jobs cannot starve fresh ones of the per-tick subrequest budget.
export function nextPollDelay(pollCount, cfg) {
  const base = Math.max(1, Number(cfg?.pollIntervalSec) || 15);
  const n = Math.max(0, Math.trunc(Number(pollCount) || 0));
  return base * Math.min(1 + Math.floor(n / 10), 4);
}

// ---------- ids ----------

function randomHex(bytes) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function newTaskId() {
  return `task_${randomHex(16)}`;
}

// Deterministic per task + position: completing the same task twice (cron and
// an on-demand refresh racing) can never duplicate an artifact row.
export function artifactIdFor(taskId, index) {
  return `art_${String(taskId || '').replace(/^task_/, '')}_${Math.max(0, Math.trunc(Number(index) || 0))}`;
}

export function isValidTaskId(value) {
  return /^[A-Za-z0-9_\-.:]{1,96}$/.test(String(value ?? ''));
}

// ---------- upstream reply parsing ----------

const STATUS_ALIASES = Object.freeze({
  not_start: TASK_STATUS.SUBMITTED,
  notstart: TASK_STATUS.SUBMITTED,
  submitted: TASK_STATUS.SUBMITTED,
  created: TASK_STATUS.SUBMITTED,
  queued: TASK_STATUS.QUEUED,
  pending: TASK_STATUS.QUEUED,
  waiting: TASK_STATUS.QUEUED,
  in_progress: TASK_STATUS.IN_PROGRESS,
  inprogress: TASK_STATUS.IN_PROGRESS,
  processing: TASK_STATUS.IN_PROGRESS,
  running: TASK_STATUS.IN_PROGRESS,
  generating: TASK_STATUS.IN_PROGRESS,
  completed: TASK_STATUS.SUCCESS,
  complete: TASK_STATUS.SUCCESS,
  succeeded: TASK_STATUS.SUCCESS,
  succeed: TASK_STATUS.SUCCESS,
  success: TASK_STATUS.SUCCESS,
  failed: TASK_STATUS.FAILURE,
  failure: TASK_STATUS.FAILURE,
  fail: TASK_STATUS.FAILURE,
  error: TASK_STATUS.FAILURE,
  cancelled: TASK_STATUS.FAILURE,
  canceled: TASK_STATUS.FAILURE,
  expired: TASK_STATUS.FAILURE,
});

// Map any provider status string onto the upstream TaskStatus set. Unknown
// values return '' so the caller keeps the task's current status instead of
// guessing (an unrecognised word must never complete or refund a task).
export function mapUpstreamStatus(raw) {
  if (typeof raw !== 'string') return '';
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!key) return '';
  return STATUS_ALIASES[key] || STATUS_ALIASES[key.replace(/_/g, '')] || '';
}

// Accepts 42, "42", "42%" and fractional 0..1 floats ("0.42" stays 0: only a
// real number strictly between 0 and 1 is treated as a fraction).
export function parseProgress(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  let n;
  if (typeof raw === 'number') {
    n = raw;
    if (n > 0 && n < 1) n *= 100;
  } else if (typeof raw === 'string') {
    const m = raw.trim().match(/^(\d+(?:\.\d+)?)\s*%?$/);
    if (!m) return null;
    n = Number(m[1]);
  } else {
    return null;
  }
  if (!Number.isFinite(n)) return null;
  return Math.min(100, Math.max(0, Math.round(n)));
}

function errorText(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (isPlainObject(value)) {
    if (typeof value.message === 'string' && value.message) return value.message;
    if (typeof value.msg === 'string' && value.msg) return value.msg;
    if (typeof value.code === 'string' && value.code) return value.code;
  }
  return '';
}

function firstString(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return '';
}

function firstUrl(...values) {
  for (const v of values) {
    if (typeof v === 'string' && /^https?:\/\//i.test(v.trim())) return v.trim();
  }
  return '';
}

function collectUrls(obj) {
  if (!isPlainObject(obj)) return [];
  const urls = [];
  const push = (u) => { if (u && !urls.includes(u)) urls.push(u); };
  push(firstUrl(obj.url, obj.video_url, obj.result_url, obj.output_url, obj.download_url));
  for (const nested of [obj.output, obj.result, obj.video, obj.metadata]) {
    if (typeof nested === 'string') push(firstUrl(nested));
    else if (isPlainObject(nested)) push(firstUrl(nested.url, nested.video_url, nested.result_url));
  }
  for (const list of [obj.results, obj.videos, obj.outputs, obj.output, obj.data]) {
    if (!Array.isArray(list)) continue;
    for (const item of list.slice(0, 16)) {
      if (typeof item === 'string') push(firstUrl(item));
      else if (isPlainObject(item)) push(firstUrl(item.url, item.video_url, item.result_url));
    }
  }
  return urls;
}

// Normalise a provider task reply. Handles the OpenAI videos object
// ({id,status,progress,error}), the new-api envelope
// ({code:'success',data:{task_id,status,progress:'40%',fail_reason,url}}) and
// the common variations in between. Returns
//   {id, status, progress, error, urls, softError}
// where `status` is '' when the provider sent nothing recognisable.
export function parseUpstreamTask(payload) {
  const out = { id: '', status: '', progress: null, error: '', urls: [], softError: '' };
  if (!isPlainObject(payload)) return out;

  // A {error:...} envelope with HTTP 200 is a rejected request, not a task.
  const topError = errorText(payload.error);
  const envelopeCode = typeof payload.code === 'string' ? payload.code.toLowerCase() : '';
  const inner = isPlainObject(payload.data) ? payload.data : null;
  const body = inner && (inner.status !== undefined || inner.task_id !== undefined || inner.id !== undefined)
    ? inner : payload;

  out.id = firstString(body.id, body.task_id, body.video_id, payload.task_id, payload.id).slice(0, MAX_TASK_ID_CHARS);
  out.status = mapUpstreamStatus(firstString(body.status, body.state, body.task_status));
  out.progress = parseProgress(body.progress ?? body.percent ?? body.percentage);
  out.error = (errorText(body.error) || firstString(body.fail_reason, body.failure_reason, body.error_message)
    || (out.status === TASK_STATUS.FAILURE ? firstString(body.message, payload.message) : '')
  ).slice(0, MAX_FAIL_REASON);
  out.urls = collectUrls(body);
  if (body !== payload) {
    for (const u of collectUrls(payload)) if (!out.urls.includes(u)) out.urls.push(u);
  }

  if (!out.id && !out.status) {
    if (topError) out.softError = topError.slice(0, MAX_FAIL_REASON);
    else if (envelopeCode && envelopeCode !== 'success' && envelopeCode !== 'ok') {
      out.softError = firstString(payload.message, payload.code).slice(0, MAX_FAIL_REASON);
    }
  }
  return out;
}

// ---------- serialisation helpers ----------

export function safeJsonParse(text, fallback = {}) {
  if (isPlainObject(text)) return text;
  if (typeof text !== 'string' || !text) return fallback;
  try {
    const v = JSON.parse(text);
    return v === null || v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

// Bounded JSON for the task `data`/`properties` columns: a provider that
// returns megabytes (inline base64 frames) must not bloat a D1 row.
export function boundedJson(value, max = MAX_TASK_DATA_CHARS) {
  let text;
  try { text = JSON.stringify(value ?? {}); } catch { return '{}'; }
  if (typeof text !== 'string') return '{}';
  if (text.length <= max) return text;
  return JSON.stringify({ truncated: true, bytes: text.length });
}

export function cleanReason(reason, fallback = 'task failed') {
  const text = String(reason ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return (text || fallback).slice(0, MAX_FAIL_REASON);
}

// ---------- public views ----------

// Wire status of the generic /v1/tasks API.
export function publicStatus(status) {
  switch (String(status || '')) {
    case TASK_STATUS.SUCCESS: return 'succeeded';
    case TASK_STATUS.FAILURE: return 'failed';
    case TASK_STATUS.IN_PROGRESS: return 'in_progress';
    default: return 'queued';
  }
}

export function artifactContentPath(taskId, artifactId) {
  return `/v1/tasks/${encodeURIComponent(taskId)}/artifacts/${encodeURIComponent(artifactId)}/content`;
}

// Never exposes the provider URL, the inline payload or the channel: clients
// always download through the gateway (auth + ownership + key injection).
export function artifactView(artifact, origin = '') {
  const path = artifactContentPath(artifact.task_id, artifact.artifact_id);
  return {
    id: artifact.artifact_id,
    object: 'task.artifact',
    task_id: artifact.task_id,
    type: artifact.kind || 'file',
    content_type: artifact.content_type || 'application/octet-stream',
    filename: artifact.filename || '',
    size_bytes: Number(artifact.size_bytes) || 0,
    created_at: Number(artifact.created_at) || 0,
    url: `${origin || ''}${path}`,
  };
}

export function taskView(task, artifacts = [], origin = '') {
  const failed = task.status === TASK_STATUS.FAILURE;
  return {
    id: task.task_id,
    object: 'task',
    key: task.platform,
    action: task.action,
    model: task.model_name,
    status: publicStatus(task.status),
    raw_status: task.status,
    progress: Math.min(100, Math.max(0, Number(task.progress) || 0)),
    created_at: Number(task.created_at) || 0,
    submitted_at: Number(task.submit_time) || 0,
    started_at: Number(task.start_time) || 0,
    finished_at: Number(task.finish_time) || 0,
    parent_task_id: task.parent_task_id || null,
    error: failed ? { code: 'task_failed', message: task.fail_reason || 'task failed' } : null,
    quota: Number(task.quota) || 0,
    refunded_quota: Number(task.refunded_quota) || 0,
    billing_state: task.billing_state || BILLING_STATE.NONE,
    input: safeJsonParse(task.properties, {}),
    artifacts: (artifacts || []).map((a) => artifactView(a, origin)),
  };
}

// ---------- offline echo payload ----------

// Minimal ISO-BMFF `ftyp` box (24 bytes). Like the 1x1 PNG of the image echo:
// a recognisable, deterministic payload so local dev and the backtest can
// exercise download end to end without a provider or a binary dependency.
export const ECHO_MP4_BYTES = Uint8Array.of(
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, // size=24, 'ftyp'
  0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00, 0x00, // major brand 'isom', minor 0
  0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31, // compatible: 'isom', 'mp41'
);

export function bytesToBase64(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function base64ToBytes(text) {
  const bin = atob(String(text || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
