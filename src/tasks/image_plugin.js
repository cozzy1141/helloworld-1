// newapi · GAP-003: openai_image task plugin (Images API claimed by a plugin)
//
// Upstream new-api registers `POST /v1/images/generations` and
// `POST /v1/images/edits` as host protocol `openai_image`
// (pkg/jsplugin/routing.go hostProtocols, controller/plugin_protocol_image.go)
// when a task plugin claims the model; unclaimed models fall back to the
// ordinary image relay. The Images API is synchronous on the client side: the
// host submits a durable task, polls it inside the request until it is
// terminal (or the protocol timeout), and renders the OpenAI image response
// from the terminal task (upstream render hook / response_format inlining).
//
// This module is the plugin: request validation, per-image billing (reusing
// src/images.js so a claimed model bills exactly like the relay it displaced),
// the upstream submit for an OpenAI-compatible image gateway, and the image
// response renderer (url or b64_json).

import {
  normalizeImageRequest, imageEditFields, planImageCharge, imageResponseError, MAX_IMAGE_UPSTREAM_BUFFER,
} from '../images.js';
import { resolveModelPricing, lookupRatio } from '../model_pricing.js';
import { TASK_STATUS } from './protocol.js';
import { WIRE_OPENAI_IMAGES } from './wire.js';
import { ECHO_PNG_BASE64 } from '../images.js';

export const IMAGE_PLUGIN_KEY = 'openai_image';
export const IMAGE_ACTIONS = Object.freeze(['generate', 'edit']);

// Upstream image wire paths (OpenAI Images API on the provider).
export const IMAGE_WIRE_PATHS = Object.freeze({
  generate: '/v1/images/generations',
  edit: '/v1/images/edits',
});

export function imageWirePath(action) {
  return IMAGE_WIRE_PATHS[action] || IMAGE_WIRE_PATHS.generate;
}

// Normalise a create call. `input` is either the parsed JSON body (generate)
// or, for an edit upload, the raw multipart body already read into memory:
//   {multipart:true, body:Uint8Array, contentType, fields, files:[{field,name,type,bytes}]}
// Reuses src/images.js validation so the claimed path and the relay agree.
export function normalizeImageTask(action, input) {
  if (action === 'edit' && input && input.multipart) return normalizeImageEditTask(input);
  const norm = normalizeImageRequest(input);
  if (!norm.ok) return norm;
  const model = norm.model;
  return {
    ok: true,
    action,
    model,
    prompt: norm.prompt,
    n: norm.n,
    size: norm.size,
    quality: norm.quality,
    response_format: norm.responseFormat,
  };
}

function normalizeImageEditTask(input) {
  const fields = input.fields || {};
  const merged = {
    model: fields.model,
    prompt: fields.prompt,
    n: fields.n === undefined || fields.n === '' ? undefined : Number(fields.n),
    size: fields.size,
    quality: fields.quality,
    response_format: fields.response_format,
  };
  if (typeof merged.n === 'number' && String(merged.n) !== String(fields.n).trim()) {
    return { ok: false, message: `n 必须是 1..128 的整数` };
  }
  const norm = normalizeImageRequest(merged);
  if (!norm.ok) return norm;
  const files = Array.isArray(input.files) ? input.files : [];
  if (!files.some((f) => f.field === 'image')) return { ok: false, message: '缺少必填文件 image' };
  if (files.some((f) => f.field !== 'image' && f.field !== 'mask')) {
    return { ok: false, message: '只支持 image / mask 文件字段' };
  }
  if (files.filter((f) => f.field === 'image').length > 16) return { ok: false, message: 'image 文件过多（最多 16 个）' };
  return {
    ok: true,
    action: 'edit',
    model: norm.model,
    prompt: norm.prompt,
    n: norm.n,
    size: norm.size,
    quality: norm.quality,
    response_format: norm.responseFormat,
    files,
  };
}

// Default per-image prices (USD) for claimed gpt-image-* models when the
// administrator set no ModelPrice. gpt-image-1 medium 1024x1024 ~ $0.042;
// gpt-image-1-mini ~ $0.007. The shared catalog cannot be edited this
// iteration (see report); these are merged into a copy of `cfg` for the words
// the image relay keeps: claimed models bill through the same planImageCharge.
export const DEFAULT_IMAGE_TASK_PRICES = Object.freeze({
  'gpt-image-1': 0.042,
  'gpt-image-1-mini': 0.007,
  'gpt-image-1.5': 0.042,
});

export function planImageTaskCharge({ norm, groupRatio, cfg }) {
  let effective = cfg;
  const p = resolveModelPricing(norm.model, cfg);
  if (!p.use_price) {
    const hit = lookupRatio(DEFAULT_IMAGE_TASK_PRICES, norm.model);
    if (hit.found) {
      effective = { ...(cfg || {}), maps: { ...(cfg?.maps || {}), ModelPrice: { ...(cfg?.maps?.ModelPrice || {}), [norm.model]: Number(hit.value) } } };
    }
  }
  const plan = planImageCharge({
    model: norm.model, size: norm.size, quality: norm.quality, n: norm.n, groupRatio, cfg: effective,
  });
  return plan.ok ? { ...plan, note: `图像: ${plan.count}张` } : plan;
}

// ---------- upstream wire ----------

// Only OpenAI-compatible channels speak the Images API (Sora and the other
// native task channels do not).
export function imageChannelSelectOptions() {
  return {};
}

// Multipart bytes for the upstream edit call: the caller's original body is
// forwarded untouched (model mapping aside), like the image relay does.
export function imageEditBody(input, upstreamModel) {
  const parts = [];
  for (const [name, value] of Object.entries(input.fields || {})) {
    if (name === 'model') continue;
    parts.push({ name, field: name, value: String(value) });
  }
  parts.push({ name: 'model', field: 'model', value: String(upstreamModel) });
  const files = (input.files || []).map((f) => ({
    name: f.name || f.field, field: f.field, bytes: f.bytes, type: f.type || 'application/octet-stream', filename: f.filename || f.field,
  }));
  return buildMultipartBody(parts, files);
}

function sanitizeFilename(name) {
  return String(name || 'file').replace(/["\r\n\\]/g, '_').slice(0, 120);
}

// Minimal multipart/form-data encoder over Uint8Array.
export function buildMultipartBody(fields, files, boundary) {
  const b = boundary || `----newapi${crypto.getRandomValues(new Uint32Array(4)).reduce((s, x) => s + x.toString(16).padStart(8, '0'), '')}`;
  const enc = new TextEncoder();
  const chunks = [];
  for (const f of fields) {
    chunks.push(enc.encode(`--${b}\r\nContent-Disposition: form-data; name="${sanitizeFilename(f.name)}"\r\n\r\n${f.value}\r\n`));
  }
  for (const f of files) {
    chunks.push(enc.encode(`--${b}\r\nContent-Disposition: form-data; name="${sanitizeFilename(f.field)}"; filename="${sanitizeFilename(f.filename)}"\r\nContent-Type: ${f.type || 'application/octet-stream'}\r\n\r\n`));
    chunks.push(f.bytes instanceof Uint8Array ? f.bytes : enc.encode(String(f.bytes)));
    chunks.push(enc.encode('\r\n'));
  }
  chunks.push(enc.encode(`--${b}--\r\n`));
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return { body: out, contentType: `multipart/form-data; boundary=${b}` };
}

export function buildImageSubmit({ action, norm, body, upstreamModel, editInput }) {
  if (action === 'edit') {
    const m = imageEditBody(editInput || body || {}, upstreamModel);
    return { path: imageWirePath('edit'), body: m.body, contentType: m.contentType };
  }
  const payload = { ...(body || {}), model: upstreamModel };
  return { path: imageWirePath('generate'), body: payload, contentType: 'application/json' };
}

// A 2xx image response is terminal by definition: data[] with an image each.
// Returns {urls:[...]} (url or data URL) or {error}. Items the gateway cannot
// serve back (only b64_json, no channel to fetch) are dropped by the view.
export function parseImageSubmitResult(payload) {
  const soft = imageResponseError(payload);
  if (soft) return { error: soft };
  const data = Array.isArray(payload?.data) ? payload.data : null;
  if (!data) return { error: 'upstream returned no image data' };
  const images = data.slice(0, 128).map((item) => {
    if (!item || typeof item !== 'object') return null;
    const url = typeof item.url === 'string' ? item.url.trim() : '';
    const b64 = typeof item.b64_json === 'string' ? item.b64_json : '';
    if (!url && !b64) return null;
    return {
      url: /^https?:\/\//i.test(url) ? url : '',
      data_url: url.startsWith('data:') ? url : (b64 ? `data:image/png;base64,${b64}` : ''),
      revised_prompt: typeof item.revised_prompt === 'string' ? item.revised_prompt : undefined,
    };
  }).filter(Boolean);
  if (!images.length) return { error: 'upstream returned no image data' };
  return { images };
}

// ---------- client view ----------

const PNG_SIG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function sniffImageType(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  if (b.length >= 8 && PNG_SIG.every((x, i) => b[i] === x)) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
    && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return 'image/png';
}

export function utf8ToBase64(bytes) {
  let s = '';
  for (const x of bytes) s += String.fromCharCode(x);
  return btoa(s);
}

// OpenAI Images API response (upstream: `{created, data:[{url}|{b64_json}]}`).
//   renderer(spec) -> spec for one artifact:
//     {url}             provider URL
//     {b64_json}        inlined bytes
//     {error:'...'}     dropped, caller decides whether that is fatal
//   spec = artifact object, or {missing:true} when the channel is gone.
export async function renderImageResponse(task, {
  responseFormat = 'url', renderer, maxInlineBytes = MAX_IMAGE_UPSTREAM_BUFFER,
} = {}) {
  const artifacts = Array.isArray(task.artifacts) ? task.artifacts : [];
  const out = [];
  for (const artifact of artifacts) {
    const inline = String(artifact.inline_data || '');
    let source = null;
    let revised;
    if (inline.startsWith('data:')) {
      source = { data_url: inline };
    } else if (inline) {
      source = { b64_json: inline };
    } else {
      const spec = await renderer(artifact);
      if (spec && !spec.error) {
        if (spec.bytes) source = { bytes: spec.bytes };
        else if (spec.data_url) source = { data_url: spec.data_url };
        else if (spec.url) source = { url: spec.url };
        revised = spec.revised_prompt;
      }
    }
    // An unreachable provider file with no fallback is skipped (upstream logs
    // a warning and returns the images it could render).
    if (!source) continue;
    const entry = {};
    if (source.bytes) {
      if (source.bytes.length > maxInlineBytes) {
        if (responseFormat === 'b64_json') continue;
      } else {
        entry.b64_json = utf8ToBase64(source.bytes);
      }
    } else if (source.data_url) {
      entry.b64_json = source.data_url.slice(source.data_url.indexOf(',') + 1);
    } else if (source.b64_json) {
      entry.b64_json = source.b64_json;
    } else if (responseFormat === 'b64_json') {
      const dl = await renderer({ ...artifact, inline: true });
      if (!dl || dl.error || !dl.bytes || dl.bytes.length > maxInlineBytes) continue;
      entry.b64_json = utf8ToBase64(dl.bytes);
    } else {
      entry.url = source.url;
    }
    if (revised !== undefined) entry.revised_prompt = revised;
    out.push(entry);
  }
  const created = Number(task.created_at) || Number(task.submit_time) || 0;
  if (!out.length) return { ok: false, error: '图像已生成，但暂时无法取回，请稍后重试' };
  return { ok: true, response: { created, data: out } };
}

export function imageResponseFormatOf(norm) {
  return norm && norm.response_format === 'b64_json' ? 'b64_json' : 'url';
}

export const IMAGE_TASK_PLUGIN = Object.freeze({
  key: IMAGE_PLUGIN_KEY,
  actions: IMAGE_ACTIONS,
  synchronous: true,
  defaults: Object.freeze({ generate: 'generate', edit: 'edit' }),
  normalize: (body, ctx = {}) => normalizeImageTask(ctx.action || 'generate', body),
  plan: ({ norm, groupRatio, cfg }) => planImageTaskCharge({ norm, groupRatio, cfg }),
  wireFor: () => WIRE_OPENAI_IMAGES,
  artifactsFor: () => [], // terminal synchronously: the images are in `data`
  buildSubmit: (args) => buildImageSubmit(args),
  // The Images API answers with the images themselves: a 2xx body is terminal.
  parseSubmit: (payload) => parseImageSubmitResult(payload),
  pollPath: () => '',
  properties: (norm) => ({
    prompt: String(norm.prompt || '').slice(0, 2000),
    n: norm.n,
    size: norm.size || '',
    quality: norm.quality || '',
    response_format: norm.response_format || '',
    files: (norm.files || []).map((f) => f.field).join(','),
  }),
  // Offline echo: the same deterministic 1x1 PNG as /v1/images/generations.
  localArtifacts: (job = {}) => {
    const n = Math.max(1, Math.min(128, Number(job.properties?.n) || 1));
    return Array.from({ length: n }, (_, i) => ({
      kind: 'image', content_type: 'image/png', filename: `image${i ? `-${i + 1}` : ''}.png`,
      url: '', auth_required: 0, inline_data: ECHO_PNG_BASE64, size_bytes: 0,
    }));
  },
  logLabel: 'image',
});

export { imageEditFields, TASK_STATUS };
