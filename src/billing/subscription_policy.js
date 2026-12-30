// newapi · iteration E · subscription order policy.
//
// Loaded through importPolicy('subscription'). Pure functions describing which
// checkout-session states upstream CompleteSubscriptionOrder / ExpireSubscriptionOrder
// act on, so the webhook handlers (index.js) stay mechanical:
//
//   stripeSessionOutcome({status, payment_status}) →
//       'complete' (create the subscription) | 'expired' | 'wait' | 'ignore'
//   creemCheckoutOutcome({eventType, order}) → 'complete' | 'ignore'
//   orderTransition(from, to) → whether a pending order may move to `to`
//       (success is create-only from pending; expired/failed are terminal).

export const version = 1;

export function stripeSessionOutcome(session) {
  const status = String(session?.status || '');
  const paid = String(session?.payment_status || '');
  if (status === 'expired') return 'expired';
  if (status !== 'complete') return 'ignore';
  if (paid === 'paid') return 'complete';
  // Delayed payment methods: wait for checkout.session.async_payment_*.
  return 'wait';
}

export function creemCheckoutOutcome(event) {
  if (String(event?.eventType || '') !== 'checkout.completed') return 'ignore';
  const order = event?.object?.order || {};
  if (String(order.status || '') !== 'paid') return 'ignore';
  return 'complete';
}

const ALLOWED = {
  pending: new Set(['success', 'expired', 'failed']),
  success: new Set([]),
  expired: new Set([]),
  failed: new Set([]),
};

export function orderTransition(from, to) {
  return ALLOWED[String(from)] ? ALLOWED[String(from)].has(String(to)) : false;
}

let installed = null;

export function install(ctx = {}) {
  installed = { at: Date.now(), ctx: Object.keys(ctx) };
  return { name: 'subscription', version, stripeSessionOutcome, creemCheckoutOutcome, orderTransition };
}

export function installedInfo() {
  return installed;
}
