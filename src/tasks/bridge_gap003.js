// newapi · GAP-003: request → task-protocol bridge, the only new generic
// surface src/index.js needs.
//
// Why: the protocol routes (src/tasks/routes_gap003.js) take a Web Request,
// while handleV1() already holds the parsed body and the resolved
// token / user / pricing / group. Going back through the auth pipeline would
// either consume the body or depend on routable auth details.
//
// Wiring in src/index.js (integration step, ~6 lines):
//
//   import { routeTaskProtocol } from './tasks/bridge_gap003.js';
//
//   // 1) right after `token`, `user`, `pricingCfg`, `groupCtx` are resolved and
//   //    before the endpoint dispatcher (isImages / isVideo …):
//   const bridged = await routeTaskProtocol(request, env, ctx, {
//     path, url, token, user, pricingCfg, groupCtx, headers, requestId,
//   });
//   if (bridged) { rateLease?.commit(); return bridged; }   // the bridge owns its own limit lease
//   // 2) then the request may be consumed differently than index.js expects:
//   //    the bridge reads `request.body` *cloned* (index.js does not clone), so
//   //    index.js itself must keep the original Request untouched — return
//   //    the bridged response immediately and do not read the body again.
//
// It is safe to leave out: every path not listed in routes_gap003.js, every
// unclaimed model (dall-e-3, sora-2, gpt-4o on /v1/responses …) and every
// request method the existing handlers already accept returns null here, so
// the relay keeps handling them exactly as before.
//
// The bridge has its own rate-limit admission (like handleV1 does for relay
// POSTs) because a bridged request returns before index.js reaches its own
// admission block. Rate-limit state is D1-backed, so there is exactly one
// admission per request either way.

import { json } from '../lib.js';
import * as modelRateLimit from '../model_rate_limit.js';
import { errorResponse, relayHeaders } from './http.js';
import { routeTaskProtocolRequest, matchTaskProtocolRoute } from './routes_gap003.js';

function httpError(message, status, headers, type = 'invalid_request_error', code = '') {
  return errorResponse(message, status, headers, type, code);
}

// Enter with the caller's Request but an unread body: the routes read JSON via
// request.json(); index.js may already have called request.clone() elsewhere,
// so hand over a fresh Request built from the original.
function freshRequest(request) {
  const hasBody = !(request.method === 'GET' || request.method === 'HEAD');
  return new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body: hasBody ? request.clone().body : undefined,
    duplex: hasBody ? 'half' : undefined,
    redirect: 'manual',
  });
}

function withAuth(rc, opts) {
  return {
    token: opts.token,
    user: opts.user,
    pricingCfg: opts.pricingCfg,
    groupCtx: opts.groupCtx,
  };
}

// The existing index.js handlers that own a path today. The bridge never takes
// these away: every GAP-003 route either returns null for them (unclaimed model
// / relay body) or replaces the honouring handler on purpose (Veo
// :predictLongRunning, gpt-image-* images, Veo /v1/videos).
export const BRIDGE_OWNED_PATHS = Object.freeze([
  '/v1/responses',
  '/v1/videos',
  '/v1/images/generations',
  '/v1/images/edits',
  '/v1beta/models/*:predictLongRunning',
  '/v1beta/models/*/operations/*',
]);

export async function routeTaskProtocol(request, env, ctx, opts = {}) {
  const url = opts.url || new URL(request.url);
  const pathname = opts.path || url.pathname;
  const route = matchTaskProtocolRoute(pathname);
  if (!route) return null;
  const headers = opts.headers || relayHeaders(request, opts.requestId || '');
  const method = request.method;

  // Veo submit is a Gemini route: a non-plugin body (plain generateContent
  // style instances it does not serve) must stay with gemini.js.
  if (route.kind === 'veo_submit' && method === 'POST') {
    const peek = await request.clone().json().catch(() => null);
    if (!peek || !Array.isArray(peek.instances) || !peek.instances.length) return null;
  }
  if (route.kind === 'video_retrieve' && request.method === 'HEAD') return null;

  let rateLease = null;
  if (method === 'POST') {
    const admission = await modelRateLimit.admitModelRequest(env.DB, {
      userId: opts.user.id, group: opts.groupCtx.group, env,
    });
    if (!admission.allowed) {
      const limit = admission.reason === 'total' ? admission.limits.total : admission.limits.success;
      const minutes = admission.config.duration_minutes;
      const message = admission.reason === 'total'
        ? `请求速率限制：每 ${minutes} 分钟最多 ${limit} 次请求`
        : `请求速率限制：每 ${minutes} 分钟最多 ${limit} 次成功请求`;
      return errorResponse(message, 429, {
        ...headers, 'retry-after': String(admission.retry_after), 'x-newapi-ratelimit-reason': admission.reason,
      }, 'rate_limit_error', 'RATE_LIMIT_EXCEEDED');
    }
    rateLease = admission.lease || null;
  }

  const response = await routeTaskProtocolRequest(freshRequest(request), env, ctx, {
    url: new URL(pathname + url.search, url.origin),
    requestId: opts.requestId || '',
    auth: withAuth(null, opts),
    rateLease,
    deps: opts.deps || {},
  });
  if (!response) {
    // Not the plugin's shape after all: give the rate-limit slot back so the
    // relay handler's own admission sees the request.
    await rateLease?.fail();
    return null;
  }
  return response;
}

// Synchronous check usable before any async work (metrics/tests).
export function bridgeOwnsPath(pathname) {
  return matchTaskProtocolRoute(pathname) !== null;
}

export { json, httpError };
