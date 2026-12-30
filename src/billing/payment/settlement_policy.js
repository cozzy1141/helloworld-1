// newapi · iteration E · top-up settlement policy.
//
// Loaded through importPolicy('topup') (src/billing/index.js). Everything here
// is plain data/functions so it can be reasoned about without touching D1:
//
//   * compare(due, paid): how a provider's paid amount relates to the order's
//     expected money (paid providers round and convert currency; we accept a
//     one-cent tolerance, the convention Stripe and Creem use);
//   * creditFor(order, quotaPerUnit): credited quota, delegated to the channel
//     rules in src/billing/topup.js (stripe → Money, creem → Amount, rest →
//     Amount × QuotaPerUnit);
//   * statusAfter(event): terminal status implied by a provider event, or ''
//     when the event is informational only.
//
// The policy is installed by the module loader; `install` keeps a reference so
// the activation layer can report which version is live.

export const version = 1;

export function compare(dueMoney, paidMinorUnits, currency = 'USD') {
  const due = Number(dueMoney) || 0;
  const paid = currency === 'JPY' || currency === 'KRW' ? Number(paidMinorUnits) : Number(paidMinorUnits) / 100;
  const diff = Math.round((paid - due) * 100) / 100;
  if (!Number.isFinite(diff)) return 'invalid';
  if (Math.abs(diff) <= 0.01) return 'match';
  return diff < 0 ? 'underpaid' : 'overpaid';
}

export const TERMINAL = Object.freeze({
  'checkout.session.expired': 'expired',
  'checkout.session.async_payment_failed': 'failed',
  ORDER_CLOSE: 'failed',
});

export function statusAfter(eventType) {
  return TERMINAL[String(eventType || '')] || '';
}

let installed = null;

export function install(ctx = {}) {
  installed = { at: Date.now(), ctx: Object.keys(ctx) };
  return { name: 'topup', version, compare, creditFor: ctx.creditFor || null, statusAfter };
}

export function installedInfo() {
  return installed;
}
