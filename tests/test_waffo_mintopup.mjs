// WaffoMinTopUp silent-ignore fix — 2026-12-15 (lane-waffo2358)
//
//   node tests/test_waffo_mintopup.mjs
//
// Background (5299 follow-up): WaffoMinTopUp was writable/readable via
// payment_config (src/billing/index.js OPTION_KEYS) and registered in
// src/option_registry.js, but billing hard-coded the Waffo minimum as 1 in
// GET /api/user/topup/info (`min_topup: '1'` on the waffo pay method and
// `waffo_min_topup: 1`), so a written value was silently ignored.
//
// Fix: src/billing/payment/waffo.js parses WaffoMinTopUp once
// (parseWaffoMinTopUp / channel.minTopUp, mirroring stripe/pancake):
//   - set value    -> used verbatim (truncated to int)
//   - missing/blank -> default 1, no warning
//   - invalid      -> fall back to 1 AND record via console.warn
// billing/index.js topUpInfo surfaces it in both places, and the waffo
// amount/pay entry points enforce the same minimum (like pancake/stripe).
//
// Offline: node:sqlite fake D1 (tests/fake_d1_node_sqlite.mjs), a test-only
// RSA pair for the sandbox Waffo keys, no network / no Worker.
import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import { BILLING_SCHEMA_STATEMENTS } from '../src/billing/schema.js';
import { handleBilling } from '../src/billing/index.js';
import { createWaffoChannel, parseWaffoMinTopUp } from '../src/billing/payment/waffo.js';

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + (e && e.message ? e.message : e)); }
}

const JWT_SECRET = 'test-only-secret-waffo2358';
const rsa = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function sessionCookie(uid) {
  const body = Buffer.from(JSON.stringify({ uid, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
  const sig = createHmac('sha256', JWT_SECRET).update(body).digest().toString('base64url');
  return `newapi_session=${body}.${sig}`;
}

async function capturingWarn(fn) {
  const warns = [];
  const orig = console.warn;
  console.warn = (...args) => warns.push(args.map(String).join(' '));
  try { return { value: await fn(), warns }; }
  finally { console.warn = orig; }
}

async function freshEnv(optionOverrides = {}) {
  const DB = createFakeD1();
  DB._exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, email TEXT DEFAULT '', group_name TEXT DEFAULT 'default', quota INTEGER DEFAULT 0, status INTEGER DEFAULT 1, updated_at INTEGER DEFAULT 0)`);
  DB._exec(`CREATE TABLE options (key TEXT PRIMARY KEY, value TEXT)`);
  for (const sql of BILLING_SCHEMA_STATEMENTS) DB._exec(sql);
  DB._exec(`INSERT INTO users (id, username, quota) VALUES (2, 'demo', 500000)`);
  const options = {
    PaymentComplianceConfirmedAt: '123',
    MinTopUp: '1',
    Price: '7.3',
    WaffoEnabled: 'true',
    WaffoSandbox: 'true',
    WaffoPayMethods: JSON.stringify([{ code: 'card', name: 'Card' }]),
    ...optionOverrides,
  };
  for (const [k, v] of Object.entries(options)) {
    if (v === undefined) continue;
    await DB.prepare('INSERT INTO options (key, value) VALUES (?, ?)').bind(k, String(v)).run();
  }
  const env = {
    DB,
    JWT_SECRET,
    PUBLIC_BASE_URL: 'https://app.example.test',
    WAFFO_SANDBOX_API_KEY: 'waffo_key_fake',
    WAFFO_SANDBOX_PRIVATE_KEY: rsa.privateKey,
    WAFFO_SANDBOX_PUBLIC_KEY: rsa.publicKey,
  };
  return env;
}

async function callInfo(env) {
  const url = new URL('https://app.example.test/api/user/topup/info');
  const req = new Request(url, { headers: { cookie: sessionCookie(2) } });
  const res = await handleBilling(req, env, '/api/user/topup/info', url);
  const json = await res.json();
  assert.equal(res.status, 200, `topup/info status ${res.status}: ${JSON.stringify(json)}`);
  assert.equal(json.success, true, JSON.stringify(json));
  return json.data;
}

async function callAmount(env, amount) {
  const url = new URL('https://app.example.test/api/user/waffo/amount');
  const req = new Request(url, {
    method: 'POST',
    headers: { cookie: sessionCookie(2), 'content-type': 'application/json' },
    body: JSON.stringify({ amount }),
  });
  const res = await handleBilling(req, env, '/api/user/waffo/amount', url);
  return res.json();
}

function waffoMethod(data) {
  const m = (data.pay_methods || []).find((p) => p.type === 'waffo');
  assert.ok(m, `waffo pay method missing from ${JSON.stringify(data.pay_methods)}`);
  return m;
}

console.log('== WaffoMinTopUp: topup/info interface (set / default / invalid) ==');

await t('set value: WaffoMinTopUp=5 surfaces in waffo_min_topup and pay_methods', async () => {
  const env = await freshEnv({ WaffoMinTopUp: '5' });
  const { value: data, warns } = await capturingWarn(() => callInfo(env));
  assert.equal(data.enable_waffo_topup, true);
  assert.equal(data.min_topup, 1, 'global MinTopUp stays untouched');
  assert.equal(data.waffo_min_topup, 5);
  assert.equal(waffoMethod(data).min_topup, '5');
  assert.deepEqual(warns, [], 'valid value must not warn');
});

await t('default: WaffoMinTopUp absent falls back to 1 in both places, no warning', async () => {
  const env = await freshEnv();
  const { value: data, warns } = await capturingWarn(() => callInfo(env));
  assert.equal(data.waffo_min_topup, 1);
  assert.equal(waffoMethod(data).min_topup, '1');
  assert.deepEqual(warns, [], 'missing value is the default case, not an error');
});

await t('invalid value: WaffoMinTopUp=abc falls back to 1 in both places and records a warning', async () => {
  const env = await freshEnv({ WaffoMinTopUp: 'abc' });
  const { value: data, warns } = await capturingWarn(() => callInfo(env));
  assert.equal(data.waffo_min_topup, 1);
  assert.equal(waffoMethod(data).min_topup, '1');
  assert.ok(warns.some((w) => w.includes('WaffoMinTopUp') && w.includes('abc') && w.includes('falling back to 1')),
    `expected invalid-value warning, got ${JSON.stringify(warns)}`);
});

await t('invalid values < 1 also fall back to 1 with a warning (channel parser)', async () => {
  for (const raw of ['0', '-3', '5abc']) {
    const { value, warns } = await capturingWarn(async () => parseWaffoMinTopUp(raw));
    assert.equal(value, 1, `parseWaffoMinTopUp(${JSON.stringify(raw)})`);
    assert.ok(warns.some((w) => w.includes('WaffoMinTopUp')), `no warning for ${raw}`);
  }
  const { value: ok5, warns: noWarn } = await capturingWarn(async () => parseWaffoMinTopUp('5'));
  assert.equal(ok5, 5);
  assert.deepEqual(noWarn, []);
  assert.equal(parseWaffoMinTopUp(undefined), 1);
  assert.equal(parseWaffoMinTopUp(''), 1);
  assert.equal(parseWaffoMinTopUp('7.9'), 7, 'fractional values truncate like stripe/pancake');
});

await t('channel exposes minTopUp parsed from options', async () => {
  assert.equal(createWaffoChannel({}, { WaffoMinTopUp: '5' }).minTopUp, 5);
  assert.equal(createWaffoChannel({}, {}).minTopUp, 1);
});

console.log('== WaffoMinTopUp: enforcement mirrors the advertised minimum ==');

await t('waffo amount preview rejects below the configured minimum, accepts at it', async () => {
  const env = await freshEnv({ WaffoMinTopUp: '5' });
  const below = await callAmount(env, 3);
  assert.equal(below.message, 'error', JSON.stringify(below));
  assert.match(String(below.data), /不能小于 5/);
  const at = await callAmount(env, 5);
  assert.equal(at.message, 'success', JSON.stringify(at));
  assert.equal(at.data, '36.50');
});

await t('waffo pay rejects below the configured minimum before any gateway call', async () => {
  const env = await freshEnv({ WaffoMinTopUp: '5' });
  const url = new URL('https://app.example.test/api/user/waffo/pay');
  const req = new Request(url, {
    method: 'POST',
    headers: { cookie: sessionCookie(2), 'content-type': 'application/json' },
    body: JSON.stringify({ amount: 3, pay_method: 'card' }),
  });
  const res = await handleBilling(req, env, '/api/user/waffo/pay', url);
  const json = await res.json();
  assert.equal(json.message, 'error', JSON.stringify(json));
  assert.match(String(json.data), /不能小于 5/);
});

console.log('== WaffoMinTopUp: admin settings exposure ==');

await t('legacy and React admin schemas expose WaffoMinTopUp in the payment section', async () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(readFileSync(join(root, 'public/js/admin-settings-schema.js'), 'utf8'), ctx);
  const legacy = ctx.AdminSettingsSchema;
  const legacyField = legacy.field('WaffoMinTopUp');
  assert.ok(legacyField, 'WaffoMinTopUp missing from legacy admin schema');
  assert.equal(legacyField.type, 'num');
  assert.ok(legacy.section('payment').keys.includes('WaffoMinTopUp'),
    'WaffoMinTopUp must be saved with the payment section');

  const ts = readFileSync(join(root, 'web/src/pages/admin-core/schema.ts'), 'utf8');
  const marker = 'export const SETTINGS_SECTIONS: SettingsSection[] = ';
  const start = ts.indexOf(marker);
  assert.ok(start >= 0, 'SETTINGS_SECTIONS marker missing');
  const jsonStart = ts.indexOf('[', ts.indexOf('= ', start));
  let depth = 0, jsonEnd = -1;
  for (let i = jsonStart; i < ts.length; i++) {
    if (ts[i] === '[') depth++;
    else if (ts[i] === ']') { depth--; if (depth === 0) { jsonEnd = i; break; } }
  }
  assert.ok(jsonEnd > jsonStart, 'SETTINGS_SECTIONS array missing');
  const sections = JSON.parse(ts.slice(jsonStart, jsonEnd + 1));
  const payment = sections.find((section) => section.id === 'payment');
  assert.ok(payment, 'React payment section missing');
  const field = payment.fields.find((item) => item.key === 'WaffoMinTopUp');
  assert.ok(field, 'WaffoMinTopUp missing from React admin schema');
  assert.equal(field.type, 'num');
  assert.ok(payment.keys.includes('WaffoMinTopUp'),
    'WaffoMinTopUp must be in React payment keys');
});

console.log(`test_waffo_mintopup: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
