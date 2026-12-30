// GAP-054 · POST /v1/embeddings and /v1/engines/{model}/embeddings.
// Prompt-only billing, native Gemini embeddings, oversized-response streaming
// and the deterministic offline echo; channel/key/quota/logging are shared.
import { json } from '../lib.js';
import * as pricing from '../model_pricing.js';
import { CHANNEL_TYPE_GEMINI } from '../channel_types.js';
import { REQUEST_ID_HEADER, upstreamRequestIdFromHeaders } from '../request_id.js';
import {
  normalizeEmbeddingRequest, buildLocalEmbeddingResponse, usageFromUpstream,
  buildGeminiEmbeddingRequest, geminiEmbeddingToChat,
} from '../embeddings.js';
import { geminiUpstreamUrl } from '../gemini.js';
import {
  relayJsonError, relayLogDetail, relayUpstreamErrorResponse, runRelayPipeline,
} from './pipeline.js';
import { relayFetch } from './http.js';

const MAX_EMBEDDING_UPSTREAM_BUFFER = 4 * 1024 * 1024;

export async function handleEmbeddings(request, env, headers, token, user, pricingCfg, groupCtx, rateLease, options = {}) {
  // Iteration 26: the correlation id lives on the shared response headers; the
  // provider echo is captured per upstream call below.
  const requestId = headers[REQUEST_ID_HEADER] || '';
  const { deniesModel } = options;
  const embErr = (message, status, type = 'invalid_request_error', code) =>
    relayJsonError(headers, message, status, type, code);

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    await rateLease?.fail();
    return embErr('请求体必须是 JSON 对象', 400);
  }
  const enginesModel = String(options.enginesModel || '');
  const effectiveBody = enginesModel ? { ...body, model: enginesModel } : body;
  const model = String(effectiveBody.model || '');
  if (!model) {
    await rateLease?.fail();
    return embErr('缺少必填参数 model', 400);
  }
  if (!pricing.isKnownModel(model, pricingCfg)) {
    await rateLease?.fail();
    return embErr(`unknown model: ${model}`, 400);
  }
  if (deniesModel(model)) {
    await rateLease?.fail();
    return embErr('model not allowed for this token', 403, 'permission_error');
  }
  // Validate input/dimensions/encoding_format before reserving quota or
  // contacting an upstream. A malformed request must never cost the user.
  const norm = normalizeEmbeddingRequest(effectiveBody);
  if (!norm.ok) {
    await rateLease?.fail();
    return embErr(norm.message, 400);
  }

  const p = await runRelayPipeline({
    env, token, user, model, body: effectiveBody, reserveBody: effectiveBody,
    pricingCfg, groupCtx, rateLease, headers, logRequest: request,
    protocol: enginesModel ? 'engines' : 'openai', label: 'embedding',
    completionTokens: 0,
    logDetail: (ctx, note) => relayLogDetail({
      model, channelLabel: ctx.channelLabel, group: groupCtx.group, ratio: groupCtx.ratio,
      segments: [`向量: ${norm.items.length}条`], keyNote: ctx.keyNote, note,
    }),
  });
  if (!p.ok) {
    await rateLease?.fail();
    return embErr(p.message, p.status, p.type, p.code);
  }
  const {
    channel, upstream, upstreamModel, upstreamKey, channelLabel, keyNote,
    relayMeta, releaseReservation, bill,
  } = p;

  // ---------------- native Gemini embeddings ----------------
  if (upstream && Number(channel?.type) === CHANNEL_TYPE_GEMINI) {
    const gem = buildGeminiEmbeddingRequest(upstreamModel, norm.items, { dimensions: norm.dimensions });
    let r;
    try {
      r = await relayFetch(geminiUpstreamUrl(upstream, upstreamModel, gem.action), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': upstreamKey,
        },
        body: JSON.stringify(gem.body),
      }, { env });
      relayMeta.upstreamRequestId = upstreamRequestIdFromHeaders(r.headers);
    } catch (e) {
      await releaseReservation();
      await rateLease?.fail();
      return embErr('upstream error: ' + String(e.message || e), 502, 'api_error');
    }
    if (!r.ok) {
      const text = await r.text().catch(() => '');
      await releaseReservation();
      await rateLease?.fail();
      const upHeaders = { ...headers, 'content-type': r.headers.get('content-type') || 'application/json' };
      const retryAfter = r.headers.get('retry-after');
      if (retryAfter) upHeaders['retry-after'] = retryAfter;
      const errBody = text || JSON.stringify({ error: { message: `upstream HTTP ${r.status}`, type: 'api_error' } });
      return new Response(errBody, { status: r.status, headers: upHeaders });
    }
    const parsed = await r.json().catch(() => null);
    const converted = geminiEmbeddingToChat(parsed, { model, promptTokens: norm.promptTokens });
    if (!converted) {
      await releaseReservation();
      await rateLease?.fail();
      return embErr('invalid Gemini embedding response', 502, 'api_error');
    }
    await bill({ prompt_tokens: norm.promptTokens, completion_tokens: 0 }, true, ' /gemini');
    return json(converted, 200, headers);
  }

  // ---------------- upstream passthrough ----------------
  if (upstream) {
    let r;
    try {
      r = await relayFetch(`${upstream.replace(/\/$/, '')}/v1/embeddings`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${upstreamKey}`,
        },
        body: JSON.stringify({ ...effectiveBody, model: upstreamModel }),
      }, { env });
      relayMeta.upstreamRequestId = upstreamRequestIdFromHeaders(r.headers);
    } catch (e) {
      await releaseReservation();
      await rateLease?.fail();
      return embErr('upstream error: ' + String(e.message || e), 502, 'api_error');
    }

    if (!r.ok) {
      const text = await r.text().catch(() => '');
      await releaseReservation();
      await rateLease?.fail();
      return relayUpstreamErrorResponse(headers, r, text);
    }

    const contentType = r.headers.get('content-type') || 'application/json';
    const declaredLen = Number(r.headers.get('content-length') || 0);
    // Buffer only when the response is small enough to parse `usage` safely;
    // huge batches are streamed and billed from the request-side estimate.
    if (r.body && (!(declaredLen > 0) || declaredLen > MAX_EMBEDDING_UPSTREAM_BUFFER)) {
      await bill({ prompt_tokens: norm.promptTokens, completion_tokens: 0 });
      return new Response(r.body, { status: 200, headers: { ...headers, 'content-type': contentType } });
    }
    const raw = await r.text();
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { /* non-JSON 2xx: still bill estimate */ }
    await bill(usageFromUpstream(parsed, norm.promptTokens));
    return new Response(raw, { status: 200, headers: { ...headers, 'content-type': contentType } });
  }

  // ---------------- offline deterministic echo ----------------
  const local = buildLocalEmbeddingResponse({
    model, items: norm.items, dimensions: norm.dimensions, encodingFormat: norm.encodingFormat,
  });
  if (!local.ok) {
    await releaseReservation();
    await rateLease?.fail();
    return embErr(local.message, 400);
  }
  await bill({ prompt_tokens: local.body.usage.prompt_tokens, completion_tokens: 0 }, true, `/${local.dimensions}维`);
  return json(local.body, 200, headers);
}
