// R6 — SSRF gate for the two admin dial paths that carry a channel key:
//   probeChannel            GET /api/channel/test/:id
//   queryChannelBalance     GET /api/channel/update_balance/:id
//
//   node tests/test_ssrf_r6_fix.mjs
//
// Two-sided matrix (both entrypoints × private domain / private IP / bad port /
// file scheme / 302 to a private target / positive). The DoH resolver and the
// "upstream" are in-process stubs; nothing real is dialled and no credential
// value is ever recorded (only a boolean "a key header left").
//
// IMPORTANT: run with the default env. SSRF_ALLOW_PRIVATE_IP=1 would make the
// private assertions vacuous, so this suite refuses to run with it.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import { applyAuthSchema } from '../src/auth/schema.js';
import { ensureBillingSchema } from '../src/billing/schema.js';
import * as db from '../src/db.js';
import { signSession, SESSION_COOKIE } from '../src/lib.js';
import worker from '../src/index.js';

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log(`  ok  - ${name}`); }
  catch (e) {
    fail++;
    console.log(`  NOT OK - ${name} :: ${String(e.message).split('\n').slice(0, 4).join(' | ')}`);
  }
}

if (['1', 'true', 'yes', 'on'].includes(String(process.env.SSRF_ALLOW_PRIVATE_IP || '').trim().toLowerCase())) {
  console.error('FATAL: SSRF_ALLOW_PRIVATE_IP is set — this suite must run with the default env.');
  process.exit(2);
}

const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const INDEX_SRC = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
const SECRET = 'r6-test-secret';
const KEY = 'sk-r6-placeholder-not-a-real-key';
const MODEL = 'gpt-4o-mini';
const DOH = 'https://doh.r6.test/dns-query';
const PUBLIC_V4 = '93.184.216.34';

let dnsCalls = 0;
let outbound = [];
let handler = async () => upstreamOk();
let DNS = new Map();

function upstreamOk() {
  return new Response(JSON.stringify({
    id: 'chatcmpl-r6', object: 'chat.completion', created: 1, model: MODEL,
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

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
  outbound.push({
    url,
    host: new URL(url).hostname,
    method: String(init.method || 'GET').toUpperCase(),
    hasAuth: !!(hget(init.headers, 'authorization') || hget(init.headers, 'x-goog-api-key')),
  });
  return handler(url, init);
};

async function world({ baseUrl, over = {}, env: extraEnv = {} } = {}) {
  const DB = createFakeD1();
  DB._exec(SCHEMA);
  const admin = await db.createUser(DB, {
    username: 'r6-admin', password_hash: 'x', role: 10, quota: 10_000_000,
  });
  const channel = await db.createChannel(DB, {
    name: 'r6', type: 1, key: KEY, base_url: baseUrl, models: MODEL,
    group_name: 'default', weight: 0, priority: 10, status: 1,
    model_mapping: '', remark: '', ...over,
  });
  const env = {
    DB, JWT_SECRET: SECRET, UPSTREAM_BASE_URL: '',
    SSRF_DNS_POST_RESOLVE: 'true',
    SSRF_DNS_CACHE_TTL: '0',
    SSRF_DOH_ENDPOINT: DOH,
    ...extraEnv,
  };
  // Prime the two lazy schemas sequentially (the fake D1 has one connection).
  await ensureBillingSchema(DB);
  await applyAuthSchema(env);
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const cookie = `${SESSION_COOKIE}=${await signSession(admin.id, SECRET)}`;
  const get = async (path) => {
    const res = await worker.fetch(
      new Request(`https://gw.test${path}`, { headers: { cookie } }), env, ctx,
    );
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* plain body */ }
    return { status: res.status, text, json };
  };
  return {
    DB, channel, env,
    probe: () => get(`/api/channel/test/${channel.id}`),
    balance: () => get(`/api/channel/update_balance/${channel.id}`),
  };
}

function reset({ dns = {}, respond } = {}) {
  DNS = new Map(Object.entries(dns));
  dnsCalls = 0;
  outbound = [];
  handler = respond || (async () => upstreamOk());
}

function assertBlocked(out, label) {
  assert.equal(out.status, 400, `${label}: status ${out.status} body=${out.text.slice(0, 240)}`);
  assert.match(out.text, /channel base_url rejected/, `${label}: body=${out.text.slice(0, 240)}`);
  assert.equal(outbound.length, 0,
    `${label}: expected zero outbound, got ${JSON.stringify(outbound.map((c) => ({ host: c.host, hasAuth: c.hasAuth })))}`);
}

function assertPositive(out, label, host) {
  assert.equal(out.status, 200, `${label}: status ${out.status} body=${out.text.slice(0, 240)}`);
  assert.equal(out.json?.success, true, `${label}: body=${out.text.slice(0, 240)}`);
  assert.equal(outbound.length, 1, `${label}: outbound=${JSON.stringify(outbound.map((c) => c.host))}`);
  assert.equal(outbound[0].host, host, `${label}: dialled ${outbound[0].host}`);
  assert.equal(outbound[0].hasAuth, true, `${label}: probe/balance must send a key to a valid channel`);
}

// Balance spends two subrequests per key (subscription + usage).
function assertBalancePositive(out, label, host) {
  assert.equal(out.status, 200, `${label}: status ${out.status} body=${out.text.slice(0, 240)}`);
  assert.equal(out.json?.success, true, `${label}: body=${out.text.slice(0, 240)}`);
  assert.equal(outbound.length, 2, `${label}: outbound=${JSON.stringify(outbound.map((c) => c.host))}`);
  assert.ok(outbound.every((c) => c.host === host), `${label}: dialled ${JSON.stringify(outbound.map((c) => c.host))}`);
  assert.ok(outbound.every((c) => c.hasAuth), `${label}: balance must send a key to a valid channel`);
}

const BALANCE_OK = async (url) => {
  if (url.includes('/v1/dashboard/billing/subscription')) {
    return new Response(JSON.stringify({ hard_limit_usd: 100 }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  }
  if (url.includes('/v1/dashboard/billing/usage')) {
    return new Response(JSON.stringify({ total_usage: 500 }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  }
  return upstreamOk();
};

console.log('== R6: both key-bearing entrypoints pass the post-resolution gate ==');

await t('probe: domain resolves to 127.0.0.1 -> 400, zero outbound, no key sent', async () => {
  reset({ dns: { 'rebind.r6.test': { A: ['127.0.0.1'], AAAA: ['::1'] } } });
  const w = await world({ baseUrl: 'http://rebind.r6.test:8080/v1' });
  const out = await w.probe();
  assertBlocked(out, 'probe private domain');
  assert.ok(dnsCalls >= 2, `expected A+AAAA DoH lookups, got ${dnsCalls}`);
});

await t('balance: domain resolves to 127.0.0.1 -> 400, zero outbound, no key sent', async () => {
  reset({ dns: { 'rebind.r6.test': { A: ['127.0.0.1'], AAAA: ['::1'] } } });
  const w = await world({ baseUrl: 'http://rebind.r6.test:8080/v1' });
  const out = await w.balance();
  assertBlocked(out, 'balance private domain');
  assert.ok(dnsCalls >= 2, `expected A+AAAA DoH lookups, got ${dnsCalls}`);
});

await t('probe: private IP literal -> 400, zero outbound', async () => {
  reset();
  const w = await world({ baseUrl: 'http://10.0.0.5:8080/v1' });
  assertBlocked(await w.probe(), 'probe private ip');
});

await t('balance: private IP literal -> 400, zero outbound', async () => {
  reset();
  const w = await world({ baseUrl: 'http://10.0.0.5:8080/v1' });
  assertBlocked(await w.balance(), 'balance private ip');
});

await t('probe: disallowed port -> 400, zero outbound', async () => {
  reset({ dns: { 'good.r6.test': { A: [PUBLIC_V4] } } });
  const w = await world({ baseUrl: 'http://good.r6.test:9999/v1' });
  assertBlocked(await w.probe(), 'probe bad port');
});

await t('balance: disallowed port -> 400, zero outbound', async () => {
  reset({ dns: { 'good.r6.test': { A: [PUBLIC_V4] } } });
  const w = await world({ baseUrl: 'http://good.r6.test:9999/v1' });
  assertBlocked(await w.balance(), 'balance bad port');
});

await t('probe: file:// base_url -> 400, zero outbound', async () => {
  reset();
  const w = await world({ baseUrl: 'file:///etc/passwd' });
  assertBlocked(await w.probe(), 'probe file scheme');
});

await t('balance: file:// base_url -> 400, zero outbound', async () => {
  reset();
  const w = await world({ baseUrl: 'file:///etc/passwd' });
  assertBlocked(await w.balance(), 'balance file scheme');
});

await t('probe: DoH failure fails closed -> 400, zero outbound', async () => {
  reset({ dns: { 'down.r6.test': { fail: true } } });
  const w = await world({ baseUrl: 'http://down.r6.test:8080/v1' });
  const out = await w.probe();
  assertBlocked(out, 'probe doh failure');
  assert.match(out.text, /DNS resolution failed/);
});

await t('balance: DoH failure fails closed -> 400, zero outbound', async () => {
  reset({ dns: { 'down.r6.test': { fail: true } } });
  const w = await world({ baseUrl: 'http://down.r6.test:8080/v1' });
  const out = await w.balance();
  assertBlocked(out, 'balance doh failure');
  assert.match(out.text, /DNS resolution failed/);
});

const redirectToPrivate = async (url) => {
  if (new URL(url).hostname === 'edge.r6.test') {
    return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:8080/steal' } });
  }
  return upstreamOk();
};

await t('probe: 302 -> private target is re-validated, never dialled', async () => {
  reset({ dns: { 'edge.r6.test': { A: [PUBLIC_V4] } }, respond: redirectToPrivate });
  const w = await world({ baseUrl: 'http://edge.r6.test:8080/v1' });
  const out = await w.probe();
  assert.equal(out.status, 400, `status ${out.status} body=${out.text.slice(0, 240)}`);
  assert.match(out.text, /redirect target rejected/);
  assert.equal(outbound.length, 1, `expected only the public first hop, got ${outbound.length}`);
  assert.equal(outbound[0].host, 'edge.r6.test');
  assert.equal(outbound.some((c) => c.host === '127.0.0.1'), false, 'private hop was dialled');
});

await t('balance: 302 -> private target is re-validated, never dialled', async () => {
  reset({ dns: { 'edge.r6.test': { A: [PUBLIC_V4] } }, respond: redirectToPrivate });
  const w = await world({ baseUrl: 'http://edge.r6.test:8080/v1' });
  const out = await w.balance();
  assert.equal(out.status, 400, `status ${out.status} body=${out.text.slice(0, 240)}`);
  assert.match(out.text, /redirect target rejected/);
  assert.equal(outbound.length, 1, `expected only the public first hop, got ${outbound.length}`);
  assert.equal(outbound[0].host, 'edge.r6.test');
  assert.equal(outbound.some((c) => c.host === '127.0.0.1'), false, 'private hop was dialled');
});

console.log('== R6: legitimate channels are not false-positived ==');

await t('probe: public domain still probes (200, key sent)', async () => {
  reset({ dns: { 'good.r6.test': { A: [PUBLIC_V4] } } });
  const w = await world({ baseUrl: 'http://good.r6.test:8080/v1' });
  assertPositive(await w.probe(), 'probe public domain', 'good.r6.test');
});

await t('balance: public domain still queries (200, key sent)', async () => {
  reset({ dns: { 'good.r6.test': { A: [PUBLIC_V4] } }, respond: BALANCE_OK });
  const w = await world({ baseUrl: 'http://good.r6.test:8080/v1' });
  const out = await w.balance();
  assertBalancePositive(out, 'balance public domain', 'good.r6.test');
  assert.equal(out.json?.data?.balance, 95);
});

await t('probe: self-hosted 8443 still probes (200, key sent)', async () => {
  reset({ dns: { 'self.r6.test': { A: [PUBLIC_V4] } } });
  const w = await world({ baseUrl: 'https://self.r6.test:8443/v1' });
  assertPositive(await w.probe(), 'probe self-hosted 8443', 'self.r6.test');
});

await t('balance: self-hosted 8443 still queries (200, key sent)', async () => {
  reset({ dns: { 'self.r6.test': { A: [PUBLIC_V4] } }, respond: BALANCE_OK });
  const w = await world({ baseUrl: 'https://self.r6.test:8443/v1' });
  assertBalancePositive(await w.balance(), 'balance self-hosted 8443', 'self.r6.test');
});

await t('probe: operator opt-in SSRF_ALLOW_PRIVATE_IP still probes', async () => {
  reset();
  const w = await world({
    baseUrl: 'http://10.0.0.5:8080/v1',
    env: { SSRF_ALLOW_PRIVATE_IP: 'true' },
  });
  assertPositive(await w.probe(), 'probe allow private env', '10.0.0.5');
});

await t('balance: operator opt-in SSRF_ALLOW_PRIVATE_IP still queries', async () => {
  reset({ respond: BALANCE_OK });
  const w = await world({
    baseUrl: 'http://10.0.0.5:8080/v1',
    env: { SSRF_ALLOW_PRIVATE_IP: 'true' },
  });
  assertBalancePositive(await w.balance(), 'balance allow private env', '10.0.0.5');
});

console.log('== R6: wiring ==');

await t('probe and balance call the resolved gate and relayFetch', async () => {
  assert.match(INDEX_SRC, /async function probeChannel\(env, channel,[\s\S]{0,400}relayBaseUrlResolved\(channel, env\)/);
  assert.match(INDEX_SRC, /async function queryChannelBalance\(env, channel\)[\s\S]{0,400}relayBaseUrlResolved\(channel, env\)/);
  const probeBody = INDEX_SRC.slice(INDEX_SRC.indexOf('async function probeChannel'),
    INDEX_SRC.indexOf('// Persist telemetry + optional automatic status transition'));
  assert.match(probeBody, /relayFetch\(spec\.url/);
  const balanceBody = INDEX_SRC.slice(INDEX_SRC.indexOf('async function queryChannelBalance'),
    INDEX_SRC.indexOf('async function persistChannelBalance'));
  assert.match(balanceBody, /relayFetch\(reqSpec\.url/);
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
