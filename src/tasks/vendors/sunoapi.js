// newapi · GAP-033: SunoAPI task plugin (music / lyrics)
//
// Verification note: this repository has no provider account/credential for
// this vendor. Everything below is verified offline against mocked upstream
// responses only (tests/test_tasks_vendor_plugins.mjs); it is NOT proof of a
// live integration.
//
// Upstream: `plugins/tasks/sunoapi/plugin.js`, channel type 36
// (constant.ChannelTypeSunoAPI), the unofficial Suno-API project:
//
//   POST /suno/submit/MUSIC     {gpt_description_prompt | prompt+tags+title, make_instrumental, mv}
//   POST /suno/submit/LYRICS    {prompt}
//        -> {code:"success", data:"<task_id>", message}
//   GET  /suno/fetch/:task_id
//        -> {code:200, data:[{task_id, status, audio_url, image_url, video_url, ...}]}
//
// Suno queues two clips per MUSIC call; both artifacts of the finished task
// are exposed (audio + cover). Billing: ModelPrice = USD per call (one MUSIC
// call yields the vendor's standard two clips, one LYRICS call one text).
//
// Offline echo: `localArtifacts` returns the deterministic audio payload so
// the whole path is testable without the unofficial upstream.

import {
  planVendorCharge, vendorSelectOptions, upstreamArtifacts, localEchoArtifacts,
  isPlainObject, trimmed,
} from './shared.js';
import { mapUpstreamStatus } from '../protocol.js';

export const SUNOAPI_PLUGIN_KEY = 'sunoapi';
export const SUNOAPI_CHANNEL_TYPE = 36; // upstream constant.ChannelTypeSunoAPI
export const WIRE_SUNOAPI = 'sunoapi';

export const SUNOAPI_ACTIONS = Object.freeze(['generate', 'music', 'lyrics']);
export const SUNOAPI_MODELS = Object.freeze(['suno_music', 'suno_lyrics']);
const DEFAULT_MV = 'chirp-v3-0';

const BODY_FIELDS = Object.freeze([
  'gpt_description_prompt', 'prompt', 'tags', 'title', 'make_instrumental', 'mv',
  'negative_tags', 'continue_at', 'continue_clip_id', 'infill_start_s', 'infill_end_s',
]);

export function normalizeSunoRequest(body, { action: requested = 'generate' } = {}) {
  if (!isPlainObject(body)) return { ok: false, message: '请求体必须是 JSON 对象' };
  if (!SUNOAPI_ACTIONS.includes(requested)) {
    return { ok: false, message: `不支持的任务动作: ${String(requested)}` };
  }
  const model = trimmed(body.model) || 'suno_music';
  if (!SUNOAPI_MODELS.includes(model)) {
    return { ok: false, message: `不支持的 model: ${model}（支持 ${SUNOAPI_MODELS.join(' / ')}）` };
  }

  let action;
  if (requested === 'generate') action = model === 'suno_lyrics' ? 'lyrics' : 'music';
  else action = requested;
  if (action === 'music' && model !== 'suno_music') {
    return { ok: false, message: 'music 动作需要 model=suno_music' };
  }
  if (action === 'lyrics' && model !== 'suno_lyrics') {
    return { ok: false, message: 'lyrics 动作需要 model=suno_lyrics' };
  }

  const prompt = typeof body.prompt === 'string' ? body.prompt : '';
  const description = typeof body.gpt_description_prompt === 'string' ? body.gpt_description_prompt : '';
  if (action === 'lyrics' && !prompt.trim()) return { ok: false, message: '歌词生成需要 prompt（非空字符串）' };
  if (action === 'music' && !prompt.trim() && !description.trim()) {
    return { ok: false, message: '音乐生成需要 prompt 或 gpt_description_prompt' };
  }
  if (prompt.length > 5000 || description.length > 5000) {
    return { ok: false, message: 'prompt / gpt_description_prompt 过长（最多 5000 字符）' };
  }
  if (body.make_instrumental !== undefined && typeof body.make_instrumental !== 'boolean') {
    return { ok: false, message: 'make_instrumental 必须是布尔值' };
  }

  const fields = {};
  for (const key of BODY_FIELDS) {
    if (body[key] === undefined || body[key] === null) continue;
    fields[key] = body[key];
  }
  fields.make_instrumental = body.make_instrumental === true;
  if (action === 'music' && !trimmed(fields.mv)) fields.mv = DEFAULT_MV;
  if (action === 'lyrics') {
    delete fields.make_instrumental;
    delete fields.mv;
  }

  return {
    ok: true,
    action,
    model,
    prompt,
    clips: action === 'lyrics' ? 1 : 2,
    fields,
  };
}

export function sunoPlan({ norm, groupRatio, cfg }) {
  return planVendorCharge({
    model: norm.model,
    units: 1,
    groupRatio,
    cfg,
    note: `Suno: ${norm.action === 'lyrics' ? '歌词 1 篇' : '音乐 1 次（含 2 首）'}`,
    unit: '按次',
  });
}

export function buildSunoSubmit({ norm }) {
  return {
    path: `/suno/submit/${norm.action === 'lyrics' ? 'LYRICS' : 'MUSIC'}`,
    body: norm.fields,
  };
}

function sunoDataList(payload) {
  const data = payload?.data;
  if (Array.isArray(data)) return data.filter(isPlainObject);
  if (isPlainObject(data)) return [data];
  return [];
}

function sunoCodeOk(code) {
  return code === 200 || code === '200' || code === 'success' || code === undefined || code === null || code === '';
}

export function parseSunoSubmit(payload) {
  const data = payload?.data;
  if (!sunoCodeOk(payload?.code)) {
    const error = trimmed(payload?.message) || `suno submit failed (code ${payload?.code})`;
    return { id: '', status: 'FAILURE', progress: null, error, urls: [], softError: error };
  }
  const id = typeof data === 'string' ? trimmed(data) : trimmed(isPlainObject(data) && data.task_id);
  return {
    id,
    status: 'SUBMITTED',
    progress: null,
    error: id ? '' : (trimmed(payload?.message) || 'suno 未返回 task_id'),
    urls: [],
    softError: '',
  };
}

const SUNO_EXTRA_STATUS = Object.freeze({
  generating: 'IN_PROGRESS',
  complete: 'SUCCESS',
  completed: 'SUCCESS',
  error: 'FAILURE',
});

function sunoStatus(word) {
  const key = trimmed(word).toLowerCase();
  if (SUNO_EXTRA_STATUS[key]) return SUNO_EXTRA_STATUS[key];
  const mapped = mapUpstreamStatus(key);
  if (mapped === 'QUEUED') return 'SUBMITTED';
  return mapped;
}

// A finished music task carries audio_url; the poll answer is a one-element
// list per task id.
export function parseSunoPoll(payload) {
  if (!sunoCodeOk(payload?.code)) {
    const error = trimmed(payload?.message) || `suno fetch failed (code ${payload?.code})`;
    return { id: '', status: 'FAILURE', progress: null, error, urls: [], softError: '' };
  }
  const items = sunoDataList(payload);
  if (!items.length) return { id: '', status: '', progress: null, error: '', urls: [], softError: '' };
  const item = items[0];
  const hasAudio = !!trimmed(item.audio_url);
  let status = sunoStatus(item.status);
  if (!status && hasAudio) status = 'SUCCESS';
  const urls = [];
  for (const key of ['audio_url', 'video_url']) {
    const url = trimmed(item[key]);
    if (url && /^https?:\/\//i.test(url) && !urls.includes(url)) urls.push(url);
  }
  const cover = trimmed(item.image_url);
  return {
    id: trimmed(item.task_id),
    status,
    progress: null,
    error: status === 'FAILURE'
      ? (trimmed(item.fail_reason) || trimmed(item.error) || 'suno task failed')
      : '',
    urls: status === 'SUCCESS' ? urls : [],
    coverUrl: status === 'SUCCESS' && /^https?:\/\//i.test(cover) ? cover : '',
    softError: '',
  };
}

export function sunoArtifacts({ parsed }) {
  const audio = upstreamArtifacts(
    (Array.isArray(parsed?.urls) ? parsed.urls : []).filter((u) => !/\.(mp4|webm)(\?|$)/i.test(u)),
    { kind: 'audio', contentType: 'audio/mpeg', filename: 'audio.mp3', authRequired: 0 },
  );
  if (audio.length) return audio;
  // Video-clip fallback (SunoAPI also returns video_url for some models).
  const videos = upstreamArtifacts(Array.isArray(parsed?.urls) ? parsed.urls : [], { authRequired: 0 });
  if (videos.length) return videos;
  const covers = parsed?.coverUrl
    ? upstreamArtifacts([parsed.coverUrl], { kind: 'image', contentType: 'image/png', filename: 'cover.png', authRequired: 0 })
    : [];
  return covers;
}

export const SUNOAPI_TASK_PLUGIN = Object.freeze({
  key: SUNOAPI_PLUGIN_KEY,
  actions: SUNOAPI_ACTIONS,
  normalize: (body, ctx) => normalizeSunoRequest(body, { action: ctx?.action }),
  plan: (args) => sunoPlan(args),
  selectOptions: () => vendorSelectOptions(SUNOAPI_CHANNEL_TYPE),
  wireFor: () => WIRE_SUNOAPI,
  buildSubmit: (args) => buildSunoSubmit(args),
  pollPath: ({ upstreamTaskId }) => `/suno/fetch/${encodeURIComponent(upstreamTaskId)}`,
  parseSubmit: (payload) => parseSunoSubmit(payload),
  parsePoll: (payload) => parseSunoPoll(payload),
  artifactsFor: (args) => sunoArtifacts(args),
  localArtifacts: () => localEchoArtifacts('audio/mpeg'),
  properties: (norm) => ({
    prompt: String(norm.prompt || '').slice(0, 2000),
    action: norm.action,
    clips: norm.clips,
  }),
  logLabel: 'sunoapi',
  channelTypes: Object.freeze([SUNOAPI_CHANNEL_TYPE]),
  models: SUNOAPI_MODELS,
});
