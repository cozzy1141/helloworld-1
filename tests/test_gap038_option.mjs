// GAP-038 acceptance — full /api/option/ surface.
//
// Fully in-process: the real Worker entry (src/index.js) is driven through
// worker.fetch(), on top of a node:sqlite D1 shim with a seeded fake database.
// No wrangler instance, no port, no network — and therefore no self-gate and
// no short-circuit path: all assertions always run, whatever the environment.
//
// Only the two login accounts are seeded: the whole /api/option/ inventory is
// produced by OPTION_DEFAULTS merged in src/option_registry.js (242 rows), and
// KV is optional (hotpath falls back to D1 / an empty affinity cache).
//
// Upstream reference: QuantumNous/new-api @185e1e5 router/api-router.go
// (option group) + controller/option.go, request_policy.go,
// channel_affinity_cache.go. Every write is restored in the finally block.
//
// usage: node tests/test_gap038_option.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import worker from '../src/index.js';
import * as db from '../src/db.js';
import { hashPassword } from '../src/lib.js';
import { applyAuthSchema } from '../src/auth/schema.js';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SCHEMA = readFileSync(join(here, '..', 'schema.sql'), 'utf8');
const SECRET = 'dev-only-insecure-secret-change-me';
const ORIGIN = 'http://gw.test';
const ctx = { waitUntil() {}, passThroughOnException() {} };

// Seed credentials are fixed constants now (no env: the seeded D1 is ours).
const ADMIN = { username: 'admin', password: 'AdminPass123!' };
const DEMO = { username: 'demo', password: 'DemoPass123' };

// R2: node:sqlite hands out a single connection, so overlapping batch() calls
// would nest BEGIN and throw "cannot start a transaction within a transaction";
// the worker's user-critical gate swallows that error (fail-open), so the suite
// could go green for the wrong reason. Production D1 pools transactions, so
// serialising here reproduces the platform rather than weakening the test.
function serialiseBatch(fake) {
  const batch = fake.batch.bind(fake);
  let queue = Promise.resolve();
  fake.batch = (...args) => {
    const p = queue.then(() => batch(...args));
    queue = p.catch(() => {});
    return p;
  };
  return fake;
}

// R2 evidence: swallow nothing, but keep a copy of everything the Worker logs on
// stderr so the suite can prove no nested-transaction (or fail-open) happened.
// Installed before any request so the warm-up and the seed are covered too.
const errorLog = [];
const realError = console.error.bind(console);
console.error = (...args) => { errorLog.push(args.map((a) => String(a)).join(' ')); realError(...args); };

// index.js keeps one lazily-created schema promise per isolate. Resolve it on a
// throwaway binding so the seeded database below owns exactly schema.sql plus
// the auth schema (same warm-up as tests/test_gap023_pat_wiring.mjs), and
// through the serialised wrapper like the main binding (R2 applies to both).
{
  const warm = serialiseBatch(createFakeD1());
  await worker.fetch(new Request(`${ORIGIN}/api/user/self`), { DB: warm }, ctx);
}

const DB = serialiseBatch(createFakeD1());
DB._exec(SCHEMA);
const env = { DB, JWT_SECRET: SECRET, APP_NAME: 'NewAPI' };
await applyAuthSchema(env);
await db.createUser(DB, {
  username: ADMIN.username, password_hash: await hashPassword(ADMIN.password), role: 10,
  aff_code: 'G038ADMIN', quota: 50000000,
});
await db.createUser(DB, {
  username: DEMO.username, password_hash: await hashPassword(DEMO.password), role: 1,
  aff_code: 'G038USER', quota: 500000,
});

let passed = 0, failed = 0;
const failures = [];
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok ${passed + failed} - ${name}`); }
  catch (e) { failed++; failures.push([name, e]); console.log(`not ok ${passed + failed} - ${name}\n  ${e?.message || e}`); }
}
function jar() {
  const cookies = new Map();
  return {
    header() { return [...cookies].map(([k, v]) => `${k}=${v}`).join('; '); },
    absorb(res) {
      for (const raw of res.headers.getSetCookie ? res.headers.getSetCookie() : []) {
        const [pair] = raw.split(';');
        const i = pair.indexOf('=');
        if (i > 0) cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1));
      }
    },
  };
}
async function call(method, path, { body, session } = {}) {
  const h = {};
  if (body !== undefined) h['content-type'] = 'application/json';
  if (session) h.cookie = session.header();
  const res = await worker.fetch(new Request(ORIGIN + path, {
    method, headers: h, body: body === undefined ? undefined : JSON.stringify(body),
  }), env, ctx);
  session?.absorb(res);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
}
async function login(cred) {
  const s = jar();
  const r = await call('POST', '/api/user/login', { body: cred, session: s });
  assert.equal(r.status, 200, `login ${cred.username}: ${JSON.stringify(r.data)}`);
  assert.equal(r.data?.success, true);
  return s;
}

const admin = await login(ADMIN);
const demo = await login(DEMO);
const original = { systemName: null, passwordLoginEnabled: null, retryTimes: null, channelAffinityEnabled: null };
let policyRestored = false;
try {
  await t('new option routes require a session and reject normal users', async () => {
    for (const [method, path] of [
      ['GET', '/api/option/'], ['GET', '/api/option/request_policy'],
      ['PATCH', '/api/option/request_policy'], ['GET', '/api/option/channel_affinity_cache'],
      ['DELETE', '/api/option/channel_affinity_cache'],
      ['PUT', '/api/option/passkey/domains'],
      ['GET', '/api/option/waffo-pancake/catalog'],
      ['POST', '/api/option/waffo-pancake/pair'],
      ['POST', '/api/option/waffo-pancake/save'],
      ['POST', '/api/option/waffo-pancake/subscription-product'],
      ['GET', '/api/option/waffo-pancake/subscription-product-options'],
      ['POST', '/api/option/payment_compliance'],
    ]) {
      const unauth = await call(method, path, { body: method === 'GET' || method === 'DELETE' ? undefined : {} });
      assert.equal(unauth.status, 401, `${method} ${path} unauth`);
      if (method === 'GET' && path === '/api/option/') continue;
      const denied = await call(method, path, { body: method === 'DELETE' || method === 'GET' ? undefined : {}, session: demo });
      assert.equal(denied.status, 403, `${method} ${path} demo`);
    }
  });

  let optionRows = [];
  await t('GET /api/option/ returns the full upstream public inventory', async () => {
    const r = await call('GET', '/api/option/', { session: admin });
    assert.equal(r.status, 200);
    assert.equal(r.data.success, true);
    assert.ok(Array.isArray(r.data.data), 'data must be the upstream [{key,value}] array');
    optionRows = r.data.data;
    const rows = new Map(optionRows.map((x) => [x.key, x.value]));
    assert.ok(optionRows.length >= 230, `only ${optionRows.length} rows`);
    assert.ok(optionRows.every((x) => typeof x.key === 'string' && typeof x.value === 'string'));
    for (const key of [
      'SystemName', 'PasswordLoginEnabled', 'ModelRatio', 'CompletionRatio', 'ModelPrice',
      'GroupRatio', 'AutoGroups', 'ResendKeyConfigured', 'AutomaticDisableKeyEnabled',
      'ModelRequestRateLimitEnabled', 'WaffoPancakeMerchantID', 'WaffoPancakeMinTopUp',
      'passkey.rp_id', 'passkey.origins', 'channel_affinity_setting.enabled',
      'channel_affinity_setting.rules', 'monitor_setting.channel_test_concurrency',
      'gemini.safety_settings', 'tool_price_setting.prices', 'billing_setting.billing_mode',
    ]) assert.ok(rows.has(key), `${key} missing from /api/option/`);
    // Upstream GetOptions removes every credential-bearing key from the list.
    for (const key of ['StripeApiSecret', 'SMTPToken', 'WaffoPancakePrivateKey', 'TelegramBotToken',
      'TurnstileSecretKey', 'discord.client_secret', 'oidc.client_secret']) {
      assert.ok(!rows.has(key), `${key} leaked to non-root client`);
    }
    // Upstream GetOptions rebuilds these three derived display values rather
    // than echoing stored rows; they must be JSON objects/maps, not scalars.
    for (const key of ['billing_setting.billing_mode', 'billing_setting.billing_expr', 'CompletionRatioMeta']) {
      const parsed = JSON.parse(rows.get(key));
      assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed), `${key} is not a JSON map`);
    }
    assert.ok(Object.keys(JSON.parse(rows.get('CompletionRatioMeta'))).length > 0, 'CompletionRatioMeta is empty');
    original.systemName = rows.get('SystemName');
    original.passwordLoginEnabled = rows.get('PasswordLoginEnabled');
    original.retryTimes = rows.get('RetryTimes');
    original.channelAffinityEnabled = rows.get('channel_affinity_setting.enabled');
  });

  await t('generic PUT writes any known upstream key and keeps type validation', async () => {
    const marker = `GAP038-${Date.now()}`;
    const set = await call('PUT', '/api/option/', { body: { key: 'SystemName', value: marker }, session: admin });
    assert.equal(set.status, 200);
    assert.equal(set.data.success, true, JSON.stringify(set.data));
    const after = await call('GET', '/api/option/', { session: admin });
    assert.equal(new Map(after.data.data.map((x) => [x.key, x.value])).get('SystemName'), marker);
    const bool = await call('PUT', '/api/option/', { body: { key: 'PasswordLoginEnabled', value: true }, session: admin });
    assert.equal(bool.data.success, true, JSON.stringify(bool.data));
    const badBool = await call('PUT', '/api/option/', { body: { key: 'PasswordLoginEnabled', value: 'maybe' }, session: admin });
    assert.equal(badBool.data.success, false);
    const badNumber = await call('PUT', '/api/option/', { body: { key: 'RetryTimes', value: -1 }, session: admin });
    assert.equal(badNumber.data.success, false);
    const unknown = await call('PUT', '/api/option/', { body: { key: 'NotAnUpstreamOption', value: 'x' }, session: admin });
    assert.equal(unknown.data.success, false);
    const compliance = await call('PUT', '/api/option/', {
      body: { key: 'payment_setting.compliance_confirmed', value: 'true' }, session: admin,
    });
    assert.equal(compliance.data.success, false, 'compliance fields are not writable through generic PUT');
  });

  await t('GET/PATCH /request_policy mirrors upstream names and validation', async () => {
    const before = await call('GET', '/api/option/request_policy', { session: admin });
    assert.equal(before.status, 200);
    assert.equal(before.data.success, true);
    const options = before.data.data?.options;
    assert.ok(options && typeof options === 'object');
    for (const key of ['RetryTimes', 'AutomaticRetryStatusCodes', 'AutomaticDisableKeywords',
      'channel_affinity_setting.enabled', 'channel_affinity_setting.rules',
      'monitor_setting.channel_test_mode', 'monitor_setting.channel_test_concurrency']) {
      assert.ok(Object.prototype.hasOwnProperty.call(options, key), `${key} missing in policy`);
    }
    const invalid = await call('PATCH', '/api/option/request_policy', {
      body: { options: { RetryTimes: -1 } }, session: admin,
    });
    assert.equal(invalid.data.success, false);
    const patched = await call('PATCH', '/api/option/request_policy', {
      body: { options: { RetryTimes: '2', ChannelAffinityEnabled: 'false' } }, session: admin,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.data.success, true, JSON.stringify(patched.data));
    assert.equal(patched.data.data.options.RetryTimes, '2');
    assert.equal(patched.data.data.options['channel_affinity_setting.enabled'], 'false');
    // Upstream monitor modes are accepted; the legacy CF mode is write-rejected.
    const auto = await call('PATCH', '/api/option/request_policy', {
      body: { options: { MonitorChannelTestMode: 'auto_ban_only' } }, session: admin,
    });
    assert.equal(auto.status, 200);
    assert.equal(auto.data.data.options['monitor_setting.channel_test_mode'], 'auto_ban_only');
    const legacyMode = await call('PATCH', '/api/option/request_policy', {
      body: { options: { MonitorChannelTestMode: 'scheduled_round_robin' } }, session: admin,
    });
    assert.equal(legacyMode.data.success, false);
    policyRestored = true;
  });

  await t('GET/DELETE /channel_affinity_cache exposes stats and requires a selector', async () => {
    const stats = await call('GET', '/api/option/channel_affinity_cache', { session: admin });
    assert.equal(stats.status, 200);
    assert.equal(stats.data.success, true);
    for (const key of ['enabled', 'total', 'unknown', 'by_rule_name', 'cache_capacity', 'cache_algo']) {
      assert.ok(Object.prototype.hasOwnProperty.call(stats.data.data, key), `${key} missing in cache stats`);
    }
    assert.equal(typeof stats.data.data.total, 'number');
    assert.ok(Object.keys(stats.data.data.by_rule_name).length >= 2);
    const missing = await call('DELETE', '/api/option/channel_affinity_cache', { session: admin });
    assert.equal(missing.data.success, false);
    assert.equal(missing.data.message, 'Missing parameter rule_name, or use all=true to clear everything');
    const cleared = await call('DELETE', '/api/option/channel_affinity_cache?all=true', { session: admin });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.success, true, JSON.stringify(cleared.data));
    const byRule = await call('DELETE', '/api/option/channel_affinity_cache?rule_name=codex-cli-session', { session: admin });
    assert.equal(byRule.data.success, true);
  });

  await t('PUT /api/option/passkey/domains validates its three-field contract', async () => {
    const bad = await call('PUT', '/api/option/passkey/domains', {
      body: { rp_id: 'example.com' }, session: admin,
    });
    assert.equal(bad.status, 400, JSON.stringify(bad.data));
    assert.equal(bad.data.success, false);
    const invalid = await call('PUT', '/api/option/passkey/domains', {
      body: { rp_id: 'com', legacy_rp_ids: '', origins: 'https://com' }, session: admin,
    });
    assert.equal(invalid.status, 400, JSON.stringify(invalid.data));
  });

  await t('generic PUT of passkey.* reuses the domain validator', async () => {
    const written = await call('PUT', '/api/option/', {
      body: { key: 'passkey.rp_id', value: 'example.com' }, session: admin,
    });
    assert.equal(written.status, 200);
    assert.equal(written.data.success, true, JSON.stringify(written.data));
    const rows = new Map((await call('GET', '/api/option/', { session: admin })).data.data.map((x) => [x.key, x.value]));
    assert.equal(rows.get('passkey.rp_id'), 'example.com');
    const bad = await call('PUT', '/api/option/', {
      body: { key: 'passkey.rp_id', value: 'com' }, session: admin,
    });
    assert.equal(bad.data.success, false, 'public suffix must be rejected');
  });

  await t('POST /api/option/payment_compliance confirms the upstream terms', async () => {
    const unconfirmed = await call('POST', '/api/option/payment_compliance', { body: {}, session: admin });
    assert.equal(unconfirmed.data.success, false);
    const confirmed = await call('POST', '/api/option/payment_compliance', {
      body: { confirmed: true }, session: admin,
    });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.data.success, true, JSON.stringify(confirmed.data));
    assert.equal(confirmed.data.data.confirmed, true);
    assert.equal(confirmed.data.data.terms_version, 'v1');
  });

  await t('Waffo Pancake admin routes expose upstream contracts', async () => {
    const cases = [
      ['GET', '/api/option/waffo-pancake/catalog', undefined, 'Waffo Pancake credentials are not configured'],
      ['POST', '/api/option/waffo-pancake/pair', {}, 'Waffo Pancake credentials are not configured'],
      ['POST', '/api/option/waffo-pancake/save', {}, 'Failed to save configuration'],
      ['POST', '/api/option/waffo-pancake/subscription-product', { name: '', amount: '1' }, 'Plan name cannot be empty'],
      ['POST', '/api/option/waffo-pancake/subscription-product', { name: 'Plan', amount: '' }, 'Plan price cannot be empty'],
      ['POST', '/api/option/waffo-pancake/subscription-product', { name: 'Plan', amount: '1' }, 'Waffo Pancake is not fully configured. Complete the gateway binding in payment settings first.'],
      ['GET', '/api/option/waffo-pancake/subscription-product-options', undefined, 'Waffo Pancake is not fully configured. Complete the gateway binding in payment settings first.'],
    ];
    for (const [method, path, body, expected] of cases) {
      const r = await call(method, path, { body, session: admin });
      assert.equal(r.status, 200, `${method} ${path}: ${JSON.stringify(r.data)}`);
      assert.equal(r.data.message, 'error', `${method} ${path}`);
      assert.equal(r.data.data, expected, `${method} ${path}`);
    }
  });

  await t('existing pricing / rate-limit / rest_model_ratio contracts survive', async () => {
    const pricing = await call('GET', '/api/option/model_pricing', { session: admin });
    assert.equal(pricing.data.success, true);
    assert.ok(Array.isArray(pricing.data.data.data));
    const rates = await call('GET', '/api/option/model_rate_limit', { session: admin });
    assert.equal(rates.data.success, true);
    assert.equal(typeof rates.data.data.success_count, 'number');
    const reset = await call('POST', '/api/option/rest_model_ratio', { body: {}, session: admin });
    assert.equal(reset.data.success, true, JSON.stringify(reset.data));
  });

  // -------------------------------------------------------------------------
  // R2 self-proof: the serialised batch wrapper is load-bearing, not decoration.
  // Positive control — the same overlap without the wrapper must reproduce the
  // nested-BEGIN error node:sqlite throws, otherwise this proof is vacuous.
  await t('R2: serialised batch keeps node:sqlite free of nested transactions', async () => {
    const raw = createFakeD1();
    raw._exec('CREATE TABLE IF NOT EXISTS r2_probe (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)');
    const probe = () => raw.prepare('INSERT INTO r2_probe (v) VALUES (?)').bind('x');
    const settled = await Promise.allSettled([raw.batch([probe()]), raw.batch([probe()])]);
    const boom = settled.find((s) => s.status === 'rejected');
    assert.ok(boom, 'unwrapped concurrent batch() must reject');
    assert.match(String(boom.reason?.message), /cannot start a transaction/, `got ${boom.reason?.message}`);
    raw._close();

    // Negative control — the wrapped copy of the very same overlap must settle
    // clean, which is what makes the wrapper (not luck) the thing preventing it.
    const wrapped = serialiseBatch(createFakeD1());
    wrapped._exec('CREATE TABLE IF NOT EXISTS r2_probe (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)');
    const wprobe = () => wrapped.prepare('INSERT INTO r2_probe (v) VALUES (?)').bind('x');
    const wrappedRuns = await Promise.allSettled([wrapped.batch([wprobe()]), wrapped.batch([wprobe()])]);
    assert.deepEqual(wrappedRuns.map((s) => s.status), ['fulfilled', 'fulfilled'], 'the wrapper serialises the same overlap');
    wrapped._close();

    // Negative side — the seeded DB ran the whole suite through the wrapper and
    // never logged a nested-transaction or fail-open line.
    const noisy = errorLog.filter((line) => /cannot start a transaction|failed open/i.test(line));
    assert.deepEqual(noisy, [], 'no nested transaction / fail-open log line');
    const alive = await call('GET', '/api/option/request_policy', { session: admin });
    assert.equal(alive.status, 200, 'database still answers after the whole suite');
  });
} finally {
  // Always restore shared-worker state, even on an assertion failure.
  if (original.systemName !== null) {
    await call('PUT', '/api/option/', { body: { key: 'SystemName', value: original.systemName }, session: admin });
  }
  if (original.passwordLoginEnabled !== null) {
    await call('PUT', '/api/option/', { body: { key: 'PasswordLoginEnabled', value: original.passwordLoginEnabled }, session: admin });
  }
  for (const key of ['passkey.rp_id', 'passkey.legacy_rp_ids', 'passkey.origins']) {
    await call('PUT', '/api/option/', { body: { key, value: '' }, session: admin });
  }
  if (policyRestored) {
    await call('PATCH', '/api/option/request_policy', {
      body: { options: {
        RetryTimes: original.retryTimes ?? '0',
        ChannelAffinityEnabled: original.channelAffinityEnabled ?? 'true',
      } }, session: admin,
    });
  }
}

console.log(`\n1..${passed + failed}`);
console.log(`# pass ${passed}`);
console.log(`# fail ${failed}`);
if (failed) process.exitCode = 1;
