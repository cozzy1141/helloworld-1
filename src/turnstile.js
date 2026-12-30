// GAP-028 · Turnstile (upstream middleware/turnstile-check.go @185e1e5).
//
// Upstream gates GET /api/verification, GET /api/reset_password,
// POST /api/user/register, POST /api/user/login and POST /api/user/checkin
// with TurnstileCheck(): when the Turnstile option is enabled it reads the
// `turnstile` query parameter and POSTs it (with secret + client IP) to
// https://challenges.cloudflare.com/turnstile/v0/siteverify. A missing or
// rejected token aborts the request; an unavailable sitekey/secret means the
// check is simply not active, which is exactly the local/unit-test case.
//
// Cloudflare adaptation:
//   * options are read through the GAP-050 KV cache (D1 is the source of
//     truth), with env vars for local/dev overrides;
//   * `mock` is an explicit, reportable mode: no network call, request passes.
//     It is used when the feature is off, when only half of the credentials
//     are configured, or when TURNSTILE_MOCK=1 is set for local development.
//     TURNSTILE_UNCONFIGURED=enforce makes missing credentials fail closed;
//   * the verifier accepts an injected fetch implementation so tests never
//     reach the public Cloudflare endpoint.
import { clientIpFromRequest } from './ip_acl.js';
import { cacheGetOrLoad, CACHE_KEYS } from './hotpath_cache.js';

export const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
export const TURNSTILE_OPTION_KEYS = Object.freeze({
  enabled: 'TurnstileCheckEnabled',
  siteKey: 'TurnstileSiteKey',
  secret: 'TurnstileSecretKey',
});

function truthy(value) {
  return ['true', '1', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase());
}

async function cachedOption(env, key) {
  try {
    const value = await cacheGetOrLoad(env?.DB, env?.KV, CACHE_KEYS.option(key), async () => {
      const row = await env.DB.prepare('SELECT value FROM options WHERE key = ?').bind(key).first();
      return row ? String(row.value ?? '') : null;
    });
    return value === null || value === undefined ? '' : String(value);
  } catch {
    return '';
  }
}

/** Resolve the effective gate configuration. D1 options win unless an env
 *  override exists; sitekey/secret are never logged or echoed back. */
export async function turnstileConfig(env = {}) {
  const envEnabled = env.TURNSTILE_CHECK_ENABLED ?? env.TurnstileCheckEnabled;
  const enabled = envEnabled === undefined
    ? truthy(await cachedOption(env, TURNSTILE_OPTION_KEYS.enabled))
    : truthy(envEnabled);
  const forcedMock = truthy(env.TURNSTILE_MOCK ?? env.TURNSTILE_BYPASS);
  if (!enabled) return {
    enabled: false, mode: 'off', siteKey: '', secret: '',
    endpoint: String(env.TURNSTILE_VERIFY_URL || TURNSTILE_VERIFY_URL),
  };

  let siteKey = env.TURNSTILE_SITE_KEY ?? env.TurnstileSiteKey;
  let secret = env.TURNSTILE_SECRET_KEY ?? env.TurnstileSecretKey;
  if (siteKey === undefined || secret === undefined) {
    const stored = await Promise.all([
      cachedOption(env, TURNSTILE_OPTION_KEYS.siteKey),
      cachedOption(env, TURNSTILE_OPTION_KEYS.secret),
    ]);
    if (siteKey === undefined) siteKey = stored[0];
    if (secret === undefined) secret = stored[1];
  }
  siteKey = String(siteKey ?? '').trim();
  secret = String(secret ?? '').trim();
  const configured = !!siteKey && !!secret;
  const unconfigured = String(env.TURNSTILE_UNCONFIGURED ?? 'mock').trim().toLowerCase();
  const strictUnconfigured = ['enforce', 'strict', 'reject'].includes(unconfigured);
  const mode = forcedMock ? 'mock' : (configured || strictUnconfigured ? 'enforce' : 'mock');
  return {
    enabled: mode === 'enforce',
    mode, siteKey, secret,
    endpoint: String(env.TURNSTILE_VERIFY_URL || TURNSTILE_VERIFY_URL),
  };
}

/** Tokens arrive as `?turnstile=` upstream; the Workers dashboard also posts
 *  them as `cf-turnstile-response` (header or JSON body). */
export function turnstileTokenFrom(url, headers, body) {
  const query = url?.searchParams;
  const fromQuery = query?.get('turnstile') || query?.get('cf-turnstile-response') || '';
  const fromHeader = headers?.get?.('cf-turnstile-response') || headers?.get?.('x-turnstile-token') || '';
  const fromBody = body?.turnstile ?? body?.turnstile_token ?? body?.turnstileToken
    ?? body?.['cf-turnstile-response'] ?? '';
  return String(fromQuery || fromHeader || fromBody || '').trim().slice(0, 4096);
}

/** Siteverification. `fetchImpl` (or env.TURNSTILE_FETCH) is injectable for
 *  deterministic tests; production always uses the global fetch. */
export async function verifyTurnstile(cfg, token, ip = '', fetchImpl) {
  if (!token) return { ok: false, message: 'Turnstile token is empty' };
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    return { ok: false, message: 'Turnstile verification failed, please refresh and try again!' };
  }
  const params = new URLSearchParams();
  params.set('secret', String(cfg?.secret || ''));
  params.set('response', String(token));
  if (ip) params.set('remoteip', String(ip));
  try {
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    };
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      init.signal = AbortSignal.timeout(5000);
    }
    const response = await doFetch(cfg?.endpoint || TURNSTILE_VERIFY_URL, init);
    const data = await response.json().catch(() => ({}));
    if (response.status !== 200) return { ok: false, message: 'Turnstile verification failed, please refresh and try again!' };
    if (data && data.success === true) return { ok: true, data };
    const codes = Array.isArray(data?.['error-codes']) ? data['error-codes'].join(',') : '';
    return {
      ok: false,
      message: 'Turnstile verification failed, please refresh and try again!' + (codes ? ` (${codes})` : ''),
      codes,
    };
  } catch (e) {
    return { ok: false, message: `Turnstile verification failed: ${String(e?.message || e)}` };
  }
}

/** Router-facing gate. Returns {allowed, mode, message}; the caller decides
 *  how to render the denial (`fail(message)` mirrors upstream's 200/envelope). */
export async function turnstileGate(request, env, url, body) {
  const cfg = await turnstileConfig(env);
  if (!cfg.enabled) return { allowed: true, mode: cfg.mode };
  let parsed = body;
  if (!parsed && request?.method !== 'GET' && request?.clone) {
    parsed = await request.clone().json().catch(() => ({}));
  }
  const token = turnstileTokenFrom(url, request?.headers, parsed);
  if (!token) return { allowed: false, mode: cfg.mode, message: 'Turnstile token is empty' };
  const verdict = await verifyTurnstile(cfg, token, clientIpFromRequest(request), env?.TURNSTILE_FETCH);
  return { ...verdict, allowed: verdict.ok === true, mode: cfg.mode };
}
