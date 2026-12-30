// Local verification entry point for iteration E (GAP-013 / GAP-014).
//
// The main Worker never routes billing requests yet (src/index.js must not be
// modified by this session). This verifier is a NEW file that mounts
// src/billing/index.js in front of the real Worker, keeping every other route
// (login, user, relay, static assets) unchanged. It is run with a second
// wrangler dev on port 8788 through a generated, git-ignored wrapper config
// (tests/verify_subscription_payment.mjs writes it to /tmp), so the shared dev
// server on :8787 is never restarted.
//
//   import worker from './src/billing/verify/worker.js';
//   export default worker;

import base from '../../index.js';
import { handleBilling } from '../index.js';

function isBillingPath(path) {
  if (path.startsWith('/api/subscription')) return true;
  if (path === '/api/stripe/webhook' || path === '/api/creem/webhook' || path === '/api/waffo/webhook') return true;
  if (path.startsWith('/api/waffo-pancake/webhook/')) return true;
  if (path === '/api/user/epay/notify') return true;
  if (path === '/api/option/payment_compliance' || path === '/api/option/payment_config') return true;
  if (path.startsWith('/api/option/waffo-pancake/')) return true;
  if (path === '/api/internal/maintenance') return true;
  if (path === '/api/__runtime_info') return true;
  // User-facing payment endpoints. The current handleUser answers some of them
  // with stubs; the billing module is authoritative for all of them here.
  return [
    '/api/user/topup/info', '/api/user/topup/self', '/api/user/amount', '/api/user/pay',
    '/api/user/stripe/amount', '/api/user/stripe/pay', '/api/user/creem/pay',
    '/api/user/waffo/amount', '/api/user/waffo/pay',
    '/api/user/waffo-pancake/amount', '/api/user/waffo-pancake/pay',
  ].includes(path);
}

const isUserTopupAdmin = (req, path) => (path === '/api/user/topup' || path === '/api/user/topup/complete');

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (isBillingPath(pathname) || isUserTopupAdmin(request, pathname)) {
      const res = await handleBilling(request, env, pathname, new URL(request.url));
      if (res) return res;
    }
    return base.fetch(request, env, ctx);
  },
  scheduled(event, env, ctx) {
    return base.scheduled ? base.scheduled(event, env, ctx) : undefined;
  },
};
