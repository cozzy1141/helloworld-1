// newapi · iteration H · session cookie `Secure` attribute.
//
// Upstream (common/session_cookie.go, verified at 185e1e5):
//   - SESSION_COOKIE_SECURE=true|false, default false (local HTTP compatibility)
//   - when true, SESSION_COOKIE_TRUSTED_URL is required: a comma separated list
//     of https:// origins (no wildcards, no paths), consumed by
//     middleware.SessionCookieOriginGuard
//   - the cookie is HttpOnly, SameSite=Strict; the Secure flag is the configured
//     SESSION_COOKIE_SECURE
//
// lib.js::cookieHeader emits `HttpOnly; SameSite=Lax` without `Secure`. This
// module adds the attribute for HTTPS requests when SESSION_COOKIE_SECURE is
// not explicitly false, so local HTTP development (wrangler dev on
// 127.0.0.1, the Python backtest cookie jar) keeps working unchanged while
// production gets Secure automatically. The stricter upstream contract
// (explicit true + required trusted list) is available via
// resolveSessionCookieSettings().

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

// Normalized origin "scheme://host[:port]" or null (upstream NormalizeOrigin:
// scheme+host only, no wildcard, no userinfo/query/fragment/path).
export function normalizeOrigin(raw) {
  const s = String(raw ?? '').trim();
  if (s === '' || s === 'null' || /[\r\n*]/.test(s)) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password || u.search || u.hash) return null;
    if (u.pathname !== '' && u.pathname !== '/') return null;
    return u.origin.toLowerCase();
  } catch { return null; }
}

// Parse SESSION_COOKIE_SECURE / SESSION_COOKIE_TRUSTED_URL the way upstream
// InitSessionCookieSettings does. Returns { ok, secure, trustedOrigins, error }.
export function resolveSessionCookieSettings(env = {}) {
  const secureRaw = String(env.SESSION_COOKIE_SECURE ?? '').trim();
  const trustedRaw = String(env.SESSION_COOKIE_TRUSTED_URL ?? '').trim();
  if (secureRaw === '' || secureRaw.toLowerCase() === 'false') {
    if (trustedRaw !== '') return { ok: false, error: 'SESSION_COOKIE_TRUSTED_URL requires SESSION_COOKIE_SECURE=true' };
    return { ok: true, secure: false, trustedOrigins: [] };
  }
  if (secureRaw.toLowerCase() !== 'true') return { ok: false, error: 'SESSION_COOKIE_SECURE must be true or false' };
  if (trustedRaw === '') return { ok: false, error: 'SESSION_COOKIE_SECURE=true requires SESSION_COOKIE_TRUSTED_URL' };
  const trustedOrigins = [];
  for (const part of trustedRaw.split(',')) {
    const item = part.trim();
    if (item === '') return { ok: false, error: 'SESSION_COOKIE_TRUSTED_URL contains an empty URL' };
    const origin = normalizeOrigin(item);
    if (!origin) return { ok: false, error: `invalid SESSION_COOKIE_TRUSTED_URL: ${item}` };
    if (!origin.startsWith('https://')) return { ok: false, error: 'SESSION_COOKIE_TRUSTED_URL must contain only https URLs with hosts' };
    trustedOrigins.push(origin);
  }
  return { ok: true, secure: true, trustedOrigins };
}

export function isSecureRequest(request, env = {}) {
  const forced = String(env.COOKIE_SECURE ?? '').trim().toLowerCase();
  if (forced === 'true' || forced === '1') return true;
  if (forced === 'false' || forced === '0') return false;
  if (String(env.SESSION_COOKIE_SECURE ?? '').trim().toLowerCase() === 'true') return true;

  const host = (request.headers.get('host') || '').toLowerCase().replace(/:\d+$/, '');
  if (LOCAL_HOSTS.has(host)) return false;

  const xfp = (request.headers.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase();
  if (xfp) return xfp === 'https';
  try { return new URL(request.url).protocol === 'https:'; } catch { return true; }
}

// Append `Secure` to one Set-Cookie value when it is missing.
export function addSecureAttribute(setCookie) {
  const value = String(setCookie || '');
  if (value === '') return value;
  const hasSecure = value.split(';').slice(1).some((a) => a.trim().toLowerCase() === 'secure');
  return hasSecure ? value : `${value}; Secure`;
}

// Harden every Set-Cookie on a Headers object (mutated in place).
export function hardenSetCookies(headers, request, env = {}) {
  if (!headers.has('set-cookie') || !isSecureRequest(request, env)) return headers;
  const cookies = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie() : [headers.get('set-cookie')];
  headers.delete('set-cookie');
  for (const c of cookies) headers.append('set-cookie', addSecureAttribute(c));
  return headers;
}

export function secureCookieHeader(name, token, request, env = {}, maxAge = 30 * 86400) {
  const base = `${name}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
  return isSecureRequest(request, env) ? `${base}; Secure` : base;
}
