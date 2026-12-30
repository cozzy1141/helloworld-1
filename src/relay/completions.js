// GAP-054 · POST /v1/completions (RelayModeCompletions).
// Wire-specific request normalisation, upstream passthrough and offline echo;
// channel/key/quota/logging come from relay/pipeline.js.
import { json } from '../lib.js';
import * as pricing from '../model_pricing.js';
import { REQUEST_ID_HEADER, upstreamRequestIdFromHeaders } from '../request_id.js';
import { sseHeaders } from '../sse.js';
import {
  normalizeCompletionRequest, buildLocalCompletionResponse,
  completionUsageFromUpstream, completionResponseError, buildCompletionStreamChunks,
} from '../completions.js';
import {
  relayJsonError, relayLogDetail, relayUpstreamErrorResponse, runRelayPipeline,
} from './pipeline.js';
import { relayFetch } from './http.js';

export async function handleCompletions(request, env, headers, token, user, pricingCfg, groupCtx, rateLease, { deniesModel } = {}) {
  const requestId = headers[REQUEST_ID_HEADER] || '';
  const cErr = (message, status, type = 'invalid_request_error', code) =>
    relayJsonError(headers, message, status, type, code);

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    await rateLease?.fail();
    return cErr('请求体必须是 JSON 对象', 400);
  }
  const norm = normalizeCompletionRequest(body);
  if (!norm.ok) {
    await rateLease?.fail();
    return cErr(norm.message, 400);
  }
  const model = norm.model;
  if (!pricing.isKnownModel(model, pricingCfg)) {
    await rateLease?.fail();
    return cErr(`unknown model: ${model}`, 400);
  }
  if (deniesModel(model)) {
    await rateLease?.fail();
    return cErr('model not allowed for this token', 403, 'permission_error');
  }

  const p = await runRelayPipeline({
    env, token, user, model, body, pricingCfg, groupCtx, rateLease, headers,
    logRequest: request, protocol: 'openai', label: 'completion',
    logDetail: (ctx, note) => relayLogDetail({
      model, channelLabel: ctx.channelLabel, group: groupCtx.group, ratio: groupCtx.ratio,
      segments: [`补全: ${norm.prompts.length}条 x${norm.n}`], keyNote: ctx.keyNote, note,
    }),
  });
  if (!p.ok) {
    await rateLease?.fail();
    return cErr(p.message, p.status, p.type, p.code);
  }
  const {
    channel, upstream, upstreamModel, upstreamKey, channelLabel, keyNote,
    relayMeta, releaseReservation, bill,
  } = p;

  // ---------------- upstream passthrough ----------------
  if (upstream) {
    let r;
    try {
      r = await relayFetch(`${upstream.replace(/\/$/, '')}/v1/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${upstreamKey}`,
        },
        body: JSON.stringify({ ...body, model: upstreamModel }),
      }, { env });
      relayMeta.upstreamRequestId = upstreamRequestIdFromHeaders(r.headers);
    } catch (e) {
      await releaseReservation();
      await rateLease?.fail();
      return cErr('upstream error: ' + String(e.message || e), 502, 'api_error');
    }

    if (!r.ok) {
      const text = await r.text().catch(() => '');
      await releaseReservation();
      await rateLease?.fail();
      return relayUpstreamErrorResponse(headers, r, text);
    }

    const contentType = r.headers.get('content-type') || 'application/json';
    // Streaming upstream: pass the body through and bill from request-side
    // estimates (the stream carries usage only when the client asked for it).
    if (norm.stream && r.body) {
      await bill({ prompt_tokens: norm.promptTokens, completion_tokens: norm.maxTokens });
      return new Response(r.body, { status: 200, headers: { ...headers, 'content-type': contentType } });
    }

    const raw = await r.text();
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { /* non-JSON 2xx: bill estimate */ }
    if (completionResponseError(parsed, r.status)) {
      await releaseReservation();
      await rateLease?.fail();
      return new Response(raw, { status: 200, headers: { ...headers, 'content-type': contentType } });
    }
    await bill(completionUsageFromUpstream(parsed, norm.promptTokens, norm.maxTokens));
    return new Response(raw, { status: 200, headers: { ...headers, 'content-type': contentType } });
  }

  // ---------------- offline deterministic echo ----------------
  const local = buildLocalCompletionResponse({
    model, prompts: norm.prompts, n: norm.n, maxTokens: norm.maxTokens,
    suffix: norm.suffix, echo: norm.echo, promptTokens: norm.promptTokens,
  });
  if (!local.ok) {
    await releaseReservation();
    await rateLease?.fail();
    return cErr(local.message, 400);
  }
  const localUsage = {
    prompt_tokens: local.body.usage.prompt_tokens,
    completion_tokens: local.body.usage.completion_tokens,
  };
  headers['x-newapi-completion-tokens'] = String(localUsage.completion_tokens);

  if (norm.stream) {
    await bill(localUsage);
    const frames = buildCompletionStreamChunks({
      id: local.body.id, created: local.body.created, model,
      choices: local.body.choices, includeUsage: norm.includeUsage,
      usage: local.body.usage,
    });
    const enc = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        for (const f of frames) controller.enqueue(enc.encode(`data: ${JSON.stringify(f)}\n\n`));
        controller.enqueue(enc.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: sseHeaders(headers) });
  }

  await bill(localUsage);
  return json(local.body, 200, headers);
}
