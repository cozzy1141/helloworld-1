// GAP-013a wiring acceptance — billing dispatch in src/index.js.
//
// Fully in-process: the real Worker entry (src/index.js) is driven through
// worker.fetch(), on top of a node:sqlite D1 shim with a seeded fake database.
// No wrangler instance, no port, no network — and therefore no self-gate and
// no short-circuit path: all assertions always run, whatever the environment.
// It proves the pieces that live in index.js only:
//   * the first-batch billing routes are dispatched before handleUser,
//   * 013b/013c gateways are mounted through src/billing/activation.js
//     (no generic 404; unconfigured channels still refuse to create an order),
//   * /api/option/payment_* keeps the admin gate from handleOption,
//   * POST /api/user/topup (redemption) still belongs to handleUser,
//   * the four legacy stubs are gone (billing, not index.js, answers them).
//
// The billing subsystem itself (src/billing/*) has its own tests; this file
// must not import its handlers — a broken dispatch would then be invisible.
// The only exception is src/billing/schema.js, imported for its DDL statements
// (the subscription/order tables live outside schema.sql and index.js creates
// them once per isolate, which the warm-up below spends elsewhere).
//
// usage: node tests/test_gap013a_wiring.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import worker from '../src/index.js';
import * as db from '../src/db.js';
import { hashPassword } from '../src/lib.js';
import { applyAuthSchema } from '../src/auth/schema.js';
import { ensureBillingSchema } from '../src/billing/schema.js';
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

const DB = serialiseBatch(createFakeD1());
DB._exec(SCHEMA);
const env = { DB, JWT_SECRET: SECRET, APP_NAME: 'NewAPI' };
await applyAuthSchema(env);
// The subscription/order tables live in src/billing/schema.js, not schema.sql.
// index.js creates them once per isolate, and the warm-up below spends that
// promise on a throwaway binding — so the seeded database must own them first.
// Only the DDL is imported; no billing handler is imported, so a broken
// dispatch in index.js stays visible to the assertions below.
await ensureBillingSchema(DB);
// Seeded redemption code (`scripts/seed.py` L53 is the same row): proves
// POST /api/user/topup stays in handleUser.
DB._exec(`INSERT INTO redemptions (name, code, quota, status, created_at)
  VALUES ('welcome', 'WELCOME-2026', 500000, 1, ${Math.floor(Date.now() / 1000)})`);
await db.createUser(DB, {
  username: ADMIN.username, password_hash: await hashPassword(ADMIN.password), role: 10,
  aff_code: 'G013ADMIN', quota: 50000000,
});
await db.createUser(DB, {
  username: DEMO.username, password_hash: await hashPassword(DEMO.password), role: 1,
  aff_code: 'G013DEMO', quota: 500000,
});

// index.js keeps one lazily-created schema promise per isolate. Resolve it on a
// throwaway binding so the seeded database above stays the one every request
// uses (same warm-up as tests/test_gap023_access_tokens.mjs).
{
  const warm = serialiseBatch(createFakeD1());
  await worker.fetch(new Request(`${ORIGIN}/api/user/self`), { DB: warm }, ctx);
}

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

async function call(method, path, { body, session, headers = {}, redirect = 'follow' } = {}) {
  const h = { ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  if (session) h.cookie = session.header();
  // redirect:'manual' is kept for parity with the live suite: in-process
  // worker.fetch never follows a redirect anyway, so it is a harmless no-op.
  const res = await worker.fetch(new Request(ORIGIN + path, {
    method, headers: h, redirect, body: body === undefined ? undefined : JSON.stringify(body),
  }), env, ctx);
  session?.absorb(res);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data, res };
}

async function login(cred) {
  const s = jar();
  const r = await call('POST', '/api/user/login', { body: cred, session: s });
  assert.equal(r.status, 200, `login ${cred.username}`);
  assert.equal(r.data?.success, true, `login body: ${JSON.stringify(r.data)}`);
  return s;
}

const isOk = (r) => r.status === 200 && r.data && r.data.success === true;
const admin = await login(ADMIN);
const demo = await login(DEMO);

// A probe plan per run: unique title, unlimited purchases, no group upgrade so
// repeated runs cannot exhaust the admin wallet or mutate the account group.
const probeTitle = `gap013a-probe-${Date.now()}`;
let probePlanId = 0;

// ---------------------------------------------------------------------------
await t('third-party billing routes are dispatched (never 404)', async () => {
  // Every 013b/013c path in src/billing/activation.js, including the
  // subscription-side pay/notify/return routes that were absent from the
  // index-local copy of the set. An unauthenticated/invalid request must be
  // answered by a billing handler, never by the generic router 404.
  const paths = [
    ['POST', '/api/user/pay'], ['POST', '/api/user/stripe/pay'],
    ['POST', '/api/user/creem/pay'], ['POST', '/api/user/waffo/pay'],
    ['POST', '/api/user/waffo/amount'],
    ['POST', '/api/user/waffo-pancake/pay'], ['POST', '/api/user/waffo-pancake/amount'],
    ['GET', '/api/user/epay/notify'], ['POST', '/api/user/epay/notify'],
    ['POST', '/api/subscription/epay/pay'],
    ['POST', '/api/subscription/stripe/pay'], ['POST', '/api/subscription/creem/pay'],
    ['POST', '/api/subscription/waffo-pancake/pay'],
    ['GET', '/api/subscription/epay/notify'], ['POST', '/api/subscription/epay/notify'],
    ['GET', '/api/subscription/epay/return'], ['POST', '/api/subscription/epay/return'],
    ['POST', '/api/stripe/webhook'], ['POST', '/api/creem/webhook'],
    ['POST', '/api/waffo/webhook'], ['POST', '/api/waffo-pancake/webhook/test'],
  ];
  for (const [method, path] of paths) {
    const opts = { session: admin, headers: { 'stripe-signature': 'x', 'creem-signature': 'x' }, redirect: 'manual' };
    if (method !== 'GET') opts.body = {};
    const r = await call(method, path, opts);
    assert.notEqual(r.status, 404, `${method} ${path} -> ${r.status}`);
    assert.notEqual(r.data?.message, 'not found', `${method} ${path} must be answered by billing`);
    assert.notEqual(r.data?.success, true, `${method} ${path} must not succeed`);
  }
});

// ---------------------------------------------------------------------------
await t('payment_compliance keeps the admin gate and unlocks the first batch', async () => {
  const denied = await call('POST', '/api/option/payment_compliance', { body: { confirmed: true }, session: demo });
  assert.equal(denied.status, 403, 'non-admin must be rejected by handleOption');
  assert.equal(denied.data?.success, false);

  const invalid = await call('POST', '/api/option/payment_compliance', { body: { confirmed: false }, session: admin });
  assert.equal(invalid.data?.success, false, 'confirmed:false is rejected');

  const okRes = await call('POST', '/api/option/payment_compliance', { body: { confirmed: true }, session: admin });
  assert.ok(isOk(okRes), 'admin confirms');
  assert.equal(okRes.data.data.confirmed, true);
  assert.ok(okRes.data.data.terms_version, 'terms version echoed');

  const info = await call('GET', '/api/user/topup/info', { session: demo });
  assert.ok(isOk(info), `topup/info success: ${JSON.stringify(info.data)}`);
  assert.equal(info.data.data.payment_compliance_confirmed, true);
  assert.equal(info.data.data.enable_redemption, true);
});

// ---------------------------------------------------------------------------
await t('admin creates a plan, users see only enabled plans', async () => {
  const anon = await call('GET', '/api/subscription/plans');
  assert.equal(anon.status, 401, 'plans require a session');

  const denied = await call('POST', '/api/subscription/admin/plans', {
    body: { plan: { title: probeTitle, price_amount: 1 } }, session: demo,
  });
  assert.equal(denied.status, 403, 'admin surface rejects non-admin');

  const created = await call('POST', '/api/subscription/admin/plans', {
    body: {
      plan: {
        title: probeTitle, subtitle: 'gap013a', price_amount: 1, currency: 'USD',
        duration_unit: 'month', duration_value: 1, total_amount: 400000,
        enabled: true, max_purchase_per_user: 0, upgrade_group: '',
        quota_reset_period: 'never',
      },
    },
    session: admin,
  });
  assert.ok(isOk(created), `plan create: ${JSON.stringify(created.data)}`);
  probePlanId = created.data.data.id;
  assert.ok(probePlanId > 0);

  const plans = await call('GET', '/api/subscription/plans', { session: demo });
  assert.ok(isOk(plans));
  const found = plans.data.data.find((p) => p.plan.id === probePlanId);
  assert.ok(found, 'new plan is visible to users');
  assert.equal(found.plan.title, probeTitle);

  const disabled = await call('PATCH', `/api/subscription/admin/plans/${probePlanId}`, { body: { enabled: false }, session: admin });
  assert.ok(isOk(disabled), 'plan can be disabled');
  const after = await call('GET', '/api/subscription/plans', { session: demo });
  assert.ok(!after.data.data.some((p) => p.plan.id === probePlanId), 'disabled plan is hidden');
  const reenabled = await call('PATCH', `/api/subscription/admin/plans/${probePlanId}`, { body: { enabled: true }, session: admin });
  assert.ok(isOk(reenabled));
});

// ---------------------------------------------------------------------------
await t('balance purchase deducts exactly the charged quota', async () => {
  const before = await call('GET', '/api/user/self', { session: admin });
  assert.ok(isOk(before));
  const quotaBefore = Number(before.data.data.quota);

  const paid = await call('POST', '/api/subscription/balance/pay', { body: { plan_id: probePlanId }, session: admin });
  assert.ok(isOk(paid), `balance pay: ${JSON.stringify(paid.data)}`);
  assert.equal(Number(paid.data.data.plan_id), probePlanId);
  assert.ok(Number(paid.data.data.charged_quota) > 0);
  assert.ok(paid.data.data.order_trade_no);

  const after = await call('GET', '/api/user/self', { session: admin });
  assert.equal(quotaBefore - Number(after.data.data.quota), Number(paid.data.data.charged_quota));

  const self = await call('GET', '/api/subscription/self', { session: admin });
  assert.ok(isOk(self));
  assert.ok(Array.isArray(self.data.data.all_subscriptions));
  assert.ok(self.data.data.all_subscriptions.some((s) => Number(s.subscription?.plan_id) === probePlanId));

  const pref = await call('PUT', '/api/subscription/self/preference', {
    body: { billing_preference: 'subscription_first' }, session: admin,
  });
  assert.ok(isOk(pref), `preference: ${JSON.stringify(pref.data)}`);
  assert.equal(pref.data.data.billing_preference, 'subscription_first');
  await call('PUT', '/api/subscription/self/preference', { body: { billing_preference: 'wallet_first' }, session: admin });
});

// ---------------------------------------------------------------------------
await t('amount previews answer through billing (success envelope, not 404)', async () => {
  const epay = await call('POST', '/api/user/amount', { body: { amount: 10 }, session: demo });
  assert.equal(epay.status, 200);
  assert.equal(epay.data?.message, 'success', `amount: ${JSON.stringify(epay.data)}`);
  assert.ok(String(epay.data.data).length > 0, 'quoted money string');

  const stripe = await call('POST', '/api/user/stripe/amount', { body: { amount: 10 }, session: demo });
  assert.equal(stripe.status, 200);
  assert.equal(stripe.data?.message, 'success');

  const low = await call('POST', '/api/user/amount', { body: { amount: 0 }, session: demo });
  assert.equal(low.data?.message, 'error', 'billing validation still applies');

  const anon = await call('POST', '/api/user/amount', { body: { amount: 10 } });
  assert.equal(anon.status, 401);
});

// ---------------------------------------------------------------------------
await t('top-up history + admin order list are wired', async () => {
  const own = await call('GET', '/api/user/topup/self', { session: demo });
  assert.ok(isOk(own), `topup/self: ${JSON.stringify(own.data)}`);
  assert.equal(typeof own.data.data.page, 'number');
  assert.ok(Array.isArray(own.data.data.items));

  const adminList = await call('GET', '/api/user/topup', { session: admin });
  assert.ok(isOk(adminList), `admin topup list: ${JSON.stringify(adminList.data)}`);
  assert.ok(Array.isArray(adminList.data.data.items));

  const denied = await call('GET', '/api/user/topup', { session: demo });
  assert.equal(denied.status, 403, 'topup list is admin-only');

  const complete = await call('POST', '/api/user/topup/complete', { body: {}, session: demo });
  assert.equal(complete.status, 403, 'admin complete is admin-only');
});

// ---------------------------------------------------------------------------
await t('POST /api/user/topup stays in handleUser (redemption) and options stay admin', async () => {
  const bad = await call('POST', '/api/user/topup', { body: { key: '' }, session: demo });
  assert.equal(bad.status, 200);
  assert.equal(bad.data?.success, false);
  // handleUser() replies {"success":false,"message":...}; billing payment
  // errors use {"message":"error","data":...} — the envelope proves ownership.
  assert.notEqual(bad.data?.message, 'error', 'must not be answered by billing');

  const redeem = await call('POST', '/api/user/topup', { body: { key: 'WELCOME-2026' }, session: demo });
  assert.equal(redeem.status, 200);
  assert.notEqual(redeem.data?.message, 'error');
  if (redeem.data?.success === true) {
    assert.ok(Number(redeem.data.data.quota) > 0, 'redemption credits quota');
  } else {
    // The full backtest may have consumed/cleared this seeded code already;
    // either refusal still proves the redemption path (and its envelope).
    assert.match(String(redeem.data?.message), /已被使用|已使用|兑换码无效|已失效/, 'repeat runs must be refused');
  }

  const cfgAdmin = await call('GET', '/api/option/payment_config', { session: admin });
  assert.ok(isOk(cfgAdmin), `payment_config: ${JSON.stringify(cfgAdmin.data)}`);
  assert.ok('PaymentComplianceConfirmedAt' in cfgAdmin.data.data);
  const cfgDemo = await call('GET', '/api/option/payment_config', { session: demo });
  assert.equal(cfgDemo.status, 403);
});

// ---------------------------------------------------------------------------
if (probePlanId) {
  await call('PATCH', `/api/subscription/admin/plans/${probePlanId}`, { body: { enabled: false }, session: admin }).catch(() => {});
}

// ---------------------------------------------------------------------------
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
  const alive = await call('GET', '/api/user/self', { session: admin });
  assert.equal(alive.status, 200, 'database still answers after the whole suite');
});

console.log(`\n${passed}/${passed + failed} passed`);
if (failed) {
  for (const [name, e] of failures) console.error(`\n${name}\n${e?.stack || e}`);
  process.exit(1);
}
