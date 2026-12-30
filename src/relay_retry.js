// relay_retry.js — protocol-agnostic bounded retry/failover for upstream calls.
//
// Connects the pure decision policy (retry_policy.js) and the failover loop
// (channel_failover.js) to a protocol-specific `attempt` callback. The callback
// owns key resolution and the actual fetch, so every capability main already
// has (multi-key pool, model_mapping, group billing context, request-id) stays
// in the handler and is simply re-run per attempt on the newly selected
// channel.
//
// When RETRY_TIMES=0 (default) and AUTO_DISABLE_CHANNEL is off, the loop runs
// exactly one attempt with no cooldown I/O: byte-for-byte the legacy behaviour.

import * as failover from './channel_failover.js';
import * as keyAutoDisable from './key_auto_disable.js';
import * as policy from './retry_policy.js';
import * as autoGroups from './token_auto_groups.js';

export function retrySettings(env) {
  return {
    maxRetries: policy.envRetryTimes(env),
    autoDisable: policy.envAutoDisable(env),
    cooldownSec: policy.envCooldownSec(env),
    // The key-level switch is resolved lazily (D1 option wins over the env) on
    // the failure path only, so a successful relay pays no extra read.
    autoDisableKey: undefined,
  };
}

// Run one logical request (possibly several channel attempts).
//
// opts:
//   env, model, group, fallbackKey  - request context
//   attempt(channel, ctx, i)        - protocol-specific single attempt; must
//       return { status, errorText, reply } | { status, response, sse:true } |
//       { status:200, echo:true } and may throw for a transport exception.
//   ctxFor(channel)                 - optional override for channelContext
//
// returns:
//   { ok, noChannel, attempts, decision, channel, ctx, result,
//     errorText, failed, finalGroup, attemptGroups, autoGroups }
export async function runRelay({
  env, model, group, fallbackKey, attempt, ctxFor,
  settings, selectOpts, affinity, autoPlan,
}) {
  const cfg = settings || retrySettings(env);
  const plan = autoPlan && autoPlan.enabled ? autoPlan : null;
  const crossRetries = plan && plan.cross_group_retry
    ? Math.min(5, Math.max(0, Math.trunc(Number(plan.cross_retries) || 0))) : 0;
  const maxRetries = Math.max(cfg.maxRetries || 0, crossRetries);
  const selectAvailable = failover.makeSelectAvailable({
    DB: env.DB, KV: env.KV, env, model, group, autoDisable: cfg.autoDisable,
    selectOpts: selectOpts || {}, affinity,
  });
  const attemptGroups = [];
  let finalGroup = group;

  // GAP-052: each failed attempt advances to the next Auto group in the
  // pre-computed order; within one group the legacy selector (ability ->
  // affinity -> enabled/priority/weight) still makes the actual channel pick.
  const selectForAttempt = async (excludeIds) => {
    const index = excludeIds ? excludeIds.size : 0;
    const wait = autoGroups.backoffForAttempt(plan, index);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    if (plan) {
      const next = autoGroups.groupForAttempt(plan, index) || group;
      if (next && next !== finalGroup) finalGroup = next;
    }
    attemptGroups[index] = finalGroup;
    return selectAvailable(excludeIds, finalGroup);
  };

  const wrappedAttempt = async (channel) => {
    const ctx = ctxFor ? await ctxFor(channel) : await failover.channelContextResolved(channel, model, env, fallbackKey);
    const out = await attempt(channel, ctx);
    return { ...(out || {}), ctx };
  };

  const loop = await failover.relayWithFailover({
    maxRetries: cfg.maxRetries,
    autoDisable: cfg.autoDisable,
    // The key-level switch itself is the D1 option checked inside
    // onKeyDisable (opt-in, default off); `false` here forces it off.
    autoDisableKey: cfg.autoDisableKey !== false,
    cooldownSec: cfg.cooldownSec,
    maxRetries,
    selectAvailable: selectForAttempt,
    attempt: wrappedAttempt,
    // Auto-group failover only retries retryable statuses (408/429/5xx) and
    // transport timeouts; auth-type 4xx fails immediately.
    decideRetry: plan ? autoGroups.decideGroupRetry : undefined,
    onAttempt: async ({ channel, attempt: i, status, ok }) => {
      const g = attemptGroups[i] || finalGroup;
      attemptGroups[i] = g;
      if (plan) {
        console.log(JSON.stringify({
          gap: 'gap052', event: 'attempt', attempt: i + 1, group: g,
          channel: channel && channel.id !== 'direct' ? `${channel.name}#${channel.id}` : 'direct',
          status: status || 0, ok: !!ok,
        }));
      }
    },
    onDisable: (ch) => failover.markCooldown(env.KV, ch.id, cfg.cooldownSec),
    // Iteration 39: resolve the (opt-in) per-key switch only when a
    // disable-worthy upstream fault actually happened.
    onKeyDisable: async (ch, fault) => {
      const keyCfg = await keyAutoDisable.loadKeyAutoDisableConfig(env.DB, env);
      if (!keyCfg.enabled) return { disabled: false, allDisabled: false };
      return keyAutoDisable.recordKeyAutoDisable(env.DB, ch, {
        keyIndex: fault?.keyIndex,
        status: fault?.status,
        errorText: fault?.errorText,
        isException: fault?.isException === true,
        now: Math.floor(Date.now() / 1000),
      });
    },
  });

  const finalResult = loop.ok ? loop.result : (loop.last && loop.last.result);
  const finalChannel = loop.ok ? loop.channel : (loop.last && loop.last.channel);
  const ctx = (finalResult && finalResult.ctx)
    || await failover.channelContextResolved(finalChannel, model, env, fallbackKey);

  return {
    ok: !!loop.ok,
    noChannel: !!loop.noChannel,
    attempts: loop.attempts || 1,
    decision: loop.decision || null,
    channel: finalChannel,
    ctx,
    result: finalResult || null,
    errorText: finalResult ? (finalResult.errorText || '') : '',
    failed: !loop.ok && !loop.noChannel,
    finalGroup,
    attemptGroups,
    autoGroups: plan ? {
      groups: plan.groups || [],
      reasons: plan.reasons || [],
      cross_group_retry: !!plan.cross_group_retry,
    } : null,
  };
}
