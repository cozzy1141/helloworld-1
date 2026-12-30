// newapi · iteration H · CORS origin allowlist (replaces "reflect any Origin +
// allow-credentials" in src/lib.js::corsHeaders).
//
// Policy:
//   - same-origin, or Origin in CORS_ALLOWED_ORIGINS  -> echo Origin + credentials
//   - any other Origin on a relay path (/v1, /v1beta) -> "*" WITHOUT credentials
//     (relay auth is an explicit API key, never an ambient cookie)
//   - any other Origin elsewhere (/api/*)             -> no allow-origin at all
//   - no Origin header (non-browser client)           -> "*" WITHOUT credentials
// "access-control-allow-credentials: true" is never combined with "*" or with
// an origin that is not on the allowlist.

const RELAY_PREFIXES = ['/v1/', '/v1beta/'];

export function normalizeCorsOrigin(value) {
  const s = String(value ?? '').trim();
  if (s === '' || s === 'null') return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin.toLowerCase();
  } catch { return null; }
}

// Comma/whitespace separated list. Entries are exact origins
// ("https://app.example.com") or one-level-or-deeper subdomain wildcards
// ("https://*.example.com"). A bare "*" is ignored on purpose: a wildcard can
// never be credentialed.
export function parseAllowedOrigins(value) {
  const items = Array.isArray(value) ? value : String(value ?? '').split(/[\s,]+/);
  const out = [];
  for (const raw of items) {
    const s = String(raw || '').trim().toLowerCase().replace(/\/+$/, '');
    if (s === '' || s === '*') continue;
    const m = /^(https?):\/\/\*\.([a-z0-9.-]+(?::\d+)?)$/.exec(s);
    if (m) { out.push({ scheme: m[1], suffix: `.${m[2]}` }); continue; }
    const exact = normalizeCorsOrigin(s);
    if (exact) out.push({ exact });
  }
  return out;
}

export function originMatches(origin, entries) {
  const o = normalizeCorsOrigin(origin);
  if (!o) return false;
  return (entries || []).some((e) => {
    if (e.exact) return e.exact === o;
    const prefix = `${e.scheme}://`;
    if (!o.startsWith(prefix)) return false;
    const rest = o.slice(prefix.length);
    return rest.length > e.suffix.length && rest.endsWith(e.suffix);
  });
}

export function isOriginAllowed(origin, request, env = {}) {
  const o = normalizeCorsOrigin(origin);
  if (!o) return false;
  let self = null;
  try { self = new URL(request.url).origin.toLowerCase(); } catch { /* ignore */ }
  if (self && o === self) return true;
  // Behind a dev proxy request.url may be rewritten to the route host; the
  // Host header is still the address the browser actually targeted, and a
  // cross-site page cannot forge it.
  const host = (request.headers.get('host') || '').trim().toLowerCase();
  if (host && (o === `https://${host}` || o === `http://${host}`)) return true;
  return originMatches(o, parseAllowedOrigins(env.CORS_ALLOWED_ORIGINS));
}

function isRelayPath(request) {
  try {
    const p = new URL(request.url).pathname;
    return RELAY_PREFIXES.some((x) => p.startsWith(x));
  } catch { return false; }
}

// Decide the two origin-dependent headers. Returns
// { allowOrigin: string|null, credentials: boolean }.
export function corsDecision(request, env = {}) {
  const origin = request.headers.get('origin');
  if (origin === null || origin === '') return { allowOrigin: '*', credentials: false };
  if (isOriginAllowed(origin, request, env)) return { allowOrigin: origin, credentials: true };
  if (isRelayPath(request)) return { allowOrigin: '*', credentials: false };
  return { allowOrigin: null, credentials: false };
}

// Drop-in replacement for lib.js::corsHeaders. `base` is the header object the
// legacy helper produced (allow-headers / allow-methods / expose-headers are
// kept as they are); only the origin-dependent headers are recomputed.
export function secureCorsHeaders(request, env = {}, base = {}) {
  const out = {};
  for (const [k, v] of Object.entries(base)) out[k.toLowerCase()] = v;
  delete out['access-control-allow-origin'];
  delete out['access-control-allow-credentials'];
  const d = corsDecision(request, env);
  if (d.allowOrigin) out['access-control-allow-origin'] = d.allowOrigin;
  if (d.credentials) out['access-control-allow-credentials'] = 'true';
  out.vary = 'Origin';
  return out;
}

// Rewrite the CORS headers of an already-built response (Headers object,
// mutated in place). Responses that carry no CORS headers are left alone.
export function hardenCorsHeaders(headers, request, env = {}) {
  if (!headers.has('access-control-allow-origin')) return headers;
  headers.delete('access-control-allow-origin');
  headers.delete('access-control-allow-credentials');
  const d = corsDecision(request, env);
  if (d.allowOrigin) headers.set('access-control-allow-origin', d.allowOrigin);
  if (d.credentials) headers.set('access-control-allow-credentials', 'true');
  const vary = (headers.get('vary') || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!vary.some((v) => v.toLowerCase() === 'origin')) vary.push('Origin');
  headers.set('vary', vary.join(', '));
  return headers;
}
