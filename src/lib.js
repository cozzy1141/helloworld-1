// newapi · shared helpers: responses, password hashing, signed sessions, CORS
const enc = new TextEncoder();

export const QUOTA_PER_DOLLAR = 500000;

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

// New API unified envelope: every API reply is HTTP 200 with success flag.
export function ok(data = {}, message = '') {
  return json({ success: true, message, data });
}
export function fail(message = 'error', status = 200, data = undefined) {
  const body = { success: false, message };
  if (data !== undefined) body.data = data;
  return json(body, status);
}
export function err(status, message) {
  return json({ success: false, message }, status);
}

// ---- password hashing: PBKDF2-SHA256, format pbkdf2$iters$saltHex$hashHex ----
function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function fromHex(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
const ITER = 100000;

export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: ITER, hash: 'SHA-256' }, key, 256
  );
  return `pbkdf2$${ITER}$${toHex(salt)}$${toHex(bits)}`;
}

export async function verifyPassword(password, stored) {
  try {
    const [scheme, iters, saltHex, hashHex] = stored.split('$');
    if (scheme !== 'pbkdf2') return false;
    const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt: fromHex(saltHex), iterations: Number(iters), hash: 'SHA-256' }, key, 256
    );
    return toHex(bits) === hashHex;
  } catch {
    return false;
  }
}

// ---- signed session token (HMAC-SHA256) stored in a cookie ----
function b64urlEncode(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(str) {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
// GAP-021(new-api): callers that create a row in `sessions` pin its id and
// the user's auth_version into the signed cookie. Legacy callers omit the
// extra claims and keep the exact v1 payload understood by the backtest
// oracle and older Workers.
export async function signSession(userId, secret, maxAge = 30 * 86400, claims = {}) {
  const now = Math.floor(Date.now() / 1000);
  const payload = { uid: userId, iat: now, exp: now + maxAge };
  if (claims && claims.sid) payload.sid = String(claims.sid).slice(0, 128);
  if (claims && claims.av !== undefined && claims.av !== null) {
    const av = Number(claims.av);
    if (Number.isFinite(av) && av > 0) payload.av = Math.floor(av);
  }
  const body = b64urlEncode(enc.encode(JSON.stringify(payload)));
  const key = await hmacKey(secret);
  const sig = b64urlEncode(await crypto.subtle.sign('HMAC', key, enc.encode(body)));
  return `${body}.${sig}`;
}
export async function verifySession(token, secret) {
  try {
    const [body, sig] = (token || '').split('.');
    if (!body || !sig) return null;
    const key = await hmacKey(secret);
    const valid = await crypto.subtle.verify('HMAC', key, b64urlDecode(sig), enc.encode(body));
    if (!valid) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(body)));
    if (payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

// ---- short-lived 2FA login challenge token (HMAC-SHA256) ----
// Distinct `purpose` claim means a session cookie can never be replayed as a
// 2FA challenge and vice-versa. Expires quickly (5 minutes) by design.
export async function sign2faChallenge(userId, secret, maxAge = 300) {
  const now = Math.floor(Date.now() / 1000);
  const payload = { uid: userId, purpose: '2fa-login', iat: now, exp: now + maxAge };
  const body = b64urlEncode(enc.encode(JSON.stringify(payload)));
  const key = await hmacKey(secret);
  const sig = b64urlEncode(await crypto.subtle.sign('HMAC', key, enc.encode(body)));
  return `${body}.${sig}`;
}
export async function verify2faChallenge(token, secret) {
  try {
    const [body, sig] = (token || '').split('.');
    if (!body || !sig) return null;
    const key = await hmacKey(secret);
    const valid = await crypto.subtle.verify('HMAC', key, b64urlDecode(sig), enc.encode(body));
    if (!valid) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(body)));
    if (payload.purpose !== '2fa-login') return null;
    if (payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

// ---- short-lived OAuth state token (HMAC-SHA256) ----
// CSRF state for the GitHub OAuth flow. Carries the affiliate code and the
// redirect_uri chosen by the browser so the callback can restore them after the
// round-trip to GitHub. `purpose` claim makes it impossible to replay a session
// cookie (or a 2FA challenge) as an OAuth state. Expires in 10 minutes.
export async function signOAuthState({ aff = '', redirectUri = '' } = {}, secret, maxAge = 600) {
  const now = Math.floor(Date.now() / 1000);
  const nonce = b64urlEncode(crypto.getRandomValues(new Uint8Array(16)));
  const payload = {
    purpose: 'oauth-state', nonce,
    aff: String(aff || '').slice(0, 64),
    redirect_uri: String(redirectUri || '').slice(0, 512),
    iat: now, exp: now + maxAge,
  };
  const body = b64urlEncode(enc.encode(JSON.stringify(payload)));
  const key = await hmacKey(secret);
  const sig = b64urlEncode(await crypto.subtle.sign('HMAC', key, enc.encode(body)));
  return `${body}.${sig}`;
}
export async function verifyOAuthState(token, secret) {
  try {
    const [body, sig] = (token || '').split('.');
    if (!body || !sig) return null;
    const key = await hmacKey(secret);
    const valid = await crypto.subtle.verify('HMAC', key, b64urlDecode(sig), enc.encode(body));
    if (!valid) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(body)));
    if (payload.purpose !== 'oauth-state') return null;
    if (payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

export const SESSION_COOKIE = 'newapi_session';
export function cookieHeader(token, maxAge = 30 * 86400) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}
export function clearCookieHeader() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

export function sessionCookieHeader(token) {
  return cookieHeader(token);
}
export function readCookie(request, name) {
  const raw = request.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

export function sha256Hex(str) {
  // SubtleCrypto digest is async; provide async variant below.
  return crypto.subtle.digest('SHA-256', enc.encode(str)).then(toHex);
}

export function randomKey(prefix = 'sk-') {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return prefix + b64urlEncode(bytes);
}

export function corsHeaders(request) {
  const origin = request.headers.get('origin') || '*';
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-credentials': 'true',
    'access-control-allow-headers': 'content-type, authorization, x-api-key, anthropic-version, x-goog-api-key, x-goog-api-client, new-api-user, x-requested-with',
    'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
    // Iteration 26: let browsers read the correlation id (and the export
    // filename) from a cross-origin API call. Without this the header exists
    // but is invisible to dashboard JavaScript. Iteration 29 adds the relay
    // observability headers (channel / upstream model / group / image plan).
    'access-control-expose-headers': [
      'x-oneapi-request-id', 'x-request-id', 'content-disposition',
      'x-newapi-channel', 'x-newapi-upstream-model', 'x-newapi-group',
      'x-newapi-group-ratio', 'x-newapi-key-index',
      'x-newapi-image-count', 'x-newapi-image-quota', 'x-newapi-image-unit-quota',
      // Iteration 30: audio relay observability headers.
      'x-newapi-audio-kind', 'x-newapi-audio-quota', 'x-newapi-audio-tokens',
      // Iteration 31: rerank relay observability headers.
      'x-newapi-rerank-quota', 'x-newapi-rerank-tokens', 'x-newapi-rerank-results',
      // Iteration 32: relay retry/failover attempt count.
      'x-newapi-attempts',
      // Iteration 33: legacy completions observability header.
      'x-newapi-completion-tokens',
      // Iteration 34: SSE stream liveness diagnostics (issue #42).
      'x-newapi-upstream', 'x-newapi-degraded',
      // Iteration 35: moderation relay observability headers.
      'x-newapi-moderation-flagged', 'x-newapi-moderation-results',
      // Iteration 36: Gemini native relay observability headers.
      'x-newapi-gemini-candidates', 'x-newapi-gemini-quota',
    ].join(', '),
    vary: 'Origin',
  };
}

export function nowSec() {
  return Math.floor(Date.now() / 1000);
}
