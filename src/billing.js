// newapi · quota pre-consume & settlement (iteration 20)
//
// Mirrors upstream new-api's billing session reservation:
//   service/billing_session.go  PreConsumeTokenQuota / reserve
//   relay/helper/price.go       QuotaToPreConsume (prompt-token estimate)
//   service/quota.go            post-consume delta settlement
//
// The Cloudflare build used to check only `token.remain_quota > 0` before
// calling upstream and debit after the response. Concurrent requests could all
// pass that check and drive the token/user balance negative, and a user whose
// wallet hit zero could keep spending through an unlimited token. This module
// adds an atomic reservation (conditional UPDATE in D1) at admission time,
// then settles the exact usage and refunds the difference.
//
// Divergence from upstream: the CF edition has no Redis and no "trusted user"
// bypass, so *every* request reserves. That is stricter (no silent negative
// balances for small wallets) and cheap: one extra D1 write per request.

import * as db from './db.js';
import { computeQuota } from './model_pricing.js';
import { safeQuota } from './billing/safe_quota.js';

// Explicit client output caps (max_tokens / max_completion_tokens /
// max_output_tokens) are reserved too, so a request that declares a large
// completion cannot be admitted with a balance that only covers the prompt.
// 131072 covers every current provider's output ceiling; `computeQuota` still
// clamps the money value. Absent caps are not guessed: reservation then covers
// input tokens only, like upstream `QuotaToPreConsume`.
export const MAX_RESERVE_COMPLETION_TOKENS = 131072;

const isPlainObject = (o) => !!o && typeof o === 'object' && !Array.isArray(o);

function toNonNegativeInt(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

// Conservative prompt-token estimate from the whole request body: messages,
// system prompts, tools and images are all serialized, so tool-heavy requests
// cannot slip in with a near-zero reservation. JS string length counts UTF-16
// code units, which is the same unit the local token estimator uses.
export function estimatePromptTokens(body) {
  let text;
  try {
    text = JSON.stringify(body ?? {});
  } catch {
    return 1; // circular/unserializable body: refuse to under-reserve silently
  }
  return Math.max(1, Math.ceil(String(text || '').length / 4));
}

// Output tokens the client explicitly asked for (0 when not declared).
export function reserveCompletionTokens(body) {
  if (!isPlainObject(body)) return 0;
  // Gemini declares its completion cap under generationConfig.maxOutputTokens
  // (upstream relaykit/dto GeminiChatRequest.GetTokenCountMeta reads the same
  // field), so a native /v1beta request reserves its output budget too.
  const raw = body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens
    ?? body.generationConfig?.maxOutputTokens;
  if (raw === undefined || raw === null) return 0;
  const n = toNonNegativeInt(raw, 0);
  return Math.min(n, MAX_RESERVE_COMPLETION_TOKENS);
}

// Quota to hold before contacting upstream. Uses the same price tables as
// final settlement, so ratio models, fixed-price models and group discounts
// all reserve consistently. Cache ratios deliberately do not apply: a cold
// request has no cache reads yet.
export function planReservation({ model, body, groupRatio = 1, cfg } = {}) {
  const prompt_tokens = estimatePromptTokens(body);
  const completion_tokens = reserveCompletionTokens(body);
  const settled = computeQuota({
    model,
    usage: { prompt_tokens, completion_tokens },
    semantic: 'openai',
    groupRatio,
    cfg,
  });
  return {
    quota: settled.quota,
    prompt_tokens,
    completion_tokens,
    pricing: settled.pricing,
  };
}

// Difference between what was held and what the request actually cost.
// Positive = charge the extra, negative = refund the unused reservation.
export function settlementDelta(reserved, actual) {
  const r = toNonNegativeInt(reserved, 0);
  const a = toNonNegativeInt(actual, 0);
  return a - r;
}

// ---------------- D1 orchestration ----------------

// Reserve quota for a relay request. Token quota is reserved first (matching
// upstream), and a failed wallet reservation rolls the token hold back so no
// quota is stranded. Returns {ok, reserved, reason, plan}.
//
// `quota` optionally replaces the prompt/max-token estimate with an exact
// amount. Iteration 29 uses it for fixed-price image requests, where the
// charge is deterministic before the upstream call (upstream
// service/image_billing.go reserves the effective image quantity the same way).
export async function reserveForRelay(DB, { token, user, model, body, groupRatio, cfg, quota, skipTokenQuota = false } = {}) {
  const explicit = quota !== undefined && quota !== null;
  const plan = explicit
    ? { quota: toNonNegativeInt(quota, 0), prompt_tokens: 0, completion_tokens: 0, pricing: null, fixed: true }
    : planReservation({ model, body, groupRatio, cfg });
  // GAP-041a: saturate before the two conditional UPDATEs. A NaN/huge estimate
  // must never become a negative or non-integer debit (upstream strict quota).
  const need = safeQuota(plan.quota);
  if (!(need > 0)) return { ok: true, reserved: 0, plan };

  // GAP-011: the Playground uses an in-memory virtual token (id 0, no D1
  // row). There is no token wallet to hold; the user's wallet below is the
  // authoritative quota, so reserve/settle only that side.
  const tokenOk = skipTokenQuota || await db.reserveTokenQuota(DB, token.id, need);
  if (!tokenOk) return { ok: false, reserved: 0, reason: 'token_quota', plan };

  let userOk = false;
  try {
    userOk = await db.reserveUserQuota(DB, user.id, need);
  } catch (e) {
    // A thrown wallet update must not strand the token hold.
    await db.releaseTokenQuota(DB, token.id, need).catch((re) => {
      console.error('quota reservation rollback failed', re);
    });
    throw e;
  }
  if (!userOk) {
    await db.releaseTokenQuota(DB, token.id, need).catch((e) => {
      console.error('quota reservation rollback failed', e);
    });
    return { ok: false, reserved: 0, reason: 'user_quota', plan };
  }
  return { ok: true, reserved: need, plan };
}

// Release a reservation that never produced a billable response (upstream
// network/5xx failure). Safe to call once per reservation.
export async function releaseForRelay(DB, { tokenId, userId, reserved } = {}) {
  const amount = safeQuota(reserved);
  if (!(amount > 0)) return;
  await db.releaseQuotaReservation(DB, { tokenId, userId, amount });
}

// Settle actual usage against the reservation and write the consumption log.
// D1 batch keeps token + user updates in one transaction. If the batch fails,
// the reservation is released best-effort so quota does not disappear.
export async function settleForRelay(DB, { tokenId, userId, reserved, actual, countRequest = true } = {}) {
  const held = safeQuota(reserved);
  const cost = safeQuota(actual);
  const delta = settlementDelta(held, cost);
  try {
    await db.settleQuotaAtomically(DB, { tokenId, userId, delta, actual: cost, countRequest });
  } catch (e) {
    await releaseForRelay(DB, { tokenId, userId, reserved: held }).catch((re) => {
      console.error('quota settlement rollback failed', re);
    });
    throw e;
  }
  return { reserved: held, actual: cost, delta };
}
