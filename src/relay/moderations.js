// GAP-054 · POST /v1/moderations (RelayModeModerations).
// OpenAI moderation wire shape, HTTP-200 soft-error guard and prompt-only
// billing; the channel/key/quota/log skeleton is shared with the other relays.
import { json } from '../lib.js';
import * as pricing from '../model_pricing.js';
import { REQUEST_ID_HEADER, upstreamRequestIdFromHeaders } from '../request_id.js';
import {
  normalizeModerationRequest, buildLocalModerationResponse, moderationUsageFromUpstream,
  moderationResponseError,
} from '../moderations.js';
import {
  relayJsonError, relayLogDetail, relayUpstreamErrorResponse, runRelayPipeline,
} from './pipeline.js';
import { relayFetch } from './http.js';

export async function handleModerations(request, env, headers, token, user, pricingCfg, groupCtx, rateLease, { deniesModel } = {}) {
  const requestId = headers[REQUEST_ID_HEADER] || '';
  const modErr = (message, status, type = 'invalid_request_error', code) =>
    relayJsonError(headers, message, status, type, code);

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    await rateLease?.fail();
    return modErr('请求体必须是 JSON 对象', 400);
  }
  // Upstream distributor.go:519 fills text-moderation-stable when the model is
  // empty; a caller that omits `model` must therefore be admitted by the
  // default-model pricing entry rather than rejected as unknown.
  const model = String(body.model || '') || 'text-moderation-stable';
  if (!pricing.isKnownModel(model, pricingCfg)) {
    await rateLease?.fail();
    return modErr(`unknown model: ${model}`, 400);
  }
  if (deniesModel(model)) {
    await rateLease?.fail();
    return modErr('model not allowed for this token', 403, 'permission_error');
  }
  // Validate input before reserving quota or contacting an upstream. A
  // malformed request must never cost the user.
  const norm = normalizeModerationRequest(body);
  if (!norm.ok) {
    await rateLease?.fail();
    return modErr(norm.message, 400);
  }

  const p = await runRelayPipeline({
    env, token, user, model, body, pricingCfg, groupCtx, rateLease, headers,
    logRequest: request, protocol: 'openai', label: 'moderation', completionTokens: 0,
    logDetail: (ctx, note) => relayLogDetail({
      model, channelLabel: ctx.channelLabel, group: groupCtx.group, ratio: groupCtx.ratio,
      segments: [`审核: ${norm.inputTexts.length}条`], keyNote: ctx.keyNote, note,
    }),
  });
  if (!p.ok) {
    await rateLease?.fail();
    return modErr(p.message, p.status, p.type, p.code);
  }
  const {
    channel, upstream, upstreamModel, upstreamKey, channelLabel,
    relayMeta, releaseReservation, bill,
  } = p;

  // ---------------- upstream passthrough ----------------
  if (upstream) {
    let r;
    try {
      r = await relayFetch(`${upstream.replace(/\/$/, '')}/v1/moderations`, {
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
      return modErr('upstream error: ' + String(e.message || e), 502, 'api_error');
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
    try { parsed = JSON.parse(raw); } catch { /* non-JSON 2xx: still bill estimate */ }
    // OpenAI soft errors can arrive with HTTP 200 — do not settle as success.
    const softError = moderationResponseError(parsed);
    if (softError) {
      await releaseReservation();
      await rateLease?.fail();
      return new Response(raw, { status: 200, headers: { ...headers, 'content-type': contentType } });
    }
    const usage = moderationUsageFromUpstream(parsed, norm.promptTokens);
    const flagged = Array.isArray(parsed?.results) && parsed.results.some((x) => x?.flagged === true);
    headers['x-newapi-moderation-flagged'] = String(flagged);
    headers['x-newapi-moderation-results'] = String(parsed.results.length);
    await bill(usage);
    return new Response(raw, { status: 200, headers: { ...headers, 'content-type': contentType } });
  }

  // ---------------- offline deterministic echo ----------------
  const local = buildLocalModerationResponse({
    model: norm.model, inputTexts: norm.inputTexts, isOmni: norm.isOmni,
  });
  if (!local.ok) {
    await releaseReservation();
    await rateLease?.fail();
    return modErr(local.message, 400);
  }
  headers['x-newapi-moderation-flagged'] = 'false';
  headers['x-newapi-moderation-results'] = String(local.body.results.length);
  await bill({ prompt_tokens: local.body.usage.prompt_tokens, completion_tokens: 0 });
  return json(local.body, 200, headers);
}
