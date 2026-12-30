// channel_failover.js — Workers-native request failover + channel cooldown.
//
// Supplies the orchestration that retry_policy.js decisions drive:
//   * KV-backed channel cooldown (expiry via expirationTtl, no timers needed).
//   * channel selection that excludes failed / cooled-down channels.
//   * a bounded attempt loop that re-selects a different channel on a
//     retryable upstream failure (priority tiers are tried high -> low).
//
// Dependencies are injected so the loop is unit-testable without Workers.

import * as db from './db.js';
import { validateChannelBaseUrl, validateChannelBaseUrlResolved } from './security/index.js';
import { decideRelayRetry, shouldDisableChannel, MIN_COOLDOWN_SEC } from './retry_policy.js';

export const COOLDOWN_PREFIX = 'ch:cool:';
export function cooldownKey(id) { return `${COOLDOWN_PREFIX}${id}`; }

// Mark a channel as cooled-down for `sec` seconds. KV expirationTtl removes the
// key automatically. All failures are swallowed: cooldown is best-effort and
// must never break a request.
export async function markCooldown(KV, id, sec) {
  if (!KV || id === undefined || id === null || id === 'direct') return false;
  try {
    await KV.put(cooldownKey(id), String(Date.now()), {
      expirationTtl: Math.max(MIN_COOLDOWN_SEC, Math.trunc(Number(sec) || MIN_COOLDOWN_SEC)),
    });
    return true;
  } catch {
    return false;
  }
}

export async function isCooledDown(KV, id) {
  if (!KV || id === undefined || id === null) return false;
  try { return (await KV.get(cooldownKey(id))) !== null; } catch { return false; }
}

// Return the set of numeric channel ids currently cooling down.
export async function cooledDownIds(KV) {
  const ids = new Set();
  if (!KV) return ids;
  try {
    let cursor = null;
    do {
      const page = await KV.list({ prefix: COOLDOWN_PREFIX, cursor });
      for (const k of (page.keys || [])) {
        const m = /^ch:cool:(\d+)$/.exec(k.name);
        if (m) ids.add(Number(m[1]));
      }
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
  } catch {
    // KV eventually-consistent / unavailable -> degrade to no cooldown filtering.
  }
  return ids;
}

// Resolve everything protocol code needs from a selected channel, including
// model_mapping, upstream base URL / key and the observability label.
export function channelContext(channel, model, env, fallbackKey) {
  let upstreamModel = model;
  if (channel?.model_mapping) {
    try {
      const mm = JSON.parse(channel.model_mapping);
      if (mm && typeof mm === 'object' && mm[model]) upstreamModel = String(mm[model]);
    } catch { /* malformed mapping: use original model */ }
  }
  const upstream = (channel && channel.base_url) ? channel.base_url : (env.UPSTREAM_BASE_URL || '');
  // GAP-020 (C3): only a channel row's base_url is untrusted. The deployment
  // level UPSTREAM_BASE_URL (and the synthetic `direct` channel built from it)
  // is operator-controlled, so it stays allowed. The chat path resolves its
  // upstream through this helper instead of runRelayPipeline, so without this
  // check a stored base_url would reach fetch() unvalidated.
  let baseUrlRejected = '';
  if (channel && channel.id !== 'direct' && channel.base_url) {
    const v = validateChannelBaseUrl(channel.base_url, env);
    if (!v.ok) baseUrlRejected = v.reason;
  }
  const upstreamKey = channel
    ? (channel.key || env.UPSTREAM_API_KEY || fallbackKey)
    : (env.UPSTREAM_API_KEY || fallbackKey);
  // A synthetic `direct` channel (global UPSTREAM_BASE_URL, no D1 channel)
  // keeps the legacy bare 'direct' label, not 'direct#direct'.
  const channelLabel = (channel && channel.id !== 'direct')
    ? `${channel.name}#${channel.id}` : 'direct';
  return { upstreamModel, upstream, upstreamKey, channelLabel, baseUrlRejected };
}

// Async variant of channelContext(): keeps the synchronous URL/IP-literal gate
// above and adds the DNS post-resolution check for domain base_urls. The
// chat/failover path awaits this before building its upstream fetch. The
// synthetic `direct` channel (operator env.UPSTREAM_BASE_URL) is deliberately
// exempt, matching the documented design exemption.
export async function channelContextResolved(channel, model, env, fallbackKey) {
  const ctx = channelContext(channel, model, env, fallbackKey);
  if (ctx.baseUrlRejected || !channel || channel.id === 'direct' || !channel.base_url) return ctx;
  const v = await validateChannelBaseUrlResolved(channel.base_url, env);
  if (!v.ok) ctx.baseUrlRejected = v.reason;
  return ctx;
}

// Build a channel selector that excludes already-failed ids and (optionally)
// KV-cooled channels. Falls back to a synthetic `direct` channel when the
// global UPSTREAM_BASE_URL is configured but no D1 channel matches, preserving
// the legacy single-upstream behaviour exactly.
//
// Cooldown is best-effort: if excluding cooled channels would leave the D1 pool
// empty, retry selection without the cooldown filter (fail-open). Otherwise
// enabling AUTO_DISABLE would turn a total upstream outage into a local echo.
export function makeSelectAvailable({ DB, KV, env, model, group, autoDisable, selectOpts = {}, affinity }) {
  // selectOpts may be a plain option object (legacy) or a channelSelectPlan
  // ({native, fallback[]}). GAP-008 made `native` an array of tiers (GAP-005
  // did the same when installed); flatten every tier before handing a plain
  // options object to db.selectChannel, which ignores an enclosing `native`
  // key. Native tiers are tried first, then cross-protocol fallbacks,
  // regardless of channel priority.
  const nativePlans = Array.isArray(selectOpts?.native) ? selectOpts.native : [selectOpts?.native];
  const fallbacks = Array.isArray(selectOpts?.fallback) ? selectOpts.fallback : [];
  const plans = (selectOpts && (selectOpts.native || Array.isArray(selectOpts.fallback)))
    ? [...nativePlans, ...fallbacks].filter(Boolean)
    : [selectOpts];
  // GAP-051: every tier sees the same request-local affinity context. The
  // context carries its resolved state, so the preference is resolved only
  // once and failover retries (which pass excludeIds) never re-pin a request.
  const resolvedPlans = affinity
    ? plans.map((opts) => ({ ...(opts || {}), affinity }))
    : plans;

  async function pickFrom(opts, failed, cooled, usingGroup) {
    let ch = null;
    if (cooled.size) {
      ch = await db.selectChannel(DB, model, usingGroup, new Set([...failed, ...cooled]), opts);
    }
    if (!ch) ch = await db.selectChannel(DB, model, usingGroup, failed, opts);
    // Fail-open for retries: when a small pool is fully excluded by prior
    // failures, allow a transient-failing channel to be selected again (its
    // next call may succeed — upstream RetryTimes re-selects too). Channels
    // that are actually cooled down stay excluded, so cooldown is respected.
    // This is bounded by maxRetries in relayWithFailover, never unbounded.
    if (!ch && failed.size) ch = await db.selectChannel(DB, model, usingGroup, cooled.size ? cooled : null, opts);
    return ch;
  }

  // GAP-052: `usingGroup` lets one logical request try the ordered Auto
  // groups. Without it the selector is byte-for-byte the legacy single-group
  // path; db.selectChannel still applies enabled/ability/priority filtering.
  return async function selectAvailable(excludeIds, usingGroup) {
    usingGroup = usingGroup || group;
    const failed = new Set(excludeIds || []);
    let cooled = new Set();
    if (autoDisable && KV) cooled = await cooledDownIds(KV);

    for (const opts of resolvedPlans) {
      const ch = await pickFrom(opts || {}, failed, cooled, usingGroup);
      if (ch) return ch;
    }
    if (env.UPSTREAM_BASE_URL) {
      return { id: 'direct', name: 'direct', base_url: env.UPSTREAM_BASE_URL, key: '', model_mapping: '' };
    }
    return null;
  };
}

// Bounded failover loop. `attempt(channel, index)` performs one protocol fetch
// and returns { status, errorText, response, ... } (or throws for a network
// exception). Returns:
//   { ok:true,  channel, result, attempts }
//   { ok:false, noChannel:true, attempts }
//   { ok:false, last, decision, attempts }
//
// Iteration 39: a disable-worthy fault on a multi-key pool disables the failing
// KEY (upstream handlerMultiKeyUpdate) instead of cooling the whole channel
// down. `onKeyDisable(channel, { keyIndex, status, errorText, isException })`
// returns { disabled, allDisabled }; only when the pool still has enabled keys
// (`disabled === true && allDisabled === false`) the channel-level cooldown is
// skipped, so the healthy keys of the same pool keep serving.
export async function relayWithFailover({
  maxRetries = 0,
  autoDisable = false,
  autoDisableKey = false,
  cooldownSec = 60,
  selectAvailable,
  attempt,
  onDisable,
  onKeyDisable,
  onAttempt,
  decideRetry,
  onDecision,
}) {
  const exclude = new Set();
  const tries = Math.max(0, Math.trunc(Number(maxRetries) || 0)) + 1;
  let last = null;

  for (let i = 0; i < tries; i++) {
    const channel = await selectAvailable(exclude);
    if (!channel) {
      // Only the very first pick can legitimately mean "no channel configured".
      if (i === 0) return { ok: false, noChannel: true, attempts: 0, last };
      return {
        ok: false, last, attempts: i,
        decision: { retry: false, reason: 'no_remaining_channel' },
      };
    }

    let outcome;
    let isException = false;
    try {
      outcome = await attempt(channel, i);
    } catch (e) {
      isException = true;
      outcome = { errorText: 'upstream error: ' + String(e && e.message ? e.message : e) };
    }
    outcome = outcome || {};

    const status = isException ? 502 : Number(outcome.status);
    const errorText = isException ? outcome.errorText : String(outcome.errorText || '');
    const ok = !isException && status >= 200 && status < 300;

    if (onAttempt) {
      try { await onAttempt({ channel, attempt: i, status, ok }); } catch { /* ignore */ }
    }

    if (ok) return { ok: true, channel, result: outcome, attempts: i + 1 };

    last = { channel, status, errorText, isException, result: outcome };

    // Local faults (e.g. a channel whose key pool is exhausted, or a bad
    // request) are not upstream failures: never fail them over to a different
    // customer's channel. The handler marks these with noRetry.
    if (outcome && outcome.noRetry) {
      return {
        ok: false, channel, last, attempts: i + 1,
        decision: { retry: false, reason: outcome.noRetryReason || 'local_fault' },
      };
    }

    if (shouldDisableChannel({ status, errorText, local: false, channelError: isException })) {
      // Key-level first: disabling one key of a pool keeps the pool usable.
      let keyDisabled = false;
      if (autoDisableKey && onKeyDisable && outcome.keyIndex !== undefined && outcome.keyIndex !== null) {
        try {
          const res = await onKeyDisable(channel, {
            keyIndex: outcome.keyIndex, status, errorText, isException,
          });
          keyDisabled = !!(res && res.disabled) && res.allDisabled !== true;
        } catch { /* best effort */ }
      }
      // Channel-level cooldown: unchanged behaviour for single-key channels and
      // for a pool that just lost its last key.
      if (!keyDisabled && autoDisable) {
        try { if (onDisable) await onDisable(channel, last); } catch { /* ignore */ }
      }
    }

    const decision = (decideRetry || decideRelayRetry)({
      status, errorText, attempt: i, maxRetries, isException,
    });
    if (onDecision) {
      try { await onDecision({ channel, attempt: i, status, decision, last }); } catch { /* ignore */ }
    }
    if (!decision.retry) return { ok: false, channel, last, decision, attempts: i + 1 };

    exclude.add(channel.id);
  }

  return {
    ok: false,
    last,
    attempts: tries,
    decision: { retry: false, reason: 'attempt_budget_exhausted' },
  };
}
