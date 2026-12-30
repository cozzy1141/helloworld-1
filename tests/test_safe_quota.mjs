// GAP-041a/041b · safeQuota / safeQuotaSub / adminQuotaChange contract suite.
//   node tests/test_safe_quota.mjs
//
// Upstream reference: common/quota_math.go (MaxWalletQuota, saturation),
// model/quota_reserve.go (TryReserveUserQuota, conditional UPDATE).
// The D1 part runs on node:sqlite with a D1-shaped adapter; no server needed.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  safeQuota, safeQuotaSigned, safeQuotaSub, safeQuotaAdd, adminQuotaChange,
  deductUserQuota, saturatingAddColumn, MAX_WALLET_QUOTA, QUOTA_REASON,
} from '../src/billing/safe_quota.js';

let pass = 0, fail = 0;
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + (e.message || e)); }
}
const t = ta;
function eq(a, b, what = '') { assert.deepEqual(a, b, what); }

function makeDB() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, quota INTEGER NOT NULL, updated_at INTEGER DEFAULT 0)');
  db.exec("INSERT INTO users (id, quota) VALUES (1, 100), (2, 0), (3, 7)");
  const wrap = (sql, args) => ({
    bind: (...a) => wrap(sql, a),
    async first() { return db.prepare(sql).get(...args) ?? null; },
    async all() { return { results: db.prepare(sql).all(...args), success: true }; },
    async run() {
      const r = db.prepare(sql).run(...args.map((v) => (v === undefined ? null : v)));
      return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
  });
  return { prepare: (sql) => wrap(sql, []), raw: db };
}

console.log('safeQuota: normalisation / saturation');
await t('01 integer passes through unchanged', () => eq(safeQuota(1234), 1234));
await t('02 numeric string is accepted', () => eq(safeQuota('5000'), 5000));
await t('03 fractional quota is truncated (never a float in D1)', () => eq(safeQuota(10.9), 10));
await t('04 zero boundary stays zero', () => eq(safeQuota(0), 0));
await t('05 negative credit clamps to zero, never a negative wallet', () => eq(safeQuota(-42), 0));
await t('06 NaN becomes zero instead of poisoning an UPDATE', () => eq(safeQuota(NaN), 0));
await t('07 +Infinity saturates at MaxWalletQuota', () => eq(safeQuota(Infinity), MAX_WALLET_QUOTA));
await t('08 -Infinity clamps to zero', () => eq(safeQuota(-Infinity), 0));
await t('09 null/undefined clamp to zero', () => { eq(safeQuota(null), 0); eq(safeQuota(undefined), 0); });
await t('10 value above the wallet ceiling saturates', () => eq(safeQuota(MAX_WALLET_QUOTA + 100), MAX_WALLET_QUOTA));
await t('11 custom max is honoured', () => eq(safeQuota(999, { max: 100 }), 100));
await t('12 non-numeric object clamps to zero', () => eq(safeQuota({ quota: 5 }), 0));

console.log('safeQuotaSub: checked subtraction');
await t('13 normal deduction returns the new balance', () => eq(safeQuotaSub(100, 40), { ok: true, quota: 60, remaining: 60, deducted: 40 }));
await t('14 exact-balance deduction leaves zero', () => eq(safeQuotaSub(50, 50), { ok: true, quota: 0, remaining: 0, deducted: 50 }));
await t('15 insufficient balance is refused, balance untouched', () => eq(safeQuotaSub(10, 40), { ok: false, quota: 10, remaining: 10, deducted: 0, reason: QUOTA_REASON.INSUFFICIENT }));
await t('16 zero-cost deduction is a no-op success', () => eq(safeQuotaSub(7, 0), { ok: true, quota: 7, remaining: 7, deducted: 0 }));
await t('17 negative cost is rejected (never becomes a refund)', () => eq(safeQuotaSub(100, -1).reason, QUOTA_REASON.INVALID_AMOUNT));
await t('18 NaN cost is rejected', () => eq(safeQuotaSub(100, NaN).reason, QUOTA_REASON.INVALID_AMOUNT));
await t('19 negative current balance is treated as empty', () => eq(safeQuotaSub(-5, 1), { ok: false, quota: 0, remaining: 0, deducted: 0, reason: QUOTA_REASON.INSUFFICIENT }));
await t('20 fractional cost truncates before comparison', () => eq(safeQuotaSub(10, 3.9), { ok: true, quota: 7, remaining: 7, deducted: 3 }));
await t('21 cost beyond the wallet ceiling is rejected', () => eq(safeQuotaSub(MAX_WALLET_QUOTA, MAX_WALLET_QUOTA + 1).reason, QUOTA_REASON.INVALID_AMOUNT));
await t('22 sequential deductions stop at zero', () => {
  let q = 25;
  for (let i = 0; i < 10; i++) { const r = safeQuotaSub(q, 5); if (!r.ok) break; q = r.quota; }
  eq(q, 0);
});
await t('23 refusal never mutates the supplied balance', () => {
  const balance = { quota: 10 };
  const r = safeQuotaSub(balance.quota, 99);
  eq(balance.quota, 10); eq(r.quota, 10); eq(r.ok, false);
});

console.log('safeQuotaAdd: wallet ceiling check');
await t('24 normal credit adds to the balance', () => eq(safeQuotaAdd(100, 25), { ok: true, quota: 125, added: 25 }));
await t('25 credit past MaxWalletQuota is refused', () => eq(safeQuotaAdd(MAX_WALLET_QUOTA, 1).reason, QUOTA_REASON.OVERFLOW));
await t('26 negative credit is refused', () => eq(safeQuotaAdd(100, -1).reason, QUOTA_REASON.INVALID_AMOUNT));

console.log('adminQuotaChange: 041b admin grants / debits');
await t('27 admin grant applies a positive delta', () => eq(adminQuotaChange(100, 25), { ok: true, quota: 125, applied: 25 }));
await t('28 admin debit uses checked subtraction', () => eq(adminQuotaChange(100, -25), { ok: true, quota: 75, applied: -25 }));
await t('29 admin debit below zero is refused', () => eq(adminQuotaChange(10, -25), { ok: false, quota: 10, applied: 0, reason: QUOTA_REASON.INSUFFICIENT }));
await t('30 admin grant saturates at MaxWalletQuota', () => eq(adminQuotaChange(MAX_WALLET_QUOTA, 10), { ok: true, quota: MAX_WALLET_QUOTA, applied: 0, reason: QUOTA_REASON.OVERFLOW }));
await t('31 non-finite admin delta never writes NaN', () => eq(adminQuotaChange(10, NaN), { ok: false, quota: 10, applied: 0, reason: QUOTA_REASON.INVALID_AMOUNT }));

console.log('deductUserQuota: atomic D1 debit');
await t('32 atomic debit updates the row once', async () => {
  const DB = makeDB();
  const r = await deductUserQuota(DB, 1, 30, { now: 100 });
  eq(r, { ok: true, quota: 0, remaining: 0, deducted: 30, found: true });
  const row = DB.raw.prepare('SELECT quota, updated_at FROM users WHERE id = 1').get();
  eq([row.quota, row.updated_at], [70, 100]);
});
await t('33 atomic insufficient debit leaves the row unchanged', async () => {
  const DB = makeDB();
  const r = await deductUserQuota(DB, 3, 8);
  eq(r.ok, false); eq(r.reason, QUOTA_REASON.INSUFFICIENT);
  eq(DB.raw.prepare('SELECT quota FROM users WHERE id = 3').get().quota, 7);
});
await t('34 concurrent debits never overspend', async () => {
  const DB = makeDB();
  const results = await Promise.all(Array.from({ length: 20 }, () => deductUserQuota(DB, 1, 10)));
  eq(results.filter((r) => r.ok).length, 10);
  eq(results.filter((r) => r.reason === QUOTA_REASON.INSUFFICIENT).length, 10);
  eq(DB.raw.prepare('SELECT quota FROM users WHERE id = 1').get().quota, 0);
});

console.log('GAP-041 admin paths: add / subtract / override + ceiling boundaries');
await t('35 exact-ceiling credit is accepted without overflow reason', () => {
  eq(safeQuotaAdd(MAX_WALLET_QUOTA - 10, 10), { ok: true, quota: MAX_WALLET_QUOTA, added: 10 });
});
await t('36 saturating credit writes only the remaining room', () => {
  eq(safeQuotaAdd(MAX_WALLET_QUOTA - 10, 25, { saturate: true }),
    { ok: true, quota: MAX_WALLET_QUOTA, added: 10, reason: QUOTA_REASON.OVERFLOW });
});
await t('37 admin add uses the same saturation and reports applied quota', () => {
  eq(adminQuotaChange(MAX_WALLET_QUOTA - 3, 99),
    { ok: true, quota: MAX_WALLET_QUOTA, applied: 3, reason: QUOTA_REASON.OVERFLOW });
});
await t('38 admin subtract at the exact balance leaves zero', () => {
  eq(adminQuotaChange(25, -25), { ok: true, quota: 0, applied: -25 });
});
await t('39 admin subtract underflow never writes a negative wallet', () => {
  eq(adminQuotaChange(24, -25),
    { ok: false, quota: 24, applied: 0, reason: QUOTA_REASON.INSUFFICIENT });
});
await t('40 admin override clamps an oversized absolute value', () => {
  eq(adminQuotaChange(10, MAX_WALLET_QUOTA + 1000, { mode: 'override' }),
    { ok: true, quota: MAX_WALLET_QUOTA, applied: MAX_WALLET_QUOTA - 10, reason: QUOTA_REASON.OVERFLOW });
});
await t('41 admin override of a negative value clamps to zero', () => {
  eq(adminQuotaChange(50, -999, { mode: 'override' }),
    { ok: true, quota: 0, applied: -50, reason: QUOTA_REASON.INVALID_AMOUNT });
});
await t('42 admin override of an in-range value is exact', () => {
  eq(adminQuotaChange(50, 777, { mode: 'override' }), { ok: true, quota: 777, applied: 727 });
});
await t('43 signed deltas keep their sign and cannot wrap', () => {
  eq(safeQuotaSigned(-40), -40);
  eq(safeQuotaSigned(MAX_WALLET_QUOTA + 10), MAX_WALLET_QUOTA);
  eq(safeQuotaSigned(-MAX_WALLET_QUOTA - 10), -MAX_WALLET_QUOTA);
  eq(safeQuotaSigned('bad'), 0);
});
await t('44 atomic SQL credit saturates in SQLite just like safeQuotaAdd', async () => {
  const DB = makeDB();
  DB.raw.prepare(
    `UPDATE users SET quota = ${saturatingAddColumn('quota')} WHERE id = ?`
  ).run(MAX_WALLET_QUOTA - 5, 1);
  const row = DB.raw.prepare('SELECT quota FROM users WHERE id = 1').get();
  eq(row.quota, MAX_WALLET_QUOTA);
});

console.log(`\n${pass}/${pass + fail} passed`);
if (fail) process.exit(1);
