// newapi · iteration E · subscription & payment subsystem entry point.
//
// Upstream surfaces reproduced here (router/api-router.go @ 185e1e5):
//
//   user    GET  /api/user/topup/info            controller.GetTopUpInfo
//           GET  /api/user/topup/self            controller.GetUserTopUps
//           POST /api/user/amount                controller.RequestAmount
//           POST /api/user/pay                   controller.RequestEpay
//           POST /api/user/stripe/amount|pay     controller.RequestStripeAmount|Pay
//           POST /api/user/creem/pay             controller.RequestCreemPay
//           POST /api/user/waffo/amount|pay      controller.RequestWaffoAmount|Pay
//           POST /api/user/waffo-pancake/amount|pay
//           GET|POST /api/user/epay/notify       controller.EpayNotify
//           POST /api/user/topup/complete        controller.AdminCompleteTopUp (admin)
//           GET  /api/user/topup                 controller.GetAllTopUps (admin)
//   sub     GET  /api/subscription/plans         controller.GetSubscriptionPlans
//           GET  /api/subscription/self          controller.GetSubscriptionSelf
//           PUT  /api/subscription/self/preference
//           POST /api/subscription/balance/pay
//           POST /api/subscription/{epay,stripe,creem,waffo-pancake}/pay
//           GET|POST /api/subscription/epay/notify | /return
//           /api/subscription/admin/*            plans, bind, resets, invalidate, delete
//   hooks   POST /api/stripe/webhook | /api/creem/webhook | /api/waffo/webhook
//           POST /api/waffo-pancake/webhook/:env
//           POST /api/option/payment_compliance   controller.ConfirmPaymentCompliance
//           POST /api/internal/maintenance        dev/ops trigger for the reset task
//   bills   GET  /api/subscription/invoices      (derived receipts, see payment/invoice.js)
//           GET  /api/subscription/orders        (own subscription orders)
//
// Integration contract (src/index.js owns routing and was not modified):
//   * route dispatch: `handleBilling(request, env, path, url, requestId)`
//     returns a Response for every path above and `null` otherwise; it must be
//     called before handleUser / handleOption / the generic /api/ 404.
//   * cron: `runScheduled(env, ctx)` must be called from `scheduled()`.
//   * auth: the session cookie is shared with the Worker's HMAC scheme; the
//     secret comes from src/jwt_secret.js (env.JWT_SECRET, same rule as the host).
//   * `isOptionPath(path)` reports whether handleBilling owns an /api/option
//     path, so the main option allowlist can hand it over.
//
// This file is self-contained on purpose: apart from the leaf helper
// src/jwt_secret.js (no imports of its own, so no cycle) it only imports from
// src/billing/* — a single call in index.js activates the whole subsystem.

import { jsonResponse, ok, fail, paymentError, paymentOk, readJson, epayCallbackParams, textResponse, redirect } from './http.js';
import * as pancakeAdmin from './waffo_pancake_admin.js';
import { nowSec, toInt, str, BillingError } from './util.js';
import { ensureBillingSchema, claimWebhookEvent, cleanupWebhookDedup } from './schema.js';
import * as subs from './subscription.js';
import * as topup from './topup.js';
import { createEpayChannel, epayTopUpName, epaySubscriptionName, validEpayTradeNo } from './payment/epay.js';
import { createStripeChannel, verifyStripeWebhook, stripeObjectValue, stripeReferenceId } from './payment/stripe.js';
import { createCreemChannel, verifyCreemWebhook, creemRequestId, creemOrder, creemCustomer } from './payment/creem.js';
import { createWaffoChannel, parseWaffoPaymentEvent, WAFFO_SUCCESS_STATUSES, WAFFO_FAILED_STATUSES } from './payment/waffo.js';
import { createPancakeChannel, parsePancakeEvent, pancakeTopUpTradeNo, pancakeSubscriptionTradeNo, PANCAKE_SUB_PREFIX } from './payment/waffo_pancake.js';
import { invoiceFromOrder, paginate, invoiceSummary } from './payment/invoice.js';
import { jwtSecret } from '../jwt_secret.js';
import { topUpLogContent, adminCompleteLogContent, subscriptionLogContent, subscriptionBalanceLogContent, recordTopUpLog } from './log.js';
import { isFirstBatchBillingPath } from './activation.js';
import { safeQuota, safeQuotaSub, adminQuotaChange } from './safe_quota.js';


const ROLE_ADMIN = 10;
const COMPLIANCE_TERMS_VERSION = 'v1';
const OPTION_KEYS = [
  'PaymentComplianceConfirmedAt', 'PaymentComplianceConfirmedBy', 'PaymentComplianceTermsVersion',
  'MinTopUp', 'PayMethods', 'PayAddress', 'EpayId', 'EpayKey', 'EpaySignType',
  'Price', 'AmountDiscount', 'TopUpGroupRatio',
  'StripePriceId', 'StripeMinTopUp', 'StripeUnitPrice', 'StripePromotionCodesEnabled',
  'CreemApiKey', 'CreemProducts', 'CreemTestMode',
  'WaffoEnabled', 'WaffoSandbox', 'WaffoPayMethods', 'WaffoMinTopUp',
  'WaffoPancakeProductID', 'WaffoPancakeEnv', 'WaffoPancakeMinTopUp', 'WaffoPancakeCatalogUrl',
];
// Options an admin may write through POST /api/option/payment_config.
const WRITABLE_OPTIONS = new Set([
  'MinTopUp', 'PayMethods', 'PayAddress', 'EpayId', 'EpayKey', 'EpaySignType',
  'Price', 'AmountDiscount', 'TopUpGroupRatio',
  'StripePriceId', 'StripeMinTopUp', 'StripeUnitPrice', 'StripePromotionCodesEnabled',
  'CreemApiKey', 'CreemProducts', 'CreemTestMode',
  'WaffoEnabled', 'WaffoSandbox', 'WaffoPayMethods', 'WaffoMinTopUp',
  'WaffoPancakeProductID', 'WaffoPancakeEnv', 'WaffoPancakeMinTopUp', 'WaffoPancakeCatalogUrl',
]);
// Corporate-compliance confirmation status, readable by dashboards.
const OPTION_PATHS = new Set(['/api/option/payment_compliance', '/api/option/payment_config']);

// Payment/settlement modules reachable through the activation layer. They are
// imported through a variable so bundlers do not require them at build time
// (tolerant activation: a missing module is reported, not fatal).
const POLICY_MODULES = {
  topup: './payment/settlement_policy.js',
  subscription: './subscription_policy.js',
  settlement: './payment/settlement.js',
};

export async function importPolicy(name) {
  const file = POLICY_MODULES[name];
  if (!file) throw new Error('unknown policy module: ' + name);
  const mod = await import(/* @vite-ignore */ file);
  if (!mod || typeof mod !== 'object' || typeof mod.install !== 'function') {
    throw new Error('policy module ' + name + ' has no install()');
  }
  return mod;
}

// Worker-compatible `require` for the policy modules: a synchronous resolve of
// a relative specifier, bound to install(). Only the billing subtree is
// resolvable; anything else throws so a compromised module cannot import
// arbitrary host code.
export function createRequire(install) {
  return function billingRequire(spec) {
    if (!install || typeof spec !== 'string' || !spec.startsWith('./')) {
      throw new Error('billing require: unsupported specifier ' + String(spec));
    }
    return Object.assign({ install }, { default: install, __esModule: true });
  };
}

export function isOptionPath(path) {
  return OPTION_PATHS.has(path) || path.startsWith('/api/option/waffo-pancake/');
}

// Host router gate: same answer as ownsBillingPath (defined below), exposed
// with the name the shared src/index.js dispatch uses.
export function isBillingPath(path, method = 'GET') {
  return ownsBillingPath(path, method);
}

// The complement of the activation gate: every route this module can answer,
// including the ones the host has not opened yet. The host router uses it to
// decide whether a 404 from here is final or routing should continue.
const OWNED_EXTRA_PATHS = new Set([
  'POST /api/stripe/webhook', 'POST /api/creem/webhook', 'POST /api/waffo/webhook',
  'GET /api/user/epay/notify', 'POST /api/user/epay/notify',
  'GET /api/subscription/epay/notify', 'POST /api/subscription/epay/notify',
  'GET /api/subscription/epay/return', 'POST /api/subscription/epay/return',
  'POST /api/internal/maintenance',
  'POST /api/user/pay', 'POST /api/user/stripe/pay', 'POST /api/user/creem/pay',
  'POST /api/user/waffo/pay', 'POST /api/user/waffo/amount',
  'POST /api/user/waffo-pancake/pay', 'POST /api/user/waffo-pancake/amount',
  'GET /api/subscription/orders', 'GET /api/subscription/invoices',
  'GET /api/option/payment_config', 'PUT /api/option/payment_config', 'POST /api/option/payment_config',
  'GET /api/__runtime_info',
]);

export function ownsBillingPath(path, method = 'GET') {
  const p = String(path || '');
  const m = String(method || 'GET').toUpperCase();
  if (isFirstBatchBillingPath(p, m) || OWNED_EXTRA_PATHS.has(`${m} ${p}`)) return true;
  if (m === 'POST' && p.startsWith('/api/waffo-pancake/webhook/')) return true;
  if (m === 'GET' && p.startsWith('/api/subscription/invoices/')) return true;
  if (p.startsWith('/api/option/waffo-pancake/')) return true;
  if (p.startsWith('/api/subscription/admin/')) return true;
  return false;
}

const enc = new TextEncoder();

// ---- configuration / options ----

async function loadOptions(DB) {
  const res = await DB.prepare('SELECT key, value FROM options').all();
  const map = {};
  for (const row of res.results || []) map[row.key] = row.value;
  return map;
}

export function complianceConfirmed(options) {
  return String(options.PaymentComplianceConfirmedAt || '') !== '';
}

// Upstream NormalizeDefaults() (model/subscription.go): the nullable flags
// default to true when the plan never set them.
function withPlanDefaults(dto) {
  if (!dto) return dto;
  return { ...dto, allow_balance_pay: dto.allow_balance_pay === null ? true : dto.allow_balance_pay, allow_wallet_overflow: dto.allow_wallet_overflow === null ? true : dto.allow_wallet_overflow };
}

// QuotaPerUnit is a deployment constant in this build (wrangler.toml var and
// src/lib.js); accept an option override for operators who changed it.
export function quotaPerUnit(env, options) {
  const fromOption = Number(options && options.QuotaPerUnit);
  if (Number.isFinite(fromOption) && fromOption > 0) return fromOption;
  const fromEnv = Number(env.QUOTA_PER_DOLLAR);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : 500000;
}

function groupRatioFrom(options, group) {
  // TopUpGroupRatio (upstream common.GetTopupGroupRatio) overrides GroupRatio.
  const parse = (raw) => { try { const v = JSON.parse(raw || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };
  const lookup = (raw) => {
    const v = parse(raw);
    return Object.prototype.hasOwnProperty.call(v, group) ? Number(v[group]) : null;
  };
  const fromTopUp = lookup(options.TopUpGroupRatio);
  if (fromTopUp !== null) return fromTopUp;
  // Upstream GroupRatio stays authoritative; this build writes the same map
  // under `group_ratio` (src/index.js PUT /api/group/ratio), so fall back to it
  // instead of silently billing every group at 1x.
  const fromUpstream = lookup(options.GroupRatio);
  if (fromUpstream !== null) return fromUpstream;
  const fromLocal = lookup(options.group_ratio);
  return fromLocal === null ? 1 : fromLocal;
}

function parseAmountDiscount(raw) {
  try {
    const v = JSON.parse(raw || '{}');
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out = {};
    for (const [k, d] of Object.entries(v)) { const n = Number(d); if (Number.isFinite(n) && n > 0) out[String(toInt(k))] = n; }
    return out;
  } catch { return {}; }
}

function minTopUp(options) {
  const n = Number(options.MinTopUp);
  return Number.isFinite(n) && n >= 1 ? Math.trunc(n) : 1;
}

function priceFrom(options) {
  const n = Number(options.Price);
  return Number.isFinite(n) && n > 0 ? n : 7.3;
}

function channels(env, options) {
  return {
    epay: createEpayChannel(env, options),
    stripe: createStripeChannel(env, options),
    creem: createCreemChannel(env, options),
    waffo: createWaffoChannel(env, options),
    pancake: createPancakeChannel(env, options),
  };
}

// ---- authentication (same cookie/HMAC scheme as src/index.js) ----

function b64urlDecode(str) {
  let s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function verifySessionToken(token, secret, now = nowSec()) {
  try {
    const [body, sig] = String(token || '').split('.');
    if (!body || !sig) return null;
    const key = await globalThis.crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    const okSig = await globalThis.crypto.subtle.verify('HMAC', key, b64urlDecode(sig), enc.encode(body));
    if (!okSig) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(body)));
    if (!payload || payload.exp < now || !payload.uid) return null;
    return payload;
  } catch { return null; }
}

function readCookie(request, name) {
  const raw = request.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

// Env name + non-empty rule: src/jwt_secret.js (the host module's single source).
function sessionSecret(env) { return jwtSecret(env); }

// GAP-021b v2 cookie: <64hex sid>.<b64url HMAC("auth-session\n"+sid)>.
// Mirrors src/auth/session.js (parseSessionCookie + validateSession) without
// importing the host module, so the billing Worker stays self-contained. The
// v1 signed-JWT cookie below remains valid for older sessions.
async function currentUser(request, env) {
  const cookie = readCookie(request, 'newapi_session') || '';
  if (/^[0-9a-f]{64}\./.test(cookie)) {
    const [sid, ...rest] = cookie.split('.');
    const sig = rest.join('.');
    if (!(await verifySessionId(sid, sig, sessionSecret(env)))) return null;
    try {
      const row = await env.DB.prepare('SELECT * FROM auth_sessions WHERE sid = ?').bind(sid).first();
      if (!row) return null;
      const now = nowSec();
      if (Number(row.revoked_at) !== 0 || Number(row.expires_at) <= now) return null;
      const versionRow = await env.DB.prepare('SELECT auth_version FROM auth_user_versions WHERE user_id = ?').bind(row.user_id).first();
      if (Number(versionRow?.auth_version ?? 1) !== Number(row.auth_version ?? 1)) return null;
      return await env.DB.prepare('SELECT * FROM users WHERE id = ? AND status = 1').bind(row.user_id).first();
    } catch {
      // Deployments without the session tables only accept v1 cookies.
      return null;
    }
  }
  const payload = await verifySessionToken(cookie, sessionSecret(env));
  if (!payload) return null;
  // GAP-021: JWT cookies carrying a sid must still name a live session row.
  // Mirrors src/user_sessions.js without importing the host module so the
  // billing worker remains self-contained. Legacy (sid-less) JWTs are intact.
  if (payload.sid) {
    try {
      const row = await env.DB.prepare(
        'SELECT user_id, revoked, auth_version FROM sessions WHERE sid = ?'
      ).bind(String(payload.sid)).first();
      if (!row || Number(row.revoked) || Number(row.user_id) !== Number(payload.uid)) return null;
      const version = await env.DB.prepare('SELECT auth_version FROM users WHERE id = ?').bind(payload.uid).first();
      if (Number(version?.auth_version || 1) !== Number(row.auth_version || 1)) return null;
    } catch { return null; }
  }
  return env.DB.prepare('SELECT * FROM users WHERE id = ? AND status = 1').bind(payload.uid).first();
}

async function verifySessionId(sid, sig, secret) {
  if (!/^[0-9a-f]{64}$/.test(sid) || !sig) return false;
  try {
    const key = await globalThis.crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    return await globalThis.crypto.subtle.verify('HMAC', key, b64urlDecode(sig), enc.encode(`auth-session\n${sid}`));
  } catch { return false; }
}

function clientIp(request) {
  return String(request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || '').split(',')[0].trim();
}

// ---- errors ----

function apiError(e) {
  if (e instanceof BillingError) return fail(e.message, e.status || 200);
  console.error('[billing]', e?.stack || e);
  return fail('internal error: ' + (e?.message || e), 500);
}
function payError(e) {
  if (e instanceof BillingError || e?.name === 'BillingError') return paymentError(e.message);
  console.error('[billing:payment]', e?.stack || e);
  return paymentError('Failed to start payment', e?.message || String(e));
}

// ---- helpers ----

async function audit(DB, user, action, detail = '', targetId = null) {
  try {
    await DB.prepare('INSERT INTO admin_audit (operator_id, operator_role, action, target_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(user.id, user.role, action, targetId, detail, nowSec()).run();
  } catch (e) { console.warn('[billing] audit failed', e?.message || e); }
}

function orderDto(kind, order, planTitle) {
  return { ...order, kind, plan_title: planTitle || '' };
}

function isAdmin(user) { return !!user && Number(user.role) >= ROLE_ADMIN; }

// ===========================================================================
// User: top-up info / preview / payment initiation

async function topUpInfo(DB, env, user, options) {
  const confirmed = complianceConfirmed(options);
  const ch = channels(env, options);
  const payMethods = [];
  if (confirmed) {
    for (const m of ch.epay.payMethods) payMethods.push({ ...m, min_topup: String(minTopUp(options)) });
    if (ch.stripe.topUpEnabled()) payMethods.push({ name: 'Stripe', type: 'stripe', color: '#635BFF', min_topup: String(ch.stripe.minTopUp) });
    if (ch.pancake.topUpEnabled()) payMethods.push({ name: 'Waffo Pancake', type: 'waffo_pancake', color: '#F97316', min_topup: String(ch.pancake.minTopUp) });
    if (ch.waffo.topUpEnabled()) payMethods.push({ name: 'Waffo (Global Payment)', type: 'waffo', color: '#3B82F6', min_topup: '1' });
    // Creem only advertises products once it is fully configured (the list is
    // what the checkout page submits back as product_id).
    if (ch.creem.topUpEnabled()) {
      for (const p of ch.creem.products) payMethods.push({ name: p.name || p.product_id, type: 'creem', color: '#000000', min_topup: '1', product_id: p.product_id, quota: p.quota, price: p.price });
    }
  }
  return ok({
    enable_online_topup: confirmed && ch.epay.configured && ch.epay.payMethods.length > 0,
    enable_stripe_topup: confirmed && ch.stripe.topUpEnabled(),
    enable_creem_topup: confirmed && ch.creem.topUpEnabled(),
    enable_waffo_topup: confirmed && ch.waffo.topUpEnabled(),
    enable_waffo_pancake_topup: confirmed && ch.pancake.topUpEnabled(),
    enable_redemption: confirmed,
    payment_compliance_confirmed: confirmed,
    payment_compliance_terms_version: COMPLIANCE_TERMS_VERSION,
    waffo_pay_methods: confirmed && ch.waffo.topUpEnabled() ? ch.waffo.payMethods : null,
    creem_products: confirmed ? JSON.stringify(ch.creem.products.map(({ product_id, name, price, currency, quota }) => ({ productId: product_id, name, price, currency, quota }))) : '[]',
    pay_methods: payMethods,
    min_topup: minTopUp(options),
    stripe_min_topup: ch.stripe.minTopUp,
    waffo_min_topup: 1,
    waffo_pancake_min_topup: ch.pancake.minTopUp,
    amount_options: parseAmountDiscount(options.AmountOptions),
    discount: parseAmountDiscount(options.AmountDiscount),
    topup_link: '',
    can_balance_topup: true,
    billing_preference: (await subs.getUserSetting(DB, user.id)).billing_preference,
    subscription_enabled: confirmed,
  });
}

function requireCompliance(options) {
  if (!complianceConfirmed(options)) {
    throw new BillingError('支付、兑换、订阅和邀请奖励功能已停用，管理员需先确认合规条款', { code: 'compliance' });
  }
}

async function previewAmount(DB, user, options, body, kind) {
  requireCompliance(options);
  const amount = toInt(body.amount);
  const ch = channels({}, options);
  const min = kind === 'stripe' ? ch.stripe.minTopUp : minTopUp(options);
  if (amount < min) throw new BillingError(`充值数量不能小于 ${min}`, { code: 'amount' });
  if (kind === 'stripe' && amount > ch.stripe.maxTopUp) throw new BillingError(`充值数量不能超过 ${ch.stripe.maxTopUp}`, { code: 'amount' });
  const group = user.group_name || 'default';
  const ratio = groupRatioFrom(options, group);
  const discount = parseAmountDiscount(options.AmountDiscount)[String(amount)] || 1;
  const money = kind === 'stripe'
    ? topup.stripePayMoney(amount, { unitPrice: ch.stripe.unitPrice, groupRatio: ratio, discount })
    : topup.epayPayMoney(amount, { price: priceFrom(options), groupRatio: ratio, discount });
  // Upstream RequestAmount rejects payMoney <= 0.01.
  if (money <= 0.01) throw new BillingError('支付金额过低', { code: 'amount' });
  try { topup.topUpQuota('epay', { amount }, { quotaPerUnit: quotaPerUnit({}, options) }); } catch { throw new BillingError('充值额度无效'); }
  return topup.formatMoney(money);
}

async function startEpay(DB, env, user, options, body) {
  requireCompliance(options);
  const ch = channels(env, options);
  const amount = toInt(body.amount);
  const min = minTopUp(options);
  if (amount < min) throw new BillingError(`充值数量不能小于 ${min}`, { code: 'amount' });
  const qpu = quotaPerUnit(env, options);
  let credited;
  try { credited = topup.topUpQuota('epay', { amount }, { quotaPerUnit: qpu }); } catch { throw new BillingError('充值额度无效'); }
  const group = user.group_name || 'default';
  const ratio = groupRatioFrom(options, group);
  const discount = parseAmountDiscount(options.AmountDiscount)[String(amount)] || 1;
  const money = topup.epayPayMoney(amount, { price: priceFrom(options), groupRatio: ratio, discount });
  if (money < 0.01) throw new BillingError('支付金额过低', { code: 'amount' });
  if (!ch.epay.hasPayMethod(String(body.payment_method || ''))) throw new BillingError('支付方式不存在', { code: 'method' });
  if (!ch.epay.configured) throw new BillingError('支付信息尚未配置，请联系管理员', { code: 'not-configured' });
  const tradeNo = `USR${user.id}NO${randText(6)}${Date.now()}`;
  const { url, params } = await ch.epay.purchase({
    type: String(body.payment_method),
    out_trade_no: tradeNo,
    notify_url: ch.epay.notifyUrl(),
    name: epayTopUpName(amount),
    money: topup.formatMoney(money),
    device: 'pc',
    return_url: returnUrl(env, options, '/usage-logs'),
  });
  await topup.createTopUp(DB, { userId: user.id, amount, money, tradeNo, paymentMethod: String(body.payment_method), paymentProvider: 'epay' });
  return paymentOk(params, { url });
}

// Non-ASCII-safe random suffix for trade numbers (upstream GetRandomString).
function randText(n = 6) {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(n));
  return [...bytes].map((b) => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('');
}

function returnUrl(env, options, suffix) {
  const base = String(options.PublicBaseUrl || env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  return base ? base + suffix : '';
}

// Upstream common.ValidateRedirectURL (common/url_validator.go): http(s) only,
// hostname must exactly match or be a subdomain of a trusted domain. The
// trusted list comes from TRUSTED_REDIRECT_DOMAINS (upstream env var), with an
// option override and the deployment's own PUBLIC_BASE_URL always trusted.
// Returns the normalized hostname, or null when the URL is unsafe.
export function trustedRedirectHost(raw, env = {}, options = {}) {
  let url;
  try { url = new URL(String(raw || '')); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const host = String(url.hostname || '').toLowerCase();
  if (!host) return null;
  const trusted = [];
  const addList = (v) => {
    for (const part of String(v || '').split(',')) {
      const d = part.trim().toLowerCase().replace(/^\.+/, '').replace(/\/.*$/, '');
      if (d) trusted.push(d);
    }
  };
  addList(env.TRUSTED_REDIRECT_DOMAINS);
  addList(options.TrustedRedirectDomains);
  try {
    const base = new URL(returnUrl(env, options, ''));
    trusted.push(String(base.hostname).toLowerCase());
  } catch { /* no public base configured */ }
  return trusted.some((d) => host === d || host.endsWith('.' + d)) ? host : null;
}

function validRedirect(raw, env, options) {
  return !raw || !!trustedRedirectHost(raw, env, options);
}

async function startStripe(DB, env, user, options, body, _request) {
  requireCompliance(options);
  const ch = channels(env, options);
  if (String(body.payment_method || 'stripe') !== 'stripe') throw new BillingError('不支持的支付渠道', { code: 'method' });
  const amount = toInt(body.amount);
  if (amount < ch.stripe.minTopUp) throw new BillingError(`充值数量不能小于 ${ch.stripe.minTopUp}`, { code: 'amount', data: 10 });
  if (amount > ch.stripe.maxTopUp) throw new BillingError(`充值数量不能超过 ${ch.stripe.maxTopUp}`, { code: 'amount', data: 10 });
  if (!ch.stripe.topUpEnabled()) throw new BillingError('Stripe 未配置或密钥无效', { code: 'not-configured' });
  const group = user.group_name || 'default';
  const ratio = groupRatioFrom(options, group);
  const discount = parseAmountDiscount(options.AmountDiscount)[String(amount)] || 1;
  const money = topup.stripePayMoney(amount, { unitPrice: ch.stripe.unitPrice, groupRatio: ratio, discount });
  const referenceId = await stripeReferenceId(user.id);
  const suppliedSuccess = String(body.success_url || '');
  const suppliedCancel = String(body.cancel_url || '');
  if (!validRedirect(suppliedSuccess, env, options)) {
    throw new BillingError('支付成功跳转地址不在受信域名列表内', { code: 'redirect', status: 400 });
  }
  if (!validRedirect(suppliedCancel, env, options)) {
    throw new BillingError('支付取消跳转地址不在受信域名列表内', { code: 'redirect', status: 400 });
  }
  const successUrl = suppliedSuccess || returnUrl(env, options, '/usage-logs') || undefined;
  const cancelUrl = suppliedCancel || returnUrl(env, options, '/console/topup') || undefined;
  const session = await ch.stripe.createCheckout({
    mode: 'payment', referenceId, priceId: ch.stripe.priceId, quantity: amount,
    successUrl, cancelUrl, customer: user.stripe_customer || '', email: user.email || '',
    allowPromotionCodes: String(options.StripePromotionCodesEnabled || '') === 'true',
  });
  await topup.createTopUp(DB, { userId: user.id, amount, money, tradeNo: referenceId, paymentMethod: 'stripe', paymentProvider: 'stripe' });
  return paymentOk({ pay_link: session.url });
}

async function startCreem(DB, env, user, options, body) {
  requireCompliance(options);
  const ch = channels(env, options);
  const product = ch.creem.findProduct(body.product_id || body.productId);
  if (!product) throw new BillingError('商品不存在', { code: 'product' });
  if (!ch.creem.topUpEnabled()) throw new BillingError('Creem 未配置', { code: 'not-configured' });
  const referenceId = `ref_${randText(6)}${Date.now().toString(36)}`;
  const checkout = await ch.creem.createCheckout({
    productId: product.product_id, requestId: referenceId, email: user.email || '', username: user.username || '',
    productName: product.name, quota: product.quota,
  });
  await topup.createTopUp(DB, { userId: user.id, amount: product.quota, money: Number(product.price) || 0, tradeNo: referenceId, paymentMethod: 'creem', paymentProvider: 'creem' });
  return paymentOk({ checkout_url: checkout.url, order_id: referenceId });
}

async function startPancake(DB, env, user, options, body) {
  requireCompliance(options);
  const ch = channels(env, options);
  const amount = toInt(body.amount);
  if (amount < ch.pancake.minTopUp) throw new BillingError(`充值数量不能小于 ${ch.pancake.minTopUp}`, { code: 'amount' });
  if (!ch.pancake.topUpEnabled()) throw new BillingError('Waffo Pancake 未配置', { code: 'not-configured' });
  const group = user.group_name || 'default';
  const money = topup.epayPayMoney(amount, { price: priceFrom(options), groupRatio: groupRatioFrom(options, group) });
  const tradeNo = pancakeTopUpTradeNo();
  const session = await ch.pancake.createCheckout({ amount: money, buyerId: user.id, buyerEmail: user.email || '', orderExternalId: tradeNo, title: `TopUp ${amount}` });
  await topup.createTopUp(DB, { userId: user.id, amount, money, tradeNo, paymentMethod: 'waffo_pancake', paymentProvider: 'waffo_pancake' });
  return paymentOk({
    checkout_url: session.checkoutUrl, session_id: session.sessionId, expires_at: session.expiresAt,
    order_id: tradeNo, token: session.token, token_expires_at: session.tokenExpiresAt,
  });
}

async function startWaffo(DB, env, user, options, body) {
  requireCompliance(options);
  const ch = channels(env, options);
  if (!ch.waffo.topUpEnabled()) throw new BillingError('Waffo 未配置', { code: 'not-configured' });
  const method = String(body.pay_method || body.payment_method || '');
  if (method && ch.waffo.payMethods.length && !ch.waffo.payMethods.some((m) => m.code === method)) throw new BillingError('支付方式不存在', { code: 'method' });
  const amount = toInt(body.amount);
  if (amount < 1) throw new BillingError('充值数量不能小于 1', { code: 'amount' });
  const group = user.group_name || 'default';
  const money = topup.epayPayMoney(amount, { price: priceFrom(options), groupRatio: groupRatioFrom(options, group) });
  const order = await ch.waffo.createOrder({ amount: money, currency: 'USD', description: `TopUp ${amount}`, buyerId: user.id });
  await topup.createTopUp(DB, { userId: user.id, amount, money, tradeNo: order.merchantOrderId, paymentMethod: 'waffo', paymentProvider: 'waffo' });
  return paymentOk({ merchantOrderId: order.merchantOrderId, redirectUrl: order.redirectUrl, order_id: order.merchantOrderId });
}

// ===========================================================================
// Webhooks

// Stripe: complete a subscription order first, then a wallet top-up (upstream
// fulfillOrder does exactly this, keyed by client_reference_id).
async function stripeFulfil(DB, env, options, tradeNo, customerId, eventType, producer) {
  if (!tradeNo) return { ok: true };
  const providerPayload = JSON.stringify({ customer: customerId, event_type: eventType });
  const subOrder = await subs.getOrderByTradeNo(DB, tradeNo);
  if (subOrder) {
    const r = await subs.completeOrder(DB, { tradeNo, provider: 'stripe', providerPayload });
    if (r.ok && !r.alreadyDone) {
      producer({ userId: subOrder.user_id, plan: r.plan?.title, money: subOrder.money, method: 'stripe' });
    }
    return r;
  }
  const r = await topup.completeTopUp(DB, tradeNo, { expectedProvider: 'stripe', quotaPerUnit: quotaPerUnit(env, options) });
  if (r.ok && !r.alreadyDone) producer({ userId: r.order.user_id, quota: r.quota, money: r.order.money });
  return r;
}

async function stripeWebhook(request, env, options) {
  const ch = channels(env, options);
  if (!ch.stripe.topUpEnabled()) return new Response(null, { status: 403, headers: { 'cache-control': 'no-store' } });
  const raw = await request.text().catch(() => '');
  const v = await verifyStripeWebhook(raw, request.headers.get('stripe-signature') || '', ch.stripe.webhookSecret);
  if (!v.ok) return new Response(null, { status: 400, headers: { 'cache-control': 'no-store' } });
  const event = v.event;
  const type = event.type;
  const tradeNo = stripeObjectValue(event, 'client_reference_id');
  const isFirst = await claimWebhookEvent(env.DB, 'stripe', event.id);
  // Orders complete once by themselves; the event claim only keeps duplicate
  // deliveries from writing a second log line of each kind.
  const producer = (info) => {
    if (!isFirst) return;
    if (info.plan) {
      recordTopUpLog(env.DB, { userId: info.userId, content: subscriptionLogContent(info), callerIp: clientIp(request) }).catch(() => {});
      return;
    }
    recordTopUpLog(env.DB, { userId: info.userId, content: topUpLogContent({ provider: 'stripe', quota: info.quota, money: info.money }), callerIp: clientIp(request) }).catch(() => {});
  };
  if (type === 'checkout.session.completed') {
    const status = stripeObjectValue(event, 'status');
    const paymentStatus = stripeObjectValue(event, 'payment_status');
    // Async methods report complete+unpaid first; async_payment_* settle them.
    if (status === 'complete' && paymentStatus === 'paid') await stripeFulfil(env.DB, env, options, tradeNo, stripeObjectValue(event, 'customer'), type, producer);
  } else if (type === 'checkout.session.async_payment_succeeded') {
    await stripeFulfil(env.DB, env, options, tradeNo, stripeObjectValue(event, 'customer'), type, producer);
  } else if (type === 'checkout.session.async_payment_failed') {
    if (isFirst) await topup.markTopUpStatus(env.DB, tradeNo, { expectedProvider: 'stripe', status: topup.ORDER_FAILED });
  } else if (type === 'checkout.session.expired') {
    if (stripeObjectValue(event, 'status') === 'expired' && isFirst) {
      const subOrder = await subs.getOrderByTradeNo(env.DB, tradeNo);
      if (subOrder) await subs.markOrderStatus(env.DB, { tradeNo, provider: 'stripe', status: subs.ORDER_EXPIRED });
      else await topup.markTopUpStatus(env.DB, tradeNo, { expectedProvider: 'stripe', status: topup.ORDER_EXPIRED });
    }
  }
  return new Response(null, { status: 200, headers: { 'cache-control': 'no-store' } });
}

async function creemWebhook(request, env, options) {
  const ch = channels(env, options);
  if (!ch.creem.topUpEnabled() && !ch.creem.webhookSecret && !ch.creem.testMode) return new Response(null, { status: 403 });
  const raw = await request.text().catch(() => '');
  const v = await verifyCreemWebhook(raw, request.headers.get('creem-signature') || '', ch.creem.webhookSecret, ch.creem.testMode);
  if (!v.ok) return new Response(null, { status: 401 });
  const event = v.event;
  if (event.eventType !== 'checkout.completed') return new Response(null, { status: 200 });
  const order = creemOrder(event);
  if (String(order.status) !== 'paid') return new Response(null, { status: 200 });
  const referenceId = creemRequestId(event);
  if (!referenceId) return new Response(null, { status: 400 });
  if (!(await claimWebhookEvent(env.DB, 'creem', event.id))) return new Response(null, { status: 200 });
  const payload = raw.slice(0, 8192);
  const subOrder = await subs.getOrderByTradeNo(env.DB, referenceId);
  if (subOrder) {
    const r = await subs.completeOrder(env.DB, { tradeNo: referenceId, provider: 'creem', providerPayload: payload });
    if (!r.ok) {
      // Release the claim so the provider retry can try again.
      await env.DB.prepare('DELETE FROM webhook_dedup WHERE scope = ? AND event_id = ?').bind('creem', event.id).run();
      return new Response(null, { status: 500 });
    }
    if (!r.alreadyDone) await recordTopUpLog(env.DB, { userId: subOrder.user_id, content: subscriptionLogContent({ plan: r.plan?.title, money: subOrder.money, method: 'creem' }), callerIp: clientIp(request) }).catch(() => {});
    return new Response(null, { status: 200 });
  }
  if (order.type !== undefined && String(order.type) !== 'onetime') return new Response(null, { status: 200 });
  const cust = creemCustomer(event);
  const r = await topup.completeTopUp(env.DB, referenceId, { expectedProvider: 'creem', quotaPerUnit: quotaPerUnit(env, options) });
  if (!r.ok) {
    await env.DB.prepare('DELETE FROM webhook_dedup WHERE scope = ? AND event_id = ?').bind('creem', event.id).run();
    return new Response(null, { status: r.reason === 'not-found' ? 400 : 500 });
  }
  if (!r.alreadyDone) {
    // Creem fills a missing account email with the buyer's (upstream RechargeCreem).
    if (cust.email) await env.DB.prepare("UPDATE users SET email = ? WHERE id = ? AND email = ''").bind(str(cust.email, 255), r.order.user_id).run();
    await recordTopUpLog(env.DB, { userId: r.order.user_id, content: topUpLogContent({ provider: 'Creem', quota: r.quota, money: r.order.money }), callerIp: clientIp(request) }).catch(() => {});
  }
  return new Response(null, { status: 200 });
}

async function waffoWebhook(request, env, options) {
  const ch = channels(env, options);
  const unsigned = (m) => textResponse(JSON.stringify({ message: m }), 200);
  const signed = async (m) => {
    const body = JSON.stringify({ message: m });
    let sig = '';
    try { sig = await ch.waffo.signResponse(body); } catch { /* key missing */ }
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json', 'x-waffo-signature': sig, 'cache-control': 'no-store' } });
  };
  if (!ch.waffo.topUpEnabled()) return unsigned('failed');
  const raw = await request.text().catch(() => '');
  if (!(await ch.waffo.verify(raw, request.headers.get('x-waffo-signature') || ''))) return signed('failed');
  let event;
  try { event = JSON.parse(raw); } catch { return signed('failed'); }
  const p = parseWaffoPaymentEvent(event);
  if (p.eventType !== 'PAYMENT_NOTIFICATION') return signed('success');
  if (WAFFO_FAILED_STATUSES.has(p.orderStatus)) {
    await topup.markTopUpStatus(env.DB, p.merchantOrderId, { expectedProvider: 'waffo', status: topup.ORDER_FAILED });
    return signed('success');
  }
  if (!WAFFO_SUCCESS_STATUSES.has(p.orderStatus)) return signed('success');
  const r = await topup.completeTopUp(env.DB, p.merchantOrderId, { expectedProvider: 'waffo', quotaPerUnit: quotaPerUnit(env, options) });
  if (!r.ok) return signed('failed');
  if (!r.alreadyDone) await recordTopUpLog(env.DB, { userId: r.order.user_id, content: topUpLogContent({ provider: 'Waffo', quota: r.quota, money: r.order.money }), callerIp: clientIp(request) }).catch(() => {});
  return signed('success');
}

async function pancakeWebhook(request, env, options, envSeg) {
  if (envSeg !== 'test' && envSeg !== 'prod') return textResponse('unknown env', 404);
  const ch = channels(env, options);
  if (!ch.pancake.topUpEnabled()) return textResponse('webhook disabled', 403);
  const raw = await request.text().catch(() => '');
  // Upstream reads x-waffo-signature; the console documents
  // waffo-pancake-signature too, so both spellings are accepted.
  const sig = request.headers.get('x-waffo-signature') || request.headers.get('waffo-pancake-signature') || '';
  const v = await ch.pancake.verify(raw, sig);
  if (!v.ok) return textResponse('invalid signature', 401);
  const ev = parsePancakeEvent(raw);
  if (!ev) return textResponse('bad request', 400);
  if (ev.mode.toLowerCase() !== envSeg) return textResponse('OK', 200);
  if (ev.normalizedType !== 'order.completed') return textResponse('OK', 200);
  const tradeNo = ev.orderMerchantExternalId;
  const isSub = tradeNo.startsWith(PANCAKE_SUB_PREFIX);
  const isFirst = await claimWebhookEvent(env.DB, 'waffo_pancake', ev.id);
  if (!isFirst) return textResponse('OK', 200);
  if (isSub) {
    const r = await subs.completeOrder(env.DB, { tradeNo, provider: 'waffo_pancake', providerPayload: raw.slice(0, 8192) });
    if (!r.ok) {
      await env.DB.prepare('DELETE FROM webhook_dedup WHERE scope = ? AND event_id = ?').bind('waffo_pancake', ev.id).run();
      return textResponse('retry', 500);
    }
    const order = r.order || (await subs.getOrderByTradeNo(env.DB, tradeNo));
    if (!r.alreadyDone && order) await recordTopUpLog(env.DB, { userId: order.user_id, content: subscriptionLogContent({ plan: r.plan?.title, money: order.money, method: 'waffo_pancake' }), callerIp: clientIp(request) }).catch(() => {});
    return textResponse('OK', 200);
  }
  const r = await topup.completeTopUp(env.DB, tradeNo, { expectedProvider: 'waffo_pancake', quotaPerUnit: quotaPerUnit(env, options) });
  if (!r.ok) {
    await env.DB.prepare('DELETE FROM webhook_dedup WHERE scope = ? AND event_id = ?').bind('waffo_pancake', ev.id).run();
    // Unknown orders are acknowledged like upstream ResolveWaffoPancakeTradeNo
    // failures (no point retrying a webhook we can never resolve).
    return r.reason === 'not-found' ? textResponse('OK', 200) : textResponse('retry', 500);
  }
  if (!r.alreadyDone) await recordTopUpLog(env.DB, { userId: r.order.user_id, content: topUpLogContent({ provider: 'Waffo Pancake', quota: r.quota, money: r.order.money }), callerIp: clientIp(request) }).catch(() => {});
  return textResponse('OK', 200);
}

// Epay notify: verify, complete epay orders, reply "success"/"fail" text.
async function epayNotify(request, env, options, url, scope) {
  const ch = channels(env, options);
  if (!complianceConfirmed(options) || !ch.epay.configured) return textResponse('fail');
  const params = await epayCallbackParams(request, url);
  if (Object.keys(params).length === 0) return textResponse('fail');
  const v = await ch.epay.verify(params);
  if (!v.ok) return textResponse('fail');
  // A verified non-success event is acknowledged so the provider stops
  // retrying, but it never credits anything (upstream topup.go:494-500).
  if (v.trade_status !== 'TRADE_SUCCESS') return textResponse('success');
  if (ch.epay.payMethods.length > 0 && !ch.epay.hasPayMethod(String(v.type || ''))) return textResponse('fail');
  const tradeNo = v.out_trade_no;
  if (!validEpayTradeNo(tradeNo)) return textResponse('fail');
  const ip = clientIp(request);
  if (scope === 'sub') {
    const order = await subs.getOrderByTradeNo(env.DB, tradeNo);
    if (!order) return textResponse('fail');
    const r = await subs.completeOrder(env.DB, { tradeNo, provider: 'epay', paymentMethod: v.type, providerPayload: JSON.stringify({ type: v.type, trade_no: v.trade_no }).slice(0, 8192) });
    if (!r.ok) return textResponse('fail');
    if (!r.alreadyDone) await recordTopUpLog(env.DB, { userId: order.user_id, content: subscriptionLogContent({ plan: r.plan?.title, money: order.money, method: v.type }), callerIp: ip }).catch(() => {});
    return textResponse('success');
  }
  const r = await topup.completeTopUp(env.DB, tradeNo, { expectedProvider: 'epay', actualPaymentMethod: v.type, quotaPerUnit: quotaPerUnit(env, options) });
  if (!r.ok) return textResponse('fail');
  if (!r.alreadyDone) await recordTopUpLog(env.DB, { userId: r.order.user_id, content: topUpLogContent({ provider: 'epay', quota: r.quota, money: r.order.money }), callerIp: ip }).catch(() => {});
  return textResponse('success');
}

async function epaySubscriptionReturn(request, env, options, url) {
  const ch = channels(env, options);
  const failUrl = returnUrl(env, options, '/wallet?pay=fail') || '/wallet?pay=fail';
  if (!complianceConfirmed(options) || !ch.epay.configured) return redirect(failUrl);
  const params = await epayCallbackParams(request, url);
  if (Object.keys(params).length === 0) return redirect(failUrl);
  const v = await ch.epay.verify(params);
  if (!v.ok) return redirect(failUrl);
  if (v.trade_status !== 'TRADE_SUCCESS') return redirect(returnUrl(env, options, '/wallet?pay=pending') || '/wallet?pay=pending');
  const order = await subs.getOrderByTradeNo(env.DB, v.out_trade_no);
  if (!order) return redirect(failUrl);
  const r = await subs.completeOrder(env.DB, { tradeNo: v.out_trade_no, provider: 'epay', paymentMethod: v.type });
  return redirect(r.ok ? (returnUrl(env, options, '/wallet?pay=success') || '/wallet?pay=success') : failUrl);
}

// ===========================================================================
// Subscription payments

async function subscriptionPay(DB, env, user, options, planId, method) {
  requireCompliance(options);
  const plan = await subs.getPlan(DB, planId);
  if (!plan) throw new BillingError('订阅计划不存在', { code: 'plan', status: 404 });
  if (!plan.enabled) throw new BillingError('订阅计划未启用');
  const count = await subs.countUserSubscriptionsByPlan(DB, user.id, plan.id);
  if (plan.max_purchase_per_user > 0 && count >= plan.max_purchase_per_user) throw new BillingError('已达到该订阅计划的购买次数上限');
  const ch = channels(env, options);
  const payloadBase = JSON.stringify({ plan_id: plan.id, plan_title: plan.title }).slice(0, 8000);
  if (method === 'epay') return { plan, ch };
  if (method === 'stripe') {
    if (!plan.stripe_price_id) throw new BillingError('该订阅计划未配置 StripePriceId');
    if (!ch.stripe.validApiKey()) throw new BillingError('Stripe 未配置或密钥无效');
    if (!ch.stripe.webhookSecret) throw new BillingError('Stripe webhook 未配置');
    const ref = `sub_ref_${randText(10)}${Date.now().toString(36)}`;
    const session = await ch.stripe.createCheckout({
      mode: 'subscription', referenceId: ref, priceId: plan.stripe_price_id, quantity: 1,
      successUrl: returnUrl(env, options, '/wallet') || undefined, cancelUrl: returnUrl(env, options, '/wallet') || undefined,
      customer: user.stripe_customer || '', email: user.email || '',
    });
    await subs.createOrder(DB, { userId: user.id, planId: plan.id, money: plan.price_amount, tradeNo: ref, paymentMethod: 'stripe', paymentProvider: 'stripe' });
    return { result: paymentOk({ pay_link: session.url }) };
  }
  if (method === 'creem') {
    if (!plan.creem_product_id) throw new BillingError('该订阅计划未配置 CreemProductId');
    if (!ch.creem.webhookSecret && !ch.creem.testMode) throw new BillingError('Creem webhook 未配置');
    if (!ch.creem.topUpEnabled()) throw new BillingError('Creem 未配置');
    const ref = `sub_ref_${randText(6)}${Date.now().toString(36)}`;
    await subs.createOrder(DB, { userId: user.id, planId: plan.id, money: plan.price_amount, tradeNo: ref, paymentMethod: 'creem', paymentProvider: 'creem' });
    const checkout = await ch.creem.createCheckout({ productId: plan.creem_product_id, requestId: ref, email: user.email || '', username: user.username || '', productName: plan.title, quota: 0 });
    return { result: paymentOk({ checkout_url: checkout.url, order_id: ref }) };
  }
  if (method === 'waffo_pancake') {
    if (!plan.waffo_pancake_product_id) throw new BillingError('该订阅计划未配置 WaffoPancakeProductId');
    if (!ch.pancake.topUpEnabled()) throw new BillingError('Waffo Pancake 未配置');
    const tradeNo = pancakeSubscriptionTradeNo();
    await subs.createOrder(DB, { userId: user.id, planId: plan.id, money: plan.price_amount, tradeNo, paymentMethod: 'waffo_pancake', paymentProvider: 'waffo_pancake' });
    let session;
    try {
      session = await ch.pancake.createCheckout({ productId: plan.waffo_pancake_product_id, amount: plan.price_amount, buyerId: user.id, buyerEmail: user.email || '', orderExternalId: tradeNo, title: plan.title });
    } catch (e) {
      await subs.markOrderStatus(DB, { tradeNo, provider: 'waffo_pancake', status: subs.ORDER_FAILED });
      throw e;
    }
    return { result: paymentOk({ checkout_url: session.checkoutUrl, session_id: session.sessionId, expires_at: session.expiresAt, order_id: tradeNo, token: session.token, token_expires_at: session.tokenExpiresAt }) };
  }
  throw new BillingError('不支持的支付方式');
}

async function startSubscriptionEpay(DB, env, user, options, plan) {
  const ch = channels(env, options);
  if (!(plan.price_amount >= 0.01)) throw new BillingError('计划金额过低');
  if (!ch.epay.configured) throw new BillingError('支付信息尚未配置，请联系管理员');
  // Upstream calls url.Parse(GetCallbackAddress() + path), which fails on an
  // empty callback address (ServerAddress unset) with "Callback URL
  // configuration error"; epay also needs an absolute notify URL.
  const notifyUrl = returnUrl(env, options, '/api/subscription/epay/notify');
  if (!notifyUrl) throw new BillingError('回调地址未配置（PUBLIC_BASE_URL / ServerAddress）');
  const tradeNo = `SUBUSR${user.id}NO${randText(6)}${Date.now()}`;
  await subs.createOrder(DB, { userId: user.id, planId: plan.id, money: plan.price_amount, tradeNo, paymentMethod: String(user.__method), paymentProvider: 'epay' });
  let purchase;
  try {
    purchase = await ch.epay.purchase({
      type: String(user.__method), out_trade_no: tradeNo,
      notify_url: notifyUrl,
      name: epaySubscriptionName(plan.title), money: topup.formatMoney(plan.price_amount), device: 'pc',
      return_url: returnUrl(env, options, '/api/subscription/epay/return'),
    });
  } catch (e) {
    await subs.markOrderStatus(DB, { tradeNo, provider: 'epay', status: subs.ORDER_EXPIRED });
    throw e;
  }
  return paymentOk(purchase.params, { url: purchase.url });
}

// ===========================================================================
// Admin

// GAP-041b: an admin may grant a subscription's quota but must never write a
// negative or unrepresentable amount into `total_amount`. Missing values keep
// the upstream default (0); finite grants are normalised through safeQuota and
// saturate at the wallet ceiling instead of wrapping a D1 int64.
function adminGrantQuota(raw, existing) {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, quota: safeQuota(existing?.total_amount ?? 0) };
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    return { ok: false, reason: n < 0 ? 'negative' : 'invalid', quota: safeQuota(existing?.total_amount ?? 0) };
  }
  return { ok: true, quota: adminQuotaChange(0, n).quota };
}

// Reset handlers clear `amount_used`; keep their audit counters inside the
// same representable range and report a checked, non-negative skip count.
function adminResetAudit(r) {
  const planId = safeQuota(r?.plan_id);
  const matched = safeQuota(r?.matched_count);
  const reset = safeQuota(r?.reset_count);
  const users = safeQuota(r?.user_count);
  const skipped = safeQuotaSub(matched, reset);
  return `plan_id=${planId} reset_count=${reset} user_count=${users}${skipped.ok ? ` skipped=${skipped.quota}` : ''}`;
}

async function adminCompleteTopUp(DB, env, options, admin, body, requestId, request) {
  const tradeNo = String(body.trade_no || '').trim();
  if (!tradeNo) throw new BillingError('参数错误');
  const order = await topup.getTopUpByTradeNo(DB, tradeNo);
  if (!order) throw new BillingError('充值订单不存在');
  const qpu = quotaPerUnit(env, options);
  // Pre-flight the exact credit the settlement will apply; admin manual
  // completion is a quota-changing path and must fail rather than write NaN
  // or an oversized value when the order or configuration is corrupt.
  if (order.status !== topup.ORDER_SUCCESS) {
    const expected = adminQuotaChange(0, topup.topUpQuota(order.payment_provider, order, { quotaPerUnit: qpu }));
    if (!expected.ok || expected.quota <= 0) throw new BillingError('充值额度无效');
  }
  const r = await topup.completeTopUp(DB, tradeNo, { quotaPerUnit: qpu });
  if (!r.ok) throw new BillingError(r.error || '补单失败');
  const credited = safeQuota(r.quota);
  if (!r.alreadyDone) {
    await recordTopUpLog(DB, { userId: order.user_id, content: adminCompleteLogContent({ quota: credited, money: order.money }), callerIp: clientIp(request), requestId }).catch(() => {});
    await audit(DB, admin, 'topup.manual_complete', `trade_no=${tradeNo} quota=${credited}`, order.user_id);
  }
  return ok({ trade_no: tradeNo, quota: credited || null, already_completed: !!r.alreadyDone });
}

// ===========================================================================
// Invoices & orders listing (user)

async function listInvoices(DB, user, url, options) {
  const rows = await DB.prepare('SELECT * FROM topups WHERE user_id = ? ORDER BY id DESC LIMIT 500').bind(user.id).all();
  const subRows = await DB.prepare('SELECT * FROM subscription_orders WHERE user_id = ? ORDER BY id DESC LIMIT 500').bind(user.id).all();
  const plans = new Map((await subs.listPlans(DB)).map((p) => [p.id, p.title]));
  const qpu = quotaPerUnit({}, options);
  const all = [
    ...(rows.results || []).map((r) => invoiceFromOrder('topup', topup.topUpFromRow(r), { username: user.username, quotaPerUnit: qpu })),
    ...(subRows.results || []).map((r) => {
      const o = subs.orderFromRow(r);
      return invoiceFromOrder('subscription', { ...o, create_time: o.create_time }, { planTitle: plans.get(o.plan_id) || '', username: user.username });
    }),
  ].sort((a, b) => b.created_at - a.created_at || b.order_id - a.order_id);
  const page = paginate(all, { p: toInt(url.searchParams.get('p'), 1), page_size: toInt(url.searchParams.get('page_size'), 20) });
  return ok({ ...page, summary: invoiceSummary(all) });
}

// ===========================================================================
// Router

function isAdminUser(u) { return isAdmin(u); }

export async function handleBilling(request, env, path, url, requestId = '') {
  try {
    // Reading the table list costs one cheap query and makes the module safe
    // however the host dispatches: any billing request creates the tables, and
    // deployments that mounted the module earlier get them on the next call.
    await ensureBillingSchema(env.DB);
    const options = await loadOptions(env.DB);

    if (path === '/api/__runtime_info') return ok(billingRuntimeInfo(env));

    // ---- unauthenticated hooks first ----
    if (request.method === 'POST' && path === '/api/stripe/webhook') return await stripeWebhook(request, env, options);
    if (request.method === 'POST' && path === '/api/creem/webhook') return await creemWebhook(request, env, options);
    if (request.method === 'POST' && path === '/api/waffo/webhook') return await waffoWebhook(request, env, options);
    if (request.method === 'POST' && path.startsWith('/api/waffo-pancake/webhook/')) {
      return await pancakeWebhook(request, env, options, path.slice('/api/waffo-pancake/webhook/'.length));
    }
    if (path === '/api/user/epay/notify' && (request.method === 'GET' || request.method === 'POST')) {
      return await epayNotify(request, env, options, url, 'topup');
    }
    if (path === '/api/subscription/epay/notify' && (request.method === 'GET' || request.method === 'POST')) {
      return await epayNotify(request, env, options, url, 'sub');
    }
    if (path === '/api/subscription/epay/return' && (request.method === 'GET' || request.method === 'POST')) {
      return await epaySubscriptionReturn(request, env, options, url);
    }
    if (path === '/api/internal/maintenance') {
      return await handleInternalMaintenance(request, env, options, requestId);
    }

    const user = await currentUser(request, env);
    if (!user) return fail('unauthorized', 401);

    const method = request.method;

    // ---- /api/user/* payment endpoints (normally reached via handleUser) ----
    if (path === '/api/user/topup/info' && method === 'GET') return await topUpInfo(env.DB, env, user, options);
    if (path === '/api/user/topup/self' && method === 'GET') return ok(await topup.listUserTopUps(env.DB, user.id, url));
    if ((path === '/api/user/amount' || path === '/api/user/stripe/amount') && (method === 'POST' || method === 'GET')) {
      const body = method === 'POST' ? await readJson(request) : { amount: url.searchParams.get('amount') };
      if (!body) return paymentError('Invalid parameters');
      try { return paymentOk(await previewAmount(env.DB, user, options, body, path.includes('stripe') ? 'stripe' : 'epay')); } catch (e) { return payError(e); }
    }
    if (path === '/api/user/pay' && method === 'POST') {
      const body = await readJson(request);
      if (!body) return paymentError('Invalid parameters');
      try { return await startEpay(env.DB, env, user, options, body); } catch (e) { return payError(e); }
    }
    if (path === '/api/user/stripe/pay' && method === 'POST') {
      const body = await readJson(request);
      if (!body) return paymentError('Invalid parameters');
      try { return await startStripe(env.DB, env, user, options, body, request); } catch (e) { return payError(e); }
    }
    if (path === '/api/user/creem/pay' && method === 'POST') {
      const body = await readJson(request);
      if (!body) return paymentError('Invalid parameters');
      try { return await startCreem(env.DB, env, user, options, body); } catch (e) { return payError(e); }
    }
    if (path === '/api/user/waffo/pay' && method === 'POST') {
      const body = await readJson(request);
      if (!body) return paymentError('Invalid parameters');
      try { return await startWaffo(env.DB, env, user, options, body); } catch (e) { return payError(e); }
    }
    if (path === '/api/user/waffo/amount' && method === 'POST') {
      try {
        const body = await readJson(request) || {};
        requireCompliance(options);
        const amount = toInt(body.amount);
        if (amount < 1) throw new BillingError('充值数量不能小于 1');
        const money = topup.epayPayMoney(amount, { price: priceFrom(options), groupRatio: groupRatioFrom(options, user.group_name || 'default') });
        return paymentOk(topup.formatMoney(money));
      } catch (e) { return payError(e); }
    }
    if (path === '/api/user/waffo-pancake/amount' && method === 'POST') {
      try {
        const body = await readJson(request) || {};
        requireCompliance(options);
        const ch = channels(env, options);
        const amount = toInt(body.amount);
        if (amount < ch.pancake.minTopUp) throw new BillingError(`充值数量不能小于 ${ch.pancake.minTopUp}`);
        const money = topup.epayPayMoney(amount, { price: priceFrom(options), groupRatio: groupRatioFrom(options, user.group_name || 'default') });
        return paymentOk(topup.formatMoney(money));
      } catch (e) { return payError(e); }
    }
    if (path === '/api/user/waffo-pancake/pay' && method === 'POST') {
      const body = await readJson(request);
      if (!body) return paymentError('Invalid parameters');
      try { return await startPancake(env.DB, env, user, options, body); } catch (e) { return payError(e); }
    }
    // ---- admin top-up order management ----
    if (path === '/api/user/topup' && method === 'GET') {
      if (!isAdminUser(user)) return fail('需要管理员权限', 403);
      return ok(await topup.listAllTopUps(env.DB, url));
    }
    if (path === '/api/user/topup/complete' && method === 'POST') {
      if (!isAdminUser(user)) return fail('需要管理员权限', 403);
      const body = await readJson(request);
      if (!body) return fail('参数错误');
      try { return await adminCompleteTopUp(env.DB, env, options, user, body, requestId, request); } catch (e) { return apiError(e); }
    }

    // ---- /api/subscription (user) ----
    if (path === '/api/subscription/plans' && method === 'GET') {
      if (!complianceConfirmed(options)) return ok([]);
      return ok((await subs.listPlans(env.DB, { enabledOnly: true })).map((plan) => ({ plan: withPlanDefaults(plan) })));
    }
    if (path === '/api/subscription/self' && method === 'GET') {
      const setting = await subs.getUserSetting(env.DB, user.id);
      return ok({
        billing_preference: setting.billing_preference,
        subscriptions: await subs.getActiveSubscriptions(env.DB, user.id),
        all_subscriptions: await subs.getAllUserSubscriptions(env.DB, user.id),
      });
    }
    if (path === '/api/subscription/self/preference' && method === 'PUT') {
      const body = await readJson(request);
      if (!body) return fail('参数错误');
      const pref = subs.normalizeBillingPreference(body.billing_preference);
      await subs.updateUserSetting(env.DB, user.id, { billing_preference: pref });
      return ok({ billing_preference: pref });
    }
    if (path === '/api/subscription/balance/pay' && method === 'POST') {
      const body = await readJson(request);
      if (!body || toInt(body.plan_id) <= 0) return fail('参数错误');
      try { requireCompliance(options); } catch (e) { return apiError(e); }
      try {
        const r = await subs.purchaseWithBalance(env.DB, user.id, toInt(body.plan_id), { quotaPerUnit: quotaPerUnit(env, options) });
        await recordTopUpLog(env.DB, {
          userId: user.id, requestId,
          content: subscriptionBalanceLogContent({ plan: r.plan.title, money: r.plan.price_amount, quota: r.charged_quota }),
          callerIp: clientIp(request),
        }).catch(() => {});
        return ok({ plan_id: r.plan.id, order_trade_no: r.order.trade_no, charged_quota: r.charged_quota, subscription_id: r.subscription_id });
      } catch (e) { return apiError(e); }
    }
    const subPay = path.match(/^\/api\/subscription\/(epay|stripe|creem|waffo-pancake)\/pay$/);
    if (subPay && method === 'POST') {
      const body = await readJson(request);
      if (!body || toInt(body.plan_id) <= 0) return paymentError('Invalid parameters');
      const methodName = { epay: 'epay', stripe: 'stripe', creem: 'creem', 'waffo-pancake': 'waffo_pancake' }[subPay[1]];
      try {
        if (methodName === 'epay') {
          const plan = await subs.getPlan(env.DB, toInt(body.plan_id));
          if (!plan) throw new BillingError('订阅计划不存在');
          // validate method / enabled / limit before creating anything
          requireCompliance(options);
          if (!plan.enabled) throw new BillingError('订阅计划未启用');
          const count = await subs.countUserSubscriptionsByPlan(env.DB, user.id, plan.id);
          if (plan.max_purchase_per_user > 0 && count >= plan.max_purchase_per_user) throw new BillingError('已达到该订阅计划的购买次数上限');
          const ch = channels(env, options);
          if (!ch.epay.hasPayMethod(String(body.payment_method || ''))) throw new BillingError('支付方式不存在');
          const withMethod = { ...user, __method: String(body.payment_method) };
          return await startSubscriptionEpay(env.DB, env, withMethod, options, plan);
        }
        const r = await subscriptionPay(env.DB, env, user, options, toInt(body.plan_id), methodName);
        return r.result;
      } catch (e) { return payError(e); }
    }

    // ---- subscription order list / invoices for the current user ----
    if (path === '/api/subscription/orders' && method === 'GET') {
      const r = await env.DB.prepare('SELECT * FROM subscription_orders WHERE user_id = ? ORDER BY id DESC LIMIT 200').bind(user.id).all();
      const plans = new Map((await subs.listPlans(env.DB)).map((p) => [p.id, p.title]));
      const items = (r.results || []).map((row) => { const o = subs.orderFromRow(row); return orderDto('subscription', o, plans.get(o.plan_id)); });
      const page = paginate(items, { p: toInt(url.searchParams.get('p'), 1), page_size: toInt(url.searchParams.get('page_size'), 20) });
      return ok(page);
    }
    if (path === '/api/subscription/invoices' && method === 'GET') return await listInvoices(env.DB, user, url, options);
    if (path.startsWith('/api/subscription/invoices/') && method === 'GET') {
      return invoiceByNumber(env.DB, user, options, decodeURIComponent(path.slice('/api/subscription/invoices/'.length)));
    }

    // ---- /api/subscription/admin ----
    if (path.startsWith('/api/subscription/admin/')) {
      if (!isAdminUser(user)) return fail('需要管理员权限', 403);
      return await handleSubscriptionAdmin(request, env, options, user, path, url);
    }
    if (path.startsWith('/api/subscription')) return fail('not found', 404);

    // ---- compliance / option management ----
    if (path === '/api/option/payment_compliance' && method === 'POST') {
      // Upstream: the whole /api/option group sits behind RootAuth.
      if (!isAdminUser(user)) return fail('需要管理员权限', 403);
      const body = await readJson(request);
      if (!body || body.confirmed !== true) return fail('请确认合规声明');
      const now = nowSec();
      await env.DB.batch([
        env.DB.prepare("INSERT INTO options (key, value) VALUES ('PaymentComplianceConfirmedAt', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(now)),
        env.DB.prepare("INSERT INTO options (key, value) VALUES ('PaymentComplianceConfirmedBy', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(user.id)),
        env.DB.prepare("INSERT INTO options (key, value) VALUES ('PaymentComplianceTermsVersion', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(COMPLIANCE_TERMS_VERSION),
      ]);
      await audit(env.DB, user, 'payment.compliance_confirmed', `ip=${clientIp(request)} version=${COMPLIANCE_TERMS_VERSION}`);
      return ok({ confirmed: true, terms_version: COMPLIANCE_TERMS_VERSION, confirmed_at: now, confirmed_by: user.id });
    }
    if (path === '/api/option/payment_config' && (method === 'PUT' || method === 'POST')) {
      if (!isAdminUser(user)) return fail('需要管理员权限', 403);
      const body = await readJson(request);
      if (!body) return fail('参数错误');
      const entries = Object.entries(body).filter(([k]) => WRITABLE_OPTIONS.has(k));
      if (!entries.length) return fail('没有可更新的配置项');
      await env.DB.batch(entries.map(([k, v]) => env.DB.prepare(
        'INSERT INTO options (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      ).bind(k, typeof v === 'string' ? v : JSON.stringify(v))));
      await audit(env.DB, user, 'payment.config_update', entries.map(([k]) => k).join(','));
      return ok({ updated: entries.map(([k]) => k) });
    }
    if (path === '/api/option/payment_config' && method === 'GET') {
      if (!isAdminUser(user)) return fail('需要管理员权限', 403);
      const out = {};
      for (const k of WRITABLE_OPTIONS) if (options[k] !== undefined) out[k] = options[k];
      for (const k of OPTION_KEYS) if (k.startsWith('PaymentCompliance')) out[k] = options[k] || '';
      return ok(out);
    }
    if (path.startsWith('/api/option/waffo-pancake/')) {
      if (!isAdminUser(user)) return fail('需要管理员权限', 403);
      const route = path.slice('/api/option/waffo-pancake/'.length);
      // Same test/staging override the checkout channel honours: production
      // has no PANCAKE_API_BASE, so the console keeps calling api.waffo.ai.
      const adminArgs = { options, baseUrl: env.PANCAKE_API_BASE, fetchImpl: (u, i) => fetch(u, i) };
      if (route === 'catalog' && method === 'GET') {
        try {
          return paymentOk(await pancakeAdmin.listCatalog({ ...adminArgs, query: Object.fromEntries(url.searchParams) }));
        } catch (e) {
          const message = /credentials are not configured/.test(e.message)
            ? e.message : 'Failed to fetch the catalog';
          return paymentError(message);
        }
      }
      if (route === 'pair' && method === 'POST') {
        const body = await readJson(request) || {};
        let result;
        try {
          result = await pancakeAdmin.createPair({ ...adminArgs, body });
        } catch (e) {
          return paymentError(e.message);
        }
        if (result.orphan_store || result.error) {
          const data = { error: result.error };
          if (result.orphan_store) Object.assign(data, {
            store_id: result.store_id, store_name: result.store_name, orphan_store: true,
          });
          return jsonResponse({ message: 'error', data });
        }
        return paymentOk(result);
      }
      if (route === 'save' && method === 'POST') {
        const body = await readJson(request) || {};
        try {
          const data = await pancakeAdmin.saveConfig(env.DB, options, body);
          await audit(env.DB, user, 'waffo_pancake.config_save', `store_id=${data.store_id} product_id=${data.product_id}`);
          return paymentOk(data);
        } catch (e) {
          return paymentError('Failed to save configuration');
        }
      }
      if (route === 'subscription-product' && method === 'POST') {
        const body = await readJson(request) || {};
        if (!String(body.name || '').trim()) return paymentError('Plan name cannot be empty');
        if (!String(body.amount || '').trim()) return paymentError('Plan price cannot be empty');
        try {
          return paymentOk(await pancakeAdmin.createSubscriptionProduct({ ...adminArgs, body }));
        } catch (e) {
          const message = /not fully configured/.test(e.message)
            ? 'Waffo Pancake is not fully configured. Complete the gateway binding in payment settings first.'
            : 'Failed to create the plan product';
          return paymentError(message);
        }
      }
      if (route === 'subscription-product-options' && method === 'GET') {
        try {
          return paymentOk(await pancakeAdmin.subscriptionProductOptions(adminArgs));
        } catch (e) {
          const message = /not fully configured/.test(e.message)
            ? 'Waffo Pancake is not fully configured. Complete the gateway binding in payment settings first.'
            : 'Failed to fetch the product list';
          return paymentError(message);
        }
      }
      return fail('not found', 404);
    }

    return ownsBillingPath(path, request.method) ? fail('not found', 404) : null;
  } catch (e) {
    return apiError(e);
  }
}

async function invoiceByNumber(DB, user, options, no) {
  const m = String(no || '').match(/^(S?INV)-(\d{8})-(\d{1,9})$/);
  if (!m) return fail('账单不存在', 404);
  const kind = m[1] === 'INV' ? 'topup' : 'subscription';
  const id = toInt(m[3]);
  const qpu = quotaPerUnit({}, options);
  if (kind === 'topup') {
    const row = await DB.prepare('SELECT * FROM topups WHERE id = ? AND user_id = ?').bind(id, user.id).first();
    if (!row) return fail('账单不存在', 404);
    return ok(invoiceFromOrder('topup', topup.topUpFromRow(row), { username: user.username, quotaPerUnit: qpu }));
  }
  const row = await DB.prepare('SELECT * FROM subscription_orders WHERE id = ? AND user_id = ?').bind(id, user.id).first();
  if (!row) return fail('账单不存在', 404);
  const plan = await subs.getPlan(DB, Number(row.plan_id));
  return ok(invoiceFromOrder('subscription', subs.orderFromRow(row), { planTitle: plan?.title || '', username: user.username }));
}

async function handleSubscriptionAdmin(request, env, options, admin, path, url) {
  const method = request.method;
  const DB = env.DB;
  const rest = path.slice('/api/subscription/admin'.length);
  try {
    if (rest === '/plans' && method === 'GET') return ok((await subs.listPlans(DB)).map((plan) => ({ plan: withPlanDefaults(plan) })));
    if (rest === '/plans' && method === 'POST') {
      const body = await readJson(request);
      if (!body) return fail('参数错误');
      const groups = await knownGroups(DB);
      const grant = adminGrantQuota(body.plan?.total_amount);
      if (!grant.ok) return fail(grant.reason === 'negative' ? '总额度不能为负数' : '总额度无效');
      const plan = await subs.createPlan(DB, subs.normalizePlanInput({ ...body.plan, total_amount: grant.quota }, { knownGroups: groups }));
      await audit(DB, admin, 'subscription.plan_create', `plan_id=${plan.id} title=${plan.title}`, plan.id);
      return ok(withPlanDefaults(plan));
    }
    const planIdMatch = rest.match(/^\/plans\/(\d+)$/);
    if (planIdMatch && (method === 'PUT' || method === 'PATCH')) {
      const id = toInt(planIdMatch[1]);
      const body = await readJson(request);
      if (!body) return fail('参数错误');
      if (method === 'PATCH') {
        if (typeof body.enabled !== 'boolean') return fail('参数错误');
        await subs.setPlanEnabled(DB, id, body.enabled);
        await audit(DB, admin, 'subscription.plan_status', `plan_id=${id} enabled=${body.enabled}`, id);
        return ok({});
      }
      const existing = await subs.getPlan(DB, id);
      if (!existing) return fail('订阅计划不存在', 404);
      const merged = { ...existing, ...(body.plan || {}) };
      const grant = adminGrantQuota(body.plan?.total_amount, existing);
      if (!grant.ok) return fail(grant.reason === 'negative' ? '总额度不能为负数' : '总额度无效');
      const plan = await subs.updatePlan(DB, id, subs.normalizePlanInput({ ...merged, total_amount: grant.quota }, { knownGroups: await knownGroups(DB) }));
      await audit(DB, admin, 'subscription.plan_update', `plan_id=${id} title=${plan.title}`, id);
      return ok(withPlanDefaults(plan));
    }
    if (rest === '/bind' && method === 'POST') {
      const body = await readJson(request);
      if (!body || toInt(body.user_id) <= 0 || toInt(body.plan_id) <= 0) return fail('参数错误');
      const r = await subs.bindSubscription(DB, toInt(body.user_id), toInt(body.plan_id));
      await audit(DB, admin, 'subscription.bind', `user_id=${body.user_id} plan_id=${body.plan_id}`, toInt(body.user_id));
      return ok(r.message ? { message: r.message, subscription_id: r.subscription_id } : {});
    }
    const resetPlan = rest.match(/^\/plans\/(\d+)\/subscriptions\/reset$/);
    if (resetPlan && method === 'POST') {
      const body = (await readJson(request)) || {};
      const advance = body.advance_reset_time === undefined ? true : !!body.advance_reset_time;
      const r = await subs.adminResetPlanSubscriptions(DB, toInt(resetPlan[1]), advance);
      await audit(DB, admin, 'subscription.plan_reset', adminResetAudit(r), safeQuota(r.plan_id));
      await logResets(DB, r);
      return ok(r);
    }
    const userSubs = rest.match(/^\/users\/(\d+)\/subscriptions$/);
    if (userSubs && method === 'GET') return ok(await subs.getAllUserSubscriptions(DB, toInt(userSubs[1])));
    if (userSubs && method === 'POST') {
      const body = await readJson(request);
      if (!body || toInt(body.plan_id) <= 0) return fail('参数错误');
      const r = await subs.bindSubscription(DB, toInt(userSubs[1]), toInt(body.plan_id));
      await audit(DB, admin, 'subscription.bind', `user_id=${userSubs[1]} plan_id=${body.plan_id}`, toInt(userSubs[1]));
      return ok(r.message ? { message: r.message, subscription_id: r.subscription_id } : {});
    }
    const userReset = rest.match(/^\/users\/(\d+)\/subscriptions\/reset$/);
    if (userReset && method === 'POST') {
      const body = await readJson(request);
      if (!body || toInt(body.plan_id) <= 0) return fail('参数错误');
      const advance = body.advance_reset_time === undefined ? true : !!body.advance_reset_time;
      const r = await subs.adminResetUserSubscriptionsByPlan(DB, toInt(userReset[1]), toInt(body.plan_id), advance);
      await audit(DB, admin, 'subscription.user_plan_reset', `user_id=${toInt(userReset[1])} ${adminResetAudit(r)}`, toInt(userReset[1]));
      await logResets(DB, r);
      return ok(r);
    }
    const invalidate = rest.match(/^\/user_subscriptions\/(\d+)\/invalidate$/);
    if (invalidate && method === 'POST') {
      const r = await subs.invalidateUserSubscription(DB, toInt(invalidate[1]));
      await audit(DB, admin, 'subscription.invalidate', `sub_id=${invalidate[1]} downgraded_to=${r.downgraded_to}`, r.subscription.user_id);
      return ok(r.downgraded_to ? { message: `用户分组将回退为 ${r.downgraded_to}` } : {});
    }
    const del = rest.match(/^\/user_subscriptions\/(\d+)$/);
    if (del && method === 'DELETE') {
      const r = await subs.deleteUserSubscription(DB, toInt(del[1]));
      await audit(DB, admin, 'subscription.delete', `sub_id=${del[1]} downgraded_to=${r.downgraded_to}`, r.subscription.user_id);
      return ok(r.downgraded_to ? { message: `用户分组将回退为 ${r.downgraded_to}` } : {});
    }
    return fail('not found', 404);
  } catch (e) { return apiError(e); }
}

async function logResets(DB, r) {
  if (!r || !r.reset_count) return;
  for (const userId of r.affected_user_ids || []) {
    await DB.prepare(
      `INSERT INTO logs (user_id, token_id, token_name, model_name, type, content, quota, created_at, group_name)
       VALUES (?, NULL, '', '', 3, ?, 0, ?, 'default')`
    ).bind(userId, `订阅额度已重置，计划: ${r.plan_title} (${r.plan_id})`, nowSec()).run().catch(() => {});
  }
}

async function knownGroups(DB) {
  const row = await DB.prepare("SELECT value FROM options WHERE key = 'group_ratio'").first();
  let map = { default: 1, vip: 1, svip: 1 };
  if (row?.value) { try { const v = JSON.parse(row.value); if (v && typeof v === 'object') map = { default: 1, vip: 1, svip: 1, ...v }; } catch { /* keep defaults */ } }
  return map;
}

// Dev/ops trigger for the periodic task (wrangler.toml cron when available).
// Disabled by default: it mutates every user's subscriptions.
async function handleInternalMaintenance(request, env, options, requestId) {
  if (request.method !== 'POST') return fail('not found', 404);
  if (String(env.BILLING_MAINTENANCE_ENABLED || '') !== 'true') return fail('forbidden', 403);
  const user = await currentUser(request, env);
  const token = request.headers.get('x-newapi-internal') || '';
  const viaToken = constantTime(env.BILLING_MAINTENANCE_TOKEN || '', token) && token !== '';
  if (!isAdmin(user) && !viaToken) return fail('forbidden', 403);
  const r = await subs.runSubscriptionMaintenance(env.DB);
  const dedup = await cleanupWebhookDedup(env.DB).catch(() => 0);
  return ok({ ...r, webhook_dedup_cleaned: dedup, request_id: requestId });
}

function constantTime(a, b) {
  if (!a || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// Cron entry point (call from worker.scheduled).
export async function runScheduled(env, ctx) {
  await ensureBillingSchema(env.DB);
  const run = subs.runSubscriptionMaintenance(env.DB)
    .then((r) => cleanupWebhookDedup(env.DB).then((d) => ({ ...r, webhook_dedup_cleaned: d })))
    .catch((e) => { console.error('[billing] maintenance failed', e?.stack || e); });
  if (ctx?.waitUntil) ctx.waitUntil(run); else await run;
}

// Re-exports for tests / integrations.
export { subs, topup, jsonResponse };


// Introspection for operator tooling / the verification suite: which runtime
// capabilities this Worker exposes (Workers has no Node `process`, no
// `createHash`, etc.) and the signature outcome of the last inbound webhook.
// Kept in a new module-level function so the main router stays untouched.
export const lastWebhook = { at: 0, provider: '', reason: '', header: '', body: '' };
globalThis.__webhookNote = (provider, out, header, body) => {
  Object.assign(lastWebhook, { at: Date.now(), provider, reason: out.ok ? 'ok' : String(out.reason || ''), header: String(header || '').slice(0, 120), body: String(body || '').slice(0, 80) });
};
globalThis.__pancakeNote = (signature, body) => {
  Object.assign(lastWebhook, { at: Date.now(), provider: 'waffo_pancake', reason: 'checked', header: String(signature || '').slice(0, 40), body: String(body || '').slice(0, 80) });
};

export function billingRuntimeInfo(env = {}) {
  return {
    webcrypto: typeof globalThis.crypto?.subtle?.importKey === 'function',
    randomSource: typeof globalThis.crypto?.getRandomValues === 'function',
    fetch: typeof fetch === 'function',
    nodeProcess: typeof globalThis.process !== 'undefined',
    maintenanceEnabled: String(env.BILLING_MAINTENANCE_ENABLED || '') === 'true',
    paymentApiBaseConfigured: !!env.PAYMENT_API_BASE,
  };
}
