// newapi · iteration H · request body size limits.
//
// Upstream (verified at 185e1e5):
//   common/init.go:192            MAX_REQUEST_BODY_MB, default 128 (post-decompress)
//   common/init.go:194            ANONYMOUS_REQUEST_BODY_LIMIT_KB, default 512
//   middleware/request_body_limit.go  AnonymousRequestBodyLimit: whitelisted
//                                 anonymous routes read at most N KB, >N -> 413
//   router/api-router.go:24       applied to /setup, /user/reset, /oauth/state,
//                                 webhooks, /user/register, /user/login,
//                                 /user/login/2fa, /user/login/verify, passkey,
//                                 epay notify/return, subscription notify/return
//   common/gin.go:70              other bodies capped at MAX_REQUEST_BODY_MB
//
// The handler list above is reproduced in DEFAULT_ANONYMOUS_ROUTES. Requests
// without a verified credential are capped at the anonymous limit (whitelisted
// routes) or at min(anonymous, global) (everything else) on the declared
// Content-Length; ones without one are measured on a clone. A verified
// credential gets the global cap.

export const DEFAULT_ANON_LIMIT_KB = 512;
export const DEFAULT_MAX_BODY_MB = 128;
const BODYLESS = new Set(['GET', 'HEAD', 'OPTIONS']);
const CREDENTIAL_HEADERS = ['authorization', 'x-api-key', 'x-goog-api-key'];

export const DEFAULT_ANONYMOUS_ROUTES = [
  '/api/setup',
  '/api/user/reset',
  '/api/oauth/state',
  '/api/stripe/webhook',
  '/api/creem/webhook',
  '/api/waffo/webhook',
  '/api/waffo-pancake/webhook/',
  '/api/user/register',
  '/api/user/login',
  '/api/user/login/2fa',
  '/api/user/login/verify',
  '/api/user/login/passkey/begin',
  '/api/user/login/passkey/finish',
  '/api/user/passkey/login/begin',
  '/api/user/passkey/login/finish',
  '/api/epay/notify',
  '/api/subscription/epay/notify',
  '/api/subscription/epay/return',
];

export function isAnonymousRoute(path, routes = DEFAULT_ANONYMOUS_ROUTES) {
  return routes.some((r) => (r.endsWith('/') ? path.startsWith(r) : path === r));
}

// Positive integer, else `dflt`. `allowZero` returns 0 for an explicit "0".
function posInt(v, dflt, allowZero = false) {
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return dflt;
  if (n === 0 && allowZero) return 0;
  return n > 0 ? n : dflt;
}

// Upstream returns `limitKB << 10` from a signed int and then skips the cap
// when `maxBytes <= 0`, so a negative ANONYMOUS_REQUEST_BODY_LIMIT_KB disables
// the anonymous cap. Non-numeric values fall back to the default here.
// ANONYMOUS=0 means "use the global cap" (see guardBody).
export function loadBodyLimits(env = {}) {
  const rawKb = env.ANONYMOUS_REQUEST_BODY_LIMIT_KB;
  const n = rawKb === undefined ? DEFAULT_ANON_LIMIT_KB : Number(rawKb);
  let kb;
  if (!Number.isFinite(n) || !Number.isInteger(n) || rawKb === '') kb = DEFAULT_ANON_LIMIT_KB;
  else kb = n;
  return {
    anonymous: kb < 0 ? -1 : kb * 1024,
    global: posInt(env.MAX_REQUEST_BODY_MB, DEFAULT_MAX_BODY_MB) * 1024 * 1024,
  };
}

export function presentsCredential(request, cookieName = 'newapi_session') {
  if (CREDENTIAL_HEADERS.some((h) => request.headers.get(h))) return true;
  const cookies = request.headers.get('cookie') || '';
  if (cookies.split(';').some((p) => {
    const i = p.indexOf('=');
    return i > 0 && p.slice(0, i).trim() === cookieName && p.slice(i + 1).trim() !== '';
  })) return true;
  try { return !!new URL(request.url).searchParams.get('key'); } catch { return false; }
}

// Content-Length check. Returns { ok, declared } where declared is the parsed
// length, or null when the header is absent.
export function checkDeclaredLength(request, limit) {
  const raw = request.headers.get('content-length');
  if (raw === null || raw === '') return { ok: true, declared: null };
  if (!/^\d+$/.test(raw.trim())) return { ok: false, declared: null, reason: 'invalid Content-Length' };
  const declared = Number(raw);
  return declared > limit
    ? { ok: false, declared, reason: 'request body too large' }
    : { ok: true, declared };
}

// Reads at most `limit` bytes from a stream; reports whether it held more.
export async function streamExceeds(stream, limit) {
  if (!stream) return false;
  const reader = stream.getReader();
  let total = 0;
  let over = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value ? value.byteLength : 0;
      if (total > limit) { over = true; break; }
    }
  } finally {
    // cancel() can wait on a backing stream that never closes; the byte limit
    // is what matters, so do not await it.
    if (over) Promise.resolve().then(() => reader.cancel()).catch(() => {});
  }
  return over;
}

export function tooLargeResponse(limit) {
  return new Response(JSON.stringify({
    success: false,
    message: `request body too large (limit ${limit} bytes)`,
  }), {
    status: 413,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

// Returns { ok: true, limit } or { ok: false, response }. The request passed in
// stays readable by the handler: an undeclared-length anonymous body is measured
// on a clone, which buffers at most `limit` bytes plus one chunk.
// `opts.route` (default: request URL path) selects the anonymous whitelist.
export async function guardBody(request, env = {}, opts = {}) {
  const method = String(request.method || 'GET').toUpperCase();
  if (BODYLESS.has(method)) return { ok: true, limit: null };
  const limits = opts.limits || loadBodyLimits(env);
  let path = opts.route;
  if (!path) { try { path = new URL(request.url).pathname; } catch { path = '/'; } }
  const anonymousRoute = isAnonymousRoute(path, opts.anonymousRoutes);
  const authed = !anonymousRoute && (opts.isAuthenticated
    ? !!(await opts.isAuthenticated(request, env))
    : presentsCredential(request, opts.cookieName));

  // Verified credential: global cap. Anonymous whitelisted routes: the
  // anonymous cap (upstream AnonymousRequestBodyLimit; `<= 0` skips it ->
  // global). Other anonymous requests: min(anonymous, global).
  const anonCap = limits.anonymous > 0 ? limits.anonymous : limits.global;
  let limit;
  if (authed) limit = limits.global;
  else if (anonymousRoute) limit = anonCap;
  else limit = Math.min(anonCap, limits.global);

  const declared = checkDeclaredLength(request, limit);
  if (!declared.ok) {
    return {
      ok: false,
      response: declared.declared === null
        ? new Response(JSON.stringify({ success: false, message: declared.reason }), {
          status: 400, headers: { 'content-type': 'application/json; charset=utf-8' },
        })
        : tooLargeResponse(limit),
    };
  }
  if (authed || declared.declared !== null || !request.body) return { ok: true, limit };

  // Anonymous without Content-Length: measure on a clone.
  if (await streamExceeds(request.clone().body, limit)) {
    return { ok: false, response: tooLargeResponse(limit) };
  }
  return { ok: true, limit };
}
