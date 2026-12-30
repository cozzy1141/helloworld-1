// newapi · iteration E · wallet top-up pricing, orders and crediting.
//
// Port of upstream model/topup.go + controller/topup.go @ 185e1e5:
//
//   charge    getPayMoney  = amount × Price × TopUpGroupRatio[group] × discount
//             (AmountDiscount[amount]); only the epay/`amount` preview path
//             applies Price and the discount, Stripe charges
//             amount × StripeUnitPrice × ratio × discount.
//   credit    epay / waffo / waffo_pancake: Amount  × QuotaPerUnit
//             stripe:                          Money   × QuotaPerUnit
//             creem:                           Amount  (already credits)
//   order     topups(trade_no unique); pending → success | expired | failed.
//             Completion is a CAS on status=USER PENDING, so a callback replayed
//             any number of times credits exactly once, and a wallet ceiling
//             check (quota <= MAX_QUOTA - credited) runs in the same UPDATE.
//   log       type 1 (LogTypeTopup) with the upstream message text.

import { nowSec, toInt, str, likeContains, parsePagination } from './util.js';
import { safeQuota, MAX_WALLET_QUOTA as SAFE_WALLET_QUOTA } from './safe_quota.js';

export const ORDER_PENDING = 'pending';
export const ORDER_SUCCESS = 'success';
export const ORDER_EXPIRED = 'expired';
export const ORDER_FAILED = 'failed';

export const PROVIDERS = Object.freeze(['epay', 'stripe', 'creem', 'waffo', 'waffo_pancake', 'balance', 'admin']);
// Wallet ceiling (upstream common.MaxWalletQuota is 2^53-1 shaped; D1 stores an
// int64, so cap at Number.MAX_SAFE_INTEGER minus any single credit).
export const MAX_WALLET_QUOTA = Number.MAX_SAFE_INTEGER;

export function topUpQuota(provider, order, { quotaPerUnit = 500000 } = {}) {
  const qpu = Number(quotaPerUnit);
  if (!(qpu > 0)) throw new Error('QuotaPerUnit misconfigured');
  let quota;
  if (provider === 'stripe') quota = Math.round(Number(order.money) * qpu);
  else if (provider === 'creem') quota = Math.trunc(Number(order.amount));
  else quota = Math.trunc(Number(order.amount)) * qpu;
  // GAP-041a: every credit crosses the same saturation boundary as upstream
  // WalletQuotaFromDecimalStrict; never hand a NaN/oversized value to D1.
  const v = safeQuota(quota, { max: SAFE_WALLET_QUOTA });
  if (v <= 0) throw new Error('充值额度无效');
  return v;
}

// getPayMoney (epay path). `discount` is AmountDiscount[amount] when present.
export function epayPayMoney(amount, { price = 7.3, groupRatio = 1, discount = 1 } = {}) {
  const a = Number(amount);
  const ratio = Number(groupRatio) > 0 ? Number(groupRatio) : 1;
  const pr = Number.isFinite(Number(price)) ? Number(price) : 7.3;
  const d = Number(discount) > 0 ? Number(discount) : 1;
  return a * pr * ratio * d;
}

export function stripePayMoney(amount, { unitPrice = 1, groupRatio = 1, discount = 1 } = {}) {
  return Number(amount) * unitPrice * (Number(groupRatio) > 0 ? Number(groupRatio) : 1) * (Number(discount) > 0 ? Number(discount) : 1);
}

// Two decimals like Go's strconv.FormatFloat(v, 'f', 2, 64).
export function formatMoney(v) { return Number(v).toFixed(2); }

// ---- order rows ----

export function topUpFromRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id), user_id: Number(row.user_id), amount: Number(row.amount), money: Number(row.money),
    trade_no: row.trade_no, payment_method: row.payment_method || '', payment_provider: row.payment_provider || '',
    create_time: Number(row.create_time), complete_time: Number(row.complete_time), status: row.status,
  };
}

export async function getTopUpByTradeNo(DB, tradeNo) {
  if (!tradeNo) return null;
  return topUpFromRow(await DB.prepare('SELECT * FROM topups WHERE trade_no = ?').bind(String(tradeNo)).first());
}

// Insert a pending order. Trade numbers are ours (server generated), so a
// collision is a bug: ON CONFLICT DO NOTHING + 0 changes surfaces it.
export async function createTopUp(DB, { userId, amount, money, tradeNo, paymentMethod, paymentProvider, now = nowSec() }) {
  const r = await DB.prepare(
    `INSERT INTO topups (user_id, amount, money, trade_no, payment_method, payment_provider, create_time, complete_time, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?) ON CONFLICT(trade_no) DO NOTHING`
  ).bind(userId, toInt(amount), Number(money) || 0, tradeNo, str(paymentMethod, 50), str(paymentProvider, 50), now, ORDER_PENDING).run();
  if ((r.meta?.changes ?? 0) === 0) throw new Error('订单号冲突');
  return getTopUpByTradeNo(DB, tradeNo);
}

// Credit once: CAS pending→success plus the ceiling predicate; then add quota.
// Returns {ok, alreadyDone} or {ok:false, reason}.
export async function completeTopUp(DB, tradeNo, { expectedProvider = '', actualPaymentMethod = '', quotaPerUnit = 500000, now = nowSec(), adminUserId = 0 } = {}) {
  const order = await getTopUpByTradeNo(DB, tradeNo);
  if (!order) return { ok: false, reason: 'not-found', error: '充值订单不存在' };
  if (expectedProvider && order.payment_provider !== expectedProvider) return { ok: false, reason: 'provider-mismatch', error: '支付渠道不匹配' };
  if (order.status === ORDER_SUCCESS) return { ok: true, alreadyDone: true, order };
  if (order.status !== ORDER_PENDING) return { ok: false, reason: 'status-invalid', error: '订单状态无效' };
  let quota;
  try { quota = topUpQuota(order.payment_provider, order, { quotaPerUnit }); } catch (e) { return { ok: false, reason: 'bad-quota', error: e.message }; }
  const maxCurrent = safeQuota(MAX_WALLET_QUOTA - quota);
  if (maxCurrent < 0 || maxCurrent < MAX_WALLET_QUOTA - quota) {
    return { ok: false, reason: 'bad-quota', error: '充值额度超出可表示范围' };
  }
  // supplier is the endpoint that completed the order (admin completes keep
  // their gateway), stored in payment_method only when it differs.
  const method = actualPaymentMethod && actualPaymentMethod !== order.payment_method ? actualPaymentMethod : '';
  const r = await DB.prepare(
    `UPDATE topups SET status = ?, complete_time = ?,
       payment_method = CASE WHEN ? <> '' THEN ? ELSE payment_method END
     WHERE trade_no = ? AND status = ?`
  ).bind(ORDER_SUCCESS, now, method, method, tradeNo, ORDER_PENDING).run();
  if ((r.meta?.changes ?? 0) === 0) {
    const again = await getTopUpByTradeNo(DB, tradeNo);
    return again?.status === ORDER_SUCCESS ? { ok: true, alreadyDone: true, order: again } : { ok: false, reason: 'conflict' };
  }
  const credit = await DB.prepare(
    'UPDATE users SET quota = quota + ?, updated_at = ? WHERE id = ? AND quota <= ?'
  ).bind(quota, now, order.user_id, maxCurrent).run();
  if ((credit.meta?.changes ?? 0) === 0) {
    // Revert so a retry after the wallet is spent can still settle.
    await DB.prepare('UPDATE topups SET status = ?, complete_time = 0 WHERE trade_no = ? AND status = ?')
      .bind(ORDER_PENDING, tradeNo, ORDER_SUCCESS).run();
    return { ok: false, reason: 'wallet-limit', error: '钱包额度超出上限' };
  }
  return { ok: true, quota, order: { ...order, status: ORDER_SUCCESS }, adminUserId };
}

export async function markTopUpStatus(DB, tradeNo, { expectedProvider = '', status, now = nowSec() }) {
  const order = await getTopUpByTradeNo(DB, tradeNo);
  if (!order) return { ok: false, reason: 'not-found' };
  if (expectedProvider && order.payment_provider !== expectedProvider) return { ok: false, reason: 'provider-mismatch' };
  if (order.status !== ORDER_PENDING) return { ok: true, noop: true };
  await DB.prepare('UPDATE topups SET status = ?, complete_time = ? WHERE trade_no = ? AND status = ?')
    .bind(status, now, tradeNo, ORDER_PENDING).run();
  return { ok: true };
}

// Upstream GET /api/user/topup/self: only the last 30 days, newest first,
// rendered as the common PageInfo envelope {page, page_size, total, items}.
export const TOPUP_QUERY_WINDOW = 30 * 86400;

export async function listUserTopUps(DB, userId, url, { now = nowSec(), window = TOPUP_QUERY_WINDOW } = {}) {
  const pageInfo = parsePagination(url);
  const cutoff = now - window;
  const keyword = String(url?.searchParams?.get('keyword') || '').trim();
  let where = 'user_id = ? AND create_time >= ?';
  const args = [userId, cutoff];
  if (keyword) { where += " AND trade_no LIKE ? ESCAPE '!'"; args.push(likeContains(keyword)); }
  const total = await DB.prepare(`SELECT COUNT(*) AS n FROM topups WHERE ${where}`).bind(...args).first();
  const rows = await DB.prepare(`SELECT * FROM topups WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .bind(...args, pageInfo.page_size, pageInfo.offset).all();
  return { page: pageInfo.page, page_size: pageInfo.page_size, total: Number(total?.n || 0), items: (rows.results || []).map(topUpFromRow) };
}

// Upstream admin GET /api/user/topup: every order, no time window. Optional
// filters: keyword (trade no), status, payment_provider, user_id.
export async function listAllTopUps(DB, url, { maxCount = 10000 } = {}) {
  const pageInfo = parsePagination(url);
  const qp = url?.searchParams;
  const conds = [];
  const args = [];
  const keyword = String(qp?.get('keyword') || '').trim();
  if (keyword) { conds.push("trade_no LIKE ? ESCAPE '!'"); args.push(likeContains(keyword)); }
  const status = String(qp?.get('status') || '').trim();
  if ([ORDER_PENDING, ORDER_SUCCESS, ORDER_EXPIRED, ORDER_FAILED].includes(status)) { conds.push('status = ?'); args.push(status); }
  const provider = String(qp?.get('payment_provider') || '').trim();
  if (PROVIDERS.includes(provider)) { conds.push('payment_provider = ?'); args.push(provider); }
  const userId = toInt(qp?.get('user_id'));
  if (userId > 0) { conds.push('user_id = ?'); args.push(userId); }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const total = await DB.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM topups ${where} LIMIT ?)`)
    .bind(...args, maxCount).first();
  const rows = await DB.prepare(`SELECT * FROM topups ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .bind(...args, pageInfo.page_size, pageInfo.offset).all();
  const byProvider = await DB.prepare(
    `SELECT payment_provider, status, COUNT(*) AS n, SUM(money) AS money FROM topups GROUP BY payment_provider, status`
  ).all();
  return {
    page: pageInfo.page, page_size: pageInfo.page_size, total: Number(total?.n || 0),
    items: (rows.results || []).map(topUpFromRow),
    stats: (byProvider.results || []).map((r) => ({ payment_provider: r.payment_provider, status: r.status, count: Number(r.n), money: Number(r.money) || 0 })),
  };
}
