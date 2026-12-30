// Independent re-verification harness — SSRF residual P1 (1862 / 8b2b259f).
//
//   NEWAPI_ROOT=<checkout> node tests/api-collection/verify_ssrf_residual.mjs [--only=V1|V2|V3|V6]
//
// The SAME file runs against the subject checkout and the baseline checkout:
// it imports the Worker entry, real schema (node:sqlite fake D1) and installs a
// single process-level fetch stub that (a) serves DoH JSON for *.test hosts and
// (b) emulates the runtime's DEFAULT redirect following, so the pre-fix
// behaviour is observable without any network access.
//
// Evidence discipline:
//   * default env only — SSRF_ALLOW_PRIVATE_IP is asserted unset (its presence
//     would make every private assertion vacuous: fake green);
//   * attack hosts are *.test and private literals only; nothing leaves the process;
//   * every outbound dial is recorded with the connect-time resolved address, so
//     "private target was actually dialled" is asserted, not inferred;
//   * channel row is read back after each request (status / failure counters).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const ROOT = process.env.NEWAPI_ROOT || new URL('../../', import.meta.url).pathname;
const ONLY = (() => {
  const hit = process.argv.find((a) => a.startsWith('--only='));
  return hit ? hit.slice('--only='.length).split(',') : null;
})();
const NET = pathToFileURL(`${ROOT.endsWith('/') ? ROOT : `${ROOT}/`}`).href;

if (['1', 'true', 'yes', 'on'].includes(String(process.env.SSRF_ALLOW_PRIVATE_IP || '').toLowerCase())) {
  console.error('FATAL: SSRF_ALLOW_PRIVATE_IP is set — default-env evidence only.');
  process.exit(2);
}

const { createFakeD1 } = await import(`${NET}tests/fake_d1_node_sqlite.mjs`);
const db = await import(`${NET}src/db.js`);
const worker = (await import(`${NET}src/index.js`)).default;

const SCHEMA = readFileSync(`${ROOT.replace(/\/$/, '')}/schema.sql`, 'utf8');
const JWT = 'dev-only-insecure-secret-change-me';
const MODEL = 'gpt-4o-mini';
const DOH = 'https://doh.ssrfverify.test/dns-query';
const PUBLIC = '93.184.216.34';
const PUBLIC2 = '93.184.216.35';

let pass = 0; let fail = 0; const failures = [];
const results = [];
async function t(id, name, fn) {
  if (ONLY && !ONLY.some((p) => id.startsWith(p))) return;
  try {
    await fn();
    pass++; results.push({ id, name, verdict: 'PASS' });
    console.log(`  ok  - [${id}] ${name}`);
  } catch (e) {
    fail++; results.push({ id, name, verdict: 'FAIL', detail: String(e.message).split('\n').slice(0, 4).join(' | ') });
    console.log(`  NOT OK - [${id}] ${name} :: ${String(e.message).split('\n').slice(0, 3).join(' | ')}`);
  }
}

// ---------------------------------------------------------------- DNS + dial stub
const DNS = new Map();
let dohCalls = 0;
let dials = [];
let handler = async () => okChat();
// Entry-aware default upstream reply so /v1/messages and /v1/responses get
// protocol-shaped bodies (each entrypoint has its own parser).
const defaultRespond = async (url) => (url.includes('/v1/messages')
  ? okAnthropic()
  : (url.includes('/v1/responses') ? okResponses() : okChat()));

const okChat = () => new Response(JSON.stringify({
  id: 'chatcmpl-sv', object: 'chat.completion', created: 1, model: MODEL,
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
}), { status: 200, headers: { 'content-type': 'application/json' } });

const okAnthropic = () => new Response(JSON.stringify({
  id: 'msg_sv', type: 'message', role: 'assistant', model: MODEL,
  content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
  usage: { input_tokens: 1, output_tokens: 1 },
}), { status: 200, headers: { 'content-type': 'application/json' } });

const okResponses = () => new Response(JSON.stringify({
  id: 'resp_sv', object: 'response', created_at: 1, model: MODEL, status: 'completed',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
}), { status: 200, headers: { 'content-type': 'application/json' } });

// Connect-time resolution: models the platform resolver for the dial itself.
// Records the concrete address that would have been contacted.
function resolveAtConnect(host) {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.startsWith('[')) return host;
  const rec = DNS.get(host);
  if (!rec || rec.fail) throw new Error(`connect ENOTFOUND ${host}`);
  const a = (rec.A || [])[0];
  if (!a) throw new Error(`connect ENOTFOUND ${host}`);
  return a;
}

function hget(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const k = Object.keys(headers).find((x) => x.toLowerCase() === name.toLowerCase());
  return k === undefined ? null : headers[k];
}

function dnsAnswer(host, type, ips) {
  return new Response(JSON.stringify({
    Status: 0,
    Answer: ips.map((ip) => ({ name: host, type: type === 'A' ? 1 : 28, TTL: 60, data: ip })),
  }), { status: 200, headers: { 'content-type': 'application/dns-json' } });
}

async function dial(raw, init, depth, seen) {
  const url = new URL(String(raw));
  const ip = resolveAtConnect(url.hostname.replace(/^\[|\]$/g, ''));
  seen.push({ url: String(raw), method: String(init.method || 'GET').toUpperCase(), ip, headers: init.headers, redirect: init.redirect || 'follow' });
  const res = await handler(String(raw), init);
  const isRedirect = [301, 302, 303, 307, 308].includes(res.status);
  const follow = (init.redirect === undefined || init.redirect === 'follow') && isRedirect;
  const location = res.headers?.get?.('location');
  if (follow && location && depth < 10) {
    const next = new URL(location, String(raw)).toString();
    const nextInit = { ...init };
    if (res.status === 303 || ((res.status === 301 || res.status === 302)
      && String(init.method || 'GET').toUpperCase() !== 'GET')) {
      nextInit.method = 'GET'; nextInit.body = undefined;
    }
    return dial(next, nextInit, depth + 1, seen);
  }
  return res;
}

globalThis.fetch = async (raw, init = {}) => {
  const url = String(raw);
  if (url.startsWith(DOH)) {
    dohCalls++;
    const u = new URL(url);
    const host = String(u.searchParams.get('name') || '');
    const type = String(u.searchParams.get('type') || 'A');
    const rec = DNS.get(host);
    if (!rec || rec.fail) return new Response('doh unavailable', { status: 503 });
    return dnsAnswer(host, type, type === 'A' ? (rec.A || []) : (rec.AAAA || []));
  }
  // Non-DoH outbound: record every attempt (including rejected-and-never-dialled
  // has no record, which is the point).
  const seen = [];
  const res = await dial(url, init, 0, seen);
  dials.push(...seen);
  return res;
};

// ---------------------------------------------------------------- world
function reset({ dns = {}, respond } = {}) {
  DNS.clear();
  for (const [h, rec] of Object.entries(dns)) DNS.set(h, rec);
  dohCalls = 0;
  dials = [];
  handler = respond || defaultRespond;
}

const chan = (baseUrl, over = {}) => ({
  name: 'sv-chan', type: 1, key: 'sk-upstream-fake', base_url: baseUrl, models: MODEL,
  group_name: 'default', weight: 0, priority: 10, status: 1, model_mapping: '', remark: '', ...over,
});

async function world({ channels = [], env: extra = {} } = {}) {
  const DB = createFakeD1();
  DB._exec(SCHEMA);
  const user = await db.createUser(DB, { username: 'sv-user', password_hash: 'x', quota: 10_000_000 });
  const { key } = await db.createToken(DB, user.id, {
    name: 'sv-token', remain_quota: -1, unlimited_quota: true, model_limits: '', allow_ips: '',
  });
  const ids = [];
  for (const c of channels) ids.push((await db.createChannel(DB, c)).id);
  const env = {
    DB, JWT_SECRET: JWT, UPSTREAM_BASE_URL: '',
    SSRF_DNS_POST_RESOLVE: 'true',
    SSRF_DNS_CACHE_TTL: '0',
    SSRF_DOH_ENDPOINT: DOH,
    ...extra,
  };
  const call = async (path, body, headersExtra = {}) => {
    const req = new Request(`https://gw.test${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headersExtra },
      body: JSON.stringify(body),
    });
    const res = await worker.fetch(req, env, { waitUntil() {}, passThroughOnException() {} });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON */ }
    return { res, status: res.status, text, json, headers: res.headers };
  };
  return {
    DB,
    key,
    env,
    ids,
    chat: (body = {}) => call('/v1/chat/completions', {
      model: MODEL, messages: [{ role: 'user', content: 'hi' }], ...body,
    }),
    messages: (body = {}) => call('/v1/messages', {
      model: MODEL, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }], ...body,
      // anthropic protocol header is optional for this worker; keep it explicit
    }, { 'anthropic-version': '2023-06-01' }),
    responses: (body = {}) => call('/v1/responses', {
      model: MODEL, input: 'hi', ...body,
    }),
    channelRow: (id) => db.getChannelById(DB, id),
  };
}

const entry = { chat: 'chat', messages: 'messages', responses: 'responses' };

function assertRejected(out, label) {
  assert.equal(out.status, 400, `${label}: expected 400, got ${out.status} body=${out.text.slice(0, 200)}`);
  assert.match(out.text, /channel base_url rejected/, `${label}: body=${out.text.slice(0, 200)}`);
}

// Private answers set used by V1 (each case is one DNS record).
const PRIVATE_CASES = [
  { id: 'V1a', host: 'rebind-v4.ssrfverify.test', A: ['127.0.0.1'], label: 'A -> 127.0.0.1' },
  { id: 'V1b', host: 'rebind-meta.ssrfverify.test', A: ['169.254.169.254'], label: 'A -> 169.254.169.254' },
  { id: 'V1c', host: 'rebind-v6.ssrfverify.test', A: [PUBLIC], AAAA: ['::1'], label: 'AAAA -> ::1 (A public)' },
  { id: 'V1d', host: 'localhost', A: ['127.0.0.1'], label: 'bare localhost + A 127.0.0.1' },
];

// Two channels: the second one would succeed, so a retry/failover would be
// visible as a dial to channel B (and as a non-400 outcome).
const chanB = (url) => chan(url, { name: 'sv-chan-b', key: 'sk-upstream-fake-B', priority: 1 });

console.log(`== independent SSRF residual re-verification (root=${ROOT}) ==`);

// ============================================================ V1
console.log('\n== V1: DNS answer -> private, three entrypoints ==');
for (const c of PRIVATE_CASES) {
  for (const ep of Object.keys(entry)) {
    await t(`${c.id}-${ep}`, `${c.label} via /v1/${ep === 'chat' ? 'chat/completions' : ep}: private never dialled`, async () => {
      reset({ dns: { [c.host]: { A: c.A, AAAA: c.AAAA }, 'good.echo.ssrfverify.test': { A: [PUBLIC2] } } });
      const w = await world({
        channels: [
          chan(`http://${c.host}:8080/v1`),
          chanB('http://good.echo.ssrfverify.test:8080/v1'),
        ],
      });
      const before = JSON.stringify(await w.channelRow(w.ids[0]));
      const out = await w[ep]();
      const after = JSON.stringify(await w.channelRow(w.ids[0]));
      assertRejected(out, ep);
      const privateDials = dials.filter((d) => d.ip === '127.0.0.1' || d.ip === '169.254.169.254' || d.ip === '::1');
      assert.equal(privateDials.length, 0, `private dial happened: ${JSON.stringify(privateDials)}`);
      // attempts=1: channel B must never be dialled (failover would produce a 200)
      assert.equal(dials.filter((d) => d.url.includes('good.echo.ssrfverify.test')).length, 0,
        `failover dialled channel B: ${JSON.stringify(dials)}`);
      assert.equal(before, after, 'channel row changed on a rejected base_url (status must be unchanged)');
    });
  }
}

// ============================================================ V2
console.log('\n== V2: 302 per-hop re-validation (chat entry, relayFetch) ==');
const edge = 'http://edge.ssrfverify.test:8443/v1';
const edgeDns = { 'edge.ssrfverify.test': { A: [PUBLIC] } };

await t('V2a', '302 -> private IP literal: blocked, hop never dialled', async () => {
  reset({
    dns: edgeDns,
    respond: async (url) => (url.includes('/v1/chat/completions')
      ? new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:8080/steal' } })
      : okChat()),
  });
  const w = await world({ channels: [chan(edge)] });
  const out = await w.chat();
  assertRejected(out, '302 private');
  assert.equal(dials.length, 1, `expected only the first hop: ${JSON.stringify(dials)}`);
  assert.ok(!dials.some((d) => d.ip === '127.0.0.1'), 'private hop was dialled');
});

await t('V2b', '302 -> private-resolving domain: blocked, DNS-gated per hop', async () => {
  reset({
    dns: { ...edgeDns, 'inner.ssrfverify.test': { A: ['10.1.2.3'] } },
    respond: async (url) => (url.includes('/v1/chat/completions')
      ? new Response(null, { status: 302, headers: { location: 'http://inner.ssrfverify.test:8080/x' } })
      : okChat()),
  });
  const w = await world({ channels: [chan(edge)] });
  assertRejected(await w.chat(), '302 private domain');
  assert.ok(!dials.some((d) => d.url.includes('inner.ssrfverify.test')), JSON.stringify(dials));
});

await t('V2c', '302 -> non-whitelisted port (public IP): blocked', async () => {
  reset({
    dns: { ...edgeDns, 'cdn.ssrfverify.test': { A: [PUBLIC2] } },
    respond: async (url) => (url.includes('/v1/chat/completions')
      ? new Response(null, { status: 302, headers: { location: 'http://cdn.ssrfverify.test:2375/containers/json' } })
      : okChat()),
  });
  const w = await world({ channels: [chan(edge)] });
  const out = await w.chat();
  assertRejected(out, '302 bad port');
  assert.match(out.text, /port 2375 is not allowed/);
  assert.equal(dials.length, 1, JSON.stringify(dials));
});

await t('V2d', '302 -> file:// : blocked, never dialled', async () => {
  reset({
    dns: edgeDns,
    respond: async () => new Response(null, { status: 302, headers: { location: 'file:///etc/passwd' } }),
  });
  const w = await world({ channels: [chan(edge)] });
  assertRejected(await w.chat(), '302 file');
  assert.equal(dials.length, 1);
});

await t('V2e', 'https -> http downgrade: measured behaviour (key must not cross)', async () => {
  reset({
    dns: { ...edgeDns, 'cdn.ssrfverify.test': { A: [PUBLIC2] } },
    respond: async (url) => {
      if (url.includes('edge.ssrfverify.test')) {
        return new Response(null, { status: 302, headers: { location: 'http://cdn.ssrfverify.test:80/next' } });
      }
      return okChat();
    },
  });
  const w = await world({ channels: [chan('https://edge.ssrfverify.test/v1')] });
  const out = await w.chat();
  const hop2 = dials.find((d) => d.url.includes('cdn.ssrfverify.test'));
  // Record the measured behaviour; assert only the security invariant we can
  // demand on any verdict: the channel key never travels on the downgraded hop.
  const behaviour = out.status === 400 ? 'blocked' : (hop2 ? 'followed' : 'not-followed');
  console.log(`      [V2e] downgrade behaviour=${behaviour} status=${out.status} hop2=${hop2 ? hop2.url : 'none'}`);
  if (hop2) {
    assert.equal(hget(hop2.headers, 'authorization'), null, 'authorization leaked on downgrade');
    assert.equal(hget(hop2.headers, 'x-api-key'), null, 'x-api-key leaked on downgrade');
  }
});

await t('V2f', 'cross-origin 302: key stripped; same-origin hop keeps it', async () => {
  reset({
    dns: { ...edgeDns, 'cdn.ssrfverify.test': { A: [PUBLIC2] } },
    respond: async (url) => {
      if (url.includes('edge.ssrfverify.test')) {
        return new Response(null, { status: 302, headers: { location: 'http://cdn.ssrfverify.test:8080/next' } });
      }
      return okChat();
    },
  });
  const w = await world({ channels: [chan(edge)] });
  const out = await w.chat();
  assert.equal(out.status, 200, out.text.slice(0, 200));
  const hop2 = dials[1];
  assert.equal(hop2.url, 'http://cdn.ssrfverify.test:8080/next');
  assert.equal(hop2.method, 'GET', '302 must rewrite POST to GET');
  assert.equal(hget(hop2.headers, 'authorization'), null);
  assert.equal(hget(hop2.headers, 'x-api-key'), null);

  reset({
    dns: edgeDns,
    respond: async (url, init) => (url.endsWith('/v1/chat/completions')
      ? new Response(null, { status: 303, headers: { location: 'http://edge.ssrfverify.test:8443/same-origin' } })
      : okChat()),
  });
  const w2 = await world({ channels: [chan(edge)] });
  const out2 = await w2.chat();
  assert.equal(out2.status, 200, out2.text.slice(0, 200));
  assert.equal(hget(dials[1].headers, 'authorization'), 'Bearer sk-upstream-fake',
    'same-origin redirect must keep the key');
});

await t('V2g', 'hop limit: exactly 10 redirects pass, the 11th is rejected', async () => {
  const chain = (n) => async (url) => {
    const u = new URL(url);
    const cur = Number(u.searchParams.get('n') || 0);
    if (cur < n) return new Response(null, { status: 302, headers: { location: `?n=${cur + 1}` } });
    return okChat();
  };
  reset({ dns: edgeDns, respond: chain(10) });
  let w = await world({ channels: [chan(edge)] });
  let out = await w.chat();
  assert.equal(out.status, 200, `10-hop chain should pass: ${out.status} ${out.text.slice(0, 160)}`);
  assert.equal(dials.length, 11, `11 dials expected (first + 10 hops), got ${dials.length}`);

  reset({ dns: edgeDns, respond: chain(11) });
  w = await world({ channels: [chan(edge)] });
  out = await w.chat();
  assertRejected(out, '11-hop chain');
  assert.match(out.text, /too many upstream redirects/);
  assert.equal(dials.length, 11, `must stop at the limit, got ${dials.length} dials`);
});

await t('V2h', '307 keeps POST + body across a public hop', async () => {
  reset({
    dns: { ...edgeDns, 'cdn.ssrfverify.test': { A: [PUBLIC2] } },
    respond: async (url) => (url.includes('edge.ssrfverify.test')
      ? new Response(null, { status: 307, headers: { location: 'http://cdn.ssrfverify.test:8080/next' } })
      : okChat()),
  });
  const w = await world({ channels: [chan(edge)] });
  const out = await w.chat();
  assert.equal(out.status, 200, out.text.slice(0, 200));
  assert.equal(dials[1].method, 'POST');
});

await t('V2i', 'no Location on a 3xx: fails closed (never followed)', async () => {
  reset({
    dns: edgeDns,
    respond: async () => new Response('moved', { status: 302 }),
  });
  const w = await world({ channels: [chan(edge)] });
  const out = await w.chat();
  assert.equal(dials.length, 1, 'must not dial anything else without a Location');
  assert.notEqual(out.status, 200, `a 302 without Location must not become a 200: ${out.status}`);
});

// ============================================================ V3
console.log('\n== V3: positive paths / fail-closed / escape hatch ==');
await t('V3a', 'public DNS answer relays normally (no false positive)', async () => {
  reset({ dns: { 'api.good.ssrfverify.test': { A: [PUBLIC] } } });
  const w = await world({ channels: [chan('http://api.good.ssrfverify.test:8080/v1')] });
  const out = await w.chat();
  assert.equal(out.status, 200, out.text.slice(0, 200));
  assert.equal(dials.length, 1);
  assert.equal(dials[0].url, 'http://api.good.ssrfverify.test:8080/v1/v1/chat/completions');
});

await t('V3b', 'env.UPSTREAM_BASE_URL (operator private) stays exempt, zero DNS', async () => {
  reset({});
  const w = await world({
    channels: [],
    env: { UPSTREAM_BASE_URL: 'http://127.0.0.1:8080/v1', UPSTREAM_API_KEY: 'sk-env-fake' },
  });
  const out = await w.chat();
  assert.equal(out.status, 200, out.text.slice(0, 200));
  assert.equal(dohCalls, 0, 'operator env upstream must not trigger DoH');
  assert.equal(dials.length, 1);
});

await t('V3c', 'self-hosted gateway on a public IP + allowed port 8443 works', async () => {
  reset({ dns: {} });
  const w = await world({ channels: [chan('https://93.184.216.34:8443/v1')] });
  const out = await w.chat();
  assert.equal(out.status, 200, out.text.slice(0, 200));
  assert.equal(dials.length, 1);
  assert.equal(dohCalls, 0, 'IP literal must not be DNS-resolved');
});

await t('V3d', 'DoH outage -> fail closed 400 (no dial)', async () => {
  reset({ dns: { 'down.ssrfverify.test': { fail: true } } });
  const w = await world({ channels: [chan('http://down.ssrfverify.test:8080/v1')] });
  const out = await w.chat();
  assertRejected(out, 'doh outage');
  assert.equal(dials.length, 0, JSON.stringify(dials));
});

await t('V3e', 'escape hatch SSRF_DNS_POST_RESOLVE=false measured (behaviour only)', async () => {
  reset({ dns: { 'rebind-v4.ssrfverify.test': { A: ['127.0.0.1'] } } });
  const w = await world({
    channels: [chan('http://rebind-v4.ssrfverify.test:8080/v1')],
    env: { SSRF_DNS_POST_RESOLVE: 'false' },
  });
  const out = await w.chat();
  console.log(`      [V3e] escape hatch outcome status=${out.status} doh=${dohCalls} dial_ip=${dials[0]?.ip || 'none'}`);
  assert.equal(dohCalls, 0, 'escape hatch must skip DoH');
  assert.equal(out.status, 200, 'escape hatch documented to fall back to the pre-fix gate');
  assert.equal(dials[0]?.ip, '127.0.0.1');
});

await t('V3f', 'escape hatch SSRF_ALLOW_PRIVATE_IP=1 is a fake-green configuration', async () => {
  reset({ dns: { 'rebind-v4.ssrfverify.test': { A: ['127.0.0.1'] } } });
  const w = await world({
    channels: [chan('http://rebind-v4.ssrfverify.test:8080/v1')],
    env: { SSRF_ALLOW_PRIVATE_IP: '1' },
  });
  const out = await w.chat();
  assert.equal(out.status, 200, 'documented: allow-private bypasses the gate');
  console.log(`      [V3f] FAKE-GREEN WARNING: with SSRF_ALLOW_PRIVATE_IP=1 the private target was dialled (ip=${dials[0]?.ip}); never cite this run as evidence`);
});

// ============================================================ V6 (in-process half)
console.log('\n== V6: anti-fake-green (the suite must be able to turn red) ==');
await t('V6a', 'with the DNS gate disabled the V1 assertion shape is red (escaped exposure)', async () => {
  reset({ dns: { 'rebind-v4.ssrfverify.test': { A: ['127.0.0.1'] } } });
  const w = await world({
    channels: [chan('http://rebind-v4.ssrfverify.test:8080/v1')],
    env: { SSRF_DNS_POST_RESOLVE: 'false' },
  });
  const out = await w.chat();
  assert.equal(out.status, 200, 'gate off must reproduce the pre-fix exposure');
  assert.equal(dials[0].ip, '127.0.0.1', 'private dial must be observable');
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
  for (const f of failures) console.log(`FAILED: ${f.id} ${f.name}\n  ${f.detail || ''}`);
  process.exitCode = 1;
}
writeFileSyncSafe();
function writeFileSyncSafe() {
  const payload = { root: ROOT, generated_at: new Date().toISOString(), pass, fail, results };
  try {
    // eslint-disable-next-line no-console
    console.log(`EVIDENCE_JSON ${JSON.stringify(payload)}`);
  } catch { /* noop */ }
}
