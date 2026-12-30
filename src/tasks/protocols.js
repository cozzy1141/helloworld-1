// newapi · GAP-003: openai_responses + openai_video rendering over task rows
//
// Upstream new-api lets task plugins claim the Responses and Videos protocols
// (pkg/jsplugin/routing.go hostProtocols; router/task-plugin-protocol-router.go):
//
//   openai_responses.create   POST /v1/responses        (stream | sync | background)
//   openai_responses.retrieve GET  /v1/responses/:response_id
//                             response id resp_<x> maps to task id task_<x>
//                             (retrieveTaskPluginResponse)
//   openai_video.create       POST /v1/videos           (JSON or multipart)
//   openai_video.retrieve     GET  /v1/videos/:task_id
//   openai_video.content      GET|HEAD /v1/videos/:id/content
//                                                   (controller.VideoProxy)
//
// Only plugins that declare the capability are claimed; everything else falls
// back to the existing relay / video routes. The host synthesises the
// non-terminal Responses object (relay.NewPluginResponsesMachine) and renders
// the terminal one generically: output[0] is a completed assistant message
// whose output_text carries the rendered artifact.
//
// Pure logic: no D1, no network. src/tasks/routes_gap003.js drives it.

import { TASK_STATUS, safeJsonParse, isPlainObject } from './protocol.js';

export const RESPONSES_PROTOCOL = 'openai_responses';
export const VIDEO_PROTOCOL = 'openai_video';

export function responseIdFor(taskId) {
  return `resp_${String(taskId || '').replace(/^task_/, '')}`;
}

// resp_abc -> task_abc, or '' when the id cannot name a gateway task.
export function taskIdFromResponseId(responseId) {
  const id = String(responseId || '').trim();
  if (!/^resp_[A-Za-z0-9_\-]{1,90}$/.test(id)) return '';
  return `task_${id.slice('resp_'.length)}`;
}

export function isValidResponseId(responseId) {
  return taskIdFromResponseId(responseId) !== '';
}

// ---------- Responses request decoding ----------

// Walk a Responses `input` (string | message items | content parts) for text
// and image URLs (upstream google plugin responsesInput).
export function decodeResponsesInput(input) {
  const texts = [];
  const images = [];
  const pushText = (t) => { if (typeof t === 'string' && t.trim()) texts.push(t); };
  const pushImage = (u) => {
    const v = typeof u === 'string' ? u.trim() : (isPlainObject(u) && typeof u.url === 'string' ? u.url.trim() : '');
    if (v && !images.includes(v)) images.push(v);
  };
  if (typeof input === 'string') pushText(input);
  else if (Array.isArray(input)) {
    for (const item of input.slice(0, 1000)) {
      if (typeof item === 'string') { pushText(item); continue; }
      if (!isPlainObject(item)) continue;
      const content = item.content === undefined ? [item] : (Array.isArray(item.content) ? item.content : [item.content]);
      for (const part of content.slice(0, 1000)) {
        if (typeof part === 'string') { pushText(part); continue; }
        if (!isPlainObject(part)) continue;
        if ((part.type === 'input_text' || part.type === 'text' || part.type === 'output_text') && typeof part.text === 'string') {
          pushText(part.text);
        }
        if (part.type === 'input_image' || part.type === 'image_url') pushImage(part.image_url ?? part.url);
      }
    }
  }
  return { prompt: texts.join('\n'), images };
}

// Decode a task-plugin Responses create request into the plugin's own body
// shape. Validation matches the upstream google plugin decodeRequest: model
// required, input a string/array, metadata an object, at least one of
// prompt/images.
export function decodeResponsesCreate(body) {
  if (!isPlainObject(body)) return { ok: false, message: 'request body must be an object' };
  const model = typeof body.model === 'string' ? body.model.trim() : '';
  if (!model) return { ok: false, message: 'model is required' };
  if (body.input !== undefined && typeof body.input !== 'string' && !Array.isArray(body.input)) {
    return { ok: false, message: 'input must be a string or array' };
  }
  if (body.images !== undefined && !Array.isArray(body.images)) return { ok: false, message: 'images must be an array' };
  if (body.metadata !== undefined && (!isPlainObject(body.metadata))) return { ok: false, message: 'metadata must be an object' };
  const decoded = decodeResponsesInput(body.input);
  const prompt = decoded.prompt || (typeof body.prompt === 'string' ? body.prompt.trim() : '');
  const images = [];
  for (const image of [body.image, body.input_reference, ...(Array.isArray(body.images) ? body.images : []), ...decoded.images]) {
    if (typeof image === 'string' && image.trim() && !images.includes(image.trim())) images.push(image.trim());
  }
  if (!prompt && !images.length) return { ok: false, message: 'input is required' };
  const out = { ok: true, model, prompt, images, metadata: { ...(body.metadata || {}) } };
  if (body.resolution !== undefined) out.resolution = body.resolution;
  if (body.seconds !== undefined) out.seconds = body.seconds;
  else if (body.duration !== undefined) out.seconds = body.duration;
  if (body.size !== undefined) out.size = body.size;
  return out;
}

// Mode selection: upstream carries each plugin's `supports` list
// (stream | sync | background); here every responses-capable task plugin
// supports all three, so the client's `stream` / `background` flags decide.
export function responsesCreateMode(body) {
  const stream = body?.stream === true;
  const background = body?.background === true;
  if (stream) return 'stream';
  if (background) return 'background';
  return 'sync';
}

// Video placed in the Responses output (upstream responsesVideoText).
export function videoOutputText(url) {
  const escaped = String(url || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<video controls src="${escaped}"></video>`;
}

// ---------- Responses objects ----------

const IN_PROGRESS = 'in_progress';

function responseStatusOf(taskStatus) {
  switch (String(taskStatus || '')) {
    case TASK_STATUS.SUCCESS: return 'completed';
    case TASK_STATUS.FAILURE: return 'failed';
    case TASK_STATUS.IN_PROGRESS: return IN_PROGRESS;
    default: return 'queued';
  }
}

// Host-synthesised non-terminal snapshot (upstream PendingResponse). Anything
// that is not queued/in_progress is coerced to in_progress there; here the
// caller only asks for non-terminal tasks.
export function pendingResponsesObject({ taskId, model, createdAt = 0, background = false, taskStatus = '' }) {
  const raw = responseStatusOf(taskStatus);
  const status = raw === 'queued' || raw === IN_PROGRESS ? raw : IN_PROGRESS;
  const id = responseIdFor(taskId);
  return {
    id,
    object: 'response',
    created_at: Number(createdAt) || 0,
    status,
    background: !!background,
    completed_at: null,
    error: null,
    incomplete_details: null,
    model: String(model || ''),
    output: [],
    usage: null,
    metadata: { task_id: String(taskId), task_status: status, retrieval_path: `/v1/responses/${id}` },
  };
}

// A running Responses request in `sync` mode that outlived its wait window.
// Same id as the durable task, so GET /v1/responses/{id} keeps resolving and
// the task settles in the background (it has already been charged).
export function inProgressResponsesObject({ taskId, model, createdAt = 0, background = false }) {
  return {
    ...pendingResponsesObject({ taskId, model, createdAt, background, taskStatus: TASK_STATUS.IN_PROGRESS }),
    status: IN_PROGRESS,
    metadata: {
      task_id: String(taskId),
      task_status: IN_PROGRESS,
      retrieval_path: `/v1/responses/${responseIdFor(taskId)}`,
    },
  };
}

const ZERO_USAGE = Object.freeze({ input_tokens: 0, input_tokens_details: { cached_tokens: 0 }, output_tokens: 0, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 0 });

export function zeroResponsesUsage() {
  return { ...ZERO_USAGE, input_tokens_details: { ...ZERO_USAGE.input_tokens_details }, output_tokens_details: { ...ZERO_USAGE.output_tokens_details } };
}

// Terminal response. Host-owned identity and lifecycle fields always win
// (upstream FinalResponse); `outputs` are the rendered message contents.
export function finalResponsesObject({
  taskId, model, createdAt = 0, completedAt = 0, background = false, ok = true, text = '', error = '',
}) {
  const base = {
    id: responseIdFor(taskId),
    object: 'response',
    created_at: Number(createdAt) || 0,
    status: ok ? 'completed' : 'failed',
    background: !!background,
    completed_at: Number(completedAt) || null,
    error: ok ? null : { code: 'server_error', message: String(error || 'The task failed.') },
    incomplete_details: null,
    model: String(model || ''),
    output: [],
    usage: zeroResponsesUsage(),
    metadata: { task_id: String(taskId), task_status: ok ? 'completed' : 'failed', retrieval_path: `/v1/responses/${responseIdFor(taskId)}` },
  };
  if (ok) {
    base.output = [{
      id: `msg_${String(taskId || '').replace(/^task_/, '')}`,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: String(text || ''), annotations: [], logprobs: [] }],
    }];
  }
  return base;
}

// SSE events for a terminal response: response.created, one progress-less
// output_item.added/done pair when there is output, response.completed (or
// response.failed), then [DONE].
export function responsesStreamFrames(response) {
  const events = [];
  const send = (event, data) => events.push({ event, data });
  const created = { ...response, status: IN_PROGRESS, output: [], completed_at: null, error: null };
  if (response.status === 'completed') created.status = IN_PROGRESS;
  send('response.created', { type: 'response.created', response: created });
  if (response.status === 'completed') {
    for (const item of response.output) {
      send('response.output_item.added', { type: 'response.output_item.added', response_id: response.id, output_index: 0, item: { ...item, status: IN_PROGRESS, content: [] } });
      for (const [ci, part] of item.content.entries()) {
        send('response.content_part.added', { type: 'response.content_part.added', response_id: response.id, item_id: item.id, output_index: 0, content_index: ci, part: { type: part.type, text: '', annotations: [] } });
        send('response.output_text.delta', { type: 'response.output_text.delta', response_id: response.id, item_id: item.id, output_index: 0, content_index: ci, delta: part.text, logprobs: [] });
        send('response.output_text.done', { type: 'response.output_text.done', response_id: response.id, item_id: item.id, output_index: 0, content_index: ci, text: part.text, logprobs: [] });
        send('response.content_part.done', { type: 'response.content_part.done', response_id: response.id, item_id: item.id, output_index: 0, content_index: ci, part });
      }
      send('response.output_item.done', { type: 'response.output_item.done', response_id: response.id, output_index: 0, item });
    }
    send('response.completed', { type: 'response.completed', response });
  } else {
    send('response.failed', { type: 'response.failed', response });
  }
  return events;
}

// ---------- openai_video over task rows ----------

// openai_video request normalisation. The google plugin (and every upstream
// task plugin) accepts `input_reference` as an image URL / data URL; the
// existing video plugin rejects unknown prompt requirements but forwards
// unknown fields untouched, so the only work here is folding the multipart
// form into a JSON body (scalars as strings, seconds as a number).
export function normalizeVideoForm(fields) {
  if (!isPlainObject(fields)) return { ok: false, message: 'multipart body required' };
  const keys = Object.keys(fields);
  if (keys.length > 64) return { ok: false, message: 'too many form fields' };
  const out = {};
  for (const key of keys) {
    const value = fields[key];
    if (Array.isArray(value)) {
      if (value.length > 1) return { ok: false, message: `${key.slice(0, 40)} must be provided once` };
      out[key] = value[0];
    } else {
      out[key] = value;
    }
  }
  if (typeof out.metadata === 'string') {
    let parsed;
    try { parsed = JSON.parse(out.metadata); } catch { return { ok: false, message: 'metadata must be a JSON object string' }; }
    if (!isPlainObject(parsed)) return { ok: false, message: 'metadata must be a JSON object string' };
    out.metadata = parsed;
  }
  if (out.seconds !== undefined && out.seconds !== '') out.seconds = Number(out.seconds);
  else if (out.duration !== undefined && out.duration !== '') out.seconds = Number(out.duration);
  return { ok: true, body: out };
}

// Render a terminal task as the Responses output text. task.js can synthesize
// a nicer text per plugin (a Veo task renders a <video> element whose src is
// the gateway content route); the host default is a JSON summary, like the
// relay's offline echo, so a generic plugin still has something to show.
export function defaultResponsesText(task, { origin = '', artifacts = [] } = {}) {
  const first = (artifacts || [])[0];
  return JSON.stringify({
    object: 'task',
    task_id: task?.task_id || '',
    key: task?.platform || '',
    model: task?.model_name || '',
    status: task?.status || '',
    artifacts: first ? [`${origin || ''}/v1/tasks/${encodeURIComponent(task.task_id)}/artifacts/${encodeURIComponent(first.artifact_id)}/content`] : [],
  });
}

// Decode a query string into the fields normalizer above expects.
export function queryToFields(url) {
  const out = {};
  for (const [k, v] of url.searchParams.entries()) {
    if (out[k] === undefined) out[k] = v;
    else if (Array.isArray(out[k])) out[k].push(v);
    else out[k] = [out[k], v];
  }
  return out;
}

// Properties of a task row, parsed once.
export function taskProperties(task) {
  return safeJsonParse(task?.properties, {});
}

// Terminal-task rendering for a video: the gateway-relative content path of
// the first video artifact (never the provider URL).
export function videoContentPath(task) {
  return `/v1/videos/${encodeURIComponent(task.task_id)}/content`;
}
