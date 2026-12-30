// Node-runnable unit tests for src/security/*.js (pure logic, no Worker bindings).
// Run: node tests/test_security.mjs
import {
  parseAllowedOrigins, originMatches, isOriginAllowed, corsDecision,
  secureCorsHeaders, hardenCorsHeaders,
  checkCsrf, csrfRejection,
  isSecureRequest, addSecureAttribute, hardenSetCookies, secureCookieHeader,
  resolveSessionCookieSettings,
  loadBodyLimits, presentsCredential, checkDeclaredLength, guardBody, isAnonymousRoute,
  parseIPv4, parseIPv6, isPrivateIp, ipInList, domainInList, isInternalHostname,
  portAllowed, loadSsrfConfig, validateUrl, validateUrlResolved,
  guardRequest, finalizeResponse, withSecurity, validateChannelBaseUrl, makeAuthenticator,
} from '../src/security/index.js';
import { signSession, verifySession, SESSION_COOKIE } from '../src/lib.js';
import { normalizeOrigin as normalizeCookieOrigin } from '../src/security/cookie.js';

function innerEcho() {
  return { async fetch(r) { const t = await r.text(); return new Response(JSON.stringify({ ok: true, n: t.length }), { headers: { 'content-type': 'application/json' } }); } };
}

let pass = 0, fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log('  ok  -', name); }
  else { fail++; console.log('  FAIL-', name, detail ? ':: ' + detail : ''); }
}
function eq(name, got, want) {
  check(name, JSON.stringify(got) === JSON.stringify(want), `got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
}

const BASE = 'https://newapi.example.com';
function req(path, { method = 'GET', headers = {}, body } = {}) {
  const init = { method, headers };
  if (body !== undefined) init.body = body;
  return new Request(BASE + path, init);
}
const ENV = { CORS_ALLOWED_ORIGINS: 'https://app.example.com, https://*.trusted.dev' };

console.log('== CORS: allowlist parsing/matching ==');
eq('exact + wildcard parsed', parseAllowedOrigins(ENV.CORS_ALLOWED_ORIGINS),
  [{ exact: 'https://app.example.com' }, { scheme: 'https', suffix: '.trusted.dev' }]);
eq('bare * ignored', parseAllowedOrigins('*'), []);
eq('garbage ignored', parseAllowedOrigins('notaurl,,ftp://x.com'), []);
eq('trailing slash stripped', parseAllowedOrigins('https://a.com/'), [{ exact: 'https://a.com' }]);
const entries = parseAllowedOrigins(ENV.CORS_ALLOWED_ORIGINS);
check('exact match', originMatches('https://app.example.com', entries));
check('case-insensitive', originMatches('HTTPS://APP.EXAMPLE.COM', entries));
check('scheme mismatch', !originMatches('http://app.example.com', entries));
check('port mismatch', !originMatches('https://app.example.com:8443', entries));
check('wildcard subdomain', originMatches('https://a.trusted.dev', entries));
check('wildcard deep subdomain', originMatches('https://a.b.trusted.dev', entries));
check('wildcard does not match apex', !originMatches('https://trusted.dev', entries));
check('wildcard suffix trick rejected', !originMatches('https://eviltrusted.dev', entries));
check('wildcard prefix trick rejected', !originMatches('https://a.trusted.dev.evil.com', entries));
check('null origin rejected', !originMatches('null', entries));

console.log('== CORS: decision ==');
check('same-origin allowed', isOriginAllowed(BASE, req('/api/status'), {}));
check('Host-header origin allowed (dev proxy)',
  isOriginAllowed('http://127.0.0.1:8787', req('/api/status', { headers: { host: '127.0.0.1:8787' } }), {}));
check('foreign origin not allowed', !isOriginAllowed('https://evil.com', req('/api/status'), ENV));
eq('no Origin -> * without credentials', corsDecision(req('/api/status'), ENV),
  { allowOrigin: '*', credentials: false });
eq('allowlisted -> echo + credentials',
  corsDecision(req('/api/user/self', { headers: { origin: 'https://app.example.com' } }), ENV),
  { allowOrigin: 'https://app.example.com', credentials: true });
eq('foreign on /api -> nothing',
  corsDecision(req('/api/user/self', { headers: { origin: 'https://evil.com' } }), ENV),
  { allowOrigin: null, credentials: false });
eq('foreign on /v1 -> * without credentials',
  corsDecision(req('/v1/models', { headers: { origin: 'https://evil.com' } }), ENV),
  { allowOrigin: '*', credentials: false });
eq('foreign on /v1beta -> * without credentials',
  corsDecision(req('/v1beta/models', { headers: { origin: 'https://evil.com' } }), ENV),
  { allowOrigin: '*', credentials: false });
eq('Origin: null on /api -> nothing',
  corsDecision(req('/api/user/self', { headers: { origin: 'null' } }), ENV),
  { allowOrigin: null, credentials: false });

console.log('== CORS: header builders ==');
{
  const legacy = {
    'access-control-allow-origin': 'https://evil.com',
    'access-control-allow-credentials': 'true',
    'access-control-allow-methods': 'GET, POST',
    vary: 'Origin',
  };
  const evil = secureCorsHeaders(req('/api/user/self', { headers: { origin: 'https://evil.com' } }), ENV, legacy);
  check('evil: no allow-origin', !('access-control-allow-origin' in evil));
  check('evil: no credentials', !('access-control-allow-credentials' in evil));
  eq('evil: methods kept', evil['access-control-allow-methods'], 'GET, POST');
  const good = secureCorsHeaders(req('/api/user/self', { headers: { origin: 'https://app.example.com' } }), ENV, legacy);
  eq('good: origin echoed', good['access-control-allow-origin'], 'https://app.example.com');
  eq('good: credentials', good['access-control-allow-credentials'], 'true');
  const relay = secureCorsHeaders(req('/v1/chat/completions', { headers: { origin: 'https://evil.com' } }), ENV, legacy);
  eq('relay: wildcard', relay['access-control-allow-origin'], '*');
  check('relay: never credentials with *', !('access-control-allow-credentials' in relay));

  const h = new Headers(legacy);
  hardenCorsHeaders(h, req('/api/user/self', { headers: { origin: 'https://evil.com' } }), ENV);
  check('harden: reflected origin removed', !h.has('access-control-allow-origin'));
  check('harden: credentials removed', !h.has('access-control-allow-credentials'));
  eq('harden: vary kept once', h.get('vary'), 'Origin');
  const plain = new Headers({ 'content-type': 'text/html' });
  hardenCorsHeaders(plain, req('/'), ENV);
  check('harden: non-CORS response untouched', !plain.has('vary') && !plain.has('access-control-allow-origin'));
  const h2 = new Headers({ 'access-control-allow-origin': '*', 'access-control-allow-credentials': 'true', vary: 'Accept-Encoding' });
  hardenCorsHeaders(h2, req('/api/status'), ENV);
  eq('harden: no-Origin keeps *', h2.get('access-control-allow-origin'), '*');
  check('harden: * loses credentials', !h2.has('access-control-allow-credentials'));
  eq('harden: vary appended', h2.get('vary'), 'Accept-Encoding, Origin');
}

console.log('== CSRF ==');
const post = (path, headers = {}) => req(path, { method: 'POST', headers, body: '{}' });
check('GET always ok', checkCsrf(req('/api/user/self', { headers: { origin: 'https://evil.com' } }), ENV).ok);
check('POST no browser headers ok (curl/SDK)', checkCsrf(post('/api/user/login'), ENV).ok);
check('POST same-origin ok', checkCsrf(post('/api/user/login', { origin: BASE }), ENV).ok);
check('POST allowlisted origin ok', checkCsrf(post('/api/token/', { origin: 'https://app.example.com' }), ENV).ok);
check('POST foreign origin rejected', !checkCsrf(post('/api/token/', { origin: 'https://evil.com' }), ENV).ok);
check('POST Origin: null rejected', !checkCsrf(post('/api/token/', { origin: 'null' }), ENV).ok);
check('PUT foreign rejected', !checkCsrf(req('/api/user/self', { method: 'PUT', headers: { origin: 'https://evil.com' }, body: '{}' }), ENV).ok);
check('DELETE foreign rejected', !checkCsrf(req('/api/token/1', { method: 'DELETE', headers: { origin: 'https://evil.com' } }), ENV).ok);
check('Sec-Fetch-Site cross-site rejected', !checkCsrf(post('/api/token/', { 'sec-fetch-site': 'cross-site' }), ENV).ok);
check('Sec-Fetch-Site same-site rejected', !checkCsrf(post('/api/token/', { 'sec-fetch-site': 'same-site' }), ENV).ok);
check('Sec-Fetch-Site same-origin ok', checkCsrf(post('/api/token/', { 'sec-fetch-site': 'same-origin' }), ENV).ok);
check('Sec-Fetch-Site none ok', checkCsrf(post('/api/token/', { 'sec-fetch-site': 'none' }), ENV).ok);
check('Referer same-origin ok (legacy mode)', checkCsrf(post('/api/token/', { referer: BASE + '/console' }), ENV).ok);
check('Referer foreign rejected', !checkCsrf(post('/api/token/', { referer: 'https://evil.com/x' }), ENV).ok);
check('Referer lookalike rejected',
  !checkCsrf(post('/api/token/', { referer: 'https://newapi.example.com.evil.com/x' }), ENV).ok);
{
  const strict = { ...ENV, SESSION_COOKIE_SECURE: 'true', SESSION_COOKIE_TRUSTED_URL: 'https://app.example.com' };
  check('strict: missing Origin rejected (curl)', !checkCsrf(post('/api/token/'), strict).ok);
  check('strict: missing Origin on logout rejected', !checkCsrf(post('/api/user/auth/logout'), strict).ok);
  check('strict: trusted Referer accepted', checkCsrf(post('/api/token/', { referer: BASE + '/x' }), strict).ok);
  check('strict: foreign Referer rejected', !checkCsrf(post('/api/token/', { referer: 'https://evil.com/x' }), strict).ok);
  check('strict: same-origin allowed', checkCsrf(post('/api/token/', { origin: BASE }), strict).ok);
  check('strict: trusted URL allowed', checkCsrf(post('/api/token/', { origin: 'https://app.example.com' }), strict).ok);
  check('strict: comma-joined Origin rejected',
    !checkCsrf(post('/api/token/', { origin: `${BASE}, https://evil.com` }), strict).ok);
  check('strict: foreign Sec-Fetch rejected with no Origin',
    !checkCsrf(post('/api/token/', { 'sec-fetch-site': 'cross-site' }), strict).ok);
  const res = csrfRejection('request origin is not allowed');
  eq('rejection status', res.status, 403);
  {
    const body = await res.json();
    check('rejection envelope', body.success === false && body.code === 'AUTH_ORIGIN_FORBIDDEN');
  }
}
check('Bearer-authenticated foreign origin ok',
  checkCsrf(post('/api/usage/token', { origin: 'https://evil.com', authorization: 'Bearer sk-x' }), ENV).ok);
check('relay path not CSRF-scoped', checkCsrf(post('/v1/chat/completions', { origin: 'https://evil.com' }), ENV).ok);
check('custom prefixes honoured',
  !checkCsrf(post('/v1/chat/completions', { origin: 'https://evil.com' }), ENV, { prefixes: ['/v1/'] }).ok);

console.log('== Cookie Secure ==');
check('https request is secure', isSecureRequest(req('/api/user/login'), {}));
check('http request not secure', !isSecureRequest(new Request('http://newapi.example.com/x'), {}));
check('localhost Host not secure',
  !isSecureRequest(req('/x', { headers: { host: '127.0.0.1:8787' } }), {}));
check('x-forwarded-proto https wins over http url',
  isSecureRequest(new Request('http://newapi.example.com/x', { headers: { 'x-forwarded-proto': 'https' } }), {}));
check('COOKIE_SECURE=false override', !isSecureRequest(req('/x'), { COOKIE_SECURE: 'false' }));
check('SESSION_COOKIE_SECURE=true forces Secure',
  isSecureRequest(req('/x', { headers: { host: 'localhost:8787' } }), { SESSION_COOKIE_SECURE: 'true' }));
check('COOKIE_SECURE=true override',
  isSecureRequest(req('/x', { headers: { host: 'localhost:8787' } }), { COOKIE_SECURE: 'true' }));
eq('Secure appended', addSecureAttribute('newapi_session=abc; Path=/; HttpOnly; SameSite=Lax; Max-Age=10'),
  'newapi_session=abc; Path=/; HttpOnly; SameSite=Lax; Max-Age=10; Secure');
eq('Secure not duplicated', addSecureAttribute('a=b; Path=/; secure; HttpOnly'), 'a=b; Path=/; secure; HttpOnly');
eq('value containing "secure" still hardened', addSecureAttribute('a=secure; Path=/'), 'a=secure; Path=/; Secure');
{
  const h = new Headers();
  h.append('set-cookie', 'newapi_session=tok; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000');
  hardenSetCookies(h, req('/api/user/login'), {});
  check('hardenSetCookies adds Secure on https', /; Secure$/.test(h.get('set-cookie')));
  const h2 = new Headers();
  h2.append('set-cookie', 'newapi_session=tok; Path=/; HttpOnly');
  hardenSetCookies(h2, req('/api/user/login', { headers: { host: '127.0.0.1:8787' } }), {});
  check('hardenSetCookies leaves local dev alone', !/Secure/.test(h2.get('set-cookie')));
  const h3 = new Headers();
  h3.append('set-cookie', 'a=1; Path=/');
  h3.append('set-cookie', 'b=2; Path=/');
  hardenSetCookies(h3, req('/x'), {});
  const all = typeof h3.getSetCookie === 'function' ? h3.getSetCookie() : [h3.get('set-cookie')];
  check('multiple cookies each hardened', all.length >= 1 && all.every((c) => / Secure/.test(c)), JSON.stringify(all));
}
eq('secureCookieHeader https', secureCookieHeader('newapi_session', 't', req('/x'), {}, 60),
  'newapi_session=t; Path=/; HttpOnly; SameSite=Lax; Max-Age=60; Secure');
eq('secureCookieHeader local', secureCookieHeader('newapi_session', 't', req('/x'), { COOKIE_SECURE: 'false' }, 60),
  'newapi_session=t; Path=/; HttpOnly; SameSite=Lax; Max-Age=60');

console.log('== Session cookie settings (upstream SESSION_COOKIE_*) ==');
eq('origin normalizer', normalizeCookieOrigin('https://A.example.com/'), 'https://a.example.com');
eq('origin normalizer rejects path', normalizeCookieOrigin('https://a.example.com/x'), null);
eq('origin normalizer rejects wildcard', normalizeCookieOrigin('https://*.a.com'), null);
eq('origin normalizer rejects userinfo', normalizeCookieOrigin('https://u@a.com'), null);
eq('origin normalizer rejects null', normalizeCookieOrigin('null'), null);
eq('default = insecure', resolveSessionCookieSettings({}), { ok: true, secure: false, trustedOrigins: [] });
check('trusted url without secure=true is an error',
  !resolveSessionCookieSettings({ SESSION_COOKIE_TRUSTED_URL: 'https://a.com' }).ok);
check('true without trusted url is an error', !resolveSessionCookieSettings({ SESSION_COOKIE_SECURE: 'true' }).ok);
check('non-boolean secure is an error', !resolveSessionCookieSettings({ SESSION_COOKIE_SECURE: 'yes' }).ok);
check('http trusted url is an error',
  !resolveSessionCookieSettings({ SESSION_COOKIE_SECURE: 'true', SESSION_COOKIE_TRUSTED_URL: 'http://a.com' }).ok);
check('empty trusted entry is an error',
  !resolveSessionCookieSettings({ SESSION_COOKIE_SECURE: 'true', SESSION_COOKIE_TRUSTED_URL: 'https://a.com,,https://b.com' }).ok);
eq('valid secure config', resolveSessionCookieSettings({ SESSION_COOKIE_SECURE: 'true', SESSION_COOKIE_TRUSTED_URL: 'https://a.com, https://b.com/' }),
  { ok: true, secure: true, trustedOrigins: ['https://a.com', 'https://b.com'] });

console.log('== Body limits ==');
eq('default limits (upstream 512KB / 128MB)', loadBodyLimits({}),
  { anonymous: 512 * 1024, global: 128 * 1024 * 1024 });
eq('env limits', loadBodyLimits({ ANONYMOUS_REQUEST_BODY_LIMIT_KB: '10', MAX_REQUEST_BODY_MB: '2' }),
  { anonymous: 10 * 1024, global: 2 * 1024 * 1024 });
eq('bad env falls back', loadBodyLimits({ ANONYMOUS_REQUEST_BODY_LIMIT_KB: 'x', MAX_REQUEST_BODY_MB: 'x' }),
  { anonymous: 512 * 1024, global: 128 * 1024 * 1024 });
eq('negative anon KB disables cap (upstream)', loadBodyLimits({ ANONYMOUS_REQUEST_BODY_LIMIT_KB: '-1' }).anonymous, -1);
eq('zero anon KB', loadBodyLimits({ ANONYMOUS_REQUEST_BODY_LIMIT_KB: '0' }).anonymous, 0);
eq('negative MAX_REQUEST_BODY_MB falls back', loadBodyLimits({ MAX_REQUEST_BODY_MB: '-5' }).global, 128 * 1024 * 1024);
check('login is an anonymous route', isAnonymousRoute('/api/user/login'));
check('register is an anonymous route', isAnonymousRoute('/api/user/register'));
check('reset is an anonymous route', isAnonymousRoute('/api/user/reset'));
check('stripe webhook is an anonymous route', isAnonymousRoute('/api/stripe/webhook'));
check('nested pancake webhook is an anonymous route', isAnonymousRoute('/api/waffo-pancake/webhook/prod'));
check('login/2fa is an anonymous route', isAnonymousRoute('/api/user/login/2fa'));
check('partial path is not (prefix only)', !isAnonymousRoute('/api/user/loginx'));
check('self is not an anonymous route', !isAnonymousRoute('/api/user/self'));
check('relay is not an anonymous route', !isAnonymousRoute('/v1/chat/completions'));
check('no credential', !presentsCredential(post('/api/user/login')));
check('bearer is credential', presentsCredential(post('/v1/x', { authorization: 'Bearer sk' })));
check('x-api-key is credential', presentsCredential(post('/v1/x', { 'x-api-key': 'sk' })));
check('session cookie is credential', presentsCredential(post('/api/x', { cookie: 'a=1; newapi_session=tok' })));
check('empty session cookie is not', !presentsCredential(post('/api/x', { cookie: 'newapi_session=' })));
check('other cookie is not', !presentsCredential(post('/api/x', { cookie: 'xnewapi_session=tok' })));
check('?key= is credential', presentsCredential(post('/v1beta/models/x:generateContent?key=abc')));
eq('declared within limit', checkDeclaredLength(post('/x', { 'content-length': '10' }), 100), { ok: true, declared: 10 });
check('declared over limit', !checkDeclaredLength(post('/x', { 'content-length': '101' }), 100).ok);
check('invalid content-length', !checkDeclaredLength(post('/x', { 'content-length': '-1' }), 100).ok);
{
  const lim = { limits: { anonymous: 100, global: 1000 } };
  const login = (headers) => req('/api/user/login', { method: 'POST', headers, body: '{}' });
  const small = await guardBody(login({ 'content-length': '2' }), {}, lim);
  check('anon route small ok', small.ok && small.limit === 100);
  const big = await guardBody(login({ 'content-length': '101' }), {}, lim);
  check('anon route declared too large -> 413', !big.ok && big.response.status === 413);
  const keyedOnLogin = await guardBody(login({ 'content-length': '500', authorization: 'Bearer sk' }), {}, lim);
  check('anon whitelist route uses anonymous cap even with a key', !keyedOnLogin.ok && keyedOnLogin.response.status === 413);
  const authed = await guardBody(post('/v1/x', { 'content-length': '500', authorization: 'Bearer sk' }), {}, lim);
  check('authed 500 ok at global cap', authed.ok && authed.limit === 1000);
  const authedBig = await guardBody(post('/v1/x', { 'content-length': '1001', authorization: 'Bearer sk' }), {}, lim);
  check('authed over global cap -> 413', !authedBig.ok && authedBig.response.status === 413);
  const anonOther = await guardBody(post('/api/user/topup', { 'content-length': '50' }), {}, lim);
  check('non-route anonymous uses min(anonymous, global)', anonOther.ok && anonOther.limit === 100);
  // Each override must exceed Node's 5 KB Request-upstream keepalive plateau.
  const anonOtherBig = await guardBody(post('/api/user/topup', { 'content-length': '8000' }), {}, { limits: { anonymous: 10 * 1024 * 1024, global: 6000 } });
  check('non-route anonymous never exceeds global', !anonOtherBig.ok && anonOtherBig.response.status === 413);
  const get = await guardBody(req('/api/status', { headers: { 'content-length': '999999' } }), {}, lim);
  check('GET skipped', get.ok);
  const bad = await guardBody(login({ 'content-length': 'abc' }), {}, lim);
  check('invalid length -> 400', !bad.ok && bad.response.status === 400);
  const zero = await guardBody(login({ 'content-length': '50' }), {}, { limits: { anonymous: 0, global: 1000 } });
  check('zero anon KB -> global cap', zero.ok && zero.limit === 1000, JSON.stringify(zero));
  const neg = await guardBody(login({ 'content-length': '500' }), {}, { limits: { anonymous: -1, global: 1000 } });
  check('negative anon KB -> global cap', neg.ok && neg.limit === 1000);

  // No Content-Length: body measured on a clone, original stays readable.
  const r1 = new Request(BASE + '/api/user/login', { method: 'POST', body: 'x'.repeat(50) });
  const g1 = await guardBody(r1, {}, lim);
  check('anon undeclared small ok', g1.ok);
  eq('original body still readable', (await r1.text()).length, 50);
  const chunks = Array.from({ length: 10 }, () => new TextEncoder().encode('x'.repeat(50)));
  const r2 = new Request(BASE + '/api/user/login', {
    method: 'POST',
    body: new ReadableStream({ start(c) { for (const ch of chunks) c.enqueue(ch); c.close(); } }),
    duplex: 'half',
  });
  const g2 = await guardBody(r2, {}, lim);
  check('anon undeclared large -> 413', !g2.ok && g2.response.status === 413);
  const verified = await guardBody(post('/api/x', { 'content-length': '500', cookie: 'newapi_session=forged' }), {},
    { ...lim, isAuthenticated: async () => false });
  check('forged credential + verifier -> anonymous cap', !verified.ok && verified.response.status === 413);
}

console.log('== SSRF: IP parsing ==');
eq('v4', parseIPv4('10.1.2.3'), [10, 1, 2, 3]);
eq('v4 octet overflow', parseIPv4('256.1.1.1'), null);
eq('v6 loopback', parseIPv6('::1'), [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
eq('v6 bracketed', parseIPv6('[fe80::1]').slice(0, 2), [0xfe, 0x80]);
eq('v6 dotted tail', parseIPv6('::ffff:127.0.0.1').slice(10), [0xff, 0xff, 127, 0, 0, 1]);
eq('v6 invalid double ::', parseIPv6('1::2::3'), null);
eq('v6 too many groups', parseIPv6('1:2:3:4:5:6:7:8:9'), null);
for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.5.4', '172.31.255.255', '192.168.1.1', '169.254.169.254',
  '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1',
  '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'ff02::1',
  '::ffff:10.0.0.1', '::ffff:7f00:1', '64:ff9b::a00:1', '[::1]']) {
  check(`private: ${ip}`, isPrivateIp(ip));
}
for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '172.15.255.255', '192.169.0.1', '100.128.0.1',
  '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
  check(`public: ${ip}`, !isPrivateIp(ip));
}
check('cidr list hit', ipInList('203.5.6.7', ['203.5.0.0/16']));
check('cidr list miss', !ipInList('203.6.6.7', ['203.5.0.0/16']));
check('exact ip in list', ipInList('8.8.8.8', ['8.8.8.8']));
check('v6 cidr', ipInList('2606:4700::1', ['2606:4700::/32']));
check('mapped v4 matches v4 list', ipInList('::ffff:8.8.8.8', ['8.8.8.0/24']));
check('bad cidr ignored', !ipInList('8.8.8.8', ['8.8.8.8/99', 'junk']));
check('domain exact', domainInList('api.openai.com', ['api.openai.com']));
check('domain suffix', domainInList('api.openai.com', ['openai.com']));
check('domain wildcard entry', domainInList('api.openai.com', ['*.openai.com']));
check('domain wildcard matches bare domain (upstream)', domainInList('openai.com', ['*.openai.com']));
check('domain lookalike', !domainInList('evilopenai.com', ['openai.com']));
check('domain trailing dot', domainInList('api.openai.com.', ['openai.com']));
check('localhost internal', isInternalHostname('localhost'));
check('sub.localhost internal', isInternalHostname('a.localhost'));
check('metadata.google.internal internal', isInternalHostname('metadata.google.internal'));
check('single label internal', isInternalHostname('intranet'));
check('public host not internal', !isInternalHostname('api.openai.com'));
check('port in list', portAllowed('443', ['80', '443']));
check('port not in list', !portAllowed('22', ['80', '443']));
check('port range', portAllowed('8500', ['8000-8999']));
check('port outside range', !portAllowed('9000', ['8000-8999']));
check('empty list allows all', portAllowed('22', []));

console.log('== SSRF: validateUrl ==');
const CFG = loadSsrfConfig({});
eq('default config', CFG, {
  enabled: true, allowPrivateIp: false, domainFilterMode: 'blacklist', domainList: [],
  ipFilterMode: 'blacklist', ipList: [], allowedPorts: ['80', '443', '8080', '8443'],
  applyIpFilterForDomain: true,
});
const okUrl = (u, c = CFG) => validateUrl(u, c).ok;
check('empty base_url ok', okUrl(''));
check('public https ok', okUrl('https://api.openai.com'));
check('public https with path ok', okUrl('https://api.openai.com/v1'));
check('public http:8080 ok', okUrl('http://example.com:8080'));
check('ftp rejected', !okUrl('ftp://example.com'));
check('file rejected', !okUrl('file:///etc/passwd'));
check('javascript rejected', !okUrl('javascript:alert(1)'));
check('no scheme rejected', !okUrl('api.openai.com'));
check('credentials rejected', !okUrl('https://user:pw@api.openai.com'));
check('@ confusion rejected', !okUrl('https://api.openai.com@127.0.0.1/'));
check('whitespace rejected', !okUrl('https://api.openai.com/ x'));
check('backslash rejected', !okUrl('https://api.openai.com\\@127.0.0.1'));
check('loopback rejected', !okUrl('http://127.0.0.1'));
check('loopback:8080 rejected', !okUrl('http://127.0.0.1:8080'));
check('localhost rejected', !okUrl('http://localhost'));
check('localhost. rejected', !okUrl('http://localhost./'));
check('decimal IP rejected', !okUrl('http://2130706433/'));
check('hex IP rejected', !okUrl('http://0x7f.0.0.1/'));
check('octal IP rejected', !okUrl('http://0177.0.0.1/'));
check('short IP rejected', !okUrl('http://127.1/'));
check('metadata IP rejected', !okUrl('http://169.254.169.254/latest/meta-data'));
check('metadata host rejected', !okUrl('http://metadata.google.internal/'));
check('rfc1918 rejected', !okUrl('https://192.168.0.10'));
check('v6 loopback rejected', !okUrl('http://[::1]/'));
check('v6 mapped loopback rejected', !okUrl('http://[::ffff:127.0.0.1]/'));
check('v6 ULA rejected', !okUrl('http://[fd00::1]/'));
check('port 22 rejected', !okUrl('https://example.com:22'));
check('port 6379 rejected', !okUrl('http://example.com:6379'));
check('public IP ok', okUrl('https://8.8.8.8'));
{
  const priv = loadSsrfConfig({ SSRF_ALLOW_PRIVATE_IP: 'true', SSRF_ALLOWED_PORTS: '' });
  check('allowPrivate: loopback any port ok', okUrl('http://127.0.0.1:18080', priv));
  check('allowPrivate: localhost ok', okUrl('http://localhost:9999', priv));
  const off = loadSsrfConfig({ SSRF_PROTECTION_ENABLED: 'false' });
  check('disabled: loopback ok', okUrl('http://127.0.0.1:9', off));
  check('disabled: scheme still enforced', !okUrl('gopher://127.0.0.1', off));
  const wl = loadSsrfConfig({ SSRF_DOMAIN_FILTER_MODE: 'whitelist', SSRF_DOMAIN_LIST: 'openai.com,anthropic.com' });
  check('domain whitelist hit', okUrl('https://api.openai.com', wl));
  check('domain whitelist miss', !okUrl('https://example.com', wl));
  const bl = loadSsrfConfig({ SSRF_DOMAIN_LIST: 'evil.com' });
  check('domain blacklist hit', !okUrl('https://x.evil.com', bl));
  check('domain blacklist miss', okUrl('https://good.com', bl));
  const ipwl = loadSsrfConfig({ SSRF_IP_FILTER_MODE: 'whitelist', SSRF_IP_LIST: '8.8.8.0/24' });
  check('ip whitelist hit', okUrl('https://8.8.8.8', ipwl));
  check('ip whitelist miss', !okUrl('https://1.1.1.1', ipwl));
  const ipbl = loadSsrfConfig({ SSRF_IP_LIST: '1.1.1.1' });
  check('ip blacklist hit', !okUrl('https://1.1.1.1', ipbl));
  const ports = loadSsrfConfig({ SSRF_ALLOWED_PORTS: '443, 3000-3999' });
  check('custom port range ok', okUrl('https://example.com:3001', ports));
  check('custom ports exclude 80', !okUrl('http://example.com', ports));
}

console.log('== SSRF: resolved validation ==');
{
  const to = (addrs) => async () => addrs;
  check('resolves public ok', (await validateUrlResolved('https://api.openai.com', CFG, to(['8.8.8.8']))).ok);
check('2001::/23 IETF block private', isPrivateIp('2001:1::1'));
{
  const skip = loadSsrfConfig({ SSRF_ALLOW_PRIVATE_IP: 'true', SSRF_APPLY_IP_FILTER_FOR_DOMAIN: 'false' });
  let n = 0;
  const r = await validateUrlResolved('https://api.example.com', skip, async () => { n++; return ['10.0.0.1']; });
  check('allowPrivate + no domain IP filter skips DNS', r.ok && n === 0);
  const g = loadSsrfConfig({ SSRF_ALLOWED_PORTS: '', SSRF_ALLOW_PRIVATE_IP: 'true' });
  check('metadata host blocked even with allowPrivate', !validateUrl('http://metadata.google.internal/', g).ok);
  check('loopback allowed when explicit', validateUrl('http://127.0.0.1', g).ok);
}
  check('resolves private rejected', !(await validateUrlResolved('https://rebind.example.com', CFG, to(['10.0.0.5']))).ok);
  check('any private answer rejected',
    !(await validateUrlResolved('https://rebind.example.com', CFG, to(['8.8.8.8', '::1']))).ok);
  check('empty answer rejected', !(await validateUrlResolved('https://nx.example.com', CFG, to([]))).ok);
  check('resolver failure rejected',
    !(await validateUrlResolved('https://nx.example.com', CFG, async () => { throw new Error('boom'); })).ok);
  let called = false;
  const r = await validateUrlResolved('http://127.0.0.1', CFG, async () => { called = true; return []; });
  check('literal failure short-circuits resolver', !r.ok && !called);
  const ipf = loadSsrfConfig({ SSRF_APPLY_IP_FILTER_FOR_DOMAIN: 'true', SSRF_IP_LIST: '8.8.8.8' });
  check('ip blacklist applied to resolved domain',
    !(await validateUrlResolved('https://dns.example.com', ipf, to(['8.8.8.8']))).ok);
  check('validateChannelBaseUrl sync', validateChannelBaseUrl('https://api.openai.com', {}).ok);
  check('validateChannelBaseUrl sync reject', !validateChannelBaseUrl('http://10.0.0.1', {}).ok);
  check('validateChannelBaseUrl resolved',
    !(await validateChannelBaseUrl('https://x.example.com', {}, { resolve: true, resolver: to(['192.168.1.1']) })).ok);
}

console.log('== Integration: withSecurity ==');
{
  let calls = 0;
  const inner = {
    scheduled() { return 'cron'; },
    async fetch(request) {
      calls++;
      const origin = request.headers.get('origin') || '*';
      const headers = new Headers({
        'content-type': 'application/json',
        'access-control-allow-origin': origin,
        'access-control-allow-credentials': 'true',
        vary: 'Origin',
      });
      if (new URL(request.url).pathname === '/api/user/login') {
        headers.append('set-cookie', 'newapi_session=tok; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000');
      }
      const echoed = request.method === 'POST' ? await request.text() : '';
      return new Response(JSON.stringify({ success: true, echoed }), { status: 200, headers });
    },
  };
  const w = withSecurity(inner);
  check('scheduled passthrough', w.scheduled() === 'cron');

  let res = await w.fetch(req('/api/user/self', { headers: { origin: 'https://evil.com' } }), ENV, {});
  check('evil GET: origin not reflected', !res.headers.has('access-control-allow-origin'));
  check('evil GET: no credentials', !res.headers.has('access-control-allow-credentials'));

  res = await w.fetch(req('/api/user/self', { headers: { origin: 'https://app.example.com' } }), ENV, {});
  eq('allowlisted GET: echoed', res.headers.get('access-control-allow-origin'), 'https://app.example.com');
  eq('allowlisted GET: credentials', res.headers.get('access-control-allow-credentials'), 'true');

  res = await w.fetch(req('/api/user/self', { method: 'OPTIONS', headers: { origin: 'https://evil.com' } }), ENV, {});
  check('evil preflight: no allow-origin', !res.headers.has('access-control-allow-origin'));

  const before = calls;
  res = await w.fetch(post('/api/user/login', { origin: 'https://evil.com' }), ENV, {});
  check('evil POST: 403 before handler', res.status === 403 && calls === before);
  eq('evil POST: envelope', (await res.json()).success, false);

  res = await w.fetch(new Request(BASE + '/api/user/login', {
    method: 'POST', headers: { origin: BASE, 'content-type': 'application/json' }, body: '{"u":1}',
  }), ENV, {});
  check('same-origin login: 200', res.status === 200);
  check('same-origin login: cookie Secure', /; Secure$/.test(res.headers.get('set-cookie') || ''));
  eq('same-origin login: body reached handler', (await res.json()).echoed, '{"u":1}');

  res = await w.fetch(new Request(BASE + '/api/user/login', {
    method: 'POST', headers: { host: '127.0.0.1:8787' }, body: '{}',
  }), ENV, {});
  check('local dev login: cookie not Secure', !/Secure/.test(res.headers.get('set-cookie') || ''));

  res = await w.fetch(new Request(BASE + '/api/user/register', {
    method: 'POST', body: 'x'.repeat(600 * 1024),
  }), ENV, {});
  check('anon undeclared body over 512KB on whitelist route: 413', res.status === 413);
  res = await w.fetch(new Request(BASE + '/api/user/register', {
    method: 'POST', headers: { 'content-length': String(600 * 1024) }, body: 'x',
  }), ENV, {});
  check('anon declared body over 512KB: 413', res.status === 413);
  res = await w.fetch(new Request(BASE + '/api/user/topup', {
    method: 'POST', headers: { origin: BASE }, body: 'x'.repeat(70000),
  }), ENV, {});
  check('anonymous non-route under global cap: passes', res.status === 200);

  res = await w.fetch(new Request(BASE + '/v1/chat/completions', {
    method: 'POST', headers: { authorization: 'Bearer sk-x', origin: 'https://evil.com' }, body: 'x'.repeat(70000),
  }), ENV, {});
  check('keyed relay 70KB body: passes', res.status === 200);
  eq('keyed relay foreign origin: *', res.headers.get('access-control-allow-origin'), '*');
  check('keyed relay foreign origin: no credentials', !res.headers.has('access-control-allow-credentials'));

  const pre = await guardRequest(post('/api/token/', { origin: 'https://evil.com' }), ENV);
  check('guardRequest returns response', pre.response && pre.response.status === 403);
  const passthru = finalizeResponse(new Response('x', { status: 200 }), req('/'), ENV);
  check('finalizeResponse keeps non-CORS response', passthru.status === 200 && !passthru.headers.has('vary'));
}

console.log('== CSRF custom header ==');
check('New-Api-User header satisfies CSRF', checkCsrf(post('/api/token/', { 'new-api-user': '7' }), ENV).ok);
check('X-CSRF-Token header satisfies CSRF', checkCsrf(post('/api/token/', { 'x-csrf-token': 'abc' }), ENV).ok);
check('empty CSRF header does not', !checkCsrf(post('/api/token/', { 'x-csrf-token': '', origin: 'https://evil.com' }), ENV).ok);
check('CSRF header + evil Origin still ok (header cannot be sent cross-site)',
  checkCsrf(post('/api/token/', { 'new-api-user': '7', origin: 'https://evil.com' }), ENV).ok);

console.log('== makeAuthenticator (real lib.js sessions) ==');
{
  const env = { JWT_SECRET: 'unit-secret', DB: { prepare() { return { bind() { return { async first() { return null; } }; } }; } } };
  const token = await signSession(1, env.JWT_SECRET);
  const auth = makeAuthenticator({ verifySession, sessionSecret: (e) => e.JWT_SECRET, sessionCookie: SESSION_COOKIE });
  check('valid session cookie verified', await auth(post('/api/x', { cookie: `${SESSION_COOKIE}=${token}` }), env));
  check('forged session cookie rejected', !(await auth(post('/api/x', { cookie: `${SESSION_COOKIE}=${token}x` }), env)));
  check('forged cookie is not a credential', !(await auth(post('/api/x', { cookie: `${SESSION_COOKIE}=forged` }), env)));
  const authTok = makeAuthenticator({ lookupToken: async (_e, k) => k === 'sk-good' });
  check('valid key accepted', await authTok(post('/x', { authorization: 'Bearer sk-good' }), env));
  check('forged key rejected', !(await authTok(post('/x', { authorization: 'Bearer sk-bad' }), env)));
  check('forged key (x-api-key) rejected', !(await authTok(post('/x', { 'x-api-key': 'sk-bad' }), env)));
  const noDeps = makeAuthenticator({});
  check('no deps -> fail closed', !(await noDeps(post('/x', { authorization: 'Bearer sk', cookie: `${SESSION_COOKIE}=t` }), env)));
  // resolveSession (auth/session.js) takes precedence: a signed but stale
  // (auth_version bumped) legacy cookie must count as unauthenticated.
  const stale = makeAuthenticator({
    resolveSession: async () => ({ ok: false, code: 'AUTH_SESSION_STALE' }),
    verifySession, sessionSecret: (e) => e.JWT_SECRET, sessionCookie: SESSION_COOKIE,
  });
  check('stale v1 session rejected when resolveSession says no',
    !(await stale(post('/x', { cookie: `${SESSION_COOKIE}=${token}` }), env)));
  const resolver = makeAuthenticator({ resolveSession: async (r, _e, _o) => ({ ok: /\bsid=\d+/.test(r.headers.get('cookie') || '') }) });
  check('resolveSession positive accepted', await resolver(post('/x', { cookie: `${SESSION_COOKIE}=a.sid=7` }), env));
  // v2 registry outcomes (auth/session.js resolveSession shape).
  const v2cookie = `${SESSION_COOKIE}=${'b'.repeat(64)}.sig`;
  const v2ok = makeAuthenticator({ resolveSession: async () => ({ ok: true, mode: 'session', userId: 1 }) });
  check('v2 registered session accepted', await v2ok(post('/x', { cookie: v2cookie }), env));
  const v2revoked = makeAuthenticator({ resolveSession: async () => ({ ok: false, code: 'AUTH_SESSION_REVOKED', status: 401 }) });
  check('v2 revoked session not rescued by signature', !(await v2revoked(post('/x', { cookie: v2cookie }), env)));
  const v2stale = makeAuthenticator({ resolveSession: async () => ({ ok: false, code: 'AUTH_SESSION_STALE', status: 401 }) });
  check('v2 stale session rejected', !(await v2stale(post('/x', { cookie: v2cookie }), env)));
  const nullResolver = makeAuthenticator({ resolveSession: async () => null, lookupToken: async (_e, k) => k === 'sk-good' });
  check('no session cookie: null resolver, key still honoured', await nullResolver(post('/x', { authorization: 'Bearer sk-good' }), env));
  const throwing = makeAuthenticator({
    resolveSession: async () => { throw new Error('db down'); },
    verifySession, sessionSecret: (e) => e.JWT_SECRET, sessionCookie: SESSION_COOKIE,
  });
  check('resolveSession error falls back to signature check', await throwing(post('/x', { cookie: `${SESSION_COOKIE}=${token}` }), env));
  const v2 = 'a'.repeat(64) + '.sig';
  check('v2 session cookie is not accepted by bare signature check', !(await makeAuthenticator({ verifySession, sessionSecret: (e) => e.JWT_SECRET })(post('/x', { cookie: `${SESSION_COOKIE}=${v2}` }), env)));
  {
    const t = await signSession(1, env.JWT_SECRET);
    check('v2-shaped cookie rejected by signature-only path', !(await makeAuthenticator({ verifySession, sessionSecret: (e) => e.JWT_SECRET })(post('/x', { cookie: `${SESSION_COOKIE}=${'0'.repeat(64)}.${t.split('.')[1]}` }), env)));
  }
  const w = withSecurity(innerEcho(), { authenticate: async () => false, body: { limits: { anonymous: 100, global: 100000 } } });
  // Node's Request ignores an explicit content-length for small bodies.
  const big = 'x'.repeat(6000);
  const forged = await w.fetch(new Request(BASE + '/v1/chat/completions', {
    method: 'POST', headers: { authorization: 'Bearer forged', 'content-length': String(big.length) }, body: big,
  }), ENV, {});
  check('withSecurity: forged Authorization does not lift anonymous cap', forged.status === 413, String(forged.status));
  const wAuth = withSecurity(innerEcho(), { authenticate: async () => true, body: { limits: { anonymous: 100, global: 100000 } } });
  const okBody = await wAuth.fetch(new Request(BASE + '/v1/chat/completions', {
    method: 'POST', headers: { 'content-length': String(big.length) }, body: big,
  }), ENV, {});
  check('withSecurity: verified credential gets global cap', okBody.status === 200);
}

console.log('== Channel base_url gate ==');
check('public base ok', validateChannelBaseUrl('https://api.openai.com/v1', {}).ok);
check('private base rejected', !validateChannelBaseUrl('http://192.168.1.10:8080/v1', {}).ok);
check('metadata base rejected', !validateChannelBaseUrl('http://169.254.169.254', {}).ok);
check('allowPrivate env lets private base in',
  validateChannelBaseUrl('http://127.0.0.1:4010/v1', { SSRF_ALLOW_PRIVATE_IP: 'true', SSRF_ALLOWED_PORTS: '' }).ok);

console.log('== finalizeResponse keeps streaming contract ==');
{
  const sse = new Response('data: x\n\n', {
    headers: {
      'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform',
      'access-control-allow-origin': 'https://evil.com', 'access-control-allow-credentials': 'true', vary: 'Origin',
    },
  });
  const out = finalizeResponse(sse, req('/v1/chat/completions', { headers: { origin: 'https://evil.com' } }), ENV);
  eq('sse: no reflected origin', out.headers.get('access-control-allow-origin'), '*');
  check('sse: no credentials', !out.headers.has('access-control-allow-credentials'));
  eq('sse: cache-control untouched', out.headers.get('cache-control'), 'no-cache, no-transform');
  eq('sse: content-type untouched', out.headers.get('content-type'), 'text/event-stream');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
