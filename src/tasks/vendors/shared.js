// newapi · GAP-033: shared helpers for the bundled vendor task plugins
//
// Upstream new-api ships one task plugin per vendor under `plugins/tasks/<key>/`
// (alibaba, doubao, hailuo, jimeng, kling, sora, sunoapi, vidu, xai, google,
// vertex-ai). This build already had `openai_video` (Sora wire), `openai_image`
// and `google_veo`; the eight vendor plugins in this directory fill the P0 gap
// from `reports/newapi-gap-frontend-backend-20261214.md` §6.
//
// They plug into the SAME engine contract as the existing three plugins
// (src/tasks/service.js): normalize / plan / selectOptions / wireFor /
// buildSubmit / pollPath / artifactsFor / localArtifacts / properties /
// logLabel. Two optional, additive members are used by vendors whose wire
// differs from the OpenAI shape (documented in the report):
//
//   buildSubmit  may additionally return {method, headers, auth} and may be
//                async (Kling JWT, Jimeng V4 signature);
//   parseSubmit / parsePoll / pollRequest / async artifactsFor
//                describe the vendor's own envelope, because e.g. DashScope
//                nests the task under `output` and MiniMax needs a second
//                `/v1/files/retrieve` call to turn `file_id` into a URL.
//
// The engine treats every one of them as optional, so `openai_video`,
// `openai_image` and `google_veo` keep their existing (sync, GET-poll,
// generic-parse) behaviour byte for byte.
//
// Prices are NOT invented here. Upstream plugins bill provider "credits"/"units"
// whose USD value is a commercial term; this build therefore requires the
// administrator to set `ModelPrice` (USD per call or per second) exactly like
// `openai_video` does for models outside its default table. An unconfigured
// model fails closed before a wallet reservation.

import { QUOTA_PER_DOLLAR } from '../../lib.js';
import { MAX_SETTLED_QUOTA, resolveModelPricing } from '../../model_pricing.js';
import {
  TASK_STATUS, WIRE_LOCAL, mapUpstreamStatus, bytesToBase64, ECHO_MP4_BYTES,
} from '../protocol.js';

export const MAX_TASK_PROMPT_CHARS = 32000;
export const DEFAULT_GROUP_RATIO = 1;

export function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function trimmed(v) {
  return typeof v === 'string' ? v.trim() : '';
}

// Second argument the caller may use for a duration. Upstream plugins accept
// `seconds` (OpenAI videos) and `duration` (vendor native); both are accepted
// here, `seconds` wins.
export function parseSeconds(raw, { min = 1, max = 30, allowAuto = false } = {}) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: 0 };
  if (allowAuto && raw === -1) return { ok: true, value: -1 };
  const n = typeof raw === 'number' ? raw
    : (typeof raw === 'string' && /^-?\d{1,4}$/.test(raw.trim()) ? Number(raw.trim()) : NaN);
  if (!Number.isInteger(n) || n < min || n > max) return { ok: false };
  return { ok: true, value: n };
}

// "1280x720" -> { width, height, ratio: "16:9" } (nearest listed ratio).
export function sizeToRatio(size, ratios) {
  const m = /^(\d{2,5})x(\d{2,5})$/i.exec(trimmed(size));
  if (!m) return '';
  const w = Number(m[1]);
  const h = Number(m[2]);
  if (!(w > 0 && h > 0) || !Array.isArray(ratios) || !ratios.length) return '';
  let best = ratios[0];
  let distance = Infinity;
  for (const r of ratios) {
    const [rw, rh] = r.split(':').map(Number);
    const d = Math.abs(Math.log(w / h) - Math.log(rw / rh));
    if (d < distance) { distance = d; best = r; }
  }
  return best;
}

export function videoUrlsFrom(...values) {
  const out = [];
  for (const value of values) {
    if (typeof value === 'string') {
      const url = value.trim();
      if (/^https?:\/\//i.test(url) && !out.includes(url)) out.push(url);
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        const url = isPlainObject(item) ? trimmed(item.url || item.video_url || item.watermarked_url) : '';
        if (url && /^https?:\/\//i.test(url) && !out.includes(url)) out.push(url);
      }
    }
  }
  return out;
}

// Every vendor plugin's plan() delegates here: administrator ModelPrice first,
// fail closed otherwise (mirrors src/video/video.js::planVideoCharge).
export function planVendorCharge({
  model, units = 1, groupRatio = 1, cfg, note = '', unit = '',
} = {}) {
  const pricing = resolveModelPricing(model, cfg);
  if (!pricing.use_price) {
    return {
      ok: false,
      reason: 'model_price_required',
      code: 'MODEL_PRICE_NOT_CONFIGURED',
      message: `任务模型 ${String(model || '')} 未配置按次价格（ModelPrice），请管理员在 /api/option/ 设置后再调用`,
    };
  }
  const price = Number(pricing.model_price);
  if (!Number.isFinite(price) || price < 0) {
    return {
      ok: false, reason: 'model_price_invalid', code: 'MODEL_PRICE_NOT_CONFIGURED', message: '模型按次价格无效',
    };
  }
  const gr = Number.isFinite(Number(groupRatio)) && Number(groupRatio) >= 0 ? Number(groupRatio) : DEFAULT_GROUP_RATIO;
  const count = Number.isFinite(Number(units)) && Number(units) > 0 ? Number(units) : 1;
  const raw = price * QUOTA_PER_DOLLAR * count * gr;
  let quota = Math.round(raw);
  if (raw > 0 && quota < 1) quota = 1;
  if (quota > MAX_SETTLED_QUOTA) quota = MAX_SETTLED_QUOTA;
  return {
    ok: true,
    quota,
    model_price: price,
    price_source: 'option',
    units: count,
    group_ratio: gr,
    note: note || `任务: ${unit || '按次'}`,
  };
}

export function vendorStatus(word) {
  const mapped = mapUpstreamStatus(word);
  return mapped || '';
}

export function vendorSelectOptions(channelType) {
  return { types: [Number(channelType)] };
}

// Artifacts that live behind the channel key: the download is proxied by the
// gateway (src/tasks/service.js::openArtifactContent).
export function upstreamArtifacts(urls, {
  kind = 'video', contentType = 'video/mp4', filename = 'video.mp4', authRequired = 1,
} = {}) {
  const list = Array.isArray(urls) ? urls.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u)) : [];
  return list.slice(0, 4).map((url, i) => ({
    kind,
    content_type: contentType,
    filename: i ? filename.replace(/(\.[a-z0-9]+)$/i, `-${i + 1}$1`) : filename,
    url,
    auth_required: authRequired ? 1 : 0,
    inline_data: '',
    size_bytes: 0,
  }));
}

// Deterministic offline echo, same contract as the existing plugins: a
// completed task with downloadable bytes so local dev/backtest needs no
// provider. `contentType` selects the asset family of the vendor.
export function localEchoArtifacts(contentType = 'video/mp4') {
  const audio = contentType.startsWith('audio/');
  const bytes = audio ? ECHO_MP3_BYTES : ECHO_MP4_BYTES;
  const filename = audio ? 'audio.mp3' : 'video.mp4';
  return [{
    kind: audio ? 'audio' : 'video',
    content_type: contentType,
    filename,
    url: '',
    auth_required: 0,
    inline_data: bytesToBase64(bytes),
    size_bytes: bytes.length,
  }];
}

// Minimal ID3v2 header (10 bytes) as a recognisable audio echo payload.
export const ECHO_MP3_BYTES = Uint8Array.of(
  0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
);

export function base64url(bytes) {
  const bin = typeof bytes === 'string' ? bytes : String.fromCharCode(...bytes);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// JSON body of a JWT segment.
export function jwtSegment(value) {
  return base64url(new TextEncoder().encode(JSON.stringify(value)));
}

export function base64urlJson(value) {
  return base64url(new TextEncoder().encode(JSON.stringify(value)));
}

export async function hmacSha256(keyBytes, messageBytes) {
  const key = await crypto.subtle.importKey(
    'raw', keyBytes instanceof Uint8Array ? keyBytes : new TextEncoder().encode(String(keyBytes)),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, messageBytes));
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// HS256 JWT (Kling signs every request with ak|sk -> JWT).
export async function jwtHS256(payload, secret) {
  const head = jwtSegment({ alg: 'HS256', typ: 'JWT' });
  const body = jwtSegment(payload);
  const signature = await hmacSha256(
    new TextEncoder().encode(String(secret)),
    new TextEncoder().encode(`${head}.${body}`),
  );
  return `${head}.${body}.${base64url(signature)}`;
}

export { TASK_STATUS, WIRE_LOCAL };
