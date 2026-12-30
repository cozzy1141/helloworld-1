// GAP-013 re-audit (2026-11-30): production dispatch reaches the whole
// activated billing surface (subscription gateways + Epay notify/return), and
// a replayed signed callback never credits twice or bypasses the wallet
// ceiling. Offline: node:sqlite as a D1 shim, no Worker or provider calls.
//
//   node tests/test_gap013_reaudit.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { isFirstBatchBillingPath, MISSING_UPSTREAM_PATHS } from '../src/billing/activation.js';
import { settleVerifiedCallback } from '../src/billing/payment/gap014.js';
import { createEpayChannel, epaySignMd5 } from '../src/billing/payment/epay.js';
import { createTopUp } from '../src/billing/topup.js';
import { BILLING_SCHEMA_STATEMENTS } from '../src/billing/schema.js';

const here = dirname(fileURLToPath(import.meta.url));
const text = (rel) => readFileSync(join(here, '..', rel), 'utf8');
let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log(`  ok  - ${name}`); }
  catch (e) { fail++; console.log(`  NOT OK - ${name} :: ${e?.message || e}`); }
}

// D1-style shim: bind() carries values, run()/first()/all() expose D1's meta.
function makeDB() {
  const raw = new DatabaseSync(':memory:');
  const wrap = (sql, args) => ({
    bind: (...a) => wrap(sql, a),
    async first() { return raw.prepare(sql).get(...args) ?? null; },
    async all() { return { results: raw.prepare(sql).all(...args), success: true }; },
    async run() {
      const r = raw.prepare(sql).run(...args.map((v) => (v === undefined ? null : (typeof v === 'boolean' ? (v ? 1 : 0) : v))));
      return { success: true, meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } };
    },
  });
  raw.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, quota INTEGER DEFAULT 0, status INTEGER DEFAULT 1, updated_at INTEGER DEFAULT 0)`);
  raw.exec(BILLING_SCHEMA_STATEMENTS.join('\n'));
  raw.exec(`INSERT INTO users (id, username, quota) VALUES (2, 'demo', 500000)`);
  return { raw, prepare: (sql) => wrap(sql, []) };
}

console.log('== GAP-013 production dispatch (upstream 04dfcbb only) ==');

// Every retained entry, with its upstream router/api-router.go @ 04dfcbb line.
// Keeping the endpoints in this file makes the 177-211 subscription slice and
// its sibling payment routes greppable one by one.
const UPSTREAM_GAP013_ENDPOINTS = [
  // 013b — Epay (subscription slice :184, :208-211; user notify :89-90)
  'POST /api/user/pay',                       // :125
  'GET /api/user/epay/notify',                // :90
  'POST /api/user/epay/notify',               // :89
  'POST /api/subscription/epay/pay',          // :184
  'GET /api/subscription/epay/notify',        // :209
  'POST /api/subscription/epay/notify',       // :208
  'GET /api/subscription/epay/return',        // :210
  'POST /api/subscription/epay/return',       // :211
  // 013c — Stripe / Creem / Waffo / Waffo Pancake (:127-133, :185-187, :64-69)
  'POST /api/user/stripe/pay',                // :127
  'POST /api/user/creem/pay',                 // :129
  'POST /api/user/waffo/pay',                 // :131
  'POST /api/user/waffo/amount',              // :130
  'POST /api/user/waffo-pancake/pay',         // :133
  'POST /api/user/waffo-pancake/amount',      // :132
  'POST /api/subscription/stripe/pay',        // :185
  'POST /api/subscription/creem/pay',         // :186
  'POST /api/subscription/waffo-pancake/pay', // :187
  'POST /api/stripe/webhook',                 // :64
  'POST /api/creem/webhook',                  // :65
  'POST /api/waffo/webhook',                  // :66
  'POST /api/waffo-pancake/webhook/test',     // :69 (/waffo-pancake/webhook/:env)
  // 013a — plans/self/balance/top-up (:180-183, :122-126, :157-158, :225)
  'GET /api/subscription/plans',              // :180
  'GET /api/subscription/self',               // :181
  'PUT /api/subscription/self/preference',    // :182
  'POST /api/subscription/balance/pay',       // :183
  'GET /api/user/topup/info',                 // :122
  'GET /api/user/topup/self',                 // :123
  'POST /api/user/topup/complete',            // :158
  'GET /api/user/amount',                     // POST :126; existing local GET alias
  'POST /api/user/amount',                    // :126
  'POST /api/option/payment_compliance',      // :225
  // Admin subscription management (:189-205)
  'GET /api/subscription/admin/plans',        // :192
  'POST /api/subscription/admin/plans',       // :193
  'PUT /api/subscription/admin/plans/1',      // :194
  'PATCH /api/subscription/admin/plans/1',    // :195
  'POST /api/subscription/admin/bind',        // :196
  'POST /api/subscription/admin/plans/1/subscriptions/reset', // :197
  'GET /api/subscription/admin/users/2/subscriptions',        // :200
  'POST /api/subscription/admin/users/2/subscriptions',       // :201
  'POST /api/subscription/admin/users/2/subscriptions/reset', // :202
  'POST /api/subscription/admin/user_subscriptions/1/invalidate', // :203
  'DELETE /api/subscription/admin/user_subscriptions/1',      // :204
  'GET /api/user/topup',                      // :157 (admin order list)
];

await t('every retained upstream endpoint is activated, one by one', () => {
  const activation = text('src/billing/activation.js');
  for (const entry of UPSTREAM_GAP013_ENDPOINTS) {
    const [method, path] = entry.split(' ');
    assert.equal(isFirstBatchBillingPath(path, method), true, `${entry} must be dispatched`);
  }
  // Literal entries (as opposed to the admin/webhook/topup prefix rules) must
  // also be present in the activation table itself, not just in this suite.
  for (const entry of UPSTREAM_GAP013_ENDPOINTS.filter((e) => !e.includes('/admin/') && !e.includes('/webhook/') && !e.includes('/user/topup'))) {
    assert.ok(activation.includes(`'${entry}'`), `${entry} absent from activation gate`);
  }
  assert.equal(isFirstBatchBillingPath('/api/user/topup', 'POST'), false, 'redemption stays in handleUser');
  assert.equal(isFirstBatchBillingPath('/api/v1/messages', 'POST'), false);
  // Whole upstream 177-211 subscription slice is greppable in this suite.
  for (const entry of [
    'GET /api/subscription/plans', 'GET /api/subscription/self',
    'PUT /api/subscription/self/preference', 'POST /api/subscription/balance/pay',
    'POST /api/subscription/epay/pay', 'POST /api/subscription/stripe/pay',
    'POST /api/subscription/creem/pay', 'POST /api/subscription/waffo-pancake/pay',
    'GET /api/subscription/epay/notify', 'POST /api/subscription/epay/notify',
    'GET /api/subscription/epay/return', 'POST /api/subscription/epay/return',
  ]) {
    assert.ok(activation.includes(`'${entry}'`), `${entry} absent`);
  }
});

await t('non-upstream paths are marked MISSING-UPSTREAM and are not activated', () => {
  const activation = text('src/billing/activation.js');
  const expected = [
    'GET /api/subscription/orders',
    'GET /api/subscription/invoices',
    'GET /api/subscription/invoices/:id',
    'POST /api/internal/maintenance',
  ];
  assert.deepEqual([...MISSING_UPSTREAM_PATHS], expected);
  for (const entry of expected) {
    assert.match(activation, new RegExp(`MISSING-UPSTREAM ${entry.replace(/[:\/]/g, (c) => `\\${c}`)}`),
      `${entry} must carry an explicit MISSING-UPSTREAM marker`);
    const [method, path] = entry.split(' ');
    assert.equal(isFirstBatchBillingPath(path, method), false, `${entry} has no upstream route`);
  }
  assert.equal(isFirstBatchBillingPath('/api/subscription/invoices/INV-20261130-0001', 'GET'), false);
});

await t('worker entry delegates billing ownership to the shared activation gate', () => {
  const src = text('src/index.js');
  assert.match(src, /import \{ handleBilling, isOptionPath, runScheduled as runBillingScheduled \} from '\.\/billing\/index\.js'/);
  assert.match(src, /import \{ isFirstBatchBillingPath as isBillingActivationPath \} from '\.\/billing\/activation\.js'/);
  const gate = src.indexOf('if (isBillingActivationPath(path, request.method))');
  assert.ok(gate > 0, 'activation gate missing from the router');
  assert.match(src.slice(gate, gate + 200), /const billed = await handleBilling\(request, env, path, url, requestId\)/);
  assert.equal(/FIRST_BATCH_BILLING/.test(src), false, 'stale index-local first-batch copy');
  const activation = text('src/billing/activation.js');
  assert.match(activation, /MISSING-UPSTREAM/, 'activation gate must document the non-upstream paths');
});

await t('GAP-013 suites are in the test:unit chain', () => {
  const script = JSON.parse(text('package.json')).scripts['test:unit'];
  for (const name of ['test_gap013a_wiring.mjs', 'test_subscription_payment.mjs', 'test_subscription_payment_unit.mjs', 'test_gap013_reaudit.mjs']) {
    assert.ok(script.includes(`node tests/${name}`), `${name} missing from test:unit`);
  }
});

console.log('== signed callback: idempotency and wallet ceiling ==');

const KEY = 'gap013-reaudit-key';
const channels = { get: (name) => (name === 'epay' ? createEpayChannel({}, {
  PayAddress: 'https://epay.test', EpayId: '1001', EpayKey: KEY,
}) : null) };
function notifyParams(tradeNo) {
  const params = {
    pid: '1001', type: 'alipay', out_trade_no: tradeNo, trade_no: `EPAY-${tradeNo}`,
    name: 'TUC1', money: '1.00', trade_status: 'TRADE_SUCCESS',
  };
  return { ...params, sign: epaySignMd5(params, KEY), sign_type: 'MD5' };
}

await t('a signed Epay notify credits once; a replay is a no-op', async () => {
  const DB = makeDB();
  await createTopUp(DB, {
    userId: 2, amount: 2, money: 1, tradeNo: 'USR2REAUDIT1',
    paymentMethod: 'alipay', paymentProvider: 'epay',
  });
  const params = notifyParams('USR2REAUDIT1');
  const first = await settleVerifiedCallback(DB, 'epay', channels, { params }, { quotaPerUnit: 500000 });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.quota, 1000000);
  assert.equal(DB.raw.prepare('SELECT quota FROM users WHERE id = 2').get().quota, 1500000);
  const replay = await settleVerifiedCallback(DB, 'epay', channels, { params }, { quotaPerUnit: 500000 });
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.alreadyDone, true);
  assert.equal(DB.raw.prepare('SELECT quota FROM users WHERE id = 2').get().quota, 1500000, 'no double credit');
  assert.equal(DB.raw.prepare("SELECT COUNT(*) AS n FROM topups WHERE trade_no = 'USR2REAUDIT1' AND status = 'success'").get().n, 1);
});

await t('a bad signature never reaches settlement', async () => {
  const DB = makeDB();
  await createTopUp(DB, {
    userId: 2, amount: 1, money: 1, tradeNo: 'USR2REAUDIT2',
    paymentMethod: 'alipay', paymentProvider: 'epay',
  });
  const bad = await settleVerifiedCallback(DB, 'epay', channels, { params: { ...notifyParams('USR2REAUDIT2'), sign: '0'.repeat(32) } }, { quotaPerUnit: 500000 });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'signature');
  assert.equal(DB.raw.prepare('SELECT quota FROM users WHERE id = 2').get().quota, 500000);
  assert.equal(DB.raw.prepare("SELECT status FROM topups WHERE trade_no = 'USR2REAUDIT2'").get().status, 'pending');
});

await t('wallet ceiling rejects a paid callback and leaves the order retryable', async () => {
  const DB = makeDB();
  await createTopUp(DB, {
    userId: 2, amount: 1, money: 1, tradeNo: 'USR2REAUDIT3',
    paymentMethod: 'alipay', paymentProvider: 'epay',
  });
  const ceiling = Number.MAX_SAFE_INTEGER - 10;
  DB.raw.prepare('UPDATE users SET quota = ? WHERE id = 2').run(ceiling);
  const r = await settleVerifiedCallback(DB, 'epay', channels, { params: notifyParams('USR2REAUDIT3') }, { quotaPerUnit: 500000 });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.reason, 'wallet-limit');
  assert.equal(DB.raw.prepare('SELECT quota FROM users WHERE id = 2').get().quota, ceiling);
  assert.equal(DB.raw.prepare("SELECT status FROM topups WHERE trade_no = 'USR2REAUDIT3'").get().status, 'pending', 'pending for a later retry');
});

console.log(`\nGAP-013 re-audit: ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
