// SSRF residual P1 — DNS post-resolution + per-hop redirect re-validation.
//   node tests/test_ssrf_residual_fix.mjs
//
// Drives the *real* Worker entry, the real D1 schema (node:sqlite) and a local
// in-process fetch stub. Nothing leaves the process: the "upstream" hosts end
// in .test, the DNS resolver is a stub reachable only through the injected
// global fetch, and every private target is 127.0.0.1 (never dialled after the
// fix). The stub emulates the runtime's default redirect following so the same
// file also demonstrates the pre-fix behaviour when run against the baseline
// commit (see the lane report for that half of the two-sided evidence).
//
// IMPORTANT: default env only. SSRF_ALLOW_PRIVATE_IP=1 would make the private
// assertions vacuous, so this file refuses to run with it.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import * as db from '../src/db.js';
import worker from '../src/index.js';
import { resolveHostCached, clearDnsCache, dnsCacheSize } from '../src/security/ssrf.js';

let pass = 0, fail = 0;
const failures = [];
async function t(name, fn) {
  try { await fn(); pass++; console.log(`  ok  - ${name}`); }
  catch (e) {
    fail++;
    failures.push({ name, message: e.stderr || e.message });
    console.log(`  NOT OK - ${name} :: ${String(e.message).split('\n').slice(0, 3).join(' | ')}`);
  }
}

if (String(process.env.SSRF_ALLOW_PRIVATE_IP || '').toLowerCase() === 'true'
  || process.env.SSRF_ALLOW_PRIVATE_IP === '1') {
  console.error('FATAL: SSRF_ALLOW_PRIVATE_IP is set — this suite must run with the default env.');
  process.exit(2);
}

const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const JWT = 'dev-only-insecure-secret-change-me';
const MODEL = 'gpt-4o-mini';
const DOH = 'https://doh.ssrf.test/dns-query';
const PUBLIC_V4 = '93.184.216.34';
const CHAT_OK = () => new Response(JSON.stringify({
  id: 'chatcmpl-ssrf', object: 'chat.completion', created: 1, model: MODEL,
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
}), { status: 200, headers: { 'content-type': 'application/json' } });

// DNS stub: host -> { A: [...], AAAA: [...], fail?: true }. Unknown hosts fail
// with 503 (the resolver must fail closed, never fall through to a real query).
const DNS = new Map();
let dnsCalls = 0;
let upstreamCalls = [];
let handler = async () => CHAT_OK();

function hget(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? null : headers[key];
}

function dnsAnswer(host, type, ips) {
  return new Response(JSON.stringify({
    Status: 0,
    Answer: ips.map((ip) => ({ name: host, type: type === 'A' ? 1 : 28, TTL: 60, data: ip })),
  }), { status: 200, headers: { 'content-type': 'application/dns-json' } });
}

async function dial(raw, init, depth) {
  const method = String(init.method || 'GET').toUpperCase();
  upstreamCalls.push({ url: String(raw), method, headers: init.headers, redirect: init.redirect || 'follow' });
  const res = await handler(String(raw), init);
  const follows = !init.redirect || init.redirect === 'follow';
  const isRedirect = [301, 302, 303, 307, 308].includes(res.status);
  const location = res.headers.get('location');
  if (follows && isRedirect && location && depth < 10) {
    const next = new URL(location, String(raw)).toString();
    const nextInit = { ...init };
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method !== 'GET' && method !== 'HEAD')) {
      nextInit.method = 'GET';
      nextInit.body = undefined;
    }
    return dial(next, nextInit, depth + 1);
  }
  return res;
}

globalThis.fetch = async (raw, init = {}) => {
  const url = String(raw);
  if (url.startsWith(DOH)) {
    dnsCalls++;
    const u = new URL(url);
    const host = String(u.searchParams.get('name') || '');
    const type = String(u.searchParams.get('type') || 'A');
    const rec = DNS.get(host);
    if (!rec || rec.fail) return new Response('doh unavailable', { status: 503 });
    return dnsAnswer(host, type, type === 'A' ? (rec.A || []) : (rec.AAAA || []));
  }
  return dial(url, init, 0);
};

async function world({ channels = [], env: extraEnv = {} } = {}) {
  const DB = createFakeD1();
  DB._exec(SCHEMA);
  const user = await db.createUser(DB, { username: 'ssrf-p1', password_hash: 'x', quota: 10_000_000 });
  const { key } = await db.createToken(DB, user.id, {
    name: 'ssrf-p1', remain_quota: -1, unlimited_quota: true, model_limits: '', allow_ips: '',
  });
  const rows = [];
  for (const c of channels) rows.push(await db.createChannel(DB, c));
  const env = {
    DB, JWT_SECRET: JWT, UPSTREAM_BASE_URL: '',
    // Test runtime: opt the DNS gate in and point it at the in-process stub.
    SSRF_DNS_POST_RESOLVE: 'true',
    SSRF_DNS_CACHE_TTL: '0',
    SSRF_DOH_ENDPOINT: DOH,
    ...extraEnv,
  };
  async function chat(body = {}) {
    const req = new Request('https://gw.test/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], ...body }),
    });
    const res = await worker.fetch(req, env, { waitUntil() {}, passThroughOnException() {} });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* plain body */ }
    return { res, status: res.status, text, json };
  }
  return { DB, user, key, rows, env, chat };
}

const chan = (base_url, over = {}) => ({
  name: 'ssrf-p1', type: 1, key: 'sk-up', base_url, models: MODEL,
  group_name: 'default', weight: 0, priority: 10, status: 1, model_mapping: '', remark: '', ...over,
});

function reset({ dns = {}, respond } = {}) {
  DNS.clear();
  for (const [host, rec] of Object.entries(dns)) DNS.set(host, rec);
  dnsCalls = 0;
  upstreamCalls = [];
  handler = respond || (async () => CHAT_OK());
}

function assertRejected(out, label) {
  assert.equal(out.status, 400, `${label}: status ${out.status} body=${out.text.slice(0, 240)}`);
  assert.match(out.text, /channel base_url rejected/, `${label}: body=${out.text.slice(0, 240)}`);
}

console.log('== DNS post-resolution: private answers are rejected before any dial ==');

await t('domain resolving to 127.0.0.1 -> 400, zero upstream fetch', async () => {
  reset({ dns: { 'evil.private.test': { A: ['127.0.0.1'] } } });
  const w = await world({ channels: [chan('http://evil.private.test:8080/v1')] });
  const out = await w.chat();
  assertRejected(out, 'private A');
  assert.equal(upstreamCalls.length, 0, JSON.stringify(upstreamCalls));
  assert.ok(dnsCalls >= 2, `expected A+AAAA lookups, got ${dnsCalls}`);
});

await t('domain resolving to cloud metadata 169.254.169.254 -> 400', async () => {
  reset({ dns: { 'meta.private.test': { A: ['169.254.169.254'] } } });
  const w = await world({ channels: [chan('http://meta.private.test:8080/v1')] });
  assertRejected(await w.chat(), 'metadata A');
  assert.equal(upstreamCalls.length, 0);
});

await t('AAAA-only private answer (::1) -> 400', async () => {
  reset({ dns: { 'v6.private.test': { A: [PUBLIC_V4], AAAA: ['::1'] } } });
  const w = await world({ channels: [chan('http://v6.private.test:8080/v1')] });
  assertRejected(await w.chat(), 'v6 private');
  assert.equal(upstreamCalls.length, 0);
});

await t('mixed public + private answers -> 400', async () => {
  reset({ dns: { 'mixed.private.test': { A: [PUBLIC_V4, '10.0.0.7'] } } });
  const w = await world({ channels: [chan('http://mixed.private.test:8080/v1')] });
  assertRejected(await w.chat(), 'mixed answers');
  assert.equal(upstreamCalls.length, 0);
});

await t('DoH failure fails closed (400, zero fetch)', async () => {
  reset({ dns: { 'down.private.test': { fail: true } } });
  const w = await world({ channels: [chan('http://down.private.test:8080/v1')] });
  const out = await w.chat();
  assertRejected(out, 'doh failure');
  assert.match(out.text, /DNS resolution failed/);
  assert.equal(upstreamCalls.length, 0);
});

await t('empty DNS answer fails closed (400, zero fetch)', async () => {
  reset({ dns: { 'empty.private.test': { A: [], AAAA: [] } } });
  const w = await world({ channels: [chan('http://empty.private.test:8080/v1')] });
  const out = await w.chat();
  assertRejected(out, 'empty answer');
  assert.match(out.text, /does not resolve/);
  assert.equal(upstreamCalls.length, 0);
});

console.log('== DNS post-resolution: public answers are not false-positived ==');

await t('domain resolving to a public A still relays (200, one fetch)', async () => {
  reset({ dns: { 'good.public.test': { A: [PUBLIC_V4] } } });
  const w = await world({ channels: [chan('http://good.public.test:8080/v1')] });
  const out = await w.chat();
  assert.equal(out.status, 200, out.text.slice(0, 240));
  assert.equal(upstreamCalls.length, 1, JSON.stringify(upstreamCalls));
  assert.equal(upstreamCalls[0].url, 'http://good.public.test:8080/v1/v1/chat/completions');
});

console.log('== 302: every Location hop is re-validated ==');

await t('302 -> private IP literal (allowed port) -> 400, private target never dialled', async () => {
  reset({
    dns: { 'edge.public.test': { A: [PUBLIC_V4] } },
    respond: async (url) => {
      if (url.includes('/v1/chat/completions')) {
        return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:8080/steal' } });
      }
      return CHAT_OK();
    },
  });
  const w = await world({ channels: [chan('http://edge.public.test:8443/v1')] });
  const out = await w.chat();
  assertRejected(out, '302 private ip');
  assert.equal(upstreamCalls.length, 1, JSON.stringify(upstreamCalls));
  assert.ok(!upstreamCalls.some((c) => c.url.includes('/steal')), JSON.stringify(upstreamCalls));
});

await t('302 -> private-resolving domain -> 400, private target never dialled', async () => {
  reset({
    dns: {
      'edge.public.test': { A: [PUBLIC_V4] },
      'private.redir.test': { A: ['127.0.0.1'] },
    },
    respond: async (url) => {
      if (url.includes('/v1/chat/completions')) {
        return new Response(null, { status: 302, headers: { location: 'http://private.redir.test:8080/steal' } });
      }
      return CHAT_OK();
    },
  });
  const w = await world({ channels: [chan('http://edge.public.test:8443/v1')] });
  const out = await w.chat();
  assertRejected(out, '302 private domain');
  assert.equal(upstreamCalls.length, 1, JSON.stringify(upstreamCalls));
  assert.ok(!upstreamCalls.some((c) => c.url.includes('private.redir.test')), JSON.stringify(upstreamCalls));
});

await t('302 -> file:// -> 400, never dialled', async () => {
  reset({
    dns: { 'edge.public.test': { A: [PUBLIC_V4] } },
    respond: async () => new Response(null, { status: 302, headers: { location: 'file:///etc/passwd' } }),
  });
  const w = await world({ channels: [chan('http://edge.public.test:8443/v1')] });
  const out = await w.chat();
  assertRejected(out, '302 file');
  assert.equal(upstreamCalls.length, 1);
});

await t('302 -> public hop succeeds (200) and drops the channel key cross-origin', async () => {
  reset({
    dns: { 'edge.public.test': { A: [PUBLIC_V4] }, 'cdn.public.test': { A: [PUBLIC_V4] } },
    respond: async (url) => {
      if (url.includes('edge.public.test')) {
        return new Response(null, { status: 302, headers: { location: 'https://cdn.public.test/next' } });
      }
      return CHAT_OK();
    },
  });
  const w = await world({ channels: [chan('http://edge.public.test:8443/v1')] });
  const out = await w.chat();
  assert.equal(out.status, 200, out.text.slice(0, 240));
  assert.equal(upstreamCalls.length, 2, JSON.stringify(upstreamCalls));
  assert.equal(upstreamCalls[1].url, 'https://cdn.public.test/next');
  assert.equal(upstreamCalls[1].method, 'GET', '302 rewrites POST to GET');
  assert.equal(hget(upstreamCalls[1].headers, 'authorization'), null, 'authorization must not cross origins');
});

await t('307 -> public hop preserves method and body', async () => {
  reset({
    dns: { 'edge.public.test': { A: [PUBLIC_V4] }, 'cdn.public.test': { A: [PUBLIC_V4] } },
    respond: async (url) => {
      if (url.includes('edge.public.test')) {
        return new Response(null, { status: 307, headers: { location: 'https://cdn.public.test/next' } });
      }
      return CHAT_OK();
    },
  });
  const w = await world({ channels: [chan('http://edge.public.test:8443/v1')] });
  const out = await w.chat();
  assert.equal(out.status, 200, out.text.slice(0, 240));
  assert.equal(upstreamCalls.length, 2);
  assert.equal(upstreamCalls[1].method, 'POST');
});

await t('redirect chain over the 10-hop limit -> 400', async () => {
  reset({
    dns: { 'edge.public.test': { A: [PUBLIC_V4] } },
    respond: async (url) => {
      const u = new URL(url);
      const n = Number(u.searchParams.get('n') || 0);
      return new Response(null, { status: 302, headers: { location: `/hop?n=${n + 1}` } });
    },
  });
  const w = await world({ channels: [chan('http://edge.public.test:8443/v1')] });
  const out = await w.chat();
  assertRejected(out, 'redirect bomb');
  assert.match(out.text, /too many upstream redirects/);
});

console.log('== env.UPSTREAM_BASE_URL stays operator-exempt ==');

await t('operator env upstream (private) still relays with no DNS lookup', async () => {
  reset({});
  const w = await world({
    channels: [],
    env: { UPSTREAM_BASE_URL: 'http://127.0.0.1:8080/v1', UPSTREAM_API_KEY: 'sk-env' },
  });
  const out = await w.chat();
  assert.equal(out.status, 200, out.text.slice(0, 240));
  assert.equal(upstreamCalls.length, 1, JSON.stringify(upstreamCalls));
  assert.match(upstreamCalls[0].url, /^http:\/\/127\.0\.0\.1:8080\/v1\//);
  assert.equal(dnsCalls, 0, 'operator fallback must not be DNS-gated');
});

console.log('== DNS answer cache: short TTL, positive-only ==');

await t('resolveHostCached caches A+AAAA for the TTL and re-queries after expiry', async () => {
  clearDnsCache();
  let now = 1_000;
  let calls = 0;
  const fetchImpl = async (url) => {
    calls++;
    const type = new URL(url).searchParams.get('type');
    return dnsAnswer('cache.ssrf.test', type, type === 'A' ? [PUBLIC_V4] : []);
  };
  const opts = { fetchImpl, endpoint: 'https://doh.cache.test', ttlSec: 30, now: () => now };
  assert.deepEqual(await resolveHostCached('cache.ssrf.test', opts), [PUBLIC_V4]);
  assert.equal(calls, 2, 'one A + one AAAA lookup');
  assert.equal(dnsCacheSize(), 1);
  assert.deepEqual(await resolveHostCached('cache.ssrf.test', opts), [PUBLIC_V4]);
  assert.equal(calls, 2, 'served from cache');
  now += 31_000;
  assert.deepEqual(await resolveHostCached('cache.ssrf.test', opts), [PUBLIC_V4]);
  assert.equal(calls, 4, 'expired entry re-queried');
  clearDnsCache();
});

await t('failed and empty answers are not cached (stay fail-closed every attempt)', async () => {
  clearDnsCache();
  let calls = 0;
  const boom = async () => { calls++; return new Response('nope', { status: 503 }); };
  await assert.rejects(resolveHostCached('fail.ssrf.test', {
    fetchImpl: boom, endpoint: 'https://doh.cache.test', ttlSec: 30, now: () => 1,
  }));
  await assert.rejects(resolveHostCached('fail.ssrf.test', {
    fetchImpl: boom, endpoint: 'https://doh.cache.test', ttlSec: 30, now: () => 1,
  }));
  assert.equal(dnsCacheSize(), 0);
  assert.equal(calls, 2, 'second attempt must hit the resolver again');
  clearDnsCache();
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
  for (const f of failures) console.log(`FAILED: ${f.name}\n  ${f.message}`);
  process.exitCode = 1;
}
