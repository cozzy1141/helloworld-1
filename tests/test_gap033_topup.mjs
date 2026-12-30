// GAP-033: admin top-up order listing / manual completion parity checks.
//
// The routes themselves shipped with GAP-014; this suite pins the behaviour the
// upstream admin endpoints rely on and guards the runtime-info payload so a
// top-up request can never echo credentials again.
import assert from 'node:assert/strict';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import { BILLING_SCHEMA_STATEMENTS } from '../src/billing/schema.js';
import { billingRuntimeInfo } from '../src/billing/index.js';
import * as topup from '../src/billing/topup.js';

let pass = 0, fail = 0;
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + (e.message || e)); }
}
function eq(a, b, what = '') {
  const x = JSON.stringify(a), y = JSON.stringify(b);
  if (x !== y) throw new Error(`${what}${what ? ': ' : ''}expected ${y}, got ${x}`);
}

async function freshDB() {
  const DB = createFakeD1();
  DB._exec('CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, quota INTEGER DEFAULT 0, used_quota INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0)');
  await DB.batch(BILLING_SCHEMA_STATEMENTS.map((sql) => DB.prepare(sql)));
  DB._exec("INSERT INTO users (id, username, quota) VALUES (1, 'admin', 0), (2, 'demo', 0), (3, 'other', 0)");
  return DB;
}

const NOW = 1_800_000_000;
const url = (qs = '') => new URL('http://local/api/user/topup' + (qs ? '?' + qs : ''));
const one = (DB, sql, ...args) => DB.prepare(sql).bind(...args).first();

console.log('== pricing / creation ==');

await ta('quota follows the provider amount source', async () => {
  eq(topup.topUpQuota('epay', { amount: 10, money: 73 }), 5_000_000);
  eq(topup.topUpQuota('stripe', { amount: 10, money: 7.5 }), 3_750_000);
  eq(topup.topUpQuota('creem', { amount: 1234 }), 1234);
  assert.throws(() => topup.topUpQuota('epay', { amount: 0 }), /充值额度无效/);
  assert.throws(() => topup.topUpQuota('stripe', { money: 1 }, { quotaPerUnit: 0 }), /QuotaPerUnit/);
});

await ta('trade_no collision is rejected', async () => {
  const DB = await freshDB();
  await topup.createTopUp(DB, { userId: 2, amount: 10, money: 73, tradeNo: 'DUP1', paymentMethod: 'alipay', paymentProvider: 'epay', now: NOW });
  await assert.rejects(
    topup.createTopUp(DB, { userId: 2, amount: 10, money: 73, tradeNo: 'DUP1', paymentMethod: 'alipay', paymentProvider: 'epay', now: NOW }),
    /订单号冲突/
  );
});

await ta('manual completion credits once and records the real method', async () => {
  const DB = await freshDB();
  await topup.createTopUp(DB, { userId: 2, amount: 10, money: 73, tradeNo: 'ADM1', paymentMethod: 'alipay', paymentProvider: 'epay', now: NOW });
  const first = await topup.completeTopUp(DB, 'ADM1', { quotaPerUnit: 500000, actualPaymentMethod: 'wxpay', now: NOW + 5 });
  assert.equal(first.ok, true);
  assert.equal(first.quota, 5_000_000);
  assert.equal((await one(DB, 'SELECT quota FROM users WHERE id = 2')).quota, 5_000_000);
  const row = await one(DB, 'SELECT status, payment_method, complete_time FROM topups WHERE trade_no = ?', 'ADM1');
  eq([row.status, row.payment_method, row.complete_time], ['success', 'wxpay', NOW + 5]);
  const replay = await topup.completeTopUp(DB, 'ADM1', { quotaPerUnit: 500000, now: NOW + 9 });
  assert.equal(replay.ok, true);
  assert.equal(replay.alreadyDone, true);
  assert.equal((await one(DB, 'SELECT quota FROM users WHERE id = 2')).quota, 5_000_000);
});

await ta('completion refuses provider mismatch and non-pending orders', async () => {
  const DB = await freshDB();
  await topup.createTopUp(DB, { userId: 2, amount: 10, money: 73, tradeNo: 'MIS1', paymentMethod: 'alipay', paymentProvider: 'epay', now: NOW });
  const bad = await topup.completeTopUp(DB, 'MIS1', { expectedProvider: 'stripe', now: NOW });
  eq(bad.reason, 'provider-mismatch');
  await topup.markTopUpStatus(DB, 'MIS1', { status: topup.ORDER_EXPIRED, now: NOW });
  const late = await topup.completeTopUp(DB, 'MIS1', { now: NOW });
  eq(late.reason, 'status-invalid');
  assert.equal((await one(DB, 'SELECT quota FROM users WHERE id = 2')).quota, 0);
});

console.log('== user history ==');

await ta('self list keeps the 30-day window and keyword filter', async () => {
  const DB = await freshDB();
  await topup.createTopUp(DB, { userId: 2, amount: 10, money: 73, tradeNo: 'OLD1', paymentMethod: 'alipay', paymentProvider: 'epay', now: NOW - 31 * 86400 });
  await topup.createTopUp(DB, { userId: 2, amount: 10, money: 73, tradeNo: 'NEW1', paymentMethod: 'alipay', paymentProvider: 'epay', now: NOW - 86400 });
  await topup.createTopUp(DB, { userId: 3, amount: 10, money: 73, tradeNo: 'NEW2', paymentMethod: 'alipay', paymentProvider: 'epay', now: NOW - 86400 });
  const all = await topup.listUserTopUps(DB, 2, url(), { now: NOW });
  eq(all.total, 1);
  eq(all.items.map((i) => i.trade_no), ['NEW1']);
  const filtered = await topup.listUserTopUps(DB, 2, url('keyword=OLD'), { now: NOW });
  eq(filtered.total, 0, 'older than the window is not searchable');
  const paged = await topup.listUserTopUps(DB, 2, url('page_size=1&p=1'), { now: NOW });
  eq([paged.page, paged.page_size, paged.total], [1, 1, 1]);
});

console.log('== admin list ==');

await ta('admin filters and provider statistics are upstream-shaped', async () => {
  const DB = await freshDB();
  await topup.createTopUp(DB, { userId: 2, amount: 10, money: 73, tradeNo: 'AA1', paymentMethod: 'alipay', paymentProvider: 'epay', now: NOW - 10 });
  await topup.createTopUp(DB, { userId: 2, amount: 20, money: 20, tradeNo: 'AA2', paymentMethod: 'card', paymentProvider: 'stripe', now: NOW - 9 });
  await topup.createTopUp(DB, { userId: 3, amount: 30, money: 30, tradeNo: 'BB1', paymentMethod: 'card', paymentProvider: 'stripe', now: NOW - 8 });
  await topup.completeTopUp(DB, 'AA1', { now: NOW - 7 });
  const all = await topup.listAllTopUps(DB, url());
  eq([all.page, all.page_size, all.total], [1, 10, 3]);
  eq(all.items.map((i) => i.trade_no), ['BB1', 'AA2', 'AA1']);
  const legacy = await topup.listAllTopUps(DB, url('ps=1'));
  eq([legacy.page, legacy.page_size], [1, 1]);
  const capped = await topup.listAllTopUps(DB, url('page_size=999'));
  eq(capped.page_size, 100);
  const succ = await topup.listAllTopUps(DB, url('status=success'));
  eq(succ.items.map((i) => i.trade_no), ['AA1']);
  eq(succ.stats.find((s) => s.payment_provider === 'epay' && s.status === 'success').count, 1);
  const byUser = await topup.listAllTopUps(DB, url('user_id=3'));
  eq(byUser.items.map((i) => i.trade_no), ['BB1']);
  const byProvider = await topup.listAllTopUps(DB, url('payment_provider=stripe'));
  eq(byProvider.total, 2);
  const byKeyword = await topup.listAllTopUps(DB, url('keyword=AA'));
  eq(byKeyword.total, 2);
  const bogus = await topup.listAllTopUps(DB, url('status=bogus&payment_provider=bogus'));
  eq(bogus.total, 3, 'unknown enum filters are ignored like upstream');
});

console.log('== runtime info ==');

await ta('runtime info cannot expose credentials or webhook contents', async () => {
  const info = billingRuntimeInfo({ ADMIN_PASSWORD: 'top-secret-pw', PAYMENT_API_BASE: 'https://pay', BILLING_MAINTENANCE_ENABLED: 'true' });
  assert.equal('adminTopup' in info, false);
  assert.equal('lastWebhook' in info, false);
  assert.equal(JSON.stringify(info).includes('top-secret-pw'), false);
  eq([info.paymentApiBaseConfigured, info.maintenanceEnabled], [true, true]);
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);