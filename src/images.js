// newapi · OpenAI-compatible image generation (iteration 29)
//
// Mirrors upstream new-api:
//   relay/image_handler.go                  -> POST /v1/images/generations admission
//   relaykit/dto/openai_image.go            -> ImageRequest / MaxImageN / ImageCount
//   relaykit/dto/legacy_dalle_image.go      -> legacy DALL·E size/quality price ratio
//   service/image_billing.go                -> PrepareImageBillingForRequest (price * n)
//   setting/ratio_setting/model_ratio.go    -> defaultModelPrice (dall-e-3 / imagen / flux)
//   relay/helper/price.go                   -> fixed-price pre-consume equals settlement
//
// The Cloudflare build only spoke chat-shaped protocols (chat/completions,
// Anthropic messages, Responses, embeddings). Every image client (OpenAI SDK
// `images.generate`, LobeChat, Dify, Cherry Studio, ...) got a 404. This module
// owns request normalisation, the fixed-price plan and the deterministic local
// echo used when no upstream is configured. Keep it dependency-free and
// side-effect-free so it can be unit tested outside the Worker runtime.

import { QUOTA_PER_DOLLAR, nowSec } from './lib.js';
import { resolveModelPricing, MAX_SETTLED_QUOTA } from './model_pricing.js';

// Upstream dto.MaxImageN: without a bound a huge or wrapped-negative `n`
// overflows quota calculation into a negative charge.
export const MAX_IMAGE_N = 128;
// OpenAI accepts prompts up to 32000 characters. Anything larger is either a
// client bug or an attempt to blow the Worker's memory from a single request.
export const MAX_PROMPT_CHARS = 32000;
export const MAX_SIZE_CHARS = 32;
export const MAX_QUALITY_CHARS = 32;
// Buffered upstream bodies (b64_json can be megabytes) stay below this; larger
// responses are streamed straight through and billed from the plan. Parsing a
// JSON body costs several times its size in Worker memory, so keep this small:
// 4MB still covers a single 1024x1024 b64 PNG (~1.4-2.7MB) with room to spare.
export const MAX_IMAGE_UPSTREAM_BUFFER = 4 * 1024 * 1024;

export const IMAGE_RESPONSE_FORMATS = Object.freeze(['url', 'b64_json']);

// Deterministic 1x1 transparent PNG used by the offline echo. Local dev and
// the backtest need a valid image payload without any provider or binary dep.
export const ECHO_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=';

const isPlainObject = (o) => !!o && typeof o === 'object' && !Array.isArray(o);

function toCount(value, fallback = 1) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) return fallback;
  return Math.min(n, MAX_IMAGE_N);
}

// ---------- request validation ----------

// Normalise an OpenAI image request. Returns
//   {ok:true, model, prompt, n, size, quality, responseFormat, stream}
// or {ok:false, message}. Deliberately strict: malformed input must never
// reach an upstream and must never reserve/charge quota.
//
// `n === 0` keeps the legacy OpenAI default of one image (upstream
// ImageRequest.ImageCount treats 0 as 1); anything else outside 1..128 is
// rejected instead of being silently clamped, because a wrong `n` is a wrong
// bill either way.
export function normalizeImageRequest(body) {
  if (!isPlainObject(body)) return { ok: false, message: '请求体必须是 JSON 对象' };

  const model = typeof body.model === 'string' ? body.model.trim() : '';
  if (!model) return { ok: false, message: '缺少必填参数 model' };

  const rawPrompt = body.prompt;
  if (typeof rawPrompt !== 'string' || rawPrompt.trim() === '') {
    return { ok: false, message: '缺少必填参数 prompt（非空字符串）' };
  }
  if (rawPrompt.length > MAX_PROMPT_CHARS) {
    return { ok: false, message: `prompt 过长（最多 ${MAX_PROMPT_CHARS} 字符）` };
  }

  let n = 1;
  if (body.n !== undefined && body.n !== null) {
    if (typeof body.n !== 'number' || !Number.isInteger(body.n)) {
      return { ok: false, message: `n 必须是 1..${MAX_IMAGE_N} 的整数` };
    }
    if (body.n === 0) {
      n = 1; // legacy default
    } else if (body.n < 1 || body.n > MAX_IMAGE_N) {
      return { ok: false, message: `n 必须是 1..${MAX_IMAGE_N} 的整数` };
    } else {
      n = body.n;
    }
  }

  let size = '';
  if (body.size !== undefined && body.size !== null) {
    if (typeof body.size !== 'string') return { ok: false, message: 'size 必须是字符串' };
    size = body.size.trim().toLowerCase();
    if (size.length > MAX_SIZE_CHARS) return { ok: false, message: 'size 过长' };
    if (size !== 'auto' && !/^[1-9]\d{1,4}x[1-9]\d{1,4}$/.test(size)) {
      return { ok: false, message: 'size 格式应为 WIDTHxHEIGHT（例如 1024x1024）或 auto' };
    }
  }

  let quality = '';
  if (body.quality !== undefined && body.quality !== null) {
    if (typeof body.quality !== 'string') return { ok: false, message: 'quality 必须是字符串' };
    quality = body.quality.trim().toLowerCase();
    if (quality.length > MAX_QUALITY_CHARS) return { ok: false, message: 'quality 过长' };
  }

  let responseFormat = '';
  if (body.response_format !== undefined && body.response_format !== null) {
    if (typeof body.response_format !== 'string'
      || !IMAGE_RESPONSE_FORMATS.includes(body.response_format)) {
      return { ok: false, message: 'response_format 仅支持 url 或 b64_json' };
    }
    responseFormat = body.response_format;
  }

  let stream = false;
  if (body.stream !== undefined && body.stream !== null) {
    if (typeof body.stream !== 'boolean') return { ok: false, message: 'stream 必须是布尔值' };
    stream = body.stream;
  }

  return { ok: true, model, prompt: rawPrompt, n, size, quality, responseFormat, stream };
}

// Extract the OpenAI image-edit fields from multipart/form-data. Image/mask
// files stay in the FormData and are forwarded untouched; scalar fields are
// validated and used for pricing.
export function imageEditFields(form) {
  const get = (k) => (form && typeof form.get === 'function') ? form.get(k) : undefined;
  const rawN = get('n');
  const n = rawN === undefined || rawN === null || rawN === '' ? 1 : Number(rawN);
  return {
    model: String(get('model') || '').trim(),
    prompt: String(get('prompt') || ''),
    n,
    size: get('size') === null || get('size') === undefined ? undefined : String(get('size')),
    quality: get('quality') === null || get('quality') === undefined ? undefined : String(get('quality')),
    response_format: get('response_format') === null || get('response_format') === undefined
      ? undefined : String(get('response_format')),
    hasImage: get('image') !== null && get('image') !== undefined,
  };
}

// ---------- fixed-price billing ----------

// Legacy DALL·E size/quality multipliers. Faithful to upstream
// relaykit/dto/legacy_dalle_image.go (legacyDallePriceRatio). Non-DALL·E
// models keep ratio 1: their per-image price already encodes the size, which
// matches upstream where ImagePriceRatio is only populated for dall-e*.
export function imagePriceRatio({ model, size, quality } = {}) {
  const name = String(model || '');
  if (!name.startsWith('dall-e')) return 1;
  let sizeRatio = 1;
  switch (String(size || '')) {
    case '256x256': sizeRatio = 0.4; break;
    case '512x512': sizeRatio = 0.45; break;
    case '1024x1792':
    case '1792x1024': sizeRatio = 2; break;
    default: break;
  }
  let qualityRatio = 1;
  if (name === 'dall-e-3' && String(quality || '') === 'hd') {
    qualityRatio = 2;
    if (String(size || '') === '1024x1792' || String(size || '') === '1792x1024') {
      qualityRatio = 1.5;
    }
  }
  return sizeRatio * qualityRatio;
}

// Plan the exact charge before contacting upstream (upstream
// PrepareImageBillingForRequest reserves the effective quantity, and for
// fixed-price models the reservation equals the settlement).
//
// Only ModelPrice (quota_type=1) image models are supported. Ratio-only
// models (e.g. gpt-image-1 billed by output image tokens) need provider usage
// that this build does not parse yet; failing closed with a clear message is
// better than silently undercharging, and matches upstream's
// modelPriceNotConfiguredError shape.
export function planImageCharge({ model, size, quality, n, groupRatio = 1, cfg } = {}) {
  const count = toCount(n);
  const p = resolveModelPricing(model, cfg);
  if (!p.use_price) {
    return {
      ok: false,
      reason: 'model_price_required',
      pricing: p,
      message: `图像模型 ${String(model || '')} 未配置按次价格（ModelPrice），请管理员在 /api/option/ 设置后再调用`,
    };
  }
  const price = Number(p.model_price);
  if (!Number.isFinite(price) || price < 0) {
    return { ok: false, reason: 'model_price_invalid', pricing: p, message: '模型按次价格无效' };
  }
  const gr = Number.isFinite(Number(groupRatio)) && Number(groupRatio) >= 0
    ? Number(groupRatio) : 1;
  const ratio = imagePriceRatio({ model, size, quality });
  const raw = price * QUOTA_PER_DOLLAR * ratio * count * gr;
  let quota = Math.round(raw);
  if (raw > 0 && quota < 1) quota = 1; // billable request is never free
  if (quota > MAX_SETTLED_QUOTA) quota = MAX_SETTLED_QUOTA;
  // Per-image unit (before and after the group multiplier) for the response
  // headers and the consumption log.
  const unitQuota = Math.round(price * QUOTA_PER_DOLLAR * ratio);
  return {
    ok: true,
    quota,
    count,
    image_ratio: ratio,
    model_price: price,
    group_ratio: gr,
    unit_quota: Math.min(unitQuota, MAX_SETTLED_QUOTA),
    unit_quota_with_group: Math.min(Math.round(unitQuota * gr), MAX_SETTLED_QUOTA),
    pricing: p,
  };
}

// ---------- offline echo ----------

// Deterministic response used when no channel/env upstream is configured
// (local dev, backtest). Mirrors the chat/embeddings fallback: clearly
// labelled by the caller and billed like a real request.
export function buildLocalImageResponse({ n, responseFormat } = {}) {
  const count = toCount(n);
  const format = responseFormat === 'url' ? 'url' : (responseFormat === 'b64_json' ? 'b64_json' : 'url');
  const data = [];
  for (let i = 0; i < count; i++) {
    data.push(format === 'url'
      ? { url: `data:image/png;base64,${ECHO_PNG_BASE64}` }
      : { b64_json: ECHO_PNG_BASE64, revised_prompt: '' });
  }
  return { created: nowSec(), data };
}

// True when a 2xx upstream body is really a soft error envelope (quota
// exhausted / invalid key reported with HTTP 200). Used to avoid charging for
// a request the provider rejected.
export function imageResponseError(parsed) {
  if (!isPlainObject(parsed)) return '';
  const err = parsed.error;
  if (typeof err === 'string') return err;
  if (isPlainObject(err) && typeof err.message === 'string') return err.message;
  return '';
}
