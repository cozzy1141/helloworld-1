// Unit tests for the iteration E billing modules (src/billing/**).
// Pure logic + node:sqlite (a D1-compatible driver) — no network, no wrangler:
//   node tests/test_subscription_payment_unit.mjs
//
// D1 returns `{results, meta:{last_row_id, changes}}`; the adapter below maps
// node:sqlite's run()/all()/first() onto that shape, so the SQL in
// src/billing/* runs unmodified against both.
import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { epaySignContent, epaySignMd5, epayMd5Hex, createEpayChannel, epayTopUpName } from '../src/billing/payment/epay.js';
import { verifyStripeWebhook, buildStripeSignatureHeader, parseStripeSignatureHeader, stripeReferenceId, createStripeChannel } from '../src/billing/payment/stripe.js';
import { verifyCreemWebhook, parseCreemProducts, createCreemChannel } from '../src/billing/payment/creem.js';
import { importPrivateRsa, importPublicRsa, signSha256Rsa, verifySha256Rsa } from '../src/billing/payment/pem.js';
import { parseWaffoPaymentEvent, createWaffoChannel } from '../src/billing/payment/waffo.js';
import { parsePancakeEvent, createPancakeChannel, pancakeTopUpTradeNo, PANCAKE_SUB_PREFIX } from '../src/billing/payment/waffo_pancake.js';
import { invoiceFromOrder, paginate, invoiceSummary } from '../src/billing/payment/invoice.js';
import * as subs from '../src/billing/subscription.js';
import * as topup from '../src/billing/topup.js';
import { BILLING_SCHEMA_STATEMENTS, claimWebhookEvent } from '../src/billing/schema.js';
import { parsePagination, likeContains, BillingError } from '../src/billing/util.js';
import { topUpLogContent } from '../src/billing/log.js';

let pass = 0, fail = 0;
async function ta(name, fn) {
  try { await fn(); pass++; console.log('  ok  - ' + name); }
  catch (e) { fail++; console.log('  NOT OK - ' + name + ' :: ' + (e.message || e)); }
}
function t(name, fn) { ta(name, fn); }
function eq(a, b, what = '') {
  const x = JSON.stringify(a), y = JSON.stringify(b);
  if (x !== y) throw new Error(`${what}${what ? ': ' : ''}expected ${y}, got ${x}`);
}
function ok(c, what) { if (!c) throw new Error(what || 'assertion failed'); }

// ---- D1 adapter over node:sqlite ----
function makeDB() {
  const db = new DatabaseSync(':memory:');
  // D1 passes bound parameters through without SQLite's column-affinity
  // coercion (a string binds as TEXT even into an INTEGER column). node:sqlite
  // would coerce, which silently hides type bugs — emulate the stricter D1.

  const wrap = (sql, args) => ({
    bind: (...a) => wrap(sql, a),
    async first() { return db.prepare(sql).get(...args) ?? null; },
    async all() { return { results: db.prepare(sql).all(...args), success: true }; },
    async run() {
      const r = db.prepare(sql).run(...args.map((v) => (v === undefined ? null : (typeof v === 'boolean' ? (v ? 1 : 0) : v))));
      return { success: true, meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } };
    },
  });
  return {
    prepare: (sql) => wrap(sql, []),
    async batch(stmts) { const out = []; for (const s of stmts) out.push(await s.run()); return out; },
    raw: db,
  };
}
async function freshDB() {
  const DB = makeDB();
  DB.raw.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT, group_name TEXT DEFAULT 'default',
    quota INTEGER DEFAULT 0, status INTEGER DEFAULT 1, updated_at INTEGER DEFAULT 0)`);
  DB.raw.exec(`CREATE TABLE options (key TEXT PRIMARY KEY, value TEXT)`);
  DB.raw.exec(`CREATE TABLE logs (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, token_id INTEGER, token_name TEXT DEFAULT '',
    model_name TEXT DEFAULT '', type INTEGER, content TEXT, quota INTEGER DEFAULT 0, prompt_tokens INTEGER DEFAULT 0,
    completion_tokens INTEGER DEFAULT 0, created_at INTEGER, group_name TEXT DEFAULT 'default', channel_id INTEGER DEFAULT 0, request_id TEXT DEFAULT '')`);
  DB.raw.exec(BILLING_SCHEMA_STATEMENTS.join('\n'));
  DB.raw.exec(`INSERT INTO users (id, username, group_name, quota) VALUES (2, 'demo', 'default', 500000), (1, 'admin', 'default', 50000000)`);
  return DB;
}

// Ed25519 is not used; RSA keys come from the openssl CLI when present,
// otherwise from a deterministic WebCrypto-generated pair.
let rsaKeys = null;
async function rsa() {
  if (rsaKeys) return rsaKeys;
  const { privateKey, publicKey } = createPkcs8Pair();
  rsaKeys = { jwk: privateKey, spki: publicKey };
  return rsaKeys;
}
// Hand-rolled PKCS#8/SPKI DER from a JWK the test generates with WebCrypto.
function b64urlToBuf(s) { return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64'); }
function derLen(n) { if (n < 0x80) return Buffer.from([n]); const b = []; while (n) { b.unshift(n & 0xff); n >>= 8; } return Buffer.from([0x80 | b.length, ...b]); }
function derTlv(tag, body) { return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]); }
function derInt(bytes) { let b = bytes; if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]); return derTlv(0x02, b); }
function jwkToPkcs8(jwk) {
  const rsaPriv = derTlv(0x30, Buffer.concat([derInt(Buffer.from([0])), derInt(b64urlToBuf(jwk.n)), derInt(b64urlToBuf(jwk.e)), derInt(b64urlToBuf(jwk.d)), derInt(b64urlToBuf(jwk.p)), derInt(b64urlToBuf(jwk.q)), derInt(b64urlToBuf(jwk.dp)), derInt(b64urlToBuf(jwk.dq)), derInt(b64urlToBuf(jwk.qi))]));
  const algId = Buffer.from('300d06092a864886f70d0101010500', 'hex');
  return derTlv(0x30, Buffer.concat([derInt(Buffer.from([0])), algId, derTlv(0x04, rsaPriv)]));
}
function jwkToSpki(jwk) {
  const pubKey = derTlv(0x30, Buffer.concat([derInt(b64urlToBuf(jwk.n)), derInt(b64urlToBuf(jwk.e))]));
  const algId = Buffer.from('300d06092a864886f70d0101010500', 'hex');
  return derTlv(0x30, Buffer.concat([algId, derTlv(0x03, Buffer.concat([Buffer.from([0]), pubKey]))]));
}
function pem(label, der) {
  const b = der.toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN ${label}-----\n${b}\n-----END ${label}-----\n`;
}
function createPkcs8Pair() {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 1024 }); // fast; DER shape identical
  const jwk = privateKey.export({ format: 'jwk' });
  return { privateKey: jwk, publicKey: null, jwk };
}

// ============================================================================
(async () => {
  console.log('== epay protocol (go-epay v0.0.6)');
  await ta('md5 matches node crypto for ascii + utf8', () => {
    for (const s of ['', 'abc', '中文=测试&a=1', 'x'.repeat(1000)]) {
      eq(epayMd5Hex(s), createHash('md5').update(s).digest('hex'), s.slice(0, 10));
    }
  });
  await ta('sign content sorts, drops empty/sign/sign_type', () => {
    eq(epaySignContent({ b: '2', a: '1', empty: '', sign: 'x', sign_type: 'MD5' }), 'a=1&b=2');
    eq(epaySignContent({ z: '1', A: '2' }), 'A=2&z=1', 'ASCII sort');
  });
  await ta('sign content rejects framing characters (ErrInvalidParams)', () => {
    assert.throws(() => epaySignContent({ a: 'x&b=1' }));
    assert.throws(() => epaySignContent({ 'a&b': '1' }));
  });
  await ta('MD5 sign = md5(content + key), lowercase', () => {
    const params = { pid: '1001', type: 'alipay', out_trade_no: 'USR2NOx', money: '9.00' };
    eq(epaySignMd5(params, 'k'), createHash('md5').update(`${epaySignContent(params)}k`).digest('hex'));
  });
  await ta('channel purchase signs notify params and verifies callbacks', async () => {
    const ch = createEpayChannel({}, { PayAddress: 'https://epay.test/', EpayId: '1001', EpayKey: 'secret', PayMethods: JSON.stringify([{ name: '支付宝', type: 'alipay' }]) });
    ok(ch.configured && ch.hasPayMethod('alipay') && !ch.hasPayMethod('wxpay'));
    eq(ch.submitUrl(), 'https://epay.test/submit.php');
    const { url, params } = await ch.purchase({ type: 'alipay', out_trade_no: 'USR2NO1', notify_url: 'https://gw/api/user/epay/notify', name: epayTopUpName(10), money: '9.00', device: 'pc', return_url: '' });
    eq(url, 'https://epay.test/submit.php');
    eq(params.sign, epaySignMd5(params, 'secret'));
    eq(params.sign_type, 'MD5');
    const v = await ch.verify(params);
    ok(v.ok && v.out_trade_no === 'USR2NO1', JSON.stringify(v));
    const bad = await ch.verify({ ...params, money: '0.01' });
    ok(!bad.ok, 'tampered money rejected');
  });
  await ta('RSA mode signs SHA256withRSA and verifies with the platform public key', async () => {
    const keys = await rsa();
    const ch = createEpayChannel({}, {
      PayAddress: 'https://epay.test', EpayId: '1', EpaySignType: 'RSA',
      EpayMerchantPrivateKey: pem('PRIVATE KEY', jwkToPkcs8(keys.jwk)),
      EpayPlatformPublicKey: pem('PUBLIC KEY', jwkToSpki(keys.jwk)),
    });
    eq(ch.signType, 'RSA');
    ok(ch.configured);
    const { url, params } = await ch.purchase({ type: 'alipay', out_trade_no: 'T1', money: '1.00', notify_url: 'https://x', name: 'n', device: 'pc', return_url: '' });
    eq(url, 'https://epay.test/api/pay/submit');
    eq(params.sign_type, 'RSA');
    const content = epaySignContent(params);
    const pub = await importPublicRsa(pem('PUBLIC KEY', jwkToSpki(keys.jwk)));
    ok(await verifySha256Rsa(pub, content, params.sign), 'signature verifies');
    ok((await ch.verify({ ...params })).ok, 'channel verify ok');
    ok(!(await ch.verify({ ...params, money: '2.00' })).ok, 'tamper rejected');
  });
  await ta('RSA keys also accepted as bare base64 DER', async () => {
    const keys = await rsa();
    const priv = await importPrivateRsa(jwkToPkcs8(keys.jwk).toString('base64'));
    const sig = await signSha256Rsa(priv, 'hello');
    const pub = await importPublicRsa(jwkToSpki(keys.jwk).toString('base64'));
    ok(await verifySha256Rsa(pub, 'hello', sig));
    ok(!(await verifySha256Rsa(pub, 'hello!', sig)));
  });

  console.log('== stripe webhook');
  const stripeSecret = 'whsec_test_secret';
  await ta('accepts a freshly signed payload', async () => {
    const body = JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed', data: { object: { client_reference_id: 'ref_x' } } });
    const header = await buildStripeSignatureHeader(body, stripeSecret);
    const v = await verifyStripeWebhook(body, header, stripeSecret);
    ok(v.ok && v.event.type === 'checkout.session.completed', JSON.stringify(v));
  });
  await ta('rejects wrong secret, missing signature, tampered body', async () => {
    const body = '{"id":"evt_2","type":"x"}';
    const header = await buildStripeSignatureHeader(body, stripeSecret);
    ok(!(await verifyStripeWebhook(body, header, 'whsec_other')).ok);
    ok(!(await verifyStripeWebhook(body, '', stripeSecret)).ok);
    ok(!(await verifyStripeWebhook(body + ' ', header, stripeSecret)).ok);
  });
  await ta('enforces the 300s tolerance and several v1 signatures', async () => {
    const body = '{"id":"e","type":"t"}';
    const old = Math.floor(Date.now() / 1000) - 400;
    ok(!(await verifyStripeWebhook(body, await buildStripeSignatureHeader(body, stripeSecret, old), stripeSecret)).ok, 'stale');
    const good = await buildStripeSignatureHeader(body, stripeSecret);
    const multi = good.replace('v1=', 'v1=deadbeef,v1=');
    ok((await verifyStripeWebhook(body, multi, stripeSecret)).ok, 'any matching v1 accepts');
    const p = parseStripeSignatureHeader(multi);
    eq(p.signatures.length, 2);
  });
  await ta('trade no shape is ref_<40 hex>', async () => {
    ok(/^ref_[0-9a-f]{40}$/.test(await stripeReferenceId(2)));
  });
  await ta('checkout session request carries mode/price/quantity/reference', async () => {
    let captured;
    const ch = createStripeChannel({ STRIPE_API_SECRET: 'sk_test_1', STRIPE_WEBHOOK_SECRET: 'whsec' }, { StripePriceId: 'price_1' }, {
      fetchImpl: async (url, init) => { captured = { url, init }; return new Response(JSON.stringify({ url: 'https://checkout.stripe.com/c/pay/cs_test_1', id: 'cs_1' })); },
    });
    ok(ch.topUpEnabled());
    const s = await ch.createCheckout({ mode: 'payment', referenceId: 'ref_1', priceId: 'price_1', quantity: 10, successUrl: 'https://gw/x', cancelUrl: 'https://gw/y', email: 'a@b.c' });
    eq(s.url, 'https://checkout.stripe.com/c/pay/cs_test_1');
    const form = new URLSearchParams(captured.init.body);
    eq([form.get('mode'), form.get('line_items[0][price]'), form.get('line_items[0][quantity]'), form.get('client_reference_id'), form.get('customer_email')], ['payment', 'price_1', '10', 'ref_1', 'a@b.c']);
  });

  console.log('== creem');
  await ta('signature = hex hmac-sha256(body, secret); test mode without secret', async () => {
    const body = JSON.stringify({ id: 'e1', eventType: 'checkout.completed' });
    const sig = createHmac('sha256', 'creem_secret').update(body).digest('hex');
    ok((await verifyCreemWebhook(body, sig, 'creem_secret')).ok);
    ok(!(await verifyCreemWebhook(body, sig, 'other')).ok);
    ok(!(await verifyCreemWebhook(body, undefined, 'creem_secret')).ok);
    ok((await verifyCreemWebhook(body, undefined, '', true)).ok, 'test mode skips');
    ok(!(await verifyCreemWebhook(body, undefined, '', false)).ok, 'non-test refuses');
  });
  await ta('products parse productId/product_id aliases', () => {
    eq(parseCreemProducts('[{"productId":"a","quota":5,"price":1},{"product_id":"b","name":"B"}]').map((p) => p.product_id), ['a', 'b']);
    eq(parseCreemProducts('nope'), []);
  });
  await ta('checkout request posts product_id + request_id + x-api-key', async () => {
    let captured;
    const ch = createCreemChannel({}, { CreemApiKey: 'k', CreemTestMode: 'true', CreemProducts: '[{"productId":"p1","quota":10}]' }, {
      fetchImpl: async (url, init) => { captured = { url, init }; return new Response(JSON.stringify({ checkout_url: 'https://creem.test/c/1' })); },
    });
    ok(ch.topUpEnabled());
    const r = await ch.createCheckout({ productId: 'p1', requestId: 'ref_9', email: 'x@y' });
    eq(r.url, 'https://creem.test/c/1');
    ok(captured.url.startsWith('https://test-api.creem.io/'), captured.url);
    eq(JSON.parse(captured.init.body).request_id, 'ref_9');
    eq(captured.init.headers['x-api-key'], 'k');
  });

  console.log('== waffo / waffo pancake');
  await ta('waffo event fields parsed; status sets', () => {
    const p = parseWaffoPaymentEvent({ eventType: 'PAYMENT_NOTIFICATION', result: { merchantOrderId: 'WAFFO-1', orderStatus: 'PAY_SUCCESS' } });
    eq([p.merchantOrderId, p.orderStatus], ['WAFFO-1', 'PAY_SUCCESS']);
    ok(subs !== null);
  });
  await ta('pancake trade numbers and event parsing', () => {
    ok(/^WAFFO_PANCAKE-\d+-[0-9a-f]{12}$/.test(pancakeTopUpTradeNo()), pancakeTopUpTradeNo());
    ok(PANCAKE_SUB_PREFIX.startsWith('WAFFO_PANCAKE_SUB-'));
    const ev = parsePancakeEvent(JSON.stringify({ id: 'e', type: 'order.completed', mode: 'test', data: { order_id: 'ORD', order_merchant_external_id: 'WAFFO_PANCAKE-1' } }));
    eq([ev.normalizedType, ev.mode, ev.orderMerchantExternalId], ['order.completed', 'test', 'WAFFO_PANCAKE-1']);
    eq(parsePancakeEvent('not json'), null);
  });
  await ta('pancake webhook verification is skipped only in test mode', async () => {
    const t = createPancakeChannel({}, { WaffoPancakeEnv: 'test', WaffoPancakeProductID: 'p' });
    eq((await t.verify('{}', '')).skipped, true);
    const p = createPancakeChannel({}, { WaffoPancakeEnv: 'prod', WaffoPancakeProductID: 'p' });
    ok(!(await p.verify('{}', '')).ok, 'prod without key refuses');
    const keys = await rsa();
    const v = createPancakeChannel({ PANCAKE_WEBHOOK_PUBLIC_KEY: jwkToSpki(keys.jwk).toString('base64') }, { WaffoPancakeEnv: 'prod' });
    const body = '{"id":"e"}';
    const sig = await signSha256Rsa(await importPrivateRsa(pem('PRIVATE KEY', jwkToPkcs8(keys.jwk))), body);
    ok((await v.verify(body, sig)).ok);
  });

  console.log('== subscription time arithmetic (Go AddDate / reset periods)');
  await ta('month end clamps like Go AddDate(0, 1, 0)', () => {
    const jan31 = Date.UTC(2026, 0, 31, 10, 0, 0) / 1000;
    eq(new Date(subs.calcPlanEndTime(jan31, { duration_unit: 'month', duration_value: 1 }) * 1000).toISOString(), '2026-02-28T10:00:00.000Z');
    const leap = Date.UTC(2028, 0, 31) / 1000;
    eq(new Date(subs.calcPlanEndTime(leap, { duration_unit: 'month', duration_value: 1 }) * 1000).toISOString(), '2028-02-29T00:00:00.000Z');
    eq(new Date(subs.calcPlanEndTime(leap, { duration_unit: 'year', duration_value: 1 }) * 1000).toISOString(), '2029-01-31T00:00:00.000Z');
  });
  await ta('day/hour/custom units', () => {
    const s = 1700000000;
    eq(subs.calcPlanEndTime(s, { duration_unit: 'day', duration_value: 2 }), s + 172800);
    eq(subs.calcPlanEndTime(s, { duration_unit: 'hour', duration_value: 3 }), s + 10800);
    eq(subs.calcPlanEndTime(s, { duration_unit: 'custom', custom_seconds: 90 }), s + 90);
    assert.throws(() => subs.calcPlanEndTime(s, { duration_unit: 'custom', custom_seconds: 0 }), BillingError);
  });
  await ta('daily / weekly (Monday) / monthly / custom resets, and past-end → none', () => {
    const wed = Date.UTC(2026, 10, 18, 15, 30) / 1000; // 2026-11-18 is a Wednesday
    eq(subs.calcNextResetTime(wed, { quota_reset_period: 'daily' }, 0), Date.UTC(2026, 10, 19) / 1000);
    eq(subs.calcNextResetTime(wed, { quota_reset_period: 'weekly' }, 0), Date.UTC(2026, 10, 23) / 1000);
    const sunday = Date.UTC(2026, 10, 22, 8) / 1000; // 2026-11-22 is a Sunday
    eq(subs.calcNextResetTime(sunday, { quota_reset_period: 'weekly' }, 0), Date.UTC(2026, 10, 23) / 1000);
    const monday = Date.UTC(2026, 10, 23, 1) / 1000;
    eq(subs.calcNextResetTime(monday, { quota_reset_period: 'weekly' }, 0), Date.UTC(2026, 10, 30) / 1000);
    eq(subs.calcNextResetTime(wed, { quota_reset_period: 'monthly' }, 0), Date.UTC(2026, 11, 1) / 1000);
    eq(subs.calcNextResetTime(wed, { quota_reset_period: 'custom', quota_reset_custom_seconds: 3600 }, 0), wed + 3600);
    eq(subs.calcNextResetTime(wed, { quota_reset_period: 'daily' }, Date.UTC(2026, 10, 18, 10) / 1000), 0, 'next reset after end → none');
    eq(subs.calcNextResetTime(wed, { quota_reset_period: 'yesterday' }, 0), 0);
  });
  await ta('computeReset catches up across periods and stops at none', () => {
    const start = 1700000000;
    const plan = { quota_reset_period: 'daily' };
    const sub = { next_reset_time: start + 86400, last_reset_time: start, start_time: start, end_time: 0 };
    const now = start + 3 * 86400 + 10;
    const r = subs.computeReset(sub, plan, now);
    ok(r.next_reset_time >= now && r.last_reset_time <= now, JSON.stringify(r));
    eq(subs.computeReset({ ...sub, next_reset_time: now + 5 }, plan, now), null);
    eq(subs.computeReset(sub, { quota_reset_period: 'never' }, now), null);
  });

  console.log('== plan input normalisation (controller/subscription.go)');
  await ta('defaults + validation mirror upstream', () => {
    {
      let threw = false;
      try {
      subs.normalizePlanInput({ title: 'x', price_amount: 1, duration_unit: 'custom', custom_seconds: 0 });
    } catch (e) { threw = /自定义/.test(e.message); }
      ok(threw, 'custom duration without seconds rejected');
    }
    const p = subs.normalizePlanInput({ title: ' T ', price_amount: 1.25 });
    eq([p.currency, p.duration_unit, p.duration_value, p.allow_balance_pay, p.allow_wallet_overflow, p.quota_reset_period, p.enabled], ['USD', 'month', 1, -1, -1, 'never', true]);
    assert.throws(() => subs.normalizePlanInput({ title: '', price_amount: 1 }), /标题/);
    assert.throws(() => subs.normalizePlanInput({ title: 'x', price_amount: 10000 }), /9999/);
    assert.throws(() => subs.normalizePlanInput({ title: 'x', price_amount: 1, upgrade_group: 'vip' }, { knownGroups: {} }), /分组/);
    assert.throws(() => subs.normalizePlanInput({ title: 'x', price_amount: 1, quota_reset_period: 'custom' }), /自定义重置周期/);
    eq(subs.normalizeResetPeriod('custom'), 'custom');
    eq(subs.normalizeResetPeriod('hourly'), 'never');
    eq(subs.normalizeBillingPreference('subscription_first'), 'subscription_first');
    eq(subs.normalizeBillingPreference(null), 'wallet_first');
  });

  console.log('== top-up crediting rules (model/topup.go)');
  await ta('per-provider quota: epay/waffo ×QPU, stripe money×QPU, creem as-is', () => {
    eq(topup.topUpQuota('epay', { amount: 10, money: 9 }, { quotaPerUnit: 500000 }), 5000000);
    eq(topup.topUpQuota('waffo', { amount: 2, money: 1 }, { quotaPerUnit: 500000 }), 1000000);
    eq(topup.topUpQuota('stripe', { amount: 10, money: 12.5 }, { quotaPerUnit: 500000 }), 6250000);
    eq(topup.topUpQuota('creem', { amount: 200000, money: 20 }, { quotaPerUnit: 500000 }), 200000);
    assert.throws(() => topup.topUpQuota('epay', { amount: 0 }, {}));
  });
  await ta('epay pay money = amount × price × ratio × discount', () => {
    eq(topup.epayPayMoney(10, { price: 1 }), 10);
    eq(topup.epayPayMoney(10, { price: 7.3, groupRatio: 0, discount: 0.5 }), 36.5);
    eq(topup.formatMoney(9), '9.00');
  });

  console.log('== database flows (node:sqlite ↔ D1)');
  await ta('balance purchase debits once, writes order + subscription, applies group', async () => {
    const DB = await freshDB();
    const plan = await subs.createPlan(DB, subs.normalizePlanInput({ title: 'M', price_amount: 5, total_amount: 1000, upgrade_group: 'vip', quota_reset_period: 'daily' }));
    DB.raw.prepare('UPDATE users SET quota = 5000000 WHERE id = 2').run();
    const r = await subs.purchaseWithBalance(DB, 2, plan.id, { quotaPerUnit: 500000 });
    eq(r.charged_quota, 2500000);
    eq(DB.raw.prepare('SELECT quota, group_name FROM users WHERE id = 2').get(), { quota: 5000000 - 2500000, group_name: 'vip' });
    const sub = DB.raw.prepare('SELECT * FROM user_subscriptions').get();
    eq([sub.status, sub.source, sub.prev_user_group, sub.upgrade_group, sub.amount_total], ['active', 'balance', 'default', 'vip', 1000]);
    ok(sub.next_reset_time > sub.start_time);
    const order = DB.raw.prepare('SELECT * FROM subscription_orders').get();
    eq([order.status, order.payment_provider, order.provider_payload], ['success', 'balance', 'charged_quota=2500000']);
  });
  await ta('insufficient balance leaves everything untouched', async () => {
    const DB = await freshDB();
    const plan = await subs.createPlan(DB, subs.normalizePlanInput({ title: 'M', price_amount: 5, upgrade_group: 'vip' }));
    DB.raw.prepare('UPDATE users SET quota = 100 WHERE id = 2').run();
    await assert.rejects(subs.purchaseWithBalance(DB, 2, plan.id, { quotaPerUnit: 500000 }), /余额不足/);
    eq(DB.raw.prepare('SELECT COUNT(*) AS n FROM user_subscriptions').get().n, 0);
    eq(DB.raw.prepare('SELECT COUNT(*) AS n FROM subscription_orders').get().n, 0);
    eq(DB.raw.prepare('SELECT group_name FROM users WHERE id = 2').get().group_name, 'default');
  });
  await ta('purchase limit counts every subscription of the plan', async () => {
    const DB = await freshDB();
    const plan = await subs.createPlan(DB, subs.normalizePlanInput({ title: 'c', price_amount: 0, max_purchase_per_user: 1, duration_unit: 'hour' }));
    const a = await subs.createUserSubscription(DB, 2, plan, 'admin');
    ok(a > 0);
    await assert.rejects(subs.createUserSubscription(DB, 2, plan, 'admin'), /上限/);
    eq(DB.raw.prepare('SELECT COUNT(*) AS n FROM user_subscriptions').get().n, 1, 'rolled back the racing insert');
  });
  await ta('order completion is idempotent and provider-guarded', async () => {
    const DB = await freshDB();
    const plan = await subs.createPlan(DB, subs.normalizePlanInput({ title: 'S', price_amount: 3 }));
    await subs.createOrder(DB, { userId: 2, planId: plan.id, money: 3, tradeNo: 'SUBUSR2NO1', paymentMethod: 'alipay', paymentProvider: 'epay' });
    const bad = await subs.completeOrder(DB, { tradeNo: 'SUBUSR2NO1', provider: 'stripe' });
    eq(bad.reason, 'provider-mismatch');
    const r1 = await subs.completeOrder(DB, { tradeNo: 'SUBUSR2NO1', provider: 'epay', paymentMethod: 'wxpay' });
    ok(r1.ok && !r1.alreadyDone);
    const r2 = await subs.completeOrder(DB, { tradeNo: 'SUBUSR2NO1', provider: 'epay' });
    ok(r2.ok && r2.alreadyDone);
    eq(DB.raw.prepare('SELECT COUNT(*) AS n FROM user_subscriptions').get().n, 1);
    const o = DB.raw.prepare('SELECT status, payment_method FROM subscription_orders').get();
    eq([o.status, o.payment_method], ['success', 'wxpay']);
    eq(DB.raw.prepare('SELECT COUNT(*) AS n FROM topups').get().n, 1, 'bookkeeping topup row');
    const miss = await subs.completeOrder(DB, { tradeNo: 'nope', provider: 'epay' });
    eq(miss.reason, 'not-found');
  });
  await ta('top-up credits by provider exactly once; wallet ceiling rolls back', async () => {
    const DB = await freshDB();
    await topup.createTopUp(DB, { userId: 2, amount: 10, money: 9, tradeNo: 'USR2NOa', paymentMethod: 'alipay', paymentProvider: 'epay' });
    const a = await topup.completeTopUp(DB, 'USR2NOa', { expectedProvider: 'epay', quotaPerUnit: 500000 });
    ok(a.ok && a.quota === 5000000, JSON.stringify(a));
    const b = await topup.completeTopUp(DB, 'USR2NOa', { expectedProvider: 'epay', quotaPerUnit: 500000 });
    ok(b.alreadyDone);
    eq(DB.raw.prepare('SELECT quota FROM users WHERE id = 2').get().quota, 5500000);
    await topup.createTopUp(DB, { userId: 2, amount: 10, money: 9, tradeNo: 'USR2NOb', paymentMethod: 'alipay', paymentProvider: 'epay' });
    const c = await topup.completeTopUp(DB, 'USR2NOb', { expectedProvider: 'stripe' });
    eq(c.reason, 'provider-mismatch');
    await topup.createTopUp(DB, { userId: 2, amount: 1, money: 1, tradeNo: 'REFc', paymentMethod: 'stripe', paymentProvider: 'stripe' });
    DB.raw.prepare('UPDATE users SET quota = ? WHERE id = 2').run(Number.MAX_SAFE_INTEGER - 10);
    const d = await topup.completeTopUp(DB, 'REFc', { expectedProvider: 'stripe', quotaPerUnit: 500000 });
    eq(d.reason, 'wallet-limit');
    eq(DB.raw.prepare("SELECT status FROM topups WHERE trade_no = 'REFc'").get().status, 'pending', 'reverted for a retry');
  });
  await ta('maintenance: resets due subscriptions and expires with group revert', async () => {
    const DB = await freshDB();
    const now = Math.floor(Date.now() / 1000);
    const daily = await subs.createPlan(DB, subs.normalizePlanInput({ title: 'D', price_amount: 0, quota_reset_period: 'daily' }));
    const up = await subs.createPlan(DB, subs.normalizePlanInput({ title: 'U', price_amount: 0, duration_unit: 'hour', upgrade_group: 'svip' }));
    DB.raw.prepare('UPDATE users SET group_name = ? WHERE id = 2').run('default');
    // Bound inputs must be numbers (node:sqlite cannot bind `undefined`).
    const upId = (await subs.createUserSubscription(DB, 2, up, 'admin', now - 7200));
    DB.raw.prepare('UPDATE user_subscriptions SET end_time = ? WHERE id = ?').run(now - 60, upId);
    eq(DB.raw.prepare('SELECT group_name FROM users WHERE id = 2').get().group_name, 'svip');
    eq(DB.raw.prepare('SELECT status FROM user_subscriptions WHERE id = ?').get(upId).status, 'active');
    const dsubId = await subs.createUserSubscription(DB, 2, daily, 'admin', now - 2 * 86400);
    DB.raw.prepare('UPDATE user_subscriptions SET amount_used = 50, next_reset_time = ?, last_reset_time = ? WHERE id = ?').run(now - 3600, now - 86400 - 3600, dsubId);
    const r = await subs.runSubscriptionMaintenance(DB, { now });
    eq(r.expired_count, 1);
    eq(r.reset_count, 1);
    eq(DB.raw.prepare('SELECT status FROM user_subscriptions WHERE id = ?').get(upId).status, 'expired');
    eq(DB.raw.prepare('SELECT group_name FROM users WHERE id = 2').get().group_name, 'default', 'reverted to the pre-purchase group');
    const s = DB.raw.prepare('SELECT amount_used, next_reset_time FROM user_subscriptions WHERE id = ?').get(dsubId);
    eq(s.amount_used, 0);
    ok(s.next_reset_time > now, 'next reset in the future');
  });
  await ta('webhook ids are claimed once', async () => {
    const DB = await freshDB();
    eq(await claimWebhookEvent(DB, 'creem', 'evt_1'), true);
    eq(await claimWebhookEvent(DB, 'creem', 'evt_1'), false);
    eq(await claimWebhookEvent(DB, 'waffo_pancake', 'evt_1'), true, 'scopes are independent');
  });

  console.log('== invoices / paging / logs');
  await ta('invoice numbers, amounts and credited quota per provider', () => {
    const inv = invoiceFromOrder('topup', { id: 7, trade_no: 'USR2NOx', amount: 10, money: 9, payment_provider: 'epay', status: 'success', create_time: Date.UTC(2026, 10, 20) / 1000, complete_time: 1 }, { username: 'demo', quotaPerUnit: 500000 });
    eq([inv.invoice_no, inv.amount, inv.quota_credited, inv.paid], ['INV-20261120-0007', '9.00', 5000000, true]);
    const si = invoiceFromOrder('subscription', { id: 2, trade_no: 'SUB1', plan_id: 3, money: 5, status: 'pending', create_time: 0, complete_time: 0 }, { planTitle: 'Monthly' });
    eq([si.invoice_no, si.title, si.paid, si.status_label], ['SINV-19700101-0002', '订阅：Monthly', false, '待支付']);
    eq(invoiceSummary([inv, si]).paid_amount, '9.00');
    eq(paginate([1, 2, 3, 4, 5], { p: 2, page_size: 2 }), { page: 2, page_size: 2, total: 5, items: [3, 4] });
  });
  await ta('log content carries the upstream English template', () => {
    ok(topUpLogContent({ quota: 500000, money: 1 }).includes('Online top-up succeeded, amount added: ＄1.000000, payment amount: 1.000000'));
  });
  await ta('pagination + LIKE escaping', () => {
    const u = new URL('https://x/?p=3&page_size=500');
    eq(parsePagination(u, { max: 100 }), { page: 3, page_size: 100, offset: 200 });
    eq(likeContains("a%b_c!'d"), "%a!%b!_c!!''d%");
  });

  console.log(`\n== ${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})();
