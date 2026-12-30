// newapi · GAP-041a · safe quota arithmetic.
//
// Upstream reference (`QuantumNous/new-api @ 185e1e5`):
//   common/quota_math.go      MaxWalletQuota = 1<<53-1, saturation policy,
//                             WalletQuotaFromDecimalStrict rejects out-of-range
//   model/quota_reserve.go    reserveUserQuotaDB: UPDATE ... WHERE quota >= ?
//                             TryReserveUserQuota: quota < 0 -> error, 0 -> true
//   model/topup.go            wallet credit <= MaxWalletQuota
//
// The Cloudflare build stores wallet quota in D1 as an int64, but JS numbers
// are exact integers only up to 2^53-1. Every quota that crosses a billing
// boundary is therefore normalised here (saturation for credit/preview values)
// or checked with a conditional UPDATE (debits), so a balance can never be
// credited past the representable ceiling or debited below zero.
//
// No dependency on D1 or on the rest of src/billing/*: this module is pure
// except for `deductUserQuota`, which only needs a D1-like `prepare()`.

// Upstream common.MaxWalletQuota (1<<53 - 1 === Number.MAX_SAFE_INTEGER).
export const MAX_WALLET_QUOTA = Number.MAX_SAFE_INTEGER;

export const QUOTA_REASON = Object.freeze({
  INSUFFICIENT: 'insufficient',
  INVALID_AMOUNT: 'invalid-amount',
  OVERFLOW: 'overflow',
  NOT_FOUND: 'not-found',
});

function boundedMax(max) {
  const m = Number(max);
  return Number.isFinite(m) && m >= 0 ? Math.min(Math.floor(m), MAX_WALLET_QUOTA) : MAX_WALLET_QUOTA;
}

function boundedMin(min, max) {
  const m = Number(min);
  const floor = Number.isFinite(m) ? Math.ceil(m) : 0;
  return Math.max(0, Math.min(floor, max));
}

// Saturating normalisation of a quota value. Non-finite / non-numeric input
// becomes `min` (never NaN), negatives clamp to `min`, and values past `max`
// clamp to `max`. This is the local counterpart of upstream's
// saturateQuota / WalletQuotaFromDecimalStrict boundary handling.
export function safeQuota(value, { min = 0, max = MAX_WALLET_QUOTA } = {}) {
  const ceiling = boundedMax(max);
  const floor = boundedMin(min, ceiling);
  const raw = Number(value);
  if (!Number.isFinite(raw)) return raw === Infinity ? ceiling : floor;
  const n = Math.trunc(raw);
  if (n < floor) return floor;
  if (n > ceiling) return ceiling;
  return n;
}

// Signed deltas (settlement refunds, manual debits) must keep their sign:
// passing a negative delta through safeQuota() would silently turn a refund
// into a zero. Non-finite input becomes 0 so it can never poison an UPDATE.
export function safeQuotaSigned(value, { max = MAX_WALLET_QUOTA } = {}) {
  const ceiling = boundedMax(max);
  const raw = Number(value);
  if (!Number.isFinite(raw)) return 0;
  const n = Math.trunc(raw);
  if (n > ceiling) return ceiling;
  if (n < -ceiling) return -ceiling;
  return n;
}

// Atomic SQL counterpart of safeQuotaAdd for hot D1 write paths that must not
// pay for a read: `UPDATE users SET quota = MIN(<ceiling>, quota + ?)`. Only
// the column identifier is interpolated (validated below); the ceiling is a
// plain integer literal derived from boundedMax().
export function saturatingAddColumn(column, { max = MAX_WALLET_QUOTA } = {}) {
  const name = String(column);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new TypeError('saturatingAddColumn: invalid column');
  return `MIN(${boundedMax(max)}, ${name} + ?)`;
}

function amountOf(amount, ceiling) {
  const raw = Number(amount);
  if (!Number.isFinite(raw)) return null;
  const n = Math.trunc(raw);
  // Negative costs are always a programming error: unlike a credit, a debit
  // must never be saturated into a "refund" (upstream TryReserveUserQuota).
  if (n < 0 || n > ceiling) return null;
  return n;
}

function result(ok, quota, amount, reason) {
  return { ok, quota, remaining: quota, deducted: ok ? amount : 0, ...(reason ? { reason } : {}) };
}

// Pure subtraction against a known balance. Returns a result object rather
// than a bare number so callers cannot mistake a refusal for a zero charge.
//   safeQuotaSub(100, 40) -> { ok: true, quota: 60, remaining: 60, deducted: 40 }
//   safeQuotaSub(10, 40)  -> { ok: false, quota: 10, remaining: 10, deducted: 0,
//                              reason: 'insufficient' }
export function safeQuotaSub(balance, amount, { max = MAX_WALLET_QUOTA } = {}) {
  const ceiling = boundedMax(max);
  const cost = amountOf(amount, ceiling);
  if (cost === null) return result(false, safeQuota(balance, { max: ceiling }), 0, QUOTA_REASON.INVALID_AMOUNT);
  const current = safeQuota(balance, { max: ceiling });
  if (cost === 0) return result(true, current, 0);
  if (current < cost) return result(false, current, 0, QUOTA_REASON.INSUFFICIENT);
  return result(true, current - cost, cost);
}

// Pure addition, used by admin/manual top-up code to check the wallet ceiling
// before it writes. Upstream `ValidateWalletQuota` rejects > MaxWalletQuota.
// `saturate: true` is the admin/credit variant: instead of refusing the write
// it credits only the remaining room and reports OVERFLOW (the local
// counterpart of upstream saturateQuotaBounded at MaxWalletQuota).
export function safeQuotaAdd(balance, amount, { max = MAX_WALLET_QUOTA, saturate = false } = {}) {
  const ceiling = boundedMax(max);
  const raw = Number(amount);
  if (!Number.isFinite(raw) || Math.trunc(raw) < 0) {
    return { ok: false, quota: safeQuota(balance, { max: ceiling }), added: 0, reason: QUOTA_REASON.INVALID_AMOUNT };
  }
  const add = Math.trunc(raw);
  const current = safeQuota(balance, { max: ceiling });
  const room = ceiling - current;
  if (add > room) {
    return saturate
      ? { ok: true, quota: ceiling, added: room, reason: QUOTA_REASON.OVERFLOW }
      : { ok: false, quota: current, added: 0, reason: QUOTA_REASON.OVERFLOW };
  }
  return { ok: true, quota: current + add, added: add };
}

// GAP-041b: the shape used by admin quota-changing paths. A positive delta
// is a grant (saturating at the wallet ceiling, like safeQuota); a negative
// delta is a debit and must pass the checked safeQuotaSub. `applied` is the
// signed amount actually written, so callers can log the real change instead
// of the requested one.
export function adminQuotaChange(balance, change, { max = MAX_WALLET_QUOTA, mode = 'delta' } = {}) {
  const ceiling = boundedMax(max);
  const current = safeQuota(balance, { max: ceiling });
  const raw = Number(change);
  if (!Number.isFinite(raw)) {
    return { ok: false, quota: current, applied: 0, reason: QUOTA_REASON.INVALID_AMOUNT };
  }
  const delta = Math.trunc(raw);
  if (mode === 'override') {
    // Upstream AdjustUserQuota validates an absolute value with
    // WalletQuotaFromDecimalStrict. Locally an out-of-range value is
    // saturated (never a wrapped/unsafe integer); a negative value clamps to
    // the zero-floor wallet.
    const quota = safeQuota(delta, { max: ceiling });
    const reason = delta > ceiling ? QUOTA_REASON.OVERFLOW
      : delta < 0 ? QUOTA_REASON.INVALID_AMOUNT : null;
    return { ok: true, quota, applied: quota - current, ...(reason ? { reason } : {}) };
  }
  if (delta >= 0) {
    const credit = safeQuotaAdd(current, delta, { max: ceiling, saturate: true });
    return {
      ok: true, quota: credit.quota, applied: credit.added,
      ...(credit.reason ? { reason: credit.reason } : {}),
    };
  }
  const debit = safeQuotaSub(current, -delta, { max: ceiling });
  return debit.ok
    ? { ok: true, quota: debit.quota, applied: -debit.deducted }
    : { ok: false, quota: debit.quota, applied: 0, reason: debit.reason };
}

// Atomic D1 debit. `UPDATE users SET quota = quota - ? WHERE id = ? AND quota >= ?`
// is the exact local equivalent of upstream reserveUserQuotaDB; concurrent
// callers cannot all pass the check and overspend. Returns the same result
// shape as safeQuotaSub (`reason: 'not-found'` when the row does not exist).
export async function deductUserQuota(DB, userId, amount, { max = MAX_WALLET_QUOTA, now = 0, table = 'users' } = {}) {
  const ceiling = boundedMax(max);
  const cost = amountOf(amount, ceiling);
  if (cost === null) {
    return { ...result(false, 0, 0, QUOTA_REASON.INVALID_AMOUNT), found: false };
  }
  if (cost === 0) return { ...result(true, 0, 0), found: true };
  if (!DB || typeof DB.prepare !== 'function') throw new TypeError('deductUserQuota needs a D1 database');
  // Only the fixed, internal table name is interpolated; userId/cost are bound.
  if (table !== 'users') throw new TypeError('deductUserQuota: unsupported table');
  const sql = now
    ? `UPDATE ${table} SET quota = quota - ?, updated_at = ? WHERE id = ? AND quota >= ?`
    : `UPDATE ${table} SET quota = quota - ? WHERE id = ? AND quota >= ?`;
  const stmt = DB.prepare(sql);
  const r = now
    ? await stmt.bind(cost, Math.trunc(Number(now)) || 0, Number(userId), cost).run()
    : await stmt.bind(cost, Number(userId), cost).run();
  if ((r.meta?.changes ?? 0) > 0) {
    return { ...result(true, 0, cost), found: true };
  }
  const row = await DB.prepare(`SELECT quota FROM ${table} WHERE id = ?`).bind(Number(userId)).first();
  if (!row) return { ...result(false, 0, 0, QUOTA_REASON.NOT_FOUND), found: false };
  return { ...result(false, safeQuota(row.quota, { max: ceiling }), 0, QUOTA_REASON.INSUFFICIENT), found: true };
}
