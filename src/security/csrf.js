// newapi · iteration H · CSRF Origin verification for cookie-authenticated routes.
//
// Second layer: a custom request header a cross-site page cannot send without
// a CORS preflight (OWASP "custom request header" defence, the same idea as
// Hono's csrf() and new-api's New-Api-User header). A request carrying
// `new-api-user` or `x-csrf-token` is accepted without the origin checks; the
// dashboard already sends New-Api-User on every /api call.
//
// Upstream (middleware/auth_origin.go, verified at 185e1e5) only guards the
// cookie-authenticated POST /api/user/auth/{refresh,logout}: with
// SESSION_COOKIE_SECURE off it does nothing (local dev compatibility); with it
// on, a single Origin header is required and must equal the request's own
// origin or an entry of SESSION_COOKIE_TRUSTED_URL. In both cases a missing or
// ambiguous Origin is 403 AUTH_ORIGIN_FORBIDDEN. It never adds CORS headers and
// must not be installed on relay routes.
//
// This module applies the same rule to every state-changing /api/ request that
// authenticates through the session cookie, keeps the legacy pass for clients
// that send no browser origin headers at all (curl, SDKs, the Python backtest
// use no Origin), and unlike upstream accepts same-origin-family positives
// from Fetch Metadata before falling back to strict equality.

import { isOriginAllowed } from './cors.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const EXPLICIT_AUTH_HEADERS = ['authorization', 'x-api-key', 'x-goog-api-key'];
export const DEFAULT_CSRF_PREFIXES = ['/api/'];
export const SESSION_COOKIE = 'newapi_session';
export const DEFAULT_CSRF_HEADERS = ['new-api-user', 'x-csrf-token'];

function allow() { return { ok: true, reason: '' }; }
function deny(reason) { return { ok: false, reason }; }

function pureOrigin(value) {
  const s = String(value ?? '').trim();
  if (s === '' || s === 'null' || s.includes(',')) return null;
  try { return new URL(s).origin.toLowerCase(); } catch { return null; }
}

// Same decision as upstream isAllowedSessionOrigin, plus the CORS allowlist.
function sessionOriginAllowed(origin, request, env) {
  const o = pureOrigin(origin);
  if (!o) return false;
  let self = null;
  try { self = new URL(request.url).origin.toLowerCase(); } catch { /* ignore */ }
  if (self && o === self) return true;
  const host = (request.headers.get('host') || '').trim().toLowerCase();
  if (host && (o === `https://${host}` || o === `http://${host}`)) return true;
  const trusted = String(env.SESSION_COOKIE_TRUSTED_URL || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (trusted.some((t) => pureOrigin(t) === o)) return true;
  return isOriginAllowed(o, request, env);
}

export function checkCsrf(request, env = {}, opts = {}) {
  const method = String(request.method || 'GET').toUpperCase();
  if (SAFE_METHODS.has(method)) return allow();

  let path = '/';
  try { path = new URL(request.url).pathname; } catch { /* keep default */ }
  const prefixes = opts.prefixes || DEFAULT_CSRF_PREFIXES;
  if (!prefixes.some((p) => path.startsWith(p))) return allow();

  // Explicit credentials are not ambient: a cross-site page cannot attach them
  // without a CORS preflight, which the allowlist already refuses.
  if (EXPLICIT_AUTH_HEADERS.some((h) => request.headers.get(h))) return allow();

  // Upstream mode: SESSION_COOKIE_SECURE=true makes the Origin mandatory.
  const strict = String(env.SESSION_COOKIE_SECURE ?? '').trim().toLowerCase() === 'true';
  const csrfHeaders = opts.csrfHeaders || DEFAULT_CSRF_HEADERS;
  const hasCsrfHeader = csrfHeaders.some((h) => {
    const v = request.headers.get(h);
    return v !== null && v.trim() !== '';
  });
  if (hasCsrfHeader) return allow();

  const origin = request.headers.get('origin');
  if (origin !== null && origin !== '') {
    return sessionOriginAllowed(origin, request, env)
      ? allow() : deny('request origin is not allowed');
  }

  const site = (request.headers.get('sec-fetch-site') || '').toLowerCase();
  if (site) {
    return (site === 'same-origin' || site === 'none')
      ? allow() : deny('cross-site request rejected (Sec-Fetch-Site)');
  }

  // Referer is only consulted outside strict mode: upstream never falls back.
  const referer = request.headers.get('referer');
  if (referer) {
    return sessionOriginAllowed(pureOrigin(referer), request, env)
      ? allow() : deny('cross-origin request rejected (Referer not allowed)');
  }
  if (!strict) return allow(); // legacy: non-browser clients send no browser headers
  return deny('request origin is missing');
}

// Upstream envelope: { success:false, code:'AUTH_ORIGIN_FORBIDDEN', message }.
export function csrfRejection(reason) {
  return new Response(JSON.stringify({
    success: false,
    code: 'AUTH_ORIGIN_FORBIDDEN',
    message: reason || 'request origin is not allowed',
  }), {
    status: 403,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
