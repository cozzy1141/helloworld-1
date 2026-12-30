// SSRF residual P1 · manual-redirect relay dial.
//
// Workers' fetch() follows redirects by default, which bypassed every SSRF
// check on the *first* URL: an allowed upstream could answer 302 Location:
// http://169.254.169.254/ and the runtime dialled it directly. This wrapper
// forces `redirect: 'manual'` and walks the chain hop by hop:
//
//   * every Location is resolved against the current URL and re-run through the
//     full channel gate — protocol, port, credentials, IP literal, and (for a
//     domain) the DNS post-resolution check;
//   * at most 10 redirects (same limit as upstream new-api's CheckRedirect);
//   * a non-http(s) target, a rejected target, an unparseable Location or a
//     hop-count overflow returns a deterministic HTTP 400 upstream error
//     instead of being dialled;
//   * Authorization/Cookie-style headers are dropped when the origin changes,
//     matching fetch's redirect semantics (never leak a channel key);
//   * 303 (and 301/302 for non-GET/HEAD) switch to GET and drop the body, 307
//     and 308 preserve method and body.
//
// Workerd's exact manual-redirect response shape (Location visibility vs an
// opaqueredirect response) is not something this checkout can run; if a 3xx
// arrives without a readable Location we do not follow it and the caller sees
// a non-ok upstream response. That fails closed either way.

import { loadSsrfConfig } from '../security/ssrf.js';
import { validateChannelBaseUrlResolved } from '../security/index.js';

export const MAX_RELAY_REDIRECTS = 10;
export const SSRF_REJECT_HEADER = 'x-newapi-ssrf-reject';
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
// Credentials / routing headers that must not cross an origin boundary.
const SENSITIVE_HEADERS = [
  'authorization', 'cookie', 'proxy-authorization',
  'x-api-key', 'x-goog-api-key', 'mj-api-secret', 'host',
];

function rejected(reason) {
  return new Response(JSON.stringify({
    error: { message: `channel base_url rejected: ${reason}`, type: 'invalid_request_error' },
  }), {
    status: 400,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      [SSRF_REJECT_HEADER]: encodeURIComponent(reason),
    },
  });
}

// Callers that own local-error rendering (e.g. the chat relay's
// baseUrlRejected branch) read the reason without consuming the body.
export function ssrfRejectReason(res) {
  const raw = res?.headers?.get?.(SSRF_REJECT_HEADER);
  if (!raw) return '';
  try { return decodeURIComponent(raw); } catch { return raw; }
}

export async function relayFetch(url, init = {}, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const env = opts.env || {};
  const cfg = opts.config || loadSsrfConfig(env);
  const rawMax = Number(opts.maxRedirects);
  const maxRedirects = Number.isFinite(rawMax)
    ? Math.max(0, Math.trunc(rawMax)) : MAX_RELAY_REDIRECTS;

  let current = typeof url === 'string' ? url : String(url);
  let method = String(init.method || 'GET').toUpperCase();
  let body = init.body;
  // Keep the caller's header shape (plain object / Headers / pairs) until a
  // cross-origin hop or a method rewrite actually requires editing it.
  let headers = init.headers;

  for (let hop = 0; ; hop++) {
    const res = await fetchImpl(current, {
      ...init, method, body, headers, redirect: 'manual',
    });
    if (!REDIRECT_STATUS.has(res.status)) return res;

    const location = res.headers.get ? res.headers.get('location') : null;
    // No readable Location (e.g. an opaqueredirect response): never follow.
    if (!location) return res;
    if (hop >= maxRedirects) return rejected('too many upstream redirects');

    let next;
    try { next = new URL(location, current); } catch { return rejected('invalid redirect location'); }
    if (next.protocol !== 'http:' && next.protocol !== 'https:') {
      return rejected('redirect target must use http or https');
    }
    const target = next.toString();

    // Full gate: the same sync rules as the first hop plus DNS post-resolution.
    const v = await validateChannelBaseUrlResolved(target, env, { config: cfg });
    if (!v.ok) return rejected(`redirect target rejected: ${v.reason}`);

    // Release the 3xx body before dialling the next hop.
    try { await res.body?.cancel?.(); } catch { /* already consumed */ }

    const sameOrigin = new URL(current).origin === next.origin;
    if (!sameOrigin) {
      headers = new Headers(headers);
      for (const name of SENSITIVE_HEADERS) headers.delete(name);
    }
    // Fetch redirect semantics: 303 -> GET; 301/302 rewrite any non-GET/HEAD.
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method !== 'GET' && method !== 'HEAD')) {
      method = 'GET';
      body = undefined;
      headers = new Headers(headers);
      headers.delete('content-type');
      headers.delete('content-length');
    }
    current = target;
  }
}
