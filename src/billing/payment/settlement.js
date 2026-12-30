// newapi · iteration E · payment settlement bridge.
//
// Loaded through importPolicy('settlement'). The webhook and notification
// handlers in src/billing/index.js funnel every "the provider says it was
// paid" decision through this module so the rules live in one place:
//
//   * subscription orders are completed before wallet top-ups (upstream
//     Stripe fulfillOrder keys both on client_reference_id);
//   * the provider that receives the callback must match the provider that
//     issued the order (cross-gateway callback protection);
//   * the paid amount is compared with the order's expected money using the
//     top-up policy (one-cent tolerance).
//
// Dependencies are injected: the host passes `db`, `orders` (get by trade no
// for both order kinds), `completeSubscriptionOrder`, `completeTopUp`.

export const version = 1;

let deps = null;

export function install(depsIn = {}) {
  deps = depsIn;
  return { name: 'settlement', version, settle };
}

export function settlementDeps() { return deps; }

/**
 * settle({ tradeNo, provider, paidMinorUnits, currency, payload, paymentMethod })
 *   → { kind: 'subscription' | 'topup' | 'none', ok, alreadyDone?, reason? }
 */
export async function settle({ tradeNo, provider, paidMinorUnits, currency = 'USD', payload = '', paymentMethod = '' } = {}) {
  if (!deps) return { kind: 'none', ok: false, reason: 'settlement module not installed' };
  const sub = await deps.findSubscriptionOrder(tradeNo);
  if (sub) {
    if (sub.payment_provider !== provider) return { kind: 'subscription', ok: false, reason: 'provider-mismatch' };
    const r = await deps.completeSubscriptionOrder({ tradeNo, provider, paymentMethod, providerPayload: payload });
    return { kind: 'subscription', ok: r.ok, alreadyDone: !!r.alreadyDone, reason: r.reason, plan: r.plan };
  }
  const top = await deps.findTopUp(tradeNo);
  if (top) {
    if (top.payment_provider !== provider) return { kind: 'topup', ok: false, reason: 'provider-mismatch' };
    const r = await deps.completeTopUp(tradeNo, { expectedProvider: provider, actualPaymentMethod: paymentMethod });
    return { kind: 'topup', ok: r.ok, alreadyDone: !!r.alreadyDone, reason: r.reason, quota: r.quota, order: r.order };
  }
  return { kind: 'none', ok: false, reason: 'not-found' };
}
