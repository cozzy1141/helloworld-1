// newapi · GAP-013a · activation gate for the billing subsystem.
//
// `src/index.js` owns the router; this module owns *which paths are handed to*
// `handleBilling`. Keeping the list here means the router needs one unconditional
// call and the payment slices can be opened without touching shared code.
//
// Upstream reference: router/api-router.go @ 04dfcbb (subscription slice
// :177-211; related payment routes :64-69, :89-90, :122-133, :157-158, :225).
// The set below is the whole activated GAP-013 surface that has a matching
// upstream route: 013a plans/self/preference/balance and top-up management,
// 013b Epay pay/notify/return and 013c the Stripe, Creem, Waffo and Waffo
// Pancake pay/webhook routes. Each handler still re-checks compliance and
// gateway credentials, so an unconfigured channel stays dead.
//
// MISSING-UPSTREAM — no route/handler match in upstream 04dfcbb (router/,
// controller/, service/ grep = 0). These local-only paths are NOT activated
// here; they are recorded as MISSING-UPSTREAM, not defects to be assigned,
// and no replacement endpoint is invented. Existing coverage of them is kept
// in the suites (it documents the boundary), but it is not a 013 deliverable:
//   MISSING-UPSTREAM GET /api/subscription/orders
//   MISSING-UPSTREAM GET /api/subscription/invoices
//   MISSING-UPSTREAM GET /api/subscription/invoices/:id
//   MISSING-UPSTREAM POST /api/internal/maintenance
export const MISSING_UPSTREAM_PATHS = Object.freeze([
  'GET /api/subscription/orders',
  'GET /api/subscription/invoices',
  'GET /api/subscription/invoices/:id',
  'POST /api/internal/maintenance',
]);

const FIRST_BATCH_PATHS = new Set([
  // 013b — Epay
  'POST /api/user/pay',
  'GET /api/user/epay/notify', 'POST /api/user/epay/notify',
  'POST /api/subscription/epay/pay',
  'GET /api/subscription/epay/notify', 'POST /api/subscription/epay/notify',
  'GET /api/subscription/epay/return', 'POST /api/subscription/epay/return',
  // 013c — Stripe / Creem / Waffo / Waffo Pancake
  'POST /api/user/stripe/pay', 'POST /api/user/creem/pay',
  'POST /api/user/waffo/pay', 'POST /api/user/waffo/amount',
  'POST /api/user/waffo-pancake/pay', 'POST /api/user/waffo-pancake/amount',
  'POST /api/subscription/stripe/pay', 'POST /api/subscription/creem/pay',
  'POST /api/subscription/waffo-pancake/pay',
  'POST /api/stripe/webhook', 'POST /api/creem/webhook', 'POST /api/waffo/webhook',
  'GET /api/subscription/plans',
  'GET /api/subscription/self',
  'PUT /api/subscription/self/preference',
  'POST /api/subscription/balance/pay',
  'GET /api/user/topup/info',
  'GET /api/user/topup/self',
  'POST /api/user/topup/complete',
  'GET /api/user/amount',
  'POST /api/user/amount',
  'GET /api/user/stripe/amount',
  'POST /api/user/stripe/amount',
  'POST /api/option/payment_compliance',
]);

const ADMIN_PREFIX = '/api/subscription/admin/';

// True when this path/method belongs to the currently enabled billing surface.
// `/api/user/topup` is method-split: GET is the admin order list (billing),
// POST is the redemption-code endpoint and must stay in `handleUser`.
export function isFirstBatchBillingPath(path, method = 'GET') {
  const p = String(path || '');
  const m = String(method || 'GET').toUpperCase();
  if (FIRST_BATCH_PATHS.has(`${m} ${p}`)) return true;
  if (p === '/api/subscription/admin' || p.startsWith(ADMIN_PREFIX)) return true;
  if (p.startsWith('/api/waffo-pancake/webhook/')) return m === 'POST';
  if (p === '/api/user/topup') return m === 'GET';
  return false;
}
