// newapi · iteration E · subscription plans, user subscriptions and orders.
//
// Faithful port of upstream model/subscription.go @ 185e1e5:
//   * duration units year/month/day/hour/custom with Go AddDate semantics for
//     months/years (clamped to the month's last day);
//   * reset periods daily/weekly(Mon 00:00 UTC)/monthly(1st 00:00 UTC)/custom;
//     "next reset beyond end_time" means "no reset";
//   * purchase limit per user (counts every subscription of the plan,
//     including expired ones — upstream CountUserSubscriptionsByPlan);
//   * upgrade_group applied on purchase (prev group remembered), explicit
//     downgrade_group or the previous group restored on expiry/invalidation;
//   * balance purchases charge ceil(price × QuotaPerUnit) from the wallet and
//     write a completed "balance" order + log (PurchaseSubscriptionWithBalance);
//   * order completion is idempotent and provider-guarded
//     (CompleteSubscriptionOrder + upsertSubscriptionTopUpTx);
//   * maintenance: ExpireDueSubscriptions + ResetDueSubscriptions
//     (service/subscription_reset_task.go ticks every minute upstream; here the
//     same routine runs from the cron trigger and the internal maintenance
//     endpoint).
//
// Concurrency: D1 has no SELECT ... FOR UPDATE. Every state transition is a
// conditional UPDATE (compare-and-swap on status) so duplicate callbacks and
// parallel Workers can never apply it twice; the "lock the user row" that
// upstream uses to serialise purchase-limit checks is replaced by checking the
// limit and inserting inside one D1 batch, then re-checking.

import { nowSec, toInt, str, isPlainObject, BillingError, randomHex } from './util.js';
import { safeQuota, saturatingAddColumn } from './safe_quota.js';
import { targetGroupAfterEnd, lastTransitionRow } from './subscription_group.js';

export const DURATION_UNITS = Object.freeze(['year', 'month', 'day', 'hour', 'custom']);
export const RESET_PERIODS = Object.freeze(['never', 'daily', 'weekly', 'monthly', 'custom']);
export const SUB_STATUS_ACTIVE = 'active';
export const SUB_STATUS_EXPIRED = 'expired';
export const SUB_STATUS_CANCELLED = 'cancelled';
export const ORDER_PENDING = 'pending';
export const ORDER_SUCCESS = 'success';
export const ORDER_EXPIRED = 'expired';
export const ORDER_FAILED = 'failed';
export const SOURCE_BALANCE = 'balance';
export const SOURCE_ADMIN = 'admin';
export const SOURCE_ORDER = 'order';
export const PROVIDER_BALANCE = 'balance';

// ---- time arithmetic (Go time.AddDate semantics, UTC) ----

function daysInMonth(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }

export function addMonths(ts, months) {
  const d = new Date(ts * 1000);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const total = y * 12 + m + months;
  const ny = Math.floor(total / 12);
  const nm = total - ny * 12;
  const day = Math.min(d.getUTCDate(), daysInMonth(ny, nm + 1));
  return Math.floor(Date.UTC(ny, nm, day, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()) / 1000);
}

export function calcPlanEndTime(startSec, plan) {
  const unit = String(plan?.duration_unit || 'month');
  const value = toInt(plan?.duration_value);
  if (value <= 0 && unit !== 'custom') throw new BillingError('订阅时长必须大于 0');
  switch (unit) {
    case 'year': return addMonths(startSec, 12 * value);
    case 'month': return addMonths(startSec, value);
    case 'day': return startSec + value * 86400;
    case 'hour': return startSec + value * 3600;
    case 'custom': {
      const s = toInt(plan?.custom_seconds);
      if (s <= 0) throw new BillingError('自定义时长必须大于 0 秒');
      return startSec + s;
    }
    default: throw new BillingError(`无效的时长单位: ${unit}`);
  }
}

export function normalizeResetPeriod(period) {
  const p = String(period ?? '').trim();
  return RESET_PERIODS.includes(p) && p !== 'never' ? p : 'never';
}

export function calcNextResetTime(baseSec, plan, endSec) {
  const period = normalizeResetPeriod(plan?.quota_reset_period);
  if (period === 'never') return 0;
  const d = new Date(baseSec * 1000);
  let next;
  if (period === 'daily') {
    next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  } else if (period === 'weekly') {
    // Upstream: weekday Sunday=0 is mapped to 7, next Monday 00:00.
    let wd = d.getUTCDay();
    if (wd === 0) wd = 7;
    next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + (8 - wd));
  } else if (period === 'monthly') {
    next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  } else {
    const s = toInt(plan?.quota_reset_custom_seconds);
    if (s <= 0) return 0;
    next = (baseSec + s) * 1000; // already epoch seconds
  }
  const nextSec = Math.floor(next / 1000);
  if (endSec > 0 && nextSec > endSec) return 0;
  return nextSec;
}

// ---- plan validation / serialisation (controller/subscription.go) ----

function optionalBool(v) {
  if (v === undefined || v === null) return -1;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v === 1 || v === 0) return v;
  return -1;
}

export function planFromRow(row) {
  if (!row) return null;
  const ob = (v) => (Number(v) === -1 ? null : Number(v) === 1);
  return {
    id: Number(row.id),
    title: row.title,
    subtitle: row.subtitle || '',
    price_amount: Number(row.price_amount),
    currency: row.currency || 'USD',
    duration_unit: row.duration_unit,
    duration_value: Number(row.duration_value),
    custom_seconds: Number(row.custom_seconds),
    enabled: Number(row.enabled) === 1,
    sort_order: Number(row.sort_order),
    allow_balance_pay: ob(row.allow_balance_pay),
    allow_wallet_overflow: ob(row.allow_wallet_overflow),
    stripe_price_id: row.stripe_price_id || '',
    creem_product_id: row.creem_product_id || '',
    waffo_pancake_product_id: row.waffo_pancake_product_id || '',
    max_purchase_per_user: Number(row.max_purchase_per_user),
    upgrade_group: row.upgrade_group || '',
    downgrade_group: row.downgrade_group || '',
    total_amount: Number(row.total_amount),
    quota_reset_period: row.quota_reset_period || 'never',
    quota_reset_custom_seconds: Number(row.quota_reset_custom_seconds),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

// Normalise + validate the admin request body {plan: {...}}. Mirrors the checks
// in AdminCreateSubscriptionPlan / AdminUpdateSubscriptionPlan.
export function normalizePlanInput(input, { knownGroups } = {}) {
  if (!isPlainObject(input)) throw new BillingError('参数错误');
  const title = str(input.title, 128).trim();
  if (!title) throw new BillingError('订阅计划标题不能为空');
  const price = Number(input.price_amount ?? 0);
  if (!Number.isFinite(price)) throw new BillingError('价格无效');
  if (price < 0) throw new BillingError('价格不能为负数');
  if (price > 9999) throw new BillingError('价格不能超过 9999');
  let durationUnit = str(input.duration_unit || 'month', 16);
  if (!DURATION_UNITS.includes(durationUnit)) durationUnit = 'month';
  let durationValue = toInt(input.duration_value);
  if (durationValue <= 0 && durationUnit !== 'custom') durationValue = 1;
  if (durationUnit === 'custom' && toInt(input.custom_seconds) <= 0) throw new BillingError('自定义时长必须大于 0 秒');
  const maxPerUser = toInt(input.max_purchase_per_user);
  if (maxPerUser < 0) throw new BillingError('购买次数上限不能为负数');
  const total = toInt(input.total_amount);
  if (total < 0) throw new BillingError('总额度不能为负数');
  const checkGroup = (g, what) => {
    const name = str(g, 64).trim();
    if (!name) return '';
    if (knownGroups && !Object.prototype.hasOwnProperty.call(knownGroups, name)) throw new BillingError(`${what}分组不存在: ${name}`);
    return name;
  };
  const resetPeriod = normalizeResetPeriod(input.quota_reset_period);
  const resetCustom = Math.max(0, toInt(input.quota_reset_custom_seconds));
  if (resetPeriod === 'custom' && resetCustom <= 0) throw new BillingError('自定义重置周期必须大于 0 秒');
  return {
    title,
    subtitle: str(input.subtitle, 255),
    price_amount: price,
    currency: 'USD',
    duration_unit: durationUnit,
    duration_value: durationValue,
    custom_seconds: Math.max(0, toInt(input.custom_seconds)),
    enabled: input.enabled === undefined ? true : !!input.enabled,
    sort_order: toInt(input.sort_order),
    allow_balance_pay: optionalBool(input.allow_balance_pay),
    allow_wallet_overflow: optionalBool(input.allow_wallet_overflow),
    stripe_price_id: str(input.stripe_price_id, 128).trim(),
    creem_product_id: str(input.creem_product_id, 128).trim(),
    waffo_pancake_product_id: str(input.waffo_pancake_product_id, 128).trim(),
    max_purchase_per_user: maxPerUser,
    upgrade_group: checkGroup(input.upgrade_group, '升级'),
    downgrade_group: checkGroup(input.downgrade_group, '降级'),
    total_amount: total,
    quota_reset_period: resetPeriod,
    quota_reset_custom_seconds: resetCustom,
  };
}

export const PLAN_COLUMNS = Object.freeze([
  'title', 'subtitle', 'price_amount', 'currency', 'duration_unit', 'duration_value', 'custom_seconds',
  'enabled', 'sort_order', 'allow_balance_pay', 'allow_wallet_overflow', 'stripe_price_id', 'creem_product_id',
  'waffo_pancake_product_id', 'max_purchase_per_user', 'upgrade_group', 'downgrade_group', 'total_amount',
  'quota_reset_period', 'quota_reset_custom_seconds',
]);

function planColumnValues(p) {
  return PLAN_COLUMNS.map((c) => (c === 'enabled' ? (p.enabled ? 1 : 0) : p[c]));
}

// ---- plan queries ----

export async function listPlans(DB, { enabledOnly = false } = {}) {
  const sql = `SELECT * FROM subscription_plans ${enabledOnly ? 'WHERE enabled = 1' : ''} ORDER BY sort_order DESC, id DESC`;
  const r = await DB.prepare(sql).all();
  return (r.results || []).map(planFromRow);
}

export async function getPlan(DB, id) {
  const pid = toInt(id);
  if (pid <= 0) return null;
  const row = await DB.prepare('SELECT * FROM subscription_plans WHERE id = ?').bind(pid).first();
  return planFromRow(row);
}

export async function createPlan(DB, plan) {
  const ts = nowSec();
  const r = await DB.prepare(
    `INSERT INTO subscription_plans (${PLAN_COLUMNS.join(',')}, created_at, updated_at)
     VALUES (${PLAN_COLUMNS.map(() => '?').join(',')}, ?, ?)`
  ).bind(...planColumnValues(plan), ts, ts).run();
  // D1 reports `last_row_id`, node:sqlite reports `lastInsertRowid`; tolerate
  // both (and fall back to the newest row) so the helper runs in either host.
  const id = r.meta?.last_row_id ?? r.meta?.lastInsertRowid;
  if (id) return getPlan(DB, id);
  const row = await DB.prepare('SELECT * FROM subscription_plans ORDER BY id DESC LIMIT 1').first();
  return planFromRow(row);
}

export async function updatePlan(DB, id, plan) {
  const pid = toInt(id);
  if (pid <= 0) throw new BillingError('无效的 ID', { status: 400 });
  const r = await DB.prepare(
    `UPDATE subscription_plans SET ${PLAN_COLUMNS.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`
  ).bind(...planColumnValues(plan), nowSec(), pid).run();
  if ((r.meta?.changes ?? 0) === 0) {
    if (!(await getPlan(DB, pid))) throw new BillingError('订阅计划不存在', { status: 404 });
  }
  return getPlan(DB, pid);
}

export async function setPlanEnabled(DB, id, enabled) {
  const r = await DB.prepare('UPDATE subscription_plans SET enabled = ?, updated_at = ? WHERE id = ?')
    .bind(enabled ? 1 : 0, nowSec(), toInt(id)).run();
  if ((r.meta?.changes ?? 0) === 0) throw new BillingError('订阅计划不存在', { status: 404 });
}

// ---- user setting: billing preference ----

export const BILLING_PREFERENCES = Object.freeze(['wallet_first', 'subscription_first']);

export function normalizeBillingPreference(v) {
  const s = String(v ?? '').trim();
  return BILLING_PREFERENCES.includes(s) ? s : 'wallet_first';
}

export async function getUserSetting(DB, userId) {
  const row = await DB.prepare('SELECT setting FROM user_settings WHERE user_id = ?').bind(userId).first();
  let obj = {};
  if (row?.setting) { try { obj = JSON.parse(row.setting) || {}; } catch { obj = {}; } }
  return { billing_preference: normalizeBillingPreference(obj.billing_preference) };
}

export async function updateUserSetting(DB, userId, patch) {
  const current = await getUserSetting(DB, userId);
  const next = { ...current, ...patch };
  await DB.prepare(
    'INSERT INTO user_settings (user_id, setting, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET setting = excluded.setting, updated_at = excluded.updated_at'
  ).bind(userId, JSON.stringify(next), nowSec()).run();
  return next;
}

// ---- user subscription views ----

export function subscriptionFromRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    user_id: Number(row.user_id),
    plan_id: Number(row.plan_id),
    amount_total: Number(row.amount_total),
    amount_used: Number(row.amount_used),
    start_time: Number(row.start_time),
    end_time: Number(row.end_time),
    status: row.status,
    source: row.source,
    last_reset_time: Number(row.last_reset_time),
    next_reset_time: Number(row.next_reset_time),
    upgrade_group: row.upgrade_group || '',
    prev_user_group: row.prev_user_group || '',
    downgrade_group: row.downgrade_group || '',
    allow_wallet_overflow: Number(row.allow_wallet_overflow) === 1,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}
const summarize = (rows) => (rows || []).map((r) => ({ subscription: subscriptionFromRow(r) }));

export async function getActiveSubscriptions(DB, userId, now = nowSec()) {
  const r = await DB.prepare(
    `SELECT * FROM user_subscriptions WHERE user_id = ? AND status = ? AND end_time > ? ORDER BY end_time DESC, id DESC`
  ).bind(userId, SUB_STATUS_ACTIVE, now).all();
  return summarize(r.results);
}

export async function getAllUserSubscriptions(DB, userId) {
  const r = await DB.prepare('SELECT * FROM user_subscriptions WHERE user_id = ? ORDER BY end_time DESC, id DESC').bind(userId).all();
  return summarize(r.results);
}

export async function countUserSubscriptionsByPlan(DB, userId, planId) {
  const row = await DB.prepare('SELECT COUNT(*) AS n FROM user_subscriptions WHERE user_id = ? AND plan_id = ?').bind(userId, planId).first();
  return Number(row?.n || 0);
}

// ---- group transitions ----

async function userGroup(DB, userId) {
  const row = await DB.prepare('SELECT group_name FROM users WHERE id = ?').bind(userId).first();
  if (!row) throw new BillingError('用户不存在', { status: 404 });
  return row.group_name || 'default';
}

// Mirrors downgradeUserGroupForSubscriptionTx (pure decision in
// subscription_group.js).
async function downgradeTarget(DB, sub, now) {
  const rows = (await DB.prepare('SELECT * FROM user_subscriptions WHERE user_id = ?').bind(Number(sub.user_id)).all()).results || [];
  const current = await userGroup(DB, sub.user_id);
  const t = targetGroupAfterEnd({ rows, userId: sub.user_id, sub, now, currentGroup: current });
  return t;
}

async function applyGroupDowngrade(DB, sub, now) {
  const target = await downgradeTarget(DB, sub, now);
  if (!target) return '';
  await DB.prepare('UPDATE users SET group_name = ?, updated_at = ? WHERE id = ?').bind(target, now, sub.user_id).run();
  return target;
}

// ---- create a subscription (CreateUserSubscriptionFromPlanTx) ----

async function countAndInsert(DB, userId, plan, row) {
  // D1 batch runs sequentially without interleaving; the pre-check keeps the
  // common case cheap, the post-insert re-check rolls back a race.
  const cnt = await DB.prepare('SELECT COUNT(*) AS n FROM user_subscriptions WHERE user_id = ? AND plan_id = ?')
    .bind(userId, plan.id).first();
  if (plan.max_purchase_per_user > 0 && Number(cnt?.n || 0) >= plan.max_purchase_per_user) {
    throw new BillingError('已达到该订阅计划的购买次数上限');
  }
  const r = await DB.prepare(
    `INSERT INTO user_subscriptions (user_id, plan_id, amount_total, amount_used, start_time, end_time, status, source,
       last_reset_time, next_reset_time, upgrade_group, prev_user_group, downgrade_group, allow_wallet_overflow,
       created_at, updated_at)
     VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(userId, plan.id, plan.total_amount, row.start_time, row.end_time, SUB_STATUS_ACTIVE, row.source,
    row.last_reset_time, row.next_reset_time, row.upgrade_group, row.prev_user_group, row.downgrade_group,
    row.allow_wallet_overflow ? 1 : 0, row.start_time, row.start_time).run();
  const id = r.meta?.last_row_id ?? r.meta?.lastInsertRowid;
  if (plan.max_purchase_per_user > 0) {
    const after = await DB.prepare('SELECT COUNT(*) AS n FROM user_subscriptions WHERE user_id = ? AND plan_id = ?')
      .bind(userId, plan.id).first();
    if (Number(after?.n || 0) > plan.max_purchase_per_user) {
      if (id) await DB.prepare('DELETE FROM user_subscriptions WHERE id = ?').bind(id).run();
      throw new BillingError('已达到该订阅计划的购买次数上限');
    }
  }
  if (id) return id;
  return (await DB.prepare('SELECT id FROM user_subscriptions WHERE user_id = ? AND plan_id = ? ORDER BY id DESC LIMIT 1').bind(userId, plan.id).first())?.id;
}

// Resolves to the new subscription id; throws BillingError on purchase limit.
export async function createUserSubscription(DB, userId, plan, source, now = nowSec()) {
  if (!plan || !plan.id) throw new BillingError('订阅计划不存在', { status: 404 });
  const endTime = calcPlanEndTime(now, plan);
  const nextReset = calcNextResetTime(now, plan, endTime);
  const upgradeGroup = str(plan.upgrade_group, 64).trim();
  let prevGroup = '';
  if (upgradeGroup) {
    const current = await userGroup(DB, userId);
    if (current !== upgradeGroup) {
      prevGroup = current;
      await DB.prepare('UPDATE users SET group_name = ?, updated_at = ? WHERE id = ?').bind(upgradeGroup, now, userId).run();
    }
  }
  const allowOverflow = plan.allow_wallet_overflow === null || plan.allow_wallet_overflow === true;
  let id;
  try {
    id = await countAndInsert(DB, userId, plan, {
      start_time: now, end_time: endTime, source,
      last_reset_time: nextReset > 0 ? now : 0, next_reset_time: nextReset,
      upgrade_group: upgradeGroup, prev_user_group: prevGroup,
      downgrade_group: str(plan.downgrade_group, 64).trim(), allow_wallet_overflow: allowOverflow,
    });
  } catch (e) {
    // Undo the group change made for a subscription that was not created.
    if (prevGroup) await DB.prepare('UPDATE users SET group_name = ? WHERE id = ? AND group_name = ?').bind(prevGroup, userId, upgradeGroup).run();
    throw e;
  }
  // Public return value: the new subscription id (tests and the admin API
  // display it). Upstream callers only need the side effects.
  return id;
}

// ---- balance purchase (PurchaseSubscriptionWithBalance) ----

export function quotaForMoney(priceAmount, quotaPerUnit) {
  const p = Number(priceAmount) || 0;
  if (p <= 0) return 0;
  if (!(quotaPerUnit > 0)) throw new BillingError('额度单位配置错误');
  return Math.ceil(Math.round(p * quotaPerUnit * 1e6) / 1e6);
}

export async function purchaseWithBalance(DB, userId, planId, { quotaPerUnit = 500000, now = nowSec() } = {}) {
  const plan = await getPlan(DB, planId);
  if (!plan) throw new BillingError('订阅计划不存在', { status: 404 });
  if (!plan.enabled) throw new BillingError('订阅计划未启用');
  if (plan.price_amount < 0) throw new BillingError('价格不能为负数');
  if (plan.allow_balance_pay === false) throw new BillingError('该订阅计划不允许使用余额购买');
  // GAP-041: a corrupt price must never turn the debit/refund pair into a
  // non-integer or out-of-range wallet write.
  const required = safeQuota(quotaForMoney(plan.price_amount, quotaPerUnit));
  // Conditional debit: never goes negative even under concurrent purchases.
  const debit = await DB.prepare(
    'UPDATE users SET quota = quota - ?, updated_at = ? WHERE id = ? AND quota >= ?'
  ).bind(required, now, userId, required).run();
  if ((debit.meta?.changes ?? 0) === 0) {
    const u = await DB.prepare('SELECT quota FROM users WHERE id = ?').bind(userId).first();
    if (!u) throw new BillingError('用户不存在', { status: 404 });
    throw new BillingError('余额不足');
  }
  let createdId;
  try {
    createdId = await createUserSubscription(DB, userId, plan, SOURCE_BALANCE, now);
  } catch (e) {
    // Compensating refund: bounded like every other wallet credit.
    await DB.prepare(`UPDATE users SET quota = ${saturatingAddColumn('quota')} WHERE id = ?`)
      .bind(required, userId).run();
    throw e;
  }
  const tradeNo = `SUBBALUSR${userId}NO${randomHex(6)}${Date.now()}`;
  await DB.prepare(
    `INSERT INTO subscription_orders (user_id, plan_id, money, trade_no, payment_method, payment_provider, status, create_time, complete_time, provider_payload)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(userId, plan.id, plan.price_amount, tradeNo, SOURCE_BALANCE, PROVIDER_BALANCE, ORDER_SUCCESS, now, now, `charged_quota=${required}`).run();
  return { plan, order: { trade_no: tradeNo, charged_quota: required }, subscription_id: createdId, charged_quota: required };
}

// ---- orders ----

export function orderFromRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id), user_id: Number(row.user_id), plan_id: Number(row.plan_id),
    money: Number(row.money), trade_no: row.trade_no, payment_method: row.payment_method,
    payment_provider: row.payment_provider, status: row.status, create_time: Number(row.create_time),
    complete_time: Number(row.complete_time), provider_payload: row.provider_payload || '',
  };
}

export async function getOrderByTradeNo(DB, tradeNo) {
  if (!tradeNo) return null;
  return orderFromRow(await DB.prepare('SELECT * FROM subscription_orders WHERE trade_no = ?').bind(String(tradeNo)).first());
}

export async function createOrder(DB, { userId, planId, money, tradeNo, paymentMethod, paymentProvider, now = nowSec() }) {
  await DB.prepare(
    `INSERT INTO subscription_orders (user_id, plan_id, money, trade_no, payment_method, payment_provider, status, create_time, complete_time, provider_payload)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, '')`
  ).bind(userId, planId, Number(money) || 0, tradeNo, paymentMethod || '', paymentProvider || '', ORDER_PENDING, now).run();
  return getOrderByTradeNo(DB, tradeNo);
}

// Idempotent completion. Returns {ok, reason}. Provider guard prevents a
// callback from another gateway completing an order it did not sell.
export async function completeOrder(DB, { tradeNo, provider, paymentMethod = '', providerPayload = '', now = nowSec() }) {
  const order = await getOrderByTradeNo(DB, tradeNo);
  if (!order) return { ok: false, reason: 'not-found' };
  if (provider && order.payment_provider !== provider) return { ok: false, reason: 'provider-mismatch', order };
  if (order.status === ORDER_SUCCESS) return { ok: true, alreadyDone: true, order };
  if (order.status !== ORDER_PENDING) return { ok: false, reason: 'status-invalid', order };
  // Compare-and-swap the status first: only the winner creates the subscription.
  const cas = await DB.prepare(
    `UPDATE subscription_orders SET status = ?, complete_time = ?, provider_payload = CASE WHEN ? <> '' THEN ? ELSE provider_payload END,
       payment_method = CASE WHEN ? <> '' THEN ? ELSE payment_method END
     WHERE trade_no = ? AND status = ?`
  ).bind(ORDER_SUCCESS, now, providerPayload, providerPayload, paymentMethod, paymentMethod, tradeNo, ORDER_PENDING).run();
  if ((cas.meta?.changes ?? 0) === 0) {
    const again = await getOrderByTradeNo(DB, tradeNo);
    return again?.status === ORDER_SUCCESS ? { ok: true, alreadyDone: true, order: again } : { ok: false, reason: 'status-invalid', order: again };
  }
  const plan = await getPlan(DB, order.plan_id);
  try {
    if (!plan) throw new BillingError('订阅计划不存在');
    const createdId = await createUserSubscription(DB, order.user_id, plan, SOURCE_ORDER, now);
    // Mirror the upstream upsertSubscriptionTopUpTx bookkeeping row (history).
    await upsertTopUpForSubscription(DB, order, now);
    return { ok: true, order: { ...order, status: ORDER_SUCCESS }, plan, subscription_id: createdId };
  } catch (e) {
    // Roll the order back so the provider retry can complete it once the
    // blocking condition (e.g. purchase limit) is resolved.
    await DB.prepare('UPDATE subscription_orders SET status = ?, complete_time = 0 WHERE trade_no = ? AND status = ?')
      .bind(ORDER_PENDING, tradeNo, ORDER_SUCCESS).run();
    return { ok: false, reason: 'complete-failed', error: e };
  }
}

async function upsertTopUpForSubscription(DB, order, now) {
  const existing = await DB.prepare('SELECT id, payment_method FROM topups WHERE trade_no = ?').bind(order.trade_no).first();
  if (existing) {
    await DB.prepare('UPDATE topups SET money = ?, complete_time = ?, status = ? WHERE id = ?')
      .bind(order.money, now, ORDER_SUCCESS, existing.id).run();
    return;
  }
  await DB.prepare(
    `INSERT INTO topups (user_id, amount, money, trade_no, payment_method, payment_provider, create_time, complete_time, status)
     VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(order.user_id, order.money, order.trade_no, order.payment_method, order.payment_provider, order.create_time, now, ORDER_SUCCESS).run();
}

export async function markOrderStatus(DB, { tradeNo, provider, status, now = nowSec() }) {
  const order = await getOrderByTradeNo(DB, tradeNo);
  if (!order) return { ok: false, reason: 'not-found' };
  if (provider && order.payment_provider !== provider) return { ok: false, reason: 'provider-mismatch' };
  if (order.status !== ORDER_PENDING) return { ok: true, noop: true };
  await DB.prepare('UPDATE subscription_orders SET status = ?, complete_time = ? WHERE trade_no = ? AND status = ?')
    .bind(status, now, tradeNo, ORDER_PENDING).run();
  return { ok: true };
}

// ---- admin reset / invalidate / delete ----

function resetRowTx(DB, sub, plan, now, advanceResetTime) {
  let nextReset = sub.next_reset_time;
  let lastReset = sub.last_reset_time;
  if (advanceResetTime) {
    nextReset = calcNextResetTime(now, plan, sub.end_time);
    lastReset = nextReset > 0 ? now : 0;
  }
  return DB.prepare(
    'UPDATE user_subscriptions SET amount_used = 0, next_reset_time = ?, last_reset_time = ?, updated_at = ? WHERE id = ?'
  ).bind(Number(nextReset) || 0, Number(lastReset) || 0, now, Number(sub.id));
}

async function resetSubscriptions(DB, rows, plan, now, advanceResetTime) {
  if (!rows.length) return null;
  // Batched CAS-free reset: each statement is bound to one subscription id.
  await DB.batch(rows.map((r) => resetRowTx(DB, subscriptionFromRow(r), plan, now, advanceResetTime)));
  const userIds = [...new Set(rows.map((r) => Number(r.user_id)))];
  return {
    plan_id: plan.id, matched_count: rows.length, reset_count: rows.length,
    user_count: userIds.length, advance_reset_time: advanceResetTime, plan_title: plan.title,
    affected_user_ids: userIds,
  };
}

export async function adminResetUserSubscriptionsByPlan(DB, userId, planId, advanceResetTime = true, now = nowSec()) {
  const plan = await getPlan(DB, planId);
  if (!plan) throw new BillingError('订阅计划不存在', { status: 404 });
  const r = await DB.prepare(
    `SELECT * FROM user_subscriptions WHERE user_id = ? AND plan_id = ? AND status = ? AND end_time > ? ORDER BY end_time ASC, id ASC`
  ).bind(userId, plan.id, SUB_STATUS_ACTIVE, now).all();
  const out = await resetSubscriptions(DB, r.results || [], plan, now, advanceResetTime);
  if (!out) throw new BillingError('该用户没有此计划的生效订阅');
  return out;
}

export async function adminResetPlanSubscriptions(DB, planId, advanceResetTime = true, now = nowSec()) {
  const plan = await getPlan(DB, planId);
  if (!plan) throw new BillingError('订阅计划不存在', { status: 404 });
  const r = await DB.prepare(
    `SELECT * FROM user_subscriptions WHERE plan_id = ? AND status = ? AND end_time > ? ORDER BY user_id ASC, end_time ASC, id ASC LIMIT 5000`
  ).bind(plan.id, SUB_STATUS_ACTIVE, now).all();
  const out = await resetSubscriptions(DB, r.results || [], plan, now, advanceResetTime);
  return out || { plan_id: plan.id, matched_count: 0, reset_count: 0, user_count: 0, advance_reset_time: advanceResetTime, plan_title: plan.title, affected_user_ids: [] };
}

// Marks a subscription cancelled and ends it now; returns the downgrade target.
export async function invalidateUserSubscription(DB, subId, now = nowSec()) {
  const row = await DB.prepare('SELECT * FROM user_subscriptions WHERE id = ?').bind(toInt(subId)).first();
  if (!row) throw new BillingError('订阅不存在', { status: 404 });
  const before = subscriptionFromRow(row);
  // The UPDATE is the authority: only an *effective* subscription is ended and
  // the row count says whether this call did it (cron-expired or repeated
  // invalidations are no-ops and owe no second group transition).
  const cas = await DB.prepare(
    'UPDATE user_subscriptions SET status = ?, end_time = ?, updated_at = ? WHERE id = ? AND status = ? AND end_time > ?'
  ).bind(SUB_STATUS_CANCELLED, now, now, Number(before.id), SUB_STATUS_ACTIVE, now).run();
  const ended = (cas.meta?.changes ?? 0) > 0;
  const saved = ended ? { ...before, status: SUB_STATUS_CANCELLED, end_time: now } : before;
  const target = ended ? await applyGroupDowngrade(DB, saved, now) : '';
  return { subscription: saved, downgraded_to: target };
}

export async function deleteUserSubscription(DB, subId, now = nowSec()) {
  const row = await DB.prepare('SELECT * FROM user_subscriptions WHERE id = ?').bind(toInt(subId)).first();
  if (!row) throw new BillingError('订阅不存在', { status: 404 });
  const sub = subscriptionFromRow(row);
  // Downgrade only matters for subscriptions that are still effective.
  const target = String(sub.status) === SUB_STATUS_ACTIVE && sub.end_time > now ? await applyGroupDowngrade(DB, sub, now) : '';
  await DB.prepare('DELETE FROM user_subscriptions WHERE id = ?').bind(sub.id).run();
  return { subscription: sub, downgraded_to: target };
}

export async function bindSubscription(DB, userId, planId, now = nowSec()) {
  const user = await DB.prepare('SELECT id FROM users WHERE id = ?').bind(toInt(userId)).first();
  if (!user) throw new BillingError('用户不存在', { status: 404 });
  const plan = await getPlan(DB, planId);
  if (!plan) throw new BillingError('订阅计划不存在', { status: 404 });
  const before = await userGroup(DB, Number(user.id));
  const createdId = await createUserSubscription(DB, Number(user.id), plan, SOURCE_ADMIN, now);
  const after = await userGroup(DB, Number(user.id));
  const message = plan.upgrade_group && after !== before ? `用户分组将升级为 ${after}` : '';
  return { subscription_id: createdId, plan_id: plan.id, message };
}

// ---- maintenance: expire & reset due subscriptions ----

// maybeResetUserSubscriptionWithPlanTx: catch up over every elapsed period.
export function computeReset(sub, plan, now) {
  if (sub.next_reset_time > 0 && sub.next_reset_time > now) return null;
  if (normalizeResetPeriod(plan.quota_reset_period) === 'never') return null;
  let base = sub.last_reset_time > 0 ? sub.last_reset_time : sub.start_time;
  let next = calcNextResetTime(base, plan, sub.end_time);
  let advanced = false;
  while (next > 0 && next <= now) {
    advanced = true;
    base = next;
    next = calcNextResetTime(base, plan, sub.end_time);
  }
  if (!advanced) {
    if (sub.next_reset_time === 0 && next > 0) return { last_reset_time: base, next_reset_time: next };
    return null;
  }
  return { last_reset_time: base, next_reset_time: next };
}

export async function expireDueSubscriptions(DB, { limit = 200, now = nowSec() } = {}) {
  const due = await DB.prepare(
    'SELECT DISTINCT user_id FROM user_subscriptions WHERE status = ? AND end_time > 0 AND end_time <= ? LIMIT ?'
  ).bind(SUB_STATUS_ACTIVE, now, limit).all();
  const userIds = (due.results || []).map((r) => Number(r.user_id));
  let expired = 0;
  for (const userId of userIds) {
    const r = await DB.prepare(
      'UPDATE user_subscriptions SET status = ?, updated_at = ? WHERE user_id = ? AND status = ? AND end_time > 0 AND end_time <= ?'
    ).bind(SUB_STATUS_EXPIRED, now, userId, SUB_STATUS_ACTIVE, now).run();
    expired += r.meta?.changes ?? 0;
    // Any remaining active upgraded subscription keeps the group.
    const active = await DB.prepare(
      `SELECT id FROM user_subscriptions WHERE user_id = ? AND status = ? AND end_time > ? AND upgrade_group <> '' LIMIT 1`
    ).bind(userId, SUB_STATUS_ACTIVE, now).first();
    if (active) continue;
    const rows = (await DB.prepare('SELECT * FROM user_subscriptions WHERE user_id = ?').bind(userId).all()).results || [];
    const last = lastTransitionRow(rows, userId, SUB_STATUS_EXPIRED);
    if (!last) continue;
    const current = await userGroup(DB, userId);
    const target = targetGroupAfterEnd({ rows, userId, sub: last, now, currentGroup: current });
    if (!target) continue;
    await DB.prepare('UPDATE users SET group_name = ?, updated_at = ? WHERE id = ?').bind(target, now, userId).run();
  }
  return expired;
}

export async function resetDueSubscriptions(DB, { limit = 200, now = nowSec(), plans = null } = {}) {
  const due = await DB.prepare(
    'SELECT * FROM user_subscriptions WHERE next_reset_time > 0 AND next_reset_time <= ? AND status = ? ORDER BY next_reset_time ASC LIMIT ?'
  ).bind(now, SUB_STATUS_ACTIVE, limit).all();
  const planMap = plans || new Map((await listPlans(DB)).map((p) => [p.id, p]));
  let count = 0;
  for (const row of due.results || []) {
    const sub = subscriptionFromRow(row);
    const plan = planMap.get(sub.plan_id) || await getPlan(DB, sub.plan_id);
    if (!plan) continue;
    const next = computeReset(sub, plan, now);
    if (!next) {
      // Nothing to reset (period became "never"): stop scheduling it forever.
      if (sub.next_reset_time > 0 && sub.next_reset_time <= now) {
        await DB.prepare('UPDATE user_subscriptions SET next_reset_time = 0 WHERE id = ? AND next_reset_time = ?').bind(sub.id, sub.next_reset_time).run();
      }
      continue;
    }
    const cas = await DB.prepare(
      `UPDATE user_subscriptions SET amount_used = 0, last_reset_time = ?, next_reset_time = ?, updated_at = ?
       WHERE id = ? AND next_reset_time = ? AND status = ?`
    ).bind(next.last_reset_time, next.next_reset_time, now, sub.id, sub.next_reset_time, SUB_STATUS_ACTIVE).run();
    if ((cas.meta?.changes ?? 0) > 0) count++;
  }
  return count;
}

// Upstream task: expire loop, reset loop, hourly pre-consume cleanup.
export async function runSubscriptionMaintenance(DB, { now = nowSec(), batch = 200, maxBatches = 50 } = {}) {
  let expired = 0, reset = 0;
  for (let i = 0; i < maxBatches; i++) {
    const n = await expireDueSubscriptions(DB, { limit: batch, now });
    expired += n;
    if (n < batch) break;
  }
  const plans = new Map((await listPlans(DB)).map((p) => [p.id, p]));
  for (let i = 0; i < maxBatches; i++) {
    const n = await resetDueSubscriptions(DB, { limit: batch, now, plans });
    reset += n;
    if (n < batch) break;
  }
  const c = await DB.prepare('DELETE FROM subscription_pre_consume WHERE updated_at < ?').bind(now - 7 * 86400).run();
  return { expired_count: expired, reset_count: reset, preconsume_cleaned: c.meta?.changes ?? 0 };
}
