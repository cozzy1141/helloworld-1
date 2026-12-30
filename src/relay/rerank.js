// GAP-054 · POST /v1/rerank (RelayFormatRerank).
// Cohere/Jina wire shape, prompt-only billing and quota/result response headers;
// the channel/key/quota/log skeleton is shared with the other relays.
import { json } from '../lib.js';
import * as pricing from '../model_pricing.js';
import { REQUEST_ID_HEADER, upstreamRequestIdFromHeaders } from '../request_id.js';
import {
  normalizeRerankRequest, buildLocalRerankResponse, usageFromUpstream as rerankUsageFromUpstream,
  rerankResponseError,
} from '../rerank.js';
import {
  relayJsonError, relayLogDetail, relayUpstreamErrorResponse, runRelayPipeline,
} from './pipeline.js';
import { relayFetch } from './http.js';

export async function handleRerank(request, env, headers, token, user, pricingCfg, groupCtx, rateLease, { deniesModel } = {}) {
  const requestId = headers[REQUEST_ID_HEADER] || '';
  const rrErr = (message, status, type = 'invalid_request_error', code) =>
    relayJsonError(headers, message, status, type, code);

  const body = await request.json().catch(() => null);
  // Validate entirely before reserving quota or touching an upstream.
  const norm = normalizeRerankRequest(body);
  if (!norm.ok) {
    await rateLease?.fail();
    return rrErr(norm.message, 400);
  }
  const model = norm.model;
  if (!pricing.isKnownModel(model, pricingCfg)) {
    await rateLease?.fail();
    return rrErr(`unknown model: ${model}`, 400);
  }
  if (deniesModel(model)) {
    await rateLease?.fail();
    return rrErr('model not allowed for this token', 403, 'permission_error');
  }

  const p = await runRelayPipeline({
    env, token, user, model, body, pricingCfg, groupCtx, rateLease, headers,
    logRequest: request, protocol: 'rerank', label: 'rerank', completionTokens: 0,
    onSettled: (ctx, { settled }) => {
      headers['x-newapi-rerank-quota'] = String(settled.quota);
      headers['x-newapi-rerank-tokens'] = String(settled.usage.prompt);
    },
    logDetail: (ctx, note) => relayLogDetail({
      model, channelLabel: ctx.channelLabel, group: groupCtx.group, ratio: groupCtx.ratio,
      segments: [`重排: ${norm.documents.length}条 top_n=${norm.topN}`], keyNote: ctx.keyNote, note,
    }),
  });
  if (!p.ok) {
    await rateLease?.fail();
    return rrErr(p.message, p.status, p.type, p.code);
  }
  const {
    channel, upstream, upstreamModel, upstreamKey, channelLabel,
    relayMeta, releaseReservation, bill,
  } = p;

  // ---------------- upstream passthrough ----------------
  if (upstream) {
    let r;
    // Forward the upstream protocol shape: a Jina/Cohere rerank body with the
    // mapped model. top_n / return_documents pass through verbatim.
    const outbound = { ...body, model: upstreamModel };
    try {
      r = await relayFetch(`${upstream.replace(/\/$/, '')}/v1/rerank`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${upstreamKey}`,
        },
        body: JSON.stringify(outbound),
      }, { env });
      relayMeta.upstreamRequestId = upstreamRequestIdFromHeaders(r.headers);
    } catch (e) {
      await releaseReservation();
      await rateLease?.fail();
      return rrErr('upstream error: ' + String(e.message || e), 502, 'api_error');
    }

    if (!r.ok) {
      const text = await r.text().catch(() => '');
      await releaseReservation();
      await rateLease?.fail();
      return relayUpstreamErrorResponse(headers, r, text);
    }

    const contentType = r.headers.get('content-type') || 'application/json';
    const raw = await r.text();
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { /* non-JSON 2xx: bill estimate */ }
    // Guard against HTTP 200 soft errors (ali `code` / generic `error`).
    const softError = rerankResponseError(parsed);
    if (softError) {
      await releaseReservation();
      await rateLease?.fail();
      return rrErr(softError, 502, 'api_error');
    }
    const usage = rerankUsageFromUpstream(parsed, norm.promptTokens);
    await bill(usage);
    headers['x-newapi-rerank-results'] = String(Array.isArray(parsed?.results) ? parsed.results.length : 0);
    return new Response(raw, { status: 200, headers: { ...headers, 'content-type': contentType } });
  }

  // ---------------- offline deterministic ranking ----------------
  const local = buildLocalRerankResponse({
    model, query: norm.query, documents: norm.documents,
    topN: norm.topN, returnDocuments: norm.returnDocuments, promptTokens: norm.promptTokens,
  });
  if (!local.ok) {
    await releaseReservation();
    await rateLease?.fail();
    return rrErr(local.message, 400);
  }
  await bill({ prompt_tokens: local.body.usage.prompt_tokens, completion_tokens: 0 },
    true, `/${local.body.results.length}结果`);
  headers['x-newapi-rerank-results'] = String(local.body.results.length);
  return json(local.body, 200, headers);
}
