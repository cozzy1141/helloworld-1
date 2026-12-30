// newapi · iteration H · security hardening entry point.
//
// Wiring: src/index.js must export `withSecurity(worker)` (see
// reports/iteration-h-security.md §4). The wrapper is the first and last thing
// a request touches:
//
//   withSecurity({ fetch, scheduled })
//     fetch: guardRequest  -> the worker's own fetch -> finalizeResponse
//
//   - guardRequest: CSRF origin check, request body limits, CSRF header check
//   - finalizeResponse: CORS allowlist, Secure cookies, CSRF header check again
//     (for responses that do not pass through the worker, e.g. early rejects)
//
// Authentication for the body-limit decision is resolved with the real session
// / API-key lookups (verified), never "did the client send an Authorization
// header".

import { hardenCorsHeaders } from './cors.js';
import { checkCsrf, csrfRejection } from './csrf.js';
import { hardenSetCookies } from './cookie.js';
import { guardBody } from './body_limit.js';
import { loadSsrfConfig, validateUrl, validateUrlResolved, resolveHostCached, DEFAULT_DOH_ENDPOINT } from './ssrf.js';
import { reportSsrfHatchPosture } from './ssrf_ops.js';

export * from './cors.js';
export * from './csrf.js';
export * from './cookie.js';
export * from './body_limit.js';
export * from './ssrf.js';
export * from './ssrf_ops.js';

// Resolve the credential the relay/admin layers accept. `deps` lets tests and
// embedders inject lookups without importing the Worker's database module:
//   deps.sessionSecret(env), deps.verifySession(token, secret),
//   deps.sessionCookie, deps.lookupToken(env, key) -> truthy for a valid key
// `deps.resolveSession(request, env)` (src/auth/session.js) is preferred when
// supplied: it covers the v2 session registry, revoked/stale (auth_version)
// sessions and the legacy signed cookie without a D1 write (touch: false).
// When no deps are given, makeAuthenticator lazily pulls in
// src/auth/session.js::resolveSession (request, env, opts) plus lib.js
// verifySession, so callers only need `makeAuthenticator()`. When a dependency
// is missing the corresponding credential is not accepted (fail closed: the
// request is treated as anonymous). API keys are only recognized through
// `deps.lookupToken(env, key)`, so callers that want them verified should pass
// the real database lookup.
export function makeAuthenticator(deps = {}) {
  return async function isAuthenticated(request, env = {}) {
    if (!deps.resolveSession && typeof deps.sessionSecret !== 'function') {
      try {
        const [auth, lib] = await Promise.all([import('../auth/session.js'), import('../lib.js')]);
        deps.resolveSession = auth.resolveSession;
        deps.verifySession = lib.verifySession;
        deps.sessionSecret = auth.sessionSecret;
        deps.sessionCookie = lib.SESSION_COOKIE;
      } catch { /* module not present in this checkout */ }
    }
    // Order: verified API key (an explicit bearer/key credential stands on its
    // own), then the session cookie registry, then the cookie signature.
    if (typeof deps.lookupToken === 'function') {
      let key = null;
      const auth = request.headers.get('authorization') || '';
      const m = /^Bearer\s+(\S+)$/i.exec(auth);
      if (m) key = m[1];
      if (!key) key = request.headers.get('x-api-key');
      if (!key) { try { key = new URL(request.url).searchParams.get('key'); } catch { /* ignore */ } }
      if (key) {
        try { if (await deps.lookupToken(env, key)) return true; } catch { /* invalid */ }
      }
    }
    if (typeof deps.resolveSession === 'function') {
      try {
        // Same argument order as src/auth/session.js (request first).
        const r = await deps.resolveSession(request, env, { touch: false });
        // Any definitive answer (valid, revoked, stale, no cookie at all) is
        // final: falling back to the signature check would resurrect sessions
        // resolveSession deliberately rejected.
        if (r === null || typeof r === 'object') return !!(r && r.ok);
      } catch { /* resolver failed: fall back to the cookie signature check */ }
    }
    const cookieName = deps.sessionCookie || 'newapi_session';
    const cookies = request.headers.get('cookie') || '';
    for (const part of cookies.split(';')) {
      const i = part.indexOf('=');
      if (i <= 0) continue;
      if (part.slice(0, i).trim() !== cookieName) continue;
      const token = part.slice(i + 1).trim();
      // v2 cookies are '<64 hex sid>.<sig>'; a bare verifySession can never
      // accept those, so only v1 payloads ('<b64>.<b64>') are checked here.
      if (!token || /^[0-9a-f]{64}\./i.test(token)) continue;
      if (typeof deps.verifySession !== 'function' || typeof deps.sessionSecret !== 'function') continue;
      try {
        if (await deps.verifySession(token, deps.sessionSecret(env))) return true;
      } catch { /* invalid */ }
    }
    return false;
  };
}

// Pre-handler checks. Returns { response } to short-circuit, or { } to continue.
export async function guardRequest(request, env = {}, opts = {}) {
  const csrf = checkCsrf(request, env, opts.csrf);
  if (!csrf.ok) return { response: csrfRejection(csrf.reason) };
  const body = await guardBody(request, env, opts.body);
  if (!body.ok) return { response: body.response };
  return {};
}

// Post-handler hardening: CORS allowlist + Secure cookies on any response.
export function finalizeResponse(response, request, env = {}) {
  if (!response || response.status === 101 || response.webSocket) return response;
  const headers = new Headers(response.headers);
  hardenCorsHeaders(headers, request, env);
  hardenSetCookies(headers, request, env);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// Wrap a Worker module ({ fetch, scheduled, ... }). `opts.authenticate` is
// `(request, env) => Promise<boolean>`; defaults to makeAuthenticator(opts.deps).
// `opts.csrf` / `opts.body` are forwarded to guardRequest.
// One line per open SSRF escape hatch, emitted on the first request of each
// isolate (module-memoised in ssrf_ops.js). Observation only: the verdict is
// computed by validateChannelBaseUrl* and is not influenced here. Wrapped so a
// logging failure can never turn into a request failure.
function ssrfDnsFlagConfigured(env) {
  const raw = env?.SSRF_DNS_POST_RESOLVE;
  return raw !== undefined && raw !== null && String(raw).trim() !== '';
}

function reportSsrfPosture(env) {
  try {
    const cfg = loadSsrfConfig(env);
    reportSsrfHatchPosture({
      dnsPostResolve: dnsPostResolveEnabled(env),
      // Explicit SSRF_DNS_POST_RESOLVE = an operator decision (hatch); absent
      // means the runtime default, which ssrf_ops reports as INFO, not WARN.
      dnsConfigured: ssrfDnsFlagConfigured(env),
      allowPrivateIp: cfg.allowPrivateIp,
    });
  } catch { /* never break the request path over a log line */ }
}

export function withSecurity(worker, opts = {}) {
  const authenticate = opts.authenticate || makeAuthenticator(opts.deps);
  const bodyOpts = { ...(opts.body || {}), isAuthenticated: authenticate };
  return {
    ...worker,
    async fetch(request, env, ctx) {
      reportSsrfPosture(env);
      let res;
      try {
        const pre = await guardRequest(request, env, { csrf: opts.csrf, body: bodyOpts });
        res = pre.response || await worker.fetch(request, env, ctx);
      } catch (e) {
        console.error('security guard failed', e);
        res = new Response(JSON.stringify({ success: false, message: 'internal error' }), {
          status: 500, headers: { 'content-type': 'application/json; charset=utf-8' },
        });
      }
      return finalizeResponse(res, request, env);
    },
  };
}

// Channel base_url check for the admin create/update and relay path. With
// `{ resolve: true }` the DNS answers are also vetted through DoH (network).
export function validateChannelBaseUrl(baseUrl, env = {}, opts = {}) {
  const cfg = opts.config || loadSsrfConfig(env);
  return opts.resolve ? validateUrlResolved(baseUrl, cfg, opts.resolver) : validateUrl(baseUrl, cfg);
}

// Whether the outbound (relay) path must resolve the channel hostname and vet
// every A/AAAA answer. Explicit env wins (`true`/`false`); otherwise the edge
// runtime (workerd, no Node `process`) enables it and the Node unit-test runner
// leaves it off so the suite never performs real DNS. Tests that exercise the
// resolver set SSRF_DNS_POST_RESOLVE=true and point SSRF_DOH_ENDPOINT at a
// local stub. This is a test-runtime accommodation, not a production switch:
// workers deployments always get the check unless an operator opts out.
function isWorkerdRuntime() {
  // Positive detection so enabling nodejs_compat (which defines `process`)
  // cannot silently turn the DNS gate off in production.
  try {
    return typeof navigator !== 'undefined'
      && /Cloudflare-Workers/i.test(String(navigator.userAgent || ''));
  } catch { return false; }
}

export function dnsPostResolveEnabled(env = {}) {
  const raw = env.SSRF_DNS_POST_RESOLVE;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    return ['1', 'true', 'yes', 'on'].includes(String(raw).trim().toLowerCase());
  }
  // Workerd: on by default (also when nodejs_compat defines `process`).
  // Node (tests/CLI): off unless explicitly enabled, so no suite hits DoH.
  return isWorkerdRuntime() || typeof process === 'undefined';
}

// Build the resolver used by the outbound path. `opts.resolver` (tests) wins;
// otherwise a short-TTL cached DoH lookup against env.SSRF_DOH_ENDPOINT or the
// Cloudflare JSON endpoint.
export function channelDnsResolver(env = {}, opts = {}) {
  if (typeof opts.resolver === 'function') return opts.resolver;
  const endpoint = opts.dohEndpoint || env.SSRF_DOH_ENDPOINT || DEFAULT_DOH_ENDPOINT;
  const ttlRaw = env.SSRF_DNS_CACHE_TTL;
  const ttlSec = ttlRaw === undefined || ttlRaw === '' ? undefined : Number(ttlRaw);
  return (host) => resolveHostCached(host, {
    endpoint,
    fetchImpl: opts.fetchImpl || fetch,
    ...(Number.isFinite(ttlSec) ? { ttlSec } : {}),
  });
}

// Async base_url gate used before an outbound relay dial: synchronous URL /
// IP-literal checks first, then a DoH A/AAAA lookup whose every answer is
// vetted by the same private/reserved/metadata/list rules. Any lookup error or
// empty answer fails closed. `force` pins the check on (used by tests).
export async function validateChannelBaseUrlResolved(baseUrl, env = {}, opts = {}) {
  const cfg = opts.config || loadSsrfConfig(env);
  if (!opts.force && !dnsPostResolveEnabled(env)) return validateUrl(baseUrl, cfg);
  return validateUrlResolved(baseUrl, cfg, channelDnsResolver(env, opts));
}
