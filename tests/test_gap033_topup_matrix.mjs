// GAP-033 route-matrix regression for the admin top-up order endpoints.
//
// GAP-014 owns the payment callbacks; GAP-033 owns GET /api/user/topup and
// POST /api/user/topup/complete. The upstream snapshot is used when present,
// and the local behaviour is pinned with a fresh in-memory D1.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import { BILLING_SCHEMA_STATEMENTS } from '../src/billing/schema.js';
import * as topup from '../src/billing/topup.js';
import { parsePagination } from '../src/billing/util.js';

let pass = 0, fail = 0, skipped = 0;
class SkipCase extends Error {}
const skipCase = (reason) => new SkipCase(reason);
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) {
    if (e instanceof SkipCase) { skipped++; console.log('  SKIP - ' + name + ' :: ' + e.message); return; }
    fail++; console.log('  NOT OK - ' + name + ' :: ' + e.message);
  }
}

const billingSource = readFileSync(new URL('../src/billing/index.js', import.meta.url), 'utf8');
const activationSource = readFileSync(new URL('../src/billing/activation.js', import.meta.url), 'utf8');
// The upstream 185e1e5 snapshot is optional. Resolve it portably so the case
// either really runs or reports an explicit SKIP:
//   UPSTREAM_GAP033_SNAPSHOT=<path to controller/topup.go>
//   UPSTREAM_DIR=<dir containing controller/topup.go>
// The legacy hardcoded /tmp/upstream056 path is a last-resort convenience only.
// (Before this fix the case did `catch { return; }`, so a missing snapshot was
// silently counted as a pass and looked like an exercised assertion.)
const UPSTREAM_TOPUP_CANDIDATES = [
  process.env.UPSTREAM_GAP033_SNAPSHOT,
  process.env.UPSTREAM_DIR ? `${process.env.UPSTREAM_DIR}/controller/topup.go` : '',
  '/tmp/upstream056/controller/topup.go',
].filter(Boolean);

function loadUpstreamTopUp() {
  for (const candidate of UPSTREAM_TOPUP_CANDIDATES) {
    try { return { path: candidate, source: readFileSync(candidate, 'utf8') }; } catch { /* try next candidate */ }
  }
  return null;
}
const NOW = 1_800_000_000;
const url = (qs = '') => new URL('http://local/api/user/topup' + (qs ? '?' + qs : ''));

async function freshDB() {
  const DB = createFakeD1();
  DB._exec('CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, quota INTEGER DEFAULT 0, used_quota INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0)');
  await DB.batch(BILLING_SCHEMA_STATEMENTS.map((sql) => DB.prepare(sql)));
  DB._exec("INSERT INTO users (id, username, quota) VALUES (1, 'admin', 0), (2, 'demo', 0), (3, 'other', 0)");
  return DB;
}

console.log('== route matrix ==');
await t('upstream registers both admin top-up handlers at 185e1e5', () => {
  const snapshot = loadUpstreamTopUp();
  if (!snapshot) {
    throw skipCase(
      'upstream 185e1e5 snapshot absent (explicit SKIP, not a pass) — set UPSTREAM_GAP033_SNAPSHOT or UPSTREAM_DIR; tried: '
      + UPSTREAM_TOPUP_CANDIDATES.join(', '),
    );
  }
  for (const handler of ['GetAllTopUps', 'AdminCompleteTopUp']) {
    assert.ok(snapshot.source.includes('func ' + handler), `upstream ${snapshot.path} missing ${handler}`);
  }
});

await t('GET list and POST complete are both admin-only and method-split', () => {
  assert.ok(billingSource.includes("path === '/api/user/topup' && method === 'GET'"));
  assert.ok(billingSource.includes("path === '/api/user/topup/complete' && method === 'POST'"));
  const getAt = billingSource.indexOf("path === '/api/user/topup' && method === 'GET'");
  const getGate = billingSource.indexOf('if (!isAdminUser(user)) return fail(', getAt);
  assert.ok(getGate > getAt && getGate - getAt < 200, 'GET admin gate adjacent to the branch');
  const postAt = billingSource.indexOf("path === '/api/user/topup/complete' && method === 'POST'");
  const postGate = billingSource.indexOf('if (!isAdminUser(user)) return fail(', postAt);
  assert.ok(postGate > postAt && postGate - postAt < 200, 'POST admin gate adjacent to the branch');
  assert.ok(activationSource.includes("if (p === '/api/user/topup') return m === 'GET'"));
  assert.ok(activationSource.includes("'POST /api/user/topup/complete'"));
});

await t('pagination defaults to upstream ItemsPerPage (10), not 1', () => {
  assert.deepEqual(parsePagination(url()), { page: 1, page_size: 10, offset: 0 });
  assert.deepEqual(parsePagination(url('p=3&ps=7')), { page: 3, page_size: 7, offset: 14 });
  assert.equal(parsePagination(url('page_size=999')).page_size, 100);
});

console.log('== order semantics ==');
await t('admin list exposes every order with upstream filters and stats', async () => {
  const DB = await freshDB();
  for (const [tradeNo, provider, status, userId] of [
    ['T1', 'epay', topup.ORDER_PENDING, 2],
    ['T2', 'stripe', topup.ORDER_SUCCESS, 2],
    ['T3', 'epay', topup.ORDER_SUCCESS, 3],
  ]) {
    await topup.createTopUp(DB, { userId, amount: 10, money: 10, tradeNo, paymentMethod: 'card', paymentProvider: provider, now: NOW });
    if (status === topup.ORDER_SUCCESS) await topup.completeTopUp(DB, tradeNo, { now: NOW + 1 });
  }
  const all = await topup.listAllTopUps(DB, url());
  assert.deepEqual([all.page, all.page_size, all.total], [1, 10, 3]);
  assert.deepEqual(all.items.map((i) => i.trade_no), ['T3', 'T2', 'T1']);
  assert.equal((await topup.listAllTopUps(DB, url('status=success'))).total, 2);
  assert.equal((await topup.listAllTopUps(DB, url('payment_provider=stripe'))).total, 1);
  assert.equal((await topup.listAllTopUps(DB, url('user_id=2'))).total, 2);
  assert.equal((await topup.listAllTopUps(DB, url('keyword=T2'))).total, 1);
  assert.ok(all.stats.some((s) => s.payment_provider === 'epay' && s.status === 'success' && s.count === 1));
});

await t('manual completion is idempotent and refuses invalid orders', async () => {
  const DB = await freshDB();
  await topup.createTopUp(DB, { userId: 2, amount: 5, money: 5, tradeNo: 'M1', paymentMethod: 'card', paymentProvider: 'epay', now: NOW });
  const first = await topup.completeTopUp(DB, 'M1', { actualPaymentMethod: 'manual', now: NOW + 2 });
  assert.equal(first.ok, true);
  assert.equal(first.quota, 2_500_000);
  const replay = await topup.completeTopUp(DB, 'M1', { now: NOW + 3 });
  assert.equal(replay.alreadyDone, true);
  assert.equal((await DB.prepare('SELECT quota FROM users WHERE id = 2').first()).quota, 2_500_000);
  assert.deepEqual((await topup.completeTopUp(DB, 'MISSING', { now: NOW })).reason, 'not-found');
});

await t('self list keeps its 30-day server-side window', async () => {
  const DB = await freshDB();
  await topup.createTopUp(DB, { userId: 2, amount: 1, money: 1, tradeNo: 'OLD', paymentMethod: 'card', paymentProvider: 'epay', now: NOW - 31 * 86400 });
  await topup.createTopUp(DB, { userId: 2, amount: 1, money: 1, tradeNo: 'NEW', paymentMethod: 'card', paymentProvider: 'epay', now: NOW - 60 });
  const list = await topup.listUserTopUps(DB, 2, url(), { now: NOW });
  assert.deepEqual(list.items.map((i) => i.trade_no), ['NEW']);
});

console.log(`\n${pass} passed, ${skipped} skipped, ${fail} failed (total ${pass + skipped + fail})`);
if (fail) process.exit(1);
