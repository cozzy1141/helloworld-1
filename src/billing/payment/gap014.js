// newapi · GAP-014 · online top-up orchestration (Epay / Stripe / Creem /
// Waffo / Waffo Pancake).
//
// Upstream reference: QuantumNous/new-api @ 185e1e51a0110b09098f466cebbdf4633cea2855
//   controller/topup.go                  (RequestEpay, EpayNotify, RechargeEpay,
//                                         GetUserTopUps, ValidateTopUpQuotaCapacity)
//   controller/topup_{stripe,creem,waffo,waffo_pancake}.go
//   model/topup.go                       (creditTopUpQuota / CAS + wallet ceiling)
//   router/api-router.go                 (route order: epay, stripe, creem,
//                                         waffo, waffo-pancake)
//
// This is a NEW module. Protocol primitives are reused from the existing
// payment/{epay,stripe,creem,waffo,waffo_pancake}.js adapters and order writes
// from ../topup.js; nothing here reimplements a gateway signature. What it adds
// on top of the existing subsystem:
//
//   1. one ordered channel registry in upstream order, injectable fetch (tests
//      never contact a real gateway);
//   2. upstream's pre-payment wallet-capacity check, which the payment starters
//      did not perform — a checkout must not be created for an order that can
//      never be credited;
//   3. a single verified-callback settlement entry point: verification is
//      mandatory (a "skipped" result is a refusal) and the credit itself is the
//      existing CAS in completeTopUp, so duplicate callbacks credit once;
//   4. GET /api/user/topup/status?trade_no=… for a single order, authenticated
//      by delegating to handleBilling rather than duplicating session code.
//
// No credentials are stored here: secrets stay in worker env/options.

import { ok, fail } from '../http.js';
import { nowSec, toInt } from '../util.js';
import { MAX_WALLET_QUOTA, safeQuota } from '../safe_quota.js';
import {
  createTopUp, completeTopUp, markTopUpStatus, getTopUpByTradeNo, topUpQuota,
  ORDER_PENDING, ORDER_SUCCESS, ORDER_EXPIRED, ORDER_FAILED,
} from '../topup.js';
import { createEpayChannel, epayTopUpName } from './epay.js';
import {
  createStripeChannel, verifyStripeWebhook, stripeSessionOf, stripeObjectValue,
} from './stripe.js';
import {
  createCreemChannel, verifyCreemWebhook, creemRequestId, creemOrder,
} from './creem.js';
import {
  createWaffoChannel, parseWaffoPaymentEvent, WAFFO_SUCCESS_STATUSES, WAFFO_FAILED_STATUSES,
} from './waffo.js';
import {
  createPancakeChannel, parsePancakeEvent, PANCAKE_TOPUP_PREFIX,
} from './waffo_pancake.js';
import { handleBilling } from '../index.js';

// Upstream router/api-router.go registration order for top-up gateways.
export const GAP014_CHANNEL_ORDER = Object.freeze([
  'epay', 'stripe', 'creem', 'waffo', 'waffo_pancake',
]);

export const TOPUP_STATUS_PATH = '/api/user/topup/status';

/**
 * Build the five adapters in upstream order. `fetchImpl` is injected by tests;
 * production uses the adapters' own global fetch.
 */
export function createGap014Channels(env = {}, options = {}, { fetchImpl } = {}) {
  const make = (factory) => (fetchImpl ? factory(env, options, { fetchImpl }) : factory(env, options));
  const channels = {
    epay: make(createEpayChannel),
    stripe: make(createStripeChannel),
    creem: make(createCreemChannel),
    waffo: make(createWaffoChannel),
    waffo_pancake: make(createPancakeChannel),
  };
  return {
    ...channels,
    order: [...GAP014_CHANNEL_ORDER],
    get(name) { return channels[String(name)] || null; },
  };
}

// ---------------------------------------------------------------------------
// Order creation (upstream getMaxTopUpAmount + ValidateTopUpQuotaCapacity)

/** Upstream getMaxTopUpAmount(): largest request amount the wallet can hold. */
export function maxTopUpAmount({ quotaPerUnit = 500000, maxWalletQuota = MAX_WALLET_QUOTA, displayType = 'amount' } = {}) {
  const qpu = Number(quotaPerUnit);
  if (!Number.isFinite(qpu) || qpu <= 0) return 0;
  const ceiling = safeQuota(maxWalletQuota);
  if (ceiling <= 0) return 0;
  const maxStored = Math.floor(ceiling / qpu);
  // TOKENS display mode: the client sends quota units, not dollars. Upstream
  // rounds the ceiling up to a whole token and subtracts one unit.
  if (String(displayType) === 'tokens') return Math.min(ceiling, (maxStored + 1) * qpu - 1);
  return maxStored;
}

/**
 * Upstream model.ValidateTopUpQuotaCapacity: the wallet must have room for the
 * full credit *before* a checkout session is created. The conditional credit
 * in completeTopUp repeats the check at settlement time.
 */
export async function validateTopUpCapacity(DB, userId, creditedQuota, { maxWalletQuota = MAX_WALLET_QUOTA } = {}) {
  const ceiling = safeQuota(maxWalletQuota);
  const credit = Number(creditedQuota);
  if (!Number.isSafeInteger(credit) || credit <= 0 || credit > ceiling) {
    return { ok: false, reason: 'invalid-quota', error: '充值额度无效' };
  }
  const row = await DB.prepare('SELECT quota FROM users WHERE id = ?').bind(toInt(userId)).first();
  if (!row) return { ok: false, reason: 'not-found', error: '用户不存在' };
  const balance = Number(row.quota);
  if (!Number.isFinite(balance) || balance > ceiling - credit) {
    return { ok: false, reason: 'quota-limit', error: '钱包额度超出上限' };
  }
  return { ok: true, balance, maxCurrent: ceiling - credit };
}

/**
 * Create a pending order only when the provider is one of the five upstream
 * gateways, the amount is in range, and the wallet can accept the credit.
 * Returns a result object (no throw) so callers can map it to paymentError().
 */
export async function createGuardedTopUp(DB, {
  userId, amount, money = 0, tradeNo, paymentMethod, paymentProvider,
  creditedQuota, quotaPerUnit = 500000, maxWalletQuota = MAX_WALLET_QUOTA,
  displayType = 'amount', now = nowSec(),
} = {}) {
  if (!GAP014_CHANNEL_ORDER.includes(String(paymentProvider))) {
    return { ok: false, reason: 'provider', error: '不支持的支付渠道' };
  }
  const value = toInt(amount);
  if (value <= 0) return { ok: false, reason: 'amount', error: '充值数量无效' };
  if (value > maxTopUpAmount({ quotaPerUnit, maxWalletQuota, displayType })) {
    return { ok: false, reason: 'amount', error: '充值数量过大' };
  }
  if (!tradeNo || String(tradeNo).length > 64 || /\s/.test(String(tradeNo))) {
    return { ok: false, reason: 'trade-no', error: '订单号无效' };
  }
  let credit = Number(creditedQuota);
  if (!Number.isFinite(credit) || credit <= 0) {
    try {
      credit = topUpQuota(String(paymentProvider), { amount: value, money }, { quotaPerUnit });
    } catch (e) {
      return { ok: false, reason: 'invalid-quota', error: e.message };
    }
  }
  const capacity = await validateTopUpCapacity(DB, userId, credit, { maxWalletQuota });
  if (!capacity.ok) return { ok: false, ...capacity };
  try {
    const order = await createTopUp(DB, {
      userId, amount: value, money, tradeNo, paymentMethod, paymentProvider, now,
    });
    return { ok: true, order, creditedQuota: credit };
  } catch (e) {
    return { ok: false, reason: 'conflict', error: e.message };
  }
}

/**
 * Guard → create the D1 order → start the provider checkout, in that order,
 * matching upstream (the order exists before the gateway call so callbacks
 * can arrive immediately). All gateway I/O goes through the injected adapter
 * fetch. A failed checkout closes the pending order instead of leaving a stale
 * payable record. Returns `{ ok, order, checkout }` (never throws for gateway
 * errors) so callers can map it to paymentError/paymentOk.
 */
export async function startTopUpCheckout(DB, channels, input = {}) {
  const provider = String(input.paymentProvider || '');
  if (!GAP014_CHANNEL_ORDER.includes(provider)) {
    return { ok: false, reason: 'provider', error: '不支持的支付渠道' };
  }
  const created = await createGuardedTopUp(DB, input);
  if (!created.ok) return created;
  const channel = channels?.get ? channels.get(provider) : channels?.[provider];
  if (!channel) return { ok: false, reason: 'channel-missing', error: '支付渠道未配置' };

  const now = input.now ?? nowSec();
  const tradeNo = String(input.tradeNo);
  const appUrl = String(input.publicBaseUrl || optionsValue(input, 'PublicBaseUrl') || '').replace(/\/+$/, '');
  const returnUrl = (page) => `${appUrl || 'https://app.example.test'}/${page}?trade_no=${encodeURIComponent(tradeNo)}`;
  try {
    let checkout = null;
    if (provider === 'epay') {
      const purchase = await channel.purchase({
        type: input.paymentMethod || 'alipay',
        out_trade_no: tradeNo,
        money: Number(input.money || 0).toFixed(2),
        name: `TUC${input.amount}`,
      });
      checkout = { url: purchase.url, params: purchase.params };
    } else if (provider === 'stripe') {
      const r = await channel.createCheckout({
        mode: 'payment', referenceId: tradeNo,
        priceId: input.priceId || optionsValue(input, 'StripePriceId'),
        quantity: toInt(input.amount),
        successUrl: input.successUrl || returnUrl('topup'),
        cancelUrl: input.cancelUrl || returnUrl('topup'),
      });
      checkout = { url: r.url, sessionId: r.id };
    } else if (provider === 'creem') {
      const product = channel.products.find((p) => p.product_id === (input.productId || p.product_id)) || channel.products[0];
      if (!product) throw new Error('creem: product not configured');
      const r = await channel.createCheckout({
        productId: input.productId || product.product_id, requestId: tradeNo,
        email: input.email || '', username: String(input.userId || ''),
        productName: product.name || `TUC${input.amount}`,
        quota: product.quota || created.creditedQuota,
      });
      checkout = { url: r.url, sessionId: r.id };
    } else if (provider === 'waffo') {
      const r = await channel.createOrder({
        amount: Number(input.money || 0),
        currency: input.currency || 'USD',
        description: `TopUp ${input.amount}`,
        payMethodCode: input.paymentMethod || 'card',
        buyerId: toInt(input.userId),
        buyerEmail: input.email || '',
      });
      checkout = { url: r.redirectUrl, merchantOrderId: r.merchantOrderId };
    } else {
      const r = await channel.createCheckout({
        amount: Number(input.money || 0),
        buyerId: toInt(input.userId), buyerEmail: input.email || '',
        orderExternalId: tradeNo, title: `TopUp ${input.amount}`,
      });
      checkout = { url: r.checkoutUrl, sessionId: r.sessionId };
    }
    if (!checkout.url) throw new Error(`${provider}: gateway returned no checkout URL`);
    return { ok: true, order: created.order, creditedQuota: created.creditedQuota, checkout };
  } catch (e) {
    await markTopUpStatus(DB, tradeNo, { expectedProvider: provider, status: ORDER_FAILED, now }).catch(() => {});
    return { ok: false, reason: 'gateway', error: e.message, tradeNo };
  }
}

function optionsValue(input, key) {
  return input.options && typeof input.options === 'object' ? input.options[key] : '';
}

// ---------------------------------------------------------------------------
// Callback verification + settlement

/**
 * Verify a provider callback with that provider's official method.
 * Never returns ok for an absent/skipped signature: Creem test mode and
 * Pancake test mode may skip verification in their own SDKs, but this entry
 * point is strict by design (the task requires signed callbacks only).
 *
 * input: { params } for Epay; { rawBody, signature } for the other four.
 * Pancake also accepts { mode } (= webhook path segment) for env matching.
 */
export async function verifyGatewayCallback(provider, channels, input = {}, { nowSec: clock = nowSec() } = {}) {
  const name = String(provider || '');
  if (!GAP014_CHANNEL_ORDER.includes(name)) return { ok: false, reason: 'unknown-provider' };
  const channel = channels?.get ? channels.get(name) : channels?.[name];
  if (!channel) return { ok: false, reason: 'channel-missing' };

  if (name === 'epay') {
    if (!input.params || typeof input.params !== 'object' || Array.isArray(input.params)) {
      return { ok: false, reason: 'invalid-payload' };
    }
    const v = await channel.verify(input.params);
    if (!v?.ok) return { ok: false, reason: v?.reason || 'bad-signature' };
    return { ok: true, provider: name, params: v, verified: true };
  }

  const rawBody = typeof input.rawBody === 'string' ? input.rawBody : '';
  const signature = input.signature;
  if (!rawBody) return { ok: false, reason: 'empty-body' };

  if (name === 'stripe') {
    const v = await verifyStripeWebhook(rawBody, signature, channel.webhookSecret || '', { nowSec: clock });
    if (!v.ok) return { ok: false, reason: v.reason };
    return { ok: true, provider: name, event: v.event, verified: true };
  }
  if (name === 'creem') {
    // Hard-coded false: no unsigned test-mode shortcut on this path.
    const v = await verifyCreemWebhook(rawBody, signature, channel.webhookSecret || '', false);
    if (!v.ok) return { ok: false, reason: v.reason };
    return { ok: true, provider: name, event: v.event, verified: true };
  }
  if (name === 'waffo') {
    if (!(await channel.verify(rawBody, signature))) return { ok: false, reason: 'bad-signature' };
    try {
      const event = JSON.parse(rawBody);
      if (!event || typeof event !== 'object') return { ok: false, reason: 'invalid-event' };
      return { ok: true, provider: name, event, verified: true };
    } catch { return { ok: false, reason: 'invalid-json' }; }
  }
  // waffo_pancake
  const v = await channel.verify(rawBody, signature);
  if (!v || v.ok !== true || v.skipped) return { ok: false, reason: v?.reason || 'signature-not-verified' };
  const event = parsePancakeEvent(rawBody);
  if (!event || !event.id) return { ok: false, reason: 'invalid-event' };
  return { ok: true, provider: name, event, verified: true };
}

function tradeNoFromVerified(provider, verified, { mode } = {}) {
  const none = (reason) => ({ action: 'noop', reason });
  if (provider === 'epay') {
    const p = verified.params || {};
    const tradeNo = String(p.out_trade_no || p.trade_no || '');
    if (!tradeNo) return { error: '订单号缺失', reason: 'missing-trade-no' };
    if (p.trade_status !== 'TRADE_SUCCESS') return none('not-paid');
    return { action: 'credit', tradeNo };
  }
  const event = verified.event || {};
  if (provider === 'stripe') {
    const tradeNo = stripeObjectValue(event, 'client_reference_id');
    if (!tradeNo) return { error: '订单号缺失', reason: 'missing-trade-no' };
    if (event.type === 'checkout.session.completed') {
      const s = stripeSessionOf(event);
      if (String(s.status || '') !== 'complete') return none('session-incomplete');
      if (String(s.payment_status || '') !== 'paid') return none('awaiting-async-payment');
    } else if (event.type === 'checkout.session.async_payment_succeeded') {
      // Upstream fulfils immediately on this event (no status/payment_status gate).
    } else if (event.type === 'checkout.session.expired') {
      return { action: 'expire', tradeNo };
    } else if (event.type === 'checkout.session.async_payment_failed') {
      return { action: 'fail', tradeNo };
    } else return none('ignored-event');
    return { action: 'credit', tradeNo };
  }
  if (provider === 'creem') {
    if (String(event.eventType || '') !== 'checkout.completed') return none('ignored-event');
    const order = creemOrder(event);
    const tradeNo = creemRequestId(event);
    if (!tradeNo) return { error: '订单号缺失', reason: 'missing-trade-no' };
    if (String(order.status || '') !== 'paid') return none('not-paid');
    return { action: 'credit', tradeNo };
  }
  if (provider === 'waffo') {
    const p = parseWaffoPaymentEvent(event);
    if (p.eventType !== 'PAYMENT_NOTIFICATION') return none('ignored-event');
    if (!p.merchantOrderId) return { error: '订单号缺失', reason: 'missing-trade-no' };
    if (WAFFO_FAILED_STATUSES.has(p.orderStatus)) return { action: 'fail', tradeNo: p.merchantOrderId };
    if (!WAFFO_SUCCESS_STATUSES.has(p.orderStatus)) return none('not-paid');
    return { action: 'credit', tradeNo: p.merchantOrderId };
  }
  // waffo_pancake: the env path segment is part of the event contract.
  if (String(event.type || '') !== 'order.completed') return none('ignored-event');
  if (mode && String(event.mode || '') !== String(mode)) return none('env-mismatch');
  const tradeNo = String(event.orderMerchantExternalId || '');
  if (!tradeNo.startsWith(PANCAKE_TOPUP_PREFIX)) return none('subscription-or-unknown-order');
  return { action: 'credit', tradeNo };
}

/**
 * Verify a callback and, only when it is genuinely paid, credit its order.
 * The credit delegates to completeTopUp's `WHERE status = 'pending'` CAS: a
 * replayed event returns alreadyDone=true and adds no quota.
 */
export async function settleVerifiedCallback(DB, provider, channels, input, {
  quotaPerUnit = 500000, now = nowSec(), mode,
} = {}) {
  const verified = await verifyGatewayCallback(provider, channels, input, { nowSec: now });
  if (!verified.ok) return { ok: false, reason: 'signature', error: '回调验签失败', detail: verified.reason };
  const extracted = tradeNoFromVerified(provider, verified, { mode });
  if (extracted.error) return { ok: false, reason: extracted.reason, error: extracted.error };
  if (extracted.action === 'noop') return { ok: true, noop: true, reason: extracted.reason };
  if (extracted.action === 'expire' || extracted.action === 'fail') {
    await markTopUpStatus(DB, extracted.tradeNo, {
      expectedProvider: provider,
      status: extracted.action === 'expire' ? ORDER_EXPIRED : ORDER_FAILED,
      now,
    });
    return { ok: true, noop: true, tradeNo: extracted.tradeNo, reason: extracted.action };
  }
  const r = await completeTopUp(DB, extracted.tradeNo, {
    expectedProvider: provider, quotaPerUnit, now,
  });
  if (!r.ok) return { ok: false, reason: r.reason, error: r.error, tradeNo: extracted.tradeNo };
  return {
    ok: true, verified: true, tradeNo: extracted.tradeNo,
    quota: r.quota || 0, alreadyDone: !!r.alreadyDone, order: r.order,
  };
}

// ---------------------------------------------------------------------------
// Order status query

/** Single-order status for the signed-in owner. Other users get not-found. */
export async function queryTopUpStatus(DB, userId, tradeNo) {
  const no = String(tradeNo || '').trim();
  if (!no || no.length > 64) return { ok: false, reason: 'invalid-trade-no', error: '订单号无效' };
  const order = await getTopUpByTradeNo(DB, no);
  if (!order || Number(order.user_id) !== toInt(userId)) {
    return { ok: false, reason: 'not-found', error: '充值订单不存在' };
  }
  return {
    ok: true,
    order: {
      trade_no: order.trade_no, status: order.status,
      amount: order.amount, money: order.money,
      payment_provider: order.payment_provider, payment_method: order.payment_method,
      create_time: order.create_time, complete_time: order.complete_time,
      settled: order.status === ORDER_SUCCESS,
    },
  };
}

/**
 * HTTP adapter for GET /api/user/topup/status?trade_no=…
 * Authentication is inherited from handleBilling's `/api/user/topup/self`
 * (the same session/PAT rules, no second implementation). The keyword is only
 * a lookup hint; the final match must be exact and owner-scoped.
 */
export async function handleTopUpStatusRequest(request, env, url) {
  const tradeNo = String(url?.searchParams?.get('trade_no') || '').trim();
  if (!tradeNo) return fail('订单号无效');
  const inner = new URL(url.toString());
  inner.pathname = '/api/user/topup/self';
  inner.searchParams.delete('trade_no');
  inner.searchParams.set('keyword', tradeNo);
  const res = await handleBilling(request, env, inner.pathname, inner);
  if (!res) return fail('充值订单不存在', 404);
  let body;
  try { body = await res.json(); } catch { return fail('充值订单查询失败', 502); }
  if (!res.ok || body?.success !== true) {
    return fail(String(body?.message || 'unauthorized'), res.status || 401);
  }
  const match = (body.data?.items || []).find((item) => String(item.trade_no) === tradeNo);
  if (!match) return fail('充值订单不存在', 404);
  return ok({
    trade_no: match.trade_no, status: match.status, amount: match.amount,
    money: match.money, payment_provider: match.payment_provider,
    payment_method: match.payment_method,
    create_time: match.create_time, complete_time: match.complete_time,
    settled: match.status === ORDER_SUCCESS,
  });
}

export const GAP014_STATUS = Object.freeze({
  PENDING: ORDER_PENDING, SUCCESS: ORDER_SUCCESS, EXPIRED: ORDER_EXPIRED, FAILED: ORDER_FAILED,
});
