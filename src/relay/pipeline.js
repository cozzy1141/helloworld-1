// GAP-054 · shared relay skeleton.
//
// The simple relay protocols (completions, embeddings, moderations, rerank,
// images, image edits, audio) used to copy the same seven steps: select a
// channel, apply model_mapping, resolve a key from the pool, reserve quota,
// settle once, write the consume log and echo the upstream id into the log.
// This module owns exactly those steps; each `src/relay/<protocol>.js` keeps
// only its wire-specific validation, upstream request/response and offline
// echo. No behaviour, routing or API shape changes: every value passed to
// db/billing/pricing and every response header is the same as before.

import { json } from '../lib.js';
// GAP-056: sampled channel outcome counters (in-memory only on the hot path).
import * as dataOpsMetrics from '../data_ops_metrics.js';
import { logExtraFields } from '../log_fields.js';
import * as db from '../db.js';
// src/billing.js is the facade that re-exports the relay settle helpers;
// src/billing/index.js does not export them.
import * as billing from '../billing.js';
import * as pricing from '../model_pricing.js';
import * as channelKeys from '../channel_keys.js';
import { channelSelectOptions } from '../channel_types.js';
import {
  REQUEST_ID_HEADER, messageWithRequestId, relayRequestId,
} from '../request_id.js';
// GAP-020: re-check a stored channel base_url on every relay attempt. The
// synchronous URL/IP-literal check runs first (no network); a domain host is
// then resolved over DoH and every answer is vetted before any outbound dial
// (SSRF residual P1). Legacy private channels created before the admin gate
// still cannot reach an upstream fetch.
import { validateChannelBaseUrl, validateChannelBaseUrlResolved } from '../security/index.js';
// Q7: distributor exhaustion (F1) + exhausted key pool (F2) faces, shared
// with the chat/messages/gemini entries in src/index.js.
import {
  CHANNEL_NO_AVAILABLE_KEY_CODE, channelsConfigured, distributorExhaustion, isDistributorExhausted,
} from '../relay_exhaustion.js';

// Iteration 28: resolve the concrete upstream key for a selected channel.
// Multi-key channels must never fall back to the environment key when the pool
// is empty (that would silently spend a different account's quota); a pool with
// no enabled key fails the request before quota is reserved. Polling persists
// its next cursor; a failed cursor write only costs one repeated key, so it must
// not fail the relay.
export async function channelKeyForRelay(env, channel, headers) {
  if (!channel) return { ok: true, key: '', index: 0, isMulti: false, mode: 'random' };
  // selectChannel returns this marker when every candidate's pool is exhausted
  // (so healthy lower tiers were not available either). Fail closed.
  if (channel.pool_exhausted) {
    return { ok: false, reason: 'no_enabled_key', count: 0, isMulti: false, mode: channelKeys.channelMode(channel) };
  }
  const selected = channelKeys.selectChannelKey(channel);
  if (!selected.ok) return selected;
  if (selected.isMulti) {
    headers['x-newapi-key-index'] = String(selected.index);
    if (selected.mode === 'polling' && selected.nextPollingIndex !== null) {
      try {
        await db.touchChannelPollingIndex(env.DB, channel.id, selected.nextPollingIndex);
      } catch (e) {
        console.error('multi-key polling cursor write failed', e);
      }
    }
  }
  return selected;
}

export function keyLogSuffix(selected) {
  return selected?.isMulti ? ` | 密钥: #${selected.index}` : '';
}

// Identical OpenAI-shaped error envelope previously defined seven times with
// a different local name (cErr / embErr / modErr / rrErr / imgErr / audioErr).
export function relayJsonError(headers, message, status, type = 'invalid_request_error', code) {
  const error = { message, type };
  if (code) error.code = code;
  return json({ error }, status, headers);
}

// The consume-log prefix was byte-identical in every protocol; only the middle
// segment (prompt count / image size / audio task) differed.
export function relayLogDetail({ model, channelLabel, group, ratio, segments = [], keyNote = '', note = '' }) {
  return [
    `模型: ${model}`, `渠道: ${channelLabel}`, `分组: ${group}(x${ratio})`,
    ...segments,
  ].join(' | ') + keyNote + note;
}

// Upstream HTTP error passthrough (body verbatim, content-type + retry-after
// preserved, request-id folded into the generated fallback envelope). The
// image-edits handler historically omitted the request id from that envelope.
export function relayUpstreamErrorResponse(headers, r, text, { withRequestId = true } = {}) {
  const upHeaders = { ...headers, 'content-type': r.headers.get('content-type') || 'application/json' };
  const retryAfter = r.headers.get('retry-after');
  if (retryAfter) upHeaders['retry-after'] = retryAfter;
  const message = withRequestId
    ? messageWithRequestId(`upstream HTTP ${r.status}`, relayRequestId(headers))
    : `upstream HTTP ${r.status}`;
  return new Response(text || JSON.stringify({ error: { message, type: 'api_error' } }), {
    status: r.status, headers: upHeaders,
  });
}

function failure(message, status, type, code) {
  return { ok: false, message, status, type: type || 'invalid_request_error', code };
}

/**
 * Run the common relay skeleton once and hand the protocol module a context.
 *
 * `config` (all optional except the inputs):
 *   protocol       channelSelectOptions key ('openai' | 'engines' | 'rerank')
 *   reserveBody    body recorded in the quota reservation (default: body)
 *   requireUpstream  no base_url + no env upstream => 503 instead of direct
 *   poolCheck      false skips the early pool_exhausted check (image edits)
 *   plan(ctx)      fixed-price plan, called after key resolution, before reserve
 *   label          prefix for the two console.error diagnostics
 *   fixedQuota     charge `costFor(ctx)` directly instead of usage pricing
 *   costFor(ctx, usage)  resolved charge (audio refines it from upstream usage)
 *   promptTokens / completionTokens  number or (ctx, usage, settled) => number
 *   onSettled(ctx, {settled, cost, usage})  extra response headers (rerank/audio)
 *   logDetail(ctx, note, {settled, cost, usage})  full consume-log content
 */
export async function runRelayPipeline({
  env, token, user, model, body, pricingCfg, groupCtx, rateLease, headers,
  protocol = 'openai', reserveBody = body, requireUpstream = false, poolCheck = true,
  plan = null, label = 'relay', fixedQuota = false, costFor = null,
  promptTokens = null, completionTokens = null, onSettled = null, logDetail = null,
  logRequest = null,
} = {}) {
  const requestId = headers[REQUEST_ID_HEADER] || '';
  const relayMeta = { upstreamRequestId: '' };
  // GAP-031: upstream RelayInfo.StartTime -> logs.use_time (elapsed seconds).
  const startedAt = Math.floor(Date.now() / 1000);

  // 1. selection + model_mapping + upstream resolution.
  let channel = await db.selectChannel(
    env.DB, model, groupCtx.group, null, channelSelectOptions(protocol)
  );
  let upstreamModel = model;
  if (channel?.model_mapping) {
    try {
      const mm = JSON.parse(channel.model_mapping);
      if (mm && typeof mm === 'object' && mm[model]) upstreamModel = String(mm[model]);
    } catch { /* malformed mapping: use original model */ }
  }
  if (channel?.base_url) {
    const v = validateChannelBaseUrl(channel.base_url, env);
    if (!v.ok) return failure(`channel base_url rejected: ${v.reason}`, 400);
    const vr = await validateChannelBaseUrlResolved(channel.base_url, env);
    if (!vr.ok) return failure(`channel base_url rejected: ${vr.reason}`, 400);
  }
  const upstream = (channel && channel.base_url) ? channel.base_url : (env.UPSTREAM_BASE_URL || '');
  const selectedChannel = channel;
  if (poolCheck && channel?.pool_exhausted) {
    return failure(`渠道 ${channel.name}#${channel.id} 没有可用密钥`, 503, 'service_unavailable', CHANNEL_NO_AVAILABLE_KEY_CODE);
  }
  if (!upstream) {
    if (requireUpstream) {
      return failure('no upstream channel configured for image edits', 503, 'service_unavailable');
    }
    // Q7 (F1): selection found no channel at all, yet channels are
    // configured and the model is priced — the distributor face instead of
    // the offline echo. A selected channel without a base_url, zero
    // configured channels, and an env UPSTREAM_BASE_URL (handled above by
    // `upstream` being set) all keep the legacy echo/direct behaviour.
    if (isDistributorExhausted(
      !selectedChannel,
      pricing.isKnownModel(model, pricingCfg) && (await channelsConfigured(env)),
    )) {
      const face = distributorExhaustion({ model, group: groupCtx.group });
      return failure(face.message, face.status, face.type, face.code);
    }
    channel = null;
  }
  const channelLabel = channel ? `${channel.name}#${channel.id}` : 'direct';
  headers['x-newapi-channel'] = channelLabel;
  headers['x-newapi-upstream-model'] = upstreamModel;
  headers['x-newapi-group'] = groupCtx.group;
  headers['x-newapi-group-ratio'] = String(groupCtx.ratio);

  // 2. multi-key resolution (after the direct fallback, so an offline echo is
  // never labelled with a pool key index).
  const keySel = await channelKeyForRelay(env, channel, headers);
  if (!keySel.ok) {
    return failure(`渠道 ${channelLabel} 没有可用密钥`, 503, 'service_unavailable', CHANNEL_NO_AVAILABLE_KEY_CODE);
  }
  const upstreamKey = channel
    ? (keySel.key || env.UPSTREAM_API_KEY || token.key)
    : (env.UPSTREAM_API_KEY || token.key);
  const keyNote = keyLogSuffix(keySel);

  // 3. deterministic price plans run here so a bad plan still fails before any
  // quota is held; the module owns the response rendering of that failure.
  let planResult = null;
  if (plan) {
    planResult = plan({ env, headers, model, channel, upstream, upstreamModel, groupCtx, pricingCfg });
    if (!planResult?.ok) return planResult;
  }

  // 4. atomic pre-consume.
  const reservation = await billing.reserveForRelay(env.DB, {
    token, user, model, body: reserveBody, groupRatio: groupCtx.ratio, cfg: pricingCfg,
    quota: planResult?.quota,
  });
  if (!reservation.ok) {
    return failure(
      reservation.reason === 'user_quota' ? 'insufficient user quota' : 'insufficient quota',
      429, 'insufficient_quota'
    );
  }
  let reservationOpen = true;
  async function releaseReservation() {
    if (!reservationOpen) return;
    reservationOpen = false;
    dataOpsMetrics.recordOpsSample({
      env, metric: 'channel_success', dimension: String(channel?.id || 0), success: false,
    });
    try {
      await billing.releaseForRelay(env.DB, {
        tokenId: token.id, userId: user.id, reserved: reservation.reserved,
      });
    } catch (e) {
      console.error(`${label} quota reservation release failed`, e);
    }
  }

  const ctx = {
    env, token, user, model, body, headers, relayMeta, requestId,
    channel, upstream, upstreamModel, upstreamKey, keyNote, channelLabel,
    groupCtx, pricingCfg, rateLease, reservation, plan: planResult,
  };

  // 5. settle exactly once, then write the consume log. `bill` keeps the
  // original (usage, success, note) order; protocol modules wrap it when their
  // historical signature differs (images/audio use (note, success, usage)).
  async function bill(usage, success = true, note = '') {
    if (!reservationOpen) return;
    reservationOpen = false;
    dataOpsMetrics.recordOpsSample({
      env, metric: 'channel_success', dimension: String(channel?.id || 0), success,
    });
    if (success) rateLease?.commit();
    else await rateLease?.fail();
    const settled = fixedQuota
      ? null
      : pricing.computeQuota({ model, usage, groupRatio: groupCtx.ratio, cfg: pricingCfg });
    const cost = fixedQuota
      ? (costFor ? costFor(ctx, usage) : planResult?.quota || 0)
      : settled.quota;
    try {
      await billing.settleForRelay(env.DB, {
        tokenId: token.id, userId: user.id, reserved: reservation.reserved, actual: cost,
      });
    } catch (e) {
      console.error(`${label} quota settlement failed`, e);
    }
    if (onSettled) onSettled(ctx, { settled, cost, usage });
    const valueOf = (v, fallback) => (typeof v === 'function' ? v(ctx, usage, settled) : (v ?? fallback));
    const prompt = valueOf(promptTokens, settled?.usage.prompt || 0);
    const completion = valueOf(completionTokens, settled?.usage.completion || 0);
    // Upstream GenerateWssOtherInfo keeps cache counters in Log.Other; local
    // schema has dedicated columns as well, so mirror them into JSON too.
    const other = settled?.usage ? {
      cache_tokens: settled.usage.cached || 0,
      cache_write_tokens: settled.usage.cache_creation || 0,
    } : {};
    if (note) other.note = note;
    await db.addLog(env.DB, {
      user_id: user.id, token_id: token.id, token_name: token.name, model_name: model,
      type: 2,
      content: logDetail ? logDetail(ctx, note, { settled, cost, usage }) : '',
      quota: cost,
      prompt_tokens: prompt,
      completion_tokens: completion,
      group_name: groupCtx.group,
      channel_id: channel?.id || 0,
      request_id: requestId,
      upstream_request_id: relayMeta.upstreamRequestId,
      ...logExtraFields({
        request: logRequest, user, headers, startedAt,
        isStream: body?.stream === true, other, now: Math.floor(Date.now() / 1000),
      }),
    });
  }

  return { ok: true, ...ctx, releaseReservation, bill };
}
