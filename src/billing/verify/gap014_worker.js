// newapi · GAP-014 · verification Worker entry point (new file).
//
// The shared src/index.js deliberately keeps the first-batch billing gate;
// this entry mounts the payment subsystem in front of it without editing the
// router, exactly like billing/verify/worker.js, and adds the one GAP-014
// endpoint that did not exist yet:
//
//   GET /api/user/topup/status?trade_no=<id>   (session/PAT authenticated)
//
// Usage: `import worker from './src/billing/verify/gap014_worker.js'` in a
// throw-away wrangler config. No production worker is changed by this file.

import billingWorker from './worker.js';
import { handleTopUpStatusRequest, TOPUP_STATUS_PATH } from '../payment/gap014.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === TOPUP_STATUS_PATH) {
      return handleTopUpStatusRequest(request, env, url);
    }
    return billingWorker.fetch(request, env, ctx);
  },
  scheduled(event, env, ctx) {
    return billingWorker.scheduled ? billingWorker.scheduled(event, env, ctx) : undefined;
  },
};
