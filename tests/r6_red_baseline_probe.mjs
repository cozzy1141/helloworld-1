// R6 red-baseline probe (evidence only; never wired into test:unit).
//
// Run against the pre-fix tree to show the two admin dial paths
// (probeChannel / queryChannelBalance) reach the network for a channel whose
// *domain* resolves to a private address when the DoH answer says so.
//
//   node tests/r6_red_baseline_probe.mjs
//
// The stub never dials anything real: the "private" answer is 127.0.0.1 and
// every fetch is intercepted below. The output records only counts and a
// boolean for "did a credential header leave", never a header value.

import { readFileSync } from 'node:fs';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import * as db from '../src/db.js';
import { applyAuthSchema } from '../src/auth/schema.js';
import { ensureBillingSchema } from '../src/billing/schema.js';
import { signSession, SESSION_COOKIE } from '../src/lib.js';
import worker from '../src/index.js';

const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const SECRET = 'r6-red-baseline-secret';
const DOH = 'https://doh.r6.test/dns-query';
const KEY = 'sk-r6-placeholder-not-a-real-key';
const DOMAIN = 'rebind.r6.test';
const PRIVATE_IP = '127.0.0.1';

let dnsCalls = 0;
const outbound = [];

function hget(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? null : headers[key];
}

globalThis.fetch = async (raw, init = {}) => {
  const url = String(raw);
  if (url.startsWith(DOH)) {
    dnsCalls++;
    const u = new URL(url);
    const type = String(u.searchParams.get('type') || 'A');
    const data = type === 'A' ? PRIVATE_IP : '::1';
    return new Response(JSON.stringify({
      Status: 0,
      Answer: [{ name: DOMAIN, type: type === 'A' ? 1 : 28, TTL: 60, data }],
    }), { status: 200, headers: { 'content-type': 'application/dns-json' } });
  }
  outbound.push({
    url,
    authHeaderSent: !!(hget(init.headers, 'authorization') || hget(init.headers, 'x-goog-api-key')),
    method: String(init.method || 'GET').toUpperCase(),
  });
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
  return new Response(JSON.stringify({
    id: 'chatcmpl-r6', object: 'chat.completion', created: 1, model: 'gpt-4o-mini',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
};

const DB = createFakeD1();
DB._exec(SCHEMA);
const admin = await db.createUser(DB, {
  username: 'r6-admin', password_hash: 'x', role: 10, quota: 10_000_000,
});
const channel = await db.createChannel(DB, {
  name: 'r6-rebind', type: 1, key: KEY,
  base_url: `http://${DOMAIN}:8080/v1`, models: 'gpt-4o-mini',
  group_name: 'default', weight: 0, priority: 10, status: 1,
  model_mapping: '', remark: '',
});
const env = {
  DB, JWT_SECRET: SECRET, UPSTREAM_BASE_URL: '',
  SSRF_DNS_POST_RESOLVE: 'true',
  SSRF_DNS_CACHE_TTL: '0',
  SSRF_DOH_ENDPOINT: DOH,
};
await ensureBillingSchema(DB);
await applyAuthSchema(env);
const ctx = { waitUntil() {}, passThroughOnException() {} };
const cookie = `${SESSION_COOKIE}=${await signSession(admin.id, SECRET)}`;

async function call(path) {
  const res = await worker.fetch(
    new Request(`https://gw.test${path}`, { headers: { cookie } }), env, ctx,
  );
  return { status: res.status, body: await res.text() };
}

const beforeProbe = outbound.length;
const probe = await call(`/api/channel/test/${channel.id}`);
const probeCalls = outbound.slice(beforeProbe);
const beforeBalance = outbound.length;
const balance = await call(`/api/channel/update_balance/${channel.id}`);
const balanceCalls = outbound.slice(beforeBalance);

const observation = {
  scenario: `domain ${DOMAIN} DoH->${PRIVATE_IP}`,
  dnsCalls,
  probe: {
    httpStatus: probe.status,
    outboundCount: probeCalls.length,
    authHeaderSent: probeCalls.some((c) => c.authHeaderSent),
    privateTargetDialled: probeCalls.some((c) => new URL(c.url).hostname === PRIVATE_IP
      || new URL(c.url).hostname === DOMAIN),
  },
  balance: {
    httpStatus: balance.status,
    outboundCount: balanceCalls.length,
    authHeaderSent: balanceCalls.some((c) => c.authHeaderSent),
    privateTargetDialled: balanceCalls.some((c) => new URL(c.url).hostname === PRIVATE_IP
      || new URL(c.url).hostname === DOMAIN),
  },
};
console.log(JSON.stringify(observation, null, 2));
