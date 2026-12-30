// SSRF R2/R3 ops hardening — the two escape hatches must be loud.
//
//   node tests/test_ssrf_ops_hatches.mjs
//
// Scope of this suite (observation layer only, never the verdict itself):
//   ① both gates closed  -> zero WARN, exactly one INFO, private target still 400
//   ② any gate open      -> exactly one WARN naming the gate (+ consequence)
//   ③ ablation           -> deleting the log emission turns ② red, restoring it
//                           turns it green again (evidence produced by the lane;
//                           see reports/ssrf-r2r3-ops-20261202.md §4)
//
// The 400 leg drives the real Worker (`src/index.js` -> withSecurity ->
// probeChannel) over a fake D1, the same harness shape as tests/test_ssrf_r6_fix.mjs,
// with the DoH resolver and the upstream stubbed in-process: nothing real is
// dialled and no credential value is recorded (only "did a key header leave").
//
// Log assertion hygiene: only the gate NAME and the consequence wording are
// asserted. No env value, no secret, no channel URL is ever printed by this
// suite — failures show the gate name only.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import { applyAuthSchema } from '../src/auth/schema.js';
import { ensureBillingSchema } from '../src/billing/schema.js';
import * as db from '../src/db.js';
import { signSession, SESSION_COOKIE } from '../src/lib.js';
import worker from '../src/index.js';
import {
  reportSsrfHatchPosture, resetSsrfHatchReport, ssrfHatchLines,
  SSRF_HATCH_GATES, SSRF_HATCH_CLOSED_LINE,
} from '../src/security/ssrf_ops.js';
import { dnsPostResolveEnabled, withSecurity } from '../src/security/index.js';

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log(`  ok  - ${name}`); }
  catch (e) {
    fail++;
    console.log(`  NOT OK - ${name} :: ${String(e.message).split('\n').slice(0, 4).join(' | ')}`);
  }
}

// This suite asserts the default-env posture. A process-level hatch would make
// the "closed" legs vacuous, so refuse to run with one set (same policy as the
// R6 / residual-fix suites).
for (const name of ['SSRF_ALLOW_PRIVATE_IP', 'SSRF_DNS_POST_RESOLVE']) {
  const v = String(process.env[name] || '').trim().toLowerCase();
  if (['1', 'true', 'yes', 'on', '0', 'false', 'no', 'off'].includes(v)) {
    console.error(`FATAL: ${name} is set in the environment — this suite must run with the default env.`);
    process.exit(2);
  }
}

const SSRF_PREFIX = '[ssrf]';
const gateName = (line) => (line.text.includes(SSRF_HATCH_GATES.dns) ? SSRF_HATCH_GATES.dns
  : line.text.includes(SSRF_HATCH_GATES.privateIp) ? SSRF_HATCH_GATES.privateIp : '(none)');

// Capture the existing log channel (console.*) around a call. Only the lines
// this feature emits (`[ssrf] …`) are returned, so unrelated output from the
// Worker cannot make an assertion pass or fail by accident.
async function withLog(fn) {
  const seen = [];
  const orig = { warn: console.warn, log: console.log, info: console.info };
  const sink = (level) => (...args) => {
    const text = args.map((a) => (typeof a === 'string' ? a : String(a))).join(' ');
    if (text.startsWith(SSRF_PREFIX)) seen.push({ level, text });
  };
  console.warn = sink('warn');
  console.log = sink('info');
  console.info = sink('info');
  try {
    const value = await fn();
    return { lines: seen, value };
  } finally {
    console.warn = orig.warn;
    console.log = orig.log;
    console.info = orig.info;
  }
}

const warns = (lines) => lines.filter((l) => l.level === 'warn');
const infos = (lines) => lines.filter((l) => l.level === 'info');

function assertOneWarnPerGate(lines, gates = [], label = '') {
  const w = warns(lines);
  assert.equal(w.length, gates.length, `${label}: expected ${gates.length} WARN, got ${w.length}`);
  for (const gate of gates) {
    const hits = w.filter((l) => l.text.includes(gate));
    assert.equal(hits.length, 1, `${label}: expected exactly one WARN naming ${gate}, got ${hits.length}`);
  }
  return w;
}

// ── harness: real Worker, fake D1, stubbed DoH + upstream ────────────────────
const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const SECRET = 'ssrf-hatch-test-secret';
const KEY = 'sk-hatch-placeholder-not-a-real-key';
const MODEL = 'gpt-4o-mini';
const DOH = 'https://doh.hatch.test/dns-query';

let outbound = [];
const realFetch = globalThis.fetch;

globalThis.fetch = async (raw, init = {}) => {
  const url = String(raw);
  if (url.startsWith(DOH)) {
    // Any DoH traffic in this suite is a defect: the closed posture must never
    // depend on a lookup succeeding, and the private-literal leg needs none.
    return new Response('unexpected doh call', { status: 500 });
  }
  outbound.push({ url, host: new URL(url).hostname });
  return new Response(JSON.stringify({
    id: 'chatcmpl-hatch', object: 'chat.completion', created: 1, model: MODEL,
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
};

async function privateChannelWorld(envExtra = {}) {
  const DB = createFakeD1();
  DB._exec(SCHEMA);
  const admin = await db.createUser(DB, {
    username: 'hatch-admin', password_hash: 'x', role: 10, quota: 10_000_000,
  });
  const channel = await db.createChannel(DB, {
    name: 'hatch-private', type: 1, key: KEY, base_url: 'http://10.0.0.5:8080/v1',
    models: MODEL, group_name: 'default', weight: 0, priority: 10, status: 1,
    model_mapping: '', remark: '',
  });
  const env = {
    DB, JWT_SECRET: SECRET, UPSTREAM_BASE_URL: '',
    SSRF_DNS_POST_RESOLVE: 'true',
    SSRF_DNS_CACHE_TTL: '0',
    SSRF_DOH_ENDPOINT: DOH,
    ...envExtra,
  };
  await ensureBillingSchema(DB);
  await applyAuthSchema(env);
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const cookie = `${SESSION_COOKIE}=${await signSession(admin.id, SECRET)}`;
  const probe = async () => {
    const res = await worker.fetch(
      new Request(`https://gw.test/api/channel/test/${channel.id}`, { headers: { cookie } }),
      env, ctx,
    );
    return { status: res.status, text: await res.text() };
  };
  return { env, probe };
}

console.log('== ① both gates closed: quiet posture + private target still 400 ==');

await t('posture report: zero WARN, exactly one INFO saying post-resolve is active', async () => {
  resetSsrfHatchReport();
  const { lines } = await withLog(() => reportSsrfHatchPosture(
    { dnsPostResolve: true, dnsConfigured: true, allowPrivateIp: false }, { force: true },
  ));
  assert.equal(warns(lines).length, 0, 'closed posture must not WARN');
  assert.equal(infos(lines).length, 1, 'closed posture must emit exactly one INFO');
  assert.ok(infos(lines)[0].text.includes('post-resolve validation active'));
  assert.ok(infos(lines)[0].text.includes(SSRF_HATCH_GATES.dns));
  assert.ok(infos(lines)[0].text.includes(SSRF_HATCH_GATES.privateIp));
});

await t('one report per isolate: a second startup report is memoised away', async () => {
  resetSsrfHatchReport();
  const gates = { dnsPostResolve: true, dnsConfigured: true, allowPrivateIp: false };
  const first = await withLog(() => reportSsrfHatchPosture(gates));
  const second = await withLog(() => reportSsrfHatchPosture(gates));
  assert.equal(first.lines.length, 1);
  assert.equal(second.lines.length, 0, 'the same posture must not be reported twice');
  assert.equal(second.value.skipped, true);
});

await t('wiring: first request on a closed-posture isolate logs INFO only, request still served', async () => {
  resetSsrfHatchReport();
  const inner = { fetch: async () => new Response('ok', { status: 200 }) };
  const guarded = withSecurity(inner, { authenticate: async () => false });
  const env = { SSRF_DNS_POST_RESOLVE: 'true', SSRF_ALLOW_PRIVATE_IP: 'false' };
  const { lines, value } = await withLog(() => guarded.fetch(
    new Request('https://gw.test/v1/models'), env, {},
  ));
  assert.equal(value.status, 200);
  assert.equal(warns(lines).length, 0, 'no hatch open -> no WARN');
  assert.equal(infos(lines).length, 1);
  // A second request on the same isolate must stay quiet.
  const again = await withLog(() => guarded.fetch(new Request('https://gw.test/v1/models'), env, {}));
  assert.equal(again.lines.length, 0);
});

await t('private channel base_url still rejected with 400 through the real Worker', async () => {
  outbound = [];
  resetSsrfHatchReport();
  const w = await privateChannelWorld();
  const { lines, value: out } = await withLog(() => w.probe());
  assert.equal(out.status, 400, `status ${out.status} body=${out.text.slice(0, 160)}`);
  assert.match(out.text, /channel base_url rejected/);
  assert.equal(outbound.length, 0, `expected zero outbound, got ${outbound.length}`);
  assert.equal(warns(lines).length, 0, 'closed posture must stay WARN-free on the relay path');
});

console.log('\n== ② any gate open: exactly one WARN naming the gate ==');

await t('hatch A (SSRF_DNS_POST_RESOLVE off) -> one WARN naming it, says bypassed', async () => {
  resetSsrfHatchReport();
  const { lines } = await withLog(() => reportSsrfHatchPosture(
    { dnsPostResolve: false, dnsConfigured: true, allowPrivateIp: false }, { force: true },
  ));
  const w = assertOneWarnPerGate(lines, [SSRF_HATCH_GATES.dns], 'hatch A');
  assert.match(w[0].text, /bypassed/i);
  assert.match(w[0].text, /post-resolve/i);
});

await t('hatch B (SSRF_ALLOW_PRIVATE_IP on) -> one WARN naming it', async () => {
  resetSsrfHatchReport();
  const { lines } = await withLog(() => reportSsrfHatchPosture(
    { dnsPostResolve: true, dnsConfigured: true, allowPrivateIp: true }, { force: true },
  ));
  const w = assertOneWarnPerGate(lines, [SSRF_HATCH_GATES.privateIp], 'hatch B');
  assert.match(w[0].text, /private/i);
  assert.match(w[0].text, /allowed/i);
});

await t('both hatches open -> two WARNs, one per gate, no INFO confirmation', async () => {
  resetSsrfHatchReport();
  const { lines } = await withLog(() => reportSsrfHatchPosture(
    { dnsPostResolve: false, dnsConfigured: true, allowPrivateIp: true }, { force: true },
  ));
  assertOneWarnPerGate(lines, [SSRF_HATCH_GATES.dns, SSRF_HATCH_GATES.privateIp], 'both');
  assert.equal(infos(lines).length, 0, 'an open posture must not claim the hardened state');
});

await t('wiring: request env with a hatch open logs the WARN once, response unchanged', async () => {
  for (const [env, gate] of [
    [{ SSRF_DNS_POST_RESOLVE: 'false' }, SSRF_HATCH_GATES.dns],
    [{ SSRF_ALLOW_PRIVATE_IP: '1' }, SSRF_HATCH_GATES.privateIp],
  ]) {
    resetSsrfHatchReport();
    const inner = { fetch: async () => new Response('ok', { status: 200 }) };
    const guarded = withSecurity(inner, { authenticate: async () => false });
    const { lines, value } = await withLog(() => guarded.fetch(
      new Request('https://gw.test/v1/models'), env, {},
    ));
    assert.equal(value.status, 200, 'observation must not change the verdict');
    assertOneWarnPerGate(lines, [gate], `wiring ${gate}`);
    const again = await withLog(() => guarded.fetch(new Request('https://gw.test/v1/models'), env, {}));
    assert.equal(warns(again.lines).length, 0, 'the hatch WARN is once per isolate');
  }
});

await t('runtime-default (no env, Node runner) is INFO, never a WARN', async () => {
  assert.equal(dnsPostResolveEnabled({}), false,
    'precondition: the Node test runner leaves the DNS gate off by design');
  const lines = ssrfHatchLines({ dnsPostResolve: false, dnsConfigured: false, allowPrivateIp: false });
  assert.equal(lines.filter((l) => l.level === 'warn').length, 0);
  assert.equal(lines.filter((l) => l.level === 'info').length, 1);
  assert.match(lines[0].text, /inactive on this runtime/);
});

await t('log lines carry the gate name and consequence, never a value or a URL', async () => {
  const all = [
    ...ssrfHatchLines({ dnsPostResolve: false, dnsConfigured: true, allowPrivateIp: false }),
    ...ssrfHatchLines({ dnsPostResolve: true, dnsConfigured: true, allowPrivateIp: true }),
    { gate: 'closed', level: 'info', text: SSRF_HATCH_CLOSED_LINE },
  ];
  for (const line of all) {
    assert.ok(line.text.startsWith(SSRF_PREFIX), `prefix: ${line.text}`);
    assert.doesNotMatch(line.text, /https?:\/\//, 'no URL may be logged');
    assert.doesNotMatch(line.text, /sk-|api[_-]?key\s*[:=]|bearer\s/i, 'no credential material may be logged');
    // The configured value must not be echoed: the flags are named, the raw
    // setting never appears as `NAME=value`.
    assert.doesNotMatch(line.text, /SSRF_[A-Z_]+\s*=\s*\S/, 'the raw env value must not be echoed');
  }
});

console.log(`\n${pass} passed, ${fail} failed`);
globalThis.fetch = realFetch;
if (fail) process.exit(1);
