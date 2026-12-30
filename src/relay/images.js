// GAP-054 · POST /v1/images/generations and /v1/images/edits.
// Fixed per-image pricing, oversized b64_json streaming and multipart edits;
// channel/key/quota/logging come from relay/pipeline.js.
import { json } from '../lib.js';
import * as pricing from '../model_pricing.js';
import { REQUEST_ID_HEADER, upstreamRequestIdFromHeaders } from '../request_id.js';
import {
  normalizeImageRequest, planImageCharge, buildLocalImageResponse, imageResponseError,
  imageEditFields, MAX_IMAGE_UPSTREAM_BUFFER,
} from '../images.js';
import {
  relayJsonError, relayLogDetail, relayUpstreamErrorResponse, runRelayPipeline,
} from './pipeline.js';
import { relayFetch } from './http.js';

function imagePlan({ model, norm, groupCtx, pricingCfg, headers }) {
  const plan = planImageCharge({
    model, size: norm.size, quality: norm.quality, n: norm.n,
    groupRatio: groupCtx.ratio, cfg: pricingCfg,
  });
  if (!plan.ok) {
    return {
      ok: false, status: 400, message: plan.message,
      type: 'invalid_request_error', code: 'MODEL_PRICE_NOT_CONFIGURED',
    };
  }
  headers['x-newapi-image-count'] = String(plan.count);
  headers['x-newapi-image-unit-quota'] = String(plan.unit_quota_with_group);
  headers['x-newapi-image-quota'] = String(plan.quota);
  return { ok: true, quota: plan.quota, plan };
}

export async function handleImages(request, env, headers, token, user, pricingCfg, groupCtx, rateLease, { deniesModel } = {}) {
  // Iteration 26: the correlation id lives on the shared response headers; the
  // provider echo is captured per upstream call below.
  const imgErr = (message, status, type = 'invalid_request_error', code) =>
    relayJsonError(headers, message, status, type, code);

  const body = await request.json().catch(() => null);
  // Validate model/prompt/n/size/quality/response_format before touching the
  // wallet or an upstream: a malformed request must never cost the user.
  const norm = normalizeImageRequest(body);
  if (!norm.ok) {
    await rateLease?.fail();
    return imgErr(norm.message, 400);
  }
  const model = norm.model;
  if (!pricing.isKnownModel(model, pricingCfg)) {
    await rateLease?.fail();
    return imgErr(`unknown model: ${model}`, 400);
  }
  if (deniesModel(model)) {
    await rateLease?.fail();
    return imgErr('model not allowed for this token', 403, 'permission_error');
  }

  const p = await runRelayPipeline({
    env, token, user, model, body, pricingCfg, groupCtx, rateLease, headers,
    logRequest: request, protocol: 'openai', label: 'image', fixedQuota: true,
    plan: (ctx) => imagePlan({ model, norm, groupCtx, pricingCfg, headers }),
    costFor: (ctx) => ctx.plan.plan.quota,
    promptTokens: Math.max(1, Math.ceil(norm.prompt.length / 4)),
    completionTokens: 0,
    logDetail: (ctx, note) => relayLogDetail({
      model, channelLabel: ctx.channelLabel, group: groupCtx.group, ratio: groupCtx.ratio,
      segments: [
        `尺寸: ${norm.size || 'default'}`, `质量: ${norm.quality || 'standard'}`,
        `图像: ${ctx.plan.plan.count}张`,
      ],
      keyNote: ctx.keyNote, note,
    }),
  });
  if (!p.ok) {
    await rateLease?.fail();
    return imgErr(p.message, p.status, p.type, p.code);
  }
  const {
    channel, upstream, upstreamModel, upstreamKey, channelLabel,
    relayMeta, releaseReservation, bill: pipelineBill,
  } = p;
  // Historical image/audio bill(note, success) signature, mapped onto the
  // shared bill(usage, success, note).
  const bill = (note = '', success = true) => pipelineBill(undefined, success, note);
  const plan = p.plan.plan;

  // ---------------- upstream passthrough ----------------
  if (upstream) {
    let r;
    try {
      r = await relayFetch(`${upstream.replace(/\/$/, '')}/v1/images/generations`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${upstreamKey}`,
        },
        // Send the normalised count: `n=0` (legacy) bills one image, so the
        // provider must render exactly one, never zero or an implicit default.
        body: JSON.stringify({ ...body, model: upstreamModel, n: plan.count }),
      }, { env });
      relayMeta.upstreamRequestId = upstreamRequestIdFromHeaders(r.headers);
    } catch (e) {
      await releaseReservation();
      await rateLease?.fail();
      return imgErr('upstream error: ' + String(e.message || e), 502, 'api_error');
    }

    if (!r.ok) {
      const text = await r.text().catch(() => '');
      await releaseReservation();
      await rateLease?.fail();
      return relayUpstreamErrorResponse(headers, r, text);
    }

    const contentType = r.headers.get('content-type') || 'application/json';
    const declaredLen = Number(r.headers.get('content-length') || 0);
    // b64_json payloads can be huge. Stream oversized responses straight
    // through (billing is already deterministic); small ones are inspected for
    // a 200 + error envelope so a rejected request is never charged.
    if (r.body && (!(declaredLen > 0) || declaredLen > MAX_IMAGE_UPSTREAM_BUFFER)) {
      await bill();
      return new Response(r.body, { status: 200, headers: { ...headers, 'content-type': contentType } });
    }
    const raw = await r.text();
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { /* non-JSON 2xx: passthrough */ }
    const softError = imageResponseError(parsed);
    if (softError) {
      await releaseReservation();
      await rateLease?.fail();
      return new Response(raw, { status: 200, headers: { ...headers, 'content-type': contentType } });
    }
    await bill();
    return new Response(raw, { status: 200, headers: { ...headers, 'content-type': contentType } });
  }

  // ---------------- offline deterministic echo ----------------
  const local = buildLocalImageResponse({ n: plan.count, responseFormat: norm.responseFormat });
  await bill(' | 离线回显');
  return json(local, 200, headers);
}

export async function handleImageEdits(request, env, headers, token, user, pricingCfg, groupCtx, rateLease, { deniesModel } = {}) {
  const imgErr = (message, status, type = 'invalid_request_error', code) =>
    relayJsonError(headers, message, status, type, code);

  let form;
  try { form = await request.formData(); } catch { form = null; }
  if (!form) {
    await rateLease?.fail();
    return imgErr('请求体必须是 multipart/form-data', 400);
  }
  const fields = imageEditFields(form);
  if (!fields.hasImage) {
    await rateLease?.fail();
    return imgErr('缺少必填文件 image', 400);
  }
  const norm = normalizeImageRequest(fields);
  if (!norm.ok) {
    await rateLease?.fail();
    return imgErr(norm.message, 400);
  }
  const model = norm.model;
  if (!pricing.isKnownModel(model, pricingCfg)) {
    await rateLease?.fail();
    return imgErr(`unknown model: ${model}`, 400);
  }
  if (deniesModel(model)) {
    await rateLease?.fail();
    return imgErr('model not allowed for this token', 403, 'permission_error');
  }

  const p = await runRelayPipeline({
    env, token, user, model, body: fields, reserveBody: fields,
    pricingCfg, groupCtx, rateLease, headers, logRequest: request,
    protocol: 'openai', label: 'image edit', fixedQuota: true,
    requireUpstream: true, poolCheck: false,
    plan: (ctx) => imagePlan({ model, norm, groupCtx, pricingCfg, headers }),
    costFor: (ctx) => ctx.plan.plan.quota,
    promptTokens: 0, completionTokens: 0,
    // Image edits kept a distinct field order in its consume log.
    logDetail: (ctx, note) =>
      `模型: ${model} | 协议: images/edits | 渠道: ${ctx.channelLabel}`
      + ` | 分组: ${groupCtx.group}(x${groupCtx.ratio}) | 图像: ${ctx.plan.plan.count}张`
      + ctx.keyNote + note,
  });
  if (!p.ok) {
    await rateLease?.fail();
    return imgErr(p.message, p.status, p.type, p.code);
  }
  const {
    upstream, upstreamModel, upstreamKey, channelLabel,
    relayMeta, releaseReservation, bill: pipelineBill,
  } = p;
  const bill = (note = '', success = true) => pipelineBill(undefined, success, note);
  const plan = p.plan.plan;

  form.set('model', upstreamModel);
  let res;
  try {
    res = await relayFetch(`${upstream.replace(/\/$/, '')}/v1/images/edits`, {
      method: 'POST',
      headers: { authorization: `Bearer ${upstreamKey}` },
      body: form,
    }, { env });
    relayMeta.upstreamRequestId = upstreamRequestIdFromHeaders(res.headers);
  } catch (e) {
    await releaseReservation();
    await rateLease?.fail();
    return imgErr('upstream error: ' + String(e.message || e), 502, 'api_error');
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    await releaseReservation();
    await rateLease?.fail();
    return relayUpstreamErrorResponse(headers, res, text, { withRequestId: false });
  }

  await bill();
  return new Response(res.body, {
    status: 200,
    headers: {
      ...headers,
      'content-type': res.headers.get('content-type') || 'application/json',
      'x-newapi-image-count': String(plan.count),
      'x-newapi-image-unit-quota': String(plan.unit_quota_with_group),
      'x-newapi-image-quota': String(plan.quota),
    },
  });
}
