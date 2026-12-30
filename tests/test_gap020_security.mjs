// GAP-020 acceptance: the pre-written security suite is actually wired into
// the Worker and cannot be bypassed with a forged credential header.
//   node tests/test_gap020_security.mjs
//
// Unit-level (no Wrangler / D1 required): the real security modules through
// withSecurity(), plus static wiring assertions for src/index.js / pipeline.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  withSecurity, makeAuthenticator, hardenCorsHeaders, csrfRejection,
  validateChannelBaseUrl, loadSsrfConfig,
} from '../src/security/index.js';
import { cookieHeader } from '../src/lib.js';

const here = dirname(fileURLToPath(import.meta.url));
const src = (rel) => readFileSync(join(here, '..', rel), 'utf8');
const BASE = 'https://gw.example.com';
const ENV = { JWT_SECRET: 'gap020-test-secret' };
let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log(`  ok  - ${name}`); }
  catch (e) { fail++; console.log(`  NOT OK - ${name} :: ${e.stack.split('\n').slice(0, 4).join(' | ')}`); }
}
async function ta(name, fn) {
  try { await fn(); pass++; console.log(`  ok  - ${name}`); }
  catch (e) { fail++; console.log(`  NOT OK - ${name} :: ${e.stack.split('\n').slice(0, 5).join(' | ')}`); }
}

// An inner worker that answers every request with the legacy CORS headers and
// a session cookie, so the wrapper has something real to harden.
function inner() {
  let calls = 0;
  return {
    get calls() { return calls; },
    async fetch(request) {
      calls++;
      const body = await request.text().catch(() => '');
      return new Response(JSON.stringify({ ok: true, len: body.length }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'access-control-allow-origin': request.headers.get('origin') || '*',
          'access-control-allow-credentials': 'true',
          'set-cookie': cookieHeader('tok'),
        },
      });
    },
  };
}
const guarded = (opts = {}) => withSecurity(inner(), {
  authenticate: async () => false,
  body: { limits: { anonymous: 100, global: 100000 } },
  ...opts,
});
function request(path, { method = 'GET', headers = {}, body } = {}) {
  const init = { method, headers };
  if (body !== undefined) init.body = body;
  return new Request(BASE + path, init);
}

console.log('== GAP-020 wiring (static) ==');
{
  const index = src('src/index.js');
  const pipeline = src('src/relay/pipeline.js');
  const pkg = JSON.parse(src('package.json'));
  check('index.js exports withSecurity(worker, ...)', () => {
    assert.match(index, /import \{ withSecurity, makeAuthenticator, validateChannelBaseUrl \} from '\.\/security\/index\.js'/);
    assert.match(index, /const worker = \{\n  async fetch/);
    assert.match(index, /export default withSecurity\(worker, \{/);
    assert.match(index, /scheduled\(event, env, ctx\)/);
  });
  check('authenticator uses the real token lookup', () => {
    assert.match(index, /lookupToken: \(env, key\) => db\.getTokenByKey\(env\.DB, key, env\.KV\)/);
  });
  check('normalizeChannel rejects an unsafe base_url', () => {
    assert.match(index, /function normalizeChannel\(body, \{ partial = false, env = \{\} \} = \{\}\)/);
    assert.match(index, /const v = validateChannelBaseUrl\(base, env\);\n    if \(!v\.ok\) return \{ error: `base_url rejected: \$\{v\.reason\}` \};/);
  });
  check('relay resolves channel base_url through the SSRF gate', () => {
    assert.match(index, /function relayBaseUrl\(channel, env\) \{/);
    assert.match(index, /validateChannelBaseUrl\(channel\.base_url, env\)/);
    assert.equal((index.match(/const relayBase = relayBaseUrl\(channel, env\);/g) || []).length, 4);
  });
  check('shared relay pipeline re-checks stored channels', () => {
    assert.match(pipeline, /validateChannelBaseUrl\(channel\.base_url, env\)/);
  });
  check('package.json test:unit runs this suite', () => {
    assert.match(pkg.scripts['test:unit'], /tests\/test_gap020_security\.mjs/);
  });
}

console.log('== CORS: reflection rejected, credentials never paired with * ==');
await ta('foreign /api Origin is not reflected by the Worker', async () => {
  const r = await guarded().fetch(request('/api/user/self', { headers: { origin: 'https://evil.test' } }), ENV, {});
  assert.equal(r.headers.get('access-control-allow-origin'), null);
  assert.equal(r.headers.get('access-control-allow-credentials'), null);
  assert.match(r.headers.get('vary') || '', /Origin/i);
});
await ta('foreign relay Origin gets * without credentials', async () => {
  const r = await guarded().fetch(request('/v1/chat/completions', { headers: { origin: 'https://evil.test' } }), ENV, {});
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  assert.equal(r.headers.get('access-control-allow-credentials'), null);
});
await ta('same-origin and allowlisted Origins keep credentials', async () => {
  const same = await guarded().fetch(request('/api/user/self', { headers: { origin: BASE } }), ENV, {});
  assert.equal(same.headers.get('access-control-allow-origin'), BASE);
  assert.equal(same.headers.get('access-control-allow-credentials'), 'true');
  const allowed = await guarded().fetch(request('/api/user/self', {
    headers: { origin: 'https://console.example.com' },
  }), { ...ENV, CORS_ALLOWED_ORIGINS: 'https://console.example.com' }, {});
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://console.example.com');
  assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');
});
await ta('foreign OPTIONS preflight is not allowlisted', async () => {
  const r = await guarded().fetch(request('/api/user/self', {
    method: 'OPTIONS', headers: { origin: 'https://evil.test' },
  }), ENV, {});
  assert.equal(r.headers.get('access-control-allow-origin'), null);
  assert.equal(r.headers.get('access-control-allow-credentials'), null);
});
check('hardenCorsHeaders drops an injected credentialed reflection', () => {
  const h = new Headers({
    'access-control-allow-origin': 'https://evil.test',
    'access-control-allow-credentials': 'true',
  });
  hardenCorsHeaders(h, request('/api/user/self', { headers: { origin: 'https://evil.test' } }), ENV);
  assert.equal(h.has('access-control-allow-origin'), false);
  assert.equal(h.has('access-control-allow-credentials'), false);
});

console.log('== Cookie: Secure attribute ==');
await ta('HTTPS request gets Secure; HttpOnly / SameSite survive', async () => {
  const r = await guarded().fetch(request('/api/user/login', {
    headers: { 'x-forwarded-proto': 'https' },
  }), ENV, {});
  assert.match(r.headers.get('set-cookie'), /; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
});
await ta('COOKIE_SECURE=false keeps local http cookie jar working', async () => {
  const r = await guarded().fetch(request('/api/user/login', {
    headers: { 'x-forwarded-proto': 'https' },
  }), { ...ENV, COOKIE_SECURE: 'false' }, {});
  assert.doesNotMatch(r.headers.get('set-cookie'), /Secure/);
});
await ta('localhost http request is not forced to Secure', async () => {
  const local = new Request('http://localhost:8787/api/user/login');
  const r = await guarded().fetch(local, ENV, {});
  assert.doesNotMatch(r.headers.get('set-cookie'), /Secure/);
});
await ta('multiple Set-Cookie values all hardened', async () => {
  const h = new Headers();
  h.append('set-cookie', 'a=1; Path=/; HttpOnly');
  h.append('set-cookie', 'b=2; Path=/; HttpOnly');
  const w = withSecurity({ async fetch() { return new Response('ok', { headers: h }); } }, {
    authenticate: async () => false,
  });
  const r = await w.fetch(new Request('https://gw.example.com/api/status', {
    headers: { 'x-forwarded-proto': 'https' },
  }), ENV, {});
  assert.deepEqual(r.headers.getSetCookie().map((v) => /; Secure$/.test(v)), [true, true]);
});

console.log('== CSRF: browser-origin guard on /api writes ==');
await ta('foreign Origin is rejected before reaching the handler', async () => {
  const w = guarded();
  const r = await w.fetch(request('/api/user/self', {
    method: 'POST', headers: { origin: 'https://evil.test' }, body: '{}',
  }), ENV, {});
  assert.equal(r.status, 403);
  assert.equal((await r.json()).code, 'AUTH_ORIGIN_FORBIDDEN');
  assert.equal(w.calls, 0);
});
await ta('same-origin / no browser headers / custom header are allowed', async () => {
  for (const headers of [
    { origin: BASE }, {}, { 'new-api-user': '1' }, { 'x-csrf-token': 't' },
  ]) {
    const r = await guarded().fetch(request('/api/user/self', {
      method: 'POST', headers, body: '{}',
    }), ENV, {});
    assert.equal(r.status, 200, JSON.stringify(headers));
  }
});
await ta('Sec-Fetch-Site cross-site and foreign Referer are rejected', async () => {
  for (const headers of [
    { 'sec-fetch-site': 'cross-site' }, { referer: 'https://evil.test/page' },
  ]) {
    const r = await guarded().fetch(request('/api/user/self', {
      method: 'POST', headers, body: '{}',
    }), ENV, {});
    assert.equal(r.status, 403, JSON.stringify(headers));
  }
});
await ta('strict mode requires a browser Origin, relay routes are exempt', async () => {
  const strictEnv = { ...ENV, SESSION_COOKIE_SECURE: 'true', SESSION_COOKIE_TRUSTED_URL: 'https://console.example.com' };
  const missing = await guarded().fetch(request('/api/user/auth/refresh', {
    method: 'POST', body: '{}',
  }), strictEnv, {});
  assert.equal(missing.status, 403);
  const trusted = await guarded().fetch(request('/api/user/auth/refresh', {
    method: 'POST', headers: { origin: 'https://console.example.com' }, body: '{}',
  }), strictEnv, {});
  assert.equal(trusted.status, 200);
  const relay = await guarded().fetch(request('/v1/chat/completions', {
    method: 'POST', headers: { origin: 'https://evil.test' }, body: '{}',
  }), strictEnv, {});
  assert.equal(relay.status, 200);
});
check('csrfRejection uses the upstream envelope', () => {
  const r = csrfRejection('request origin is not allowed');
  assert.equal(r.status, 403);
  assert.equal(r.headers.get('content-type'), 'application/json; charset=utf-8');
});

console.log('== SSRF: private / metadata channel base_url blocked ==');
check('defaults deny private, reserved, metadata and non-web URLs', () => {
  for (const url of [
    'http://127.0.0.1:8080/v1', 'http://169.254.169.254/latest/meta-data',
    'http://10.1.2.3', 'http://[::1]:8080', 'http://[::ffff:127.0.0.1]',
    'http://intranet.local/v1', 'ftp://example.com', 'http://u:p@example.com',
    'http://example.com:22',
  ]) {
    assert.equal(validateChannelBaseUrl(url, ENV).ok, false, url);
  }
  assert.equal(validateChannelBaseUrl('', ENV).ok, true);
  assert.equal(validateChannelBaseUrl('https://api.openai.com/v1', ENV).ok, true);
});
check('local backtest override is explicit, not a global bypass', () => {
  const env = { SSRF_ALLOW_PRIVATE_IP: 'true', SSRF_ALLOWED_PORTS: '' };
  assert.equal(validateChannelBaseUrl('http://127.0.0.1:4010/v1', env).ok, true);
  assert.equal(validateChannelBaseUrl('http://metadata.google.internal', env).ok, false);
  assert.equal(loadSsrfConfig(env).allowPrivateIp, true);
});

console.log('== Body limit: real credentials only ==');
const realKeyAuth = makeAuthenticator({
  lookupToken: async (_env, key) => (key === 'sk-real' ? { id: 1 } : null),
  resolveSession: async () => null,
});
const big = 'x'.repeat(6000);
await ta('forged Authorization / x-api-key / ?key= do not lift the cap', async () => {
  const w = withSecurity(inner(), {
    authenticate: realKeyAuth,
    body: { limits: { anonymous: 100, global: 100000 } },
  });
  const attempts = [
    request('/v1/chat/completions', { method: 'POST', headers: { authorization: 'Bearer sk-forged' }, body: big }),
    request('/v1/chat/completions', { method: 'POST', headers: { 'x-api-key': 'sk-forged' }, body: big }),
    request('/v1/chat/completions?key=sk-forged', { method: 'POST', body: big }),
  ];
  for (const r of attempts) {
    const out = await w.fetch(r, ENV, {});
    assert.equal(out.status, 413);
    assert.match(await out.text(), /request body too large/);
  }
});
await ta('verified API key and verified session get the global cap', async () => {
  const w = withSecurity(inner(), {
    authenticate: realKeyAuth,
    body: { limits: { anonymous: 100, global: 100000 } },
  });
  const byKey = await w.fetch(request('/v1/chat/completions', {
    method: 'POST', headers: { authorization: 'Bearer sk-real' }, body: big,
  }), ENV, {});
  assert.equal(byKey.status, 200);
  const sessionAuth = makeAuthenticator({
    resolveSession: async (r) => (r.headers.get('cookie') === 'newapi_session=good' ? { ok: true } : { ok: false }),
  });
  const bySession = await withSecurity(inner(), {
    authenticate: sessionAuth,
    body: { limits: { anonymous: 100, global: 100000 } },
  }).fetch(request('/api/token/', {
    method: 'POST', headers: { cookie: 'newapi_session=good' }, body: big,
  }), ENV, {});
  assert.equal(bySession.status, 200);
});
await ta('anonymous route keeps the small cap even with a real key', async () => {
  const w = withSecurity(inner(), {
    authenticate: realKeyAuth,
    body: { limits: { anonymous: 100, global: 100000 } },
  });
  const r = await w.fetch(request('/api/user/login', {
    method: 'POST', headers: { authorization: 'Bearer sk-real' }, body: big,
  }), ENV, {});
  assert.equal(r.status, 413);
});
await ta('undeclared-length anonymous bodies are measured on a clone', async () => {
  const w = withSecurity(inner(), {
    authenticate: async () => false,
    body: { limits: { anonymous: 100, global: 100000 } },
  });
  const out = await w.fetch(request('/v1/chat/completions', { method: 'POST', body: big }), ENV, {});
  assert.equal(out.status, 413);
});
await ta('bodyless requests are never capped', async () => {
  const w = guarded();
  const out = await w.fetch(request('/api/status'), ENV, {});
  assert.equal(out.status, 200);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
