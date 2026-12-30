// GAP-014 unit acceptance — online top-up orchestration.
//
// Everything is mocked: D1 is node:sqlite in memory (tests/fake_d1_node_sqlite),
// every gateway call goes through an injected fetchImpl, and all RSA/HMAC keys
// are test-only values generated at runtime. No network and no production key.
//
//   node tests/test_gap014_topup.mjs

import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isFirstBatchBillingPath } from '../src/billing/activation.js';
import { createFakeD1 } from './fake_d1_node_sqlite.mjs';
import { BILLING_SCHEMA_STATEMENTS } from '../src/billing/schema.js';
import * as gap014 from '../src/billing/payment/gap014.js';
import { getTopUpByTradeNo } from '../src/billing/topup.js';
import { epaySignMd5 } from '../src/billing/payment/epay.js';
import { buildStripeSignatureHeader } from '../src/billing/payment/stripe.js';
import { importPrivateRsa, signSha256Rsa } from '../src/billing/payment/pem.js';

const QPU = 500000;
const NOW = 1_800_000_000;
let pass = 0, fail = 0;
async function ta(name, fn) {
  try { await fn(); pass++; console.log(`ok ${pass + fail} - ${name}`); }
  catch (e) { fail++; console.log(`not ok ${pass + fail} - ${name}\n    ${e?.message || e}`); }
}
const eq = (a, b, what = '') => assert.deepEqual(a, b, what);

const rsa = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const env = Object.freeze({
  JWT_SECRET: 'dev-only-insecure-secret-change-me',
  PUBLIC_BASE_URL: 'https://app.example.test',
  TRUSTED_REDIRECT_DOMAINS: 'app.example.test',
  PAYMENT_API_BASE: 'https://gateway.example.test',
  PANCAKE_API_BASE: 'https://gateway.example.test',
  STRIPE_API_SECRET: 'sk_test_fake',
  STRIPE_WEBHOOK_SECRET: 'whsec_fake',
  CREEM_WEBHOOK_SECRET: 'creem_secret_fake',
  WAFFO_SANDBOX_API_KEY: 'waffo_key_fake',
  WAFFO_SANDBOX_PRIVATE_KEY: rsa.privateKey,
  WAFFO_SANDBOX_PUBLIC_KEY: rsa.publicKey,
  PANCAKE_MERCHANT_ID_TEST: 'pancake_id_fake',
  PANCAKE_PRIVATE_KEY_TEST: rsa.privateKey,
  PANCAKE_WEBHOOK_PUBLIC_KEY_TEST: rsa.publicKey,
});
const options = Object.freeze({
  MinTopUp: '1', Price: '7.3', PayAddress: 'https://pay.example.test',
  EpayId: 'pid_fake', EpayKey: 'epay_secret_fake',
  PayMethods: JSON.stringify([{ name: '支付宝', type: 'alipay', color: '#1677ff' }]),
  PublicBaseUrl: 'https://app.example.test',
  StripePriceId: 'price_fake', StripeUnitPrice: '1', StripeMinTopUp: '1',
  StripePromotionCodesEnabled: 'false',
  CreemApiKey: 'creem_api_fake', CreemTestMode: 'true',
  CreemProducts: JSON.stringify([{ productId: 'prod_fake', name: '100 credits', price: 7.3, quota: 100, currency: 'USD' }]),
  WaffoEnabled: 'true', WaffoSandbox: 'true',
  WaffoPayMethods: JSON.stringify([{ code: 'card', name: 'Card' }]),
  WaffoPancakeProductID: 'prod_pancake', WaffoPancakeEnv: 'test', WaffoPancakeMinTopUp: '1',
});

const bases = {
  epay: { amount: 10, money: 73, paymentMethod: 'alipay', tradeNo: 'G014-EPAY-1', creditedQuota: 10 * QPU },
  stripe: { amount: 10, money: 10, paymentMethod: 'stripe', tradeNo: 'G014-STRIPE-1', creditedQuota: 10 * QPU },
  creem: { amount: 100, money: 7.3, paymentMethod: 'creem', tradeNo: 'G014-CREEM-1', creditedQuota: 100 },
  waffo: { amount: 10, money: 73, paymentMethod: 'card', tradeNo: 'G014-WAFFO-1', creditedQuota: 10 * QPU },
  waffo_pancake: { amount: 10, money: 73, paymentMethod: 'waffo_pancake', tradeNo: 'WAFFO_PANCAKE-G014-1', creditedQuota: 10 * QPU },
};

async function freshDB(balance = 0) {
  const DB = createFakeD1();
  DB._exec('CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, quota INTEGER DEFAULT 0, status INTEGER DEFAULT 1, updated_at INTEGER DEFAULT 0)');
  await DB.batch(BILLING_SCHEMA_STATEMENTS.map((sql) => DB.prepare(sql)));
  DB._exec('CREATE TABLE IF NOT EXISTS options (key TEXT PRIMARY KEY, value TEXT)');
  DB._exec("INSERT INTO options (key, value) VALUES ('PasswordRegisterEnabled', 'false')");
  DB._exec(`INSERT INTO users (id, username, quota, status) VALUES
    (1, 'admin', ${Math.trunc(balance)}, 1), (2, 'demo', 0, 1), (3, 'other', 0, 1)`);
  return DB;
}

function mockFetch(body = {}, status = 200) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };
  fn.calls = calls;
  return fn;
}
const checkoutBodies = {
  stripe: { id: 'cs_fake', url: 'https://checkout.example.test/session' },
  creem: { id: 'chk_fake', checkout_url: 'https://creem.example.test/checkout' },
  waffo: { merchantOrderId: 'WAFFO-RET-1', redirectUrl: 'https://waffo.example.test/pay' },
  waffo_pancake: { session_id: 'sess_fake', checkout_url: 'https://pancake.example.test/pay' },
};

function channels(fetchImpl = mockFetch(checkoutBodies.stripe)) {
  return gap014.createGap014Channels(env, options, { fetchImpl });
}
async function newOrder(DB, provider, tradeNo = bases[provider].tradeNo) {
  const spec = bases[provider];
  return gap014.createGuardedTopUp(DB, {
    userId: 2, ...spec, tradeNo, paymentProvider: provider,
    quotaPerUnit: QPU, now: NOW,
  });
}
const hmacHex = (secret, text) => createHmac('sha256', secret).update(text).digest('hex');
const signRsa = async (text) => signSha256Rsa(await importPrivateRsa(rsa.privateKey), text);
const row = (DB, sql, ...args) => DB.prepare(sql).bind(...args).first();

console.log('== ordered registry / order creation ==');

await ta('channel registry follows upstream registration order', () => {
  const ch = channels();
  eq(ch.order, ['epay', 'stripe', 'creem', 'waffo', 'waffo_pancake']);
  eq(Object.keys(ch).filter((k) => ch.get(k)).filter((k) => k !== 'order' && k !== 'get'), ch.order);
  assert.equal(ch.epay.configured, true);
  assert.equal(ch.stripe.topUpEnabled(), true);
  assert.equal(ch.creem.topUpEnabled(), true);
  assert.equal(ch.waffo.topUpEnabled(), true);
  assert.equal(ch.waffo_pancake.topUpEnabled(), true);
});

await ta('each channel creates a pending order (gateway fetch is mocked)', async () => {
  for (const provider of gap014.GAP014_CHANNEL_ORDER) {
    const DB = await freshDB();
    const f = mockFetch(checkoutBodies[provider] || {});
    const ch = channels(f);
    const created = await gap014.startTopUpCheckout(DB, ch, {
      userId: 2, ...bases[provider], paymentProvider: provider, options,
      publicBaseUrl: options.PublicBaseUrl,
      priceId: options.StripePriceId, productId: 'prod_fake',
      quotaPerUnit: QPU, now: NOW,
    });
    assert.equal(created.ok, true, `${provider}: ${created.error || ''}`);
    eq(created.order.status, gap014.GAP014_STATUS.PENDING, provider);
    eq(created.order.trade_no, bases[provider].tradeNo, provider);
    assert.ok(created.checkout.url, `${provider}: no checkout URL`);
    eq((await row(DB, 'SELECT quota FROM users WHERE id = 2')).quota, 0, 'no credit before payment');
    // Epay signs locally; the other four must call their mocked endpoint.
    if (provider === 'epay') {
      eq(f.calls.length, 0);
      assert.equal(created.checkout.params.sign, epaySignMd5(created.checkout.params, options.EpayKey));
      assert.equal(created.checkout.params.pid, options.EpayId);
    } else {
      assert.equal(f.calls.length, 1, provider);
      assert.ok(f.calls[0].url.startsWith('https://gateway.example.test/'), provider);
    }
  }
});

await ta('gateway payloads carry the official fields', async () => {
  const f = mockFetch(checkoutBodies.stripe);
  const ch = channels(f);
  await ch.stripe.createCheckout({ mode: 'payment', referenceId: 'ref_x', priceId: 'price_fake', quantity: 3, successUrl: 'https://app.example.test/ok' });
  const body = new URLSearchParams(f.calls[0].init.body);
  eq(body.get('mode'), 'payment');
  eq(body.get('client_reference_id'), 'ref_x');
  eq(body.get('line_items[0][price]'), 'price_fake');
  eq(body.get('line_items[0][quantity]'), '3');
  assert.equal(f.calls[0].init.headers.authorization, `Bearer ${env.STRIPE_API_SECRET}`);

  const f2 = mockFetch(checkoutBodies.waffo);
  const ch2 = channels(f2);
  await ch2.waffo.createOrder({ amount: 73, currency: 'USD', description: 'TopUp 10', buyerId: 2 });
  assert.equal(f2.calls[0].url, 'https://gateway.example.test/sandbox/api/v1/order/create');
  assert.equal(JSON.parse(f2.calls[0].init.body).merchantProvidedBuyerIdentity, '2');
});

await ta('capacity guard rejects impossible checkouts before gateway calls', async () => {
  const DB = await freshDB(Number.MAX_SAFE_INTEGER - 10);
  const f = mockFetch(checkoutBodies.stripe);
  const r = await gap014.createGuardedTopUp(DB, {
    userId: 1, amount: 10, money: 10, tradeNo: 'FULL-1', paymentMethod: 'stripe',
    paymentProvider: 'stripe', creditedQuota: 10 * QPU, quotaPerUnit: QPU, now: NOW,
  });
  assert.equal(r.ok, false);
  eq(r.reason, 'quota-limit');
  eq(f.calls.length, 0);
  eq((await row(DB, 'SELECT COUNT(*) AS n FROM topups')).n, 0);
});

await ta('guard rejects bad providers, amounts, trade numbers and duplicates', async () => {
  const DB = await freshDB();
  for (const [input, reason] of [
    [{ paymentProvider: 'balance' }, 'provider'],
    [{ paymentProvider: 'epay', amount: 0 }, 'amount'],
    [{ paymentProvider: 'epay', amount: 10, tradeNo: 'has space' }, 'trade-no'],
  ]) {
    const r = await gap014.createGuardedTopUp(DB, { userId: 2, now: NOW, ...bases.epay, ...input });
    assert.equal(r.ok, false, JSON.stringify(input));
    eq(r.reason, reason);
  }
  const first = await newOrder(DB, 'epay');
  assert.equal(first.ok, true);
  const duplicate = await newOrder(DB, 'epay');
  eq(duplicate.reason, 'conflict');
});

await ta('maxTopUpAmount mirrors upstream show-type rounding', () => {
  eq(gap014.maxTopUpAmount({ quotaPerUnit: 500000 }), Math.floor(Number.MAX_SAFE_INTEGER / 500000));
  const tokens = gap014.maxTopUpAmount({ quotaPerUnit: 500000, maxWalletQuota: 1000000, displayType: 'tokens' });
  eq(tokens, 1000000); // upstream's token branch is capped at the wallet ceiling
  eq(gap014.maxTopUpAmount({ quotaPerUnit: 500000, maxWalletQuota: 1000000 }), 2);
  eq(gap014.maxTopUpAmount({ quotaPerUnit: 0 }), 0);
});

console.log('== callback signature verification (official methods) ==');

function epayCallback(tradeNo, { tamper = false, secret = options.EpayKey } = {}) {
  const params = {
    pid: options.EpayId, trade_no: 'PROVIDER-1', out_trade_no: tradeNo,
    type: 'alipay', name: 'TUC10', money: '73.00', trade_status: 'TRADE_SUCCESS',
  };
  params.sign = epaySignMd5(params, secret);
  params.sign_type = 'MD5';
  if (tamper) params.money = '0.01'; // signed content no longer matches
  return params;
}
function stripeCallback(tradeNo, { paid = true } = {}) {
  return JSON.stringify({
    id: 'evt_gap014', type: 'checkout.session.completed',
    data: { object: { client_reference_id: tradeNo, status: 'complete', payment_status: paid ? 'paid' : 'unpaid', customer: 'cus_fake' } },
  });
}
function creemCallback(tradeNo, { status = 'paid' } = {}) {
  return JSON.stringify({
    id: 'evt_gap014', eventType: 'checkout.completed',
    object: { request_id: tradeNo, order: { status }, customer: { email: '' } },
  });
}
function waffoCallback(tradeNo, { status = 'PAY_SUCCESS' } = {}) {
  return JSON.stringify({ eventType: 'PAYMENT_NOTIFICATION', result: { merchantOrderId: tradeNo, orderStatus: status, orderAmount: '73.00' } });
}
function pancakeCallback(tradeNo, { type = 'order.completed', mode = 'test' } = {}) {
  return JSON.stringify({ id: 'evt_pc', type, mode, data: { order_id: 'ord', order_merchant_external_id: tradeNo } });
}

await ta('Epay MD5: signed accepted, forged and unsigned refused', async () => {
  const ch = channels();
  assert.equal((await gap014.verifyGatewayCallback('epay', ch, { params: epayCallback('E1') })).ok, true);
  const forged = await gap014.verifyGatewayCallback('epay', ch, { params: epayCallback('E1', { tamper: true }) });
  assert.equal(forged.ok, false); eq(forged.reason, 'bad signature');
  eq((await gap014.verifyGatewayCallback('epay', ch, { params: { trade_no: 'E1' } })).reason, 'no signature');
  const badKey = gap014.createGap014Channels(env, { ...options, EpayKey: 'wrong_key' });
  eq((await gap014.verifyGatewayCallback('epay', badKey, { params: epayCallback('E1') })).reason, 'bad signature');
});

await ta('Stripe: official t=…,v1=… HMAC accepted; forged/expired refused', async () => {
  const ch = channels();
  const raw = stripeCallback('S1');
  const good = await buildStripeSignatureHeader(raw, env.STRIPE_WEBHOOK_SECRET, NOW);
  assert.equal((await gap014.verifyGatewayCallback('stripe', ch, { rawBody: raw, signature: good }, { nowSec: NOW })).ok, true);
  const tampered = await gap014.verifyGatewayCallback('stripe', ch, { rawBody: raw.replace('paid', 'unpaid'), signature: good }, { nowSec: NOW });
  eq(tampered.reason, 'signature mismatch');
  const old = await buildStripeSignatureHeader(raw, env.STRIPE_WEBHOOK_SECRET, NOW - 400);
  eq((await gap014.verifyGatewayCallback('stripe', ch, { rawBody: raw, signature: old }, { nowSec: NOW })).reason, 'timestamp outside tolerance');
  eq((await gap014.verifyGatewayCallback('stripe', ch, { rawBody: raw, signature: 't=1,v1=deadbeef' })).reason, 'signature mismatch');
});

await ta('Creem: HMAC-SHA256 hex accepted; forgery and unsigned test mode refused', async () => {
  const ch = channels();
  const raw = creemCallback('C1');
  const signature = hmacHex(env.CREEM_WEBHOOK_SECRET, raw);
  assert.equal((await gap014.verifyGatewayCallback('creem', ch, { rawBody: raw, signature })).ok, true);
  eq((await gap014.verifyGatewayCallback('creem', ch, { rawBody: raw.replace('"paid"', '"unpaid"'), signature })).reason, 'signature mismatch');
  const envNoSecret = { ...env, CREEM_WEBHOOK_SECRET: '' };
  const noSecret = gap014.createGap014Channels(envNoSecret, options);
  eq((await gap014.verifyGatewayCallback('creem', noSecret, { rawBody: raw, signature: '' })).reason, 'webhook secret not configured');
});

await ta('Waffo: RSA-SHA256 body signature accepted; forged body/key refused', async () => {
  const ch = channels();
  const raw = waffoCallback('W1');
  assert.equal((await gap014.verifyGatewayCallback('waffo', ch, { rawBody: raw, signature: await signRsa(raw) })).ok, true);
  eq((await gap014.verifyGatewayCallback('waffo', ch, { rawBody: raw.replace('PAY_SUCCESS', 'ORDER_CLOSE'), signature: await signRsa(raw) })).reason, 'bad-signature');
  eq((await gap014.verifyGatewayCallback('waffo', ch, { rawBody: raw, signature: Buffer.from('fake').toString('base64') })).reason, 'bad-signature');
  const wrongKey = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const ch2 = gap014.createGap014Channels({ ...env, WAFFO_SANDBOX_PUBLIC_KEY: wrongKey.publicKey }, options);
  eq((await gap014.verifyGatewayCallback('waffo', ch2, { rawBody: raw, signature: await signRsa(raw) })).reason, 'bad-signature');
});

await ta('Waffo Pancake: RSA signature + env match; skipped verification refused', async () => {
  const ch = channels();
  const raw = pancakeCallback('P1');
  const signature = await signRsa(raw);
  assert.equal((await gap014.verifyGatewayCallback('waffo_pancake', ch, { rawBody: raw, signature, mode: 'test' })).ok, true);
  eq((await gap014.verifyGatewayCallback('waffo_pancake', ch, { rawBody: raw, signature: Buffer.from('fake').toString('base64'), mode: 'test' })).reason, 'signature mismatch');
  const noKey = gap014.createGap014Channels({ ...env, PANCAKE_WEBHOOK_PUBLIC_KEY_TEST: '' }, options);
  eq((await gap014.verifyGatewayCallback('waffo_pancake', noKey, { rawBody: raw, signature: '', mode: 'test' })).reason, 'signature-not-verified');
  eq((await gap014.verifyGatewayCallback('unknown', ch, { rawBody: raw, signature })).reason, 'unknown-provider');
});

console.log('== verified settlement / idempotency ==');

const callbacks = {
  epay: (tradeNo) => ({ params: epayCallback(tradeNo) }),
  stripe: (tradeNo) => ({ rawBody: stripeCallback(tradeNo), signature: null }),
  creem: (tradeNo) => ({ rawBody: creemCallback(tradeNo), signature: null }),
  waffo: (tradeNo) => ({ rawBody: waffoCallback(tradeNo), signature: null }),
  waffo_pancake: (tradeNo) => ({ rawBody: pancakeCallback(tradeNo), signature: null }),
};
async function signedCallback(provider, tradeNo) {
  const input = callbacks[provider](tradeNo);
  if (input.params) return input;
  if (provider === 'stripe') input.signature = await buildStripeSignatureHeader(input.rawBody, env.STRIPE_WEBHOOK_SECRET, NOW);
  else if (provider === 'creem') input.signature = hmacHex(env.CREEM_WEBHOOK_SECRET, input.rawBody);
  else input.signature = await signRsa(input.rawBody);
  return input;
}

for (const provider of gap014.GAP014_CHANNEL_ORDER) {
  await ta(`${provider}: a replayed verified callback credits exactly once`, async () => {
    const DB = await freshDB();
    const created = await newOrder(DB, provider);
    assert.equal(created.ok, true);
    const input = await signedCallback(provider, bases[provider].tradeNo);
    const first = await gap014.settleVerifiedCallback(DB, provider, channels(), input, { quotaPerUnit: QPU, now: NOW, mode: 'test' });
    assert.equal(first.ok, true, `${provider}: ${first.error || first.detail || ''}`);
    assert.equal(first.alreadyDone, false, provider);
    eq(first.quota, bases[provider].creditedQuota, provider);
    const replay = await gap014.settleVerifiedCallback(DB, provider, channels(), input, { quotaPerUnit: QPU, now: NOW + 1, mode: 'test' });
    assert.equal(replay.ok, true, provider);
    assert.equal(replay.alreadyDone, true, provider);
    eq((await row(DB, 'SELECT quota FROM users WHERE id = 2')).quota, bases[provider].creditedQuota, provider);
    eq((await row(DB, 'SELECT status FROM topups WHERE trade_no = ?', bases[provider].tradeNo)).status, 'success');
  });
}

console.log('== callback errors / status transitions ==');

await ta('forged signatures never credit', async () => {
  const DB = await freshDB();
  await newOrder(DB, 'epay');
  const forged = epayCallback(bases.epay.tradeNo, { tamper: true });
  const r = await gap014.settleVerifiedCallback(DB, 'epay', channels(), { params: forged }, { quotaPerUnit: QPU, now: NOW });
  eq(r.reason, 'signature');
  eq((await row(DB, 'SELECT quota FROM users WHERE id = 2')).quota, 0);
  eq((await row(DB, 'SELECT status FROM topups WHERE trade_no = ?', bases.epay.tradeNo)).status, 'pending');
});

await ta('unpaid / informational events are acknowledged without credit', async () => {
  const DB = await freshDB();
  await newOrder(DB, 'stripe');
  const raw = stripeCallback(bases.stripe.tradeNo, { paid: false });
  const r = await gap014.settleVerifiedCallback(DB, 'stripe', channels(), {
    rawBody: raw, signature: await buildStripeSignatureHeader(raw, env.STRIPE_WEBHOOK_SECRET, NOW),
  }, { quotaPerUnit: QPU, now: NOW });
  eq(r.reason, 'awaiting-async-payment');
  eq((await row(DB, 'SELECT quota FROM users WHERE id = 2')).quota, 0);
});

await ta('expired / failed events close pending orders without credit', async () => {
  for (const [type, status] of [['checkout.session.expired', 'expired'], ['checkout.session.async_payment_failed', 'failed']]) {
    const DB = await freshDB();
    await newOrder(DB, 'stripe');
    const raw = JSON.stringify({ id: 'evt_x', type, data: { object: { client_reference_id: bases.stripe.tradeNo } } });
    const r = await gap014.settleVerifiedCallback(DB, 'stripe', channels(), {
      rawBody: raw, signature: await buildStripeSignatureHeader(raw, env.STRIPE_WEBHOOK_SECRET, NOW),
    }, { quotaPerUnit: QPU, now: NOW });
    eq(r.reason, type.includes('expired') ? 'expire' : 'fail');
    eq((await row(DB, 'SELECT status FROM topups WHERE trade_no = ?', bases.stripe.tradeNo)).status, status);
    eq((await row(DB, 'SELECT quota FROM users WHERE id = 2')).quota, 0);
  }
});

await ta('provider mismatch and foreign trade numbers are refused', async () => {
  const DB = await freshDB();
  await newOrder(DB, 'epay');
  const other = epayCallback('G014-FOREIGN');
  const r = await gap014.settleVerifiedCallback(DB, 'epay', channels(), { params: other }, { quotaPerUnit: QPU, now: NOW });
  eq(r.reason, 'not-found');
  const wrong = await gap014.settleVerifiedCallback(DB, 'waffo', channels(), {
    rawBody: waffoCallback(bases.epay.tradeNo), signature: await signRsa(waffoCallback(bases.epay.tradeNo)),
  }, { quotaPerUnit: QPU, now: NOW });
  eq(wrong.reason, 'provider-mismatch');
});

await ta('Creem unpaid event and Pancake env mismatch are no-ops', async () => {
  const DB = await freshDB();
  await newOrder(DB, 'creem');
  const raw = creemCallback(bases.creem.tradeNo, { status: 'unpaid' });
  const r = await gap014.settleVerifiedCallback(DB, 'creem', channels(), { rawBody: raw, signature: hmacHex(env.CREEM_WEBHOOK_SECRET, raw) }, { quotaPerUnit: QPU, now: NOW });
  eq(r.reason, 'not-paid');
  const rawP = pancakeCallback(bases.waffo_pancake.tradeNo, { mode: 'prod' });
  const r2 = await gap014.settleVerifiedCallback(DB, 'waffo_pancake', channels(), { rawBody: rawP, signature: await signRsa(rawP), mode: 'test' }, { quotaPerUnit: QPU, now: NOW, mode: 'test' });
  eq(r2.reason, 'env-mismatch');
});

await ta('gateway HTTP errors surface without creating an order', async () => {
  const broken = {
    stripe: { body: { error: { message: 'gateway down' } }, urlPart: '/v1/checkout/sessions' },
    creem: { body: { message: 'nope' }, urlPart: '/v1/checkouts' },
    waffo: { body: { message: 'nope' }, urlPart: '/api/v1/order/create' },
    waffo_pancake: { body: { message: 'nope' }, urlPart: '/v1/checkout/sessions' },
  };
  for (const [provider, info] of Object.entries(broken)) {
    const f = mockFetch(info.body, 503);
    const ch = channels(f);
    await assert.rejects(() => {
      if (provider === 'stripe') return ch.stripe.createCheckout({ mode: 'payment', referenceId: 'x', priceId: 'p', quantity: 1 });
      if (provider === 'creem') return ch.creem.createCheckout({ productId: 'p', requestId: 'x' });
      if (provider === 'waffo') return ch.waffo.createOrder({ amount: 1 });
      return ch.waffo_pancake.createCheckout({ orderExternalId: 'x' });
    }, /gateway down|HTTP 503/, provider);
    assert.ok(f.calls[0].url.includes(info.urlPart), provider);
  }
});

await ta('Creem unknown product and Waffo bad pay method are refused', async () => {
  const ch = channels();
  assert.equal(ch.creem.findProduct('missing'), null);
  assert.equal(ch.waffo.payMethods.some((m) => m.code === 'wire'), false);
  const DB = await freshDB();
  const unconfigured = gap014.createGap014Channels({}, { ...options, EpayKey: '' });
  assert.equal(unconfigured.epay.configured, false);
  eq((await gap014.verifyGatewayCallback('epay', unconfigured, { params: epayCallback('E2') })).reason, 'bad signature');
  eq((await row(DB, 'SELECT COUNT(*) AS n FROM topups')).n, 0);
});

console.log('== order status query ==');

await ta('queryTopUpStatus is owner-scoped and reflects settlement', async () => {
  const DB = await freshDB();
  await newOrder(DB, 'epay');
  const own = await gap014.queryTopUpStatus(DB, 2, bases.epay.tradeNo);
  assert.equal(own.ok, true);
  eq(own.order.status, 'pending');
  eq(own.order.settled, false);
  eq(own.order.payment_provider, 'epay');
  eq((await gap014.queryTopUpStatus(DB, 3, bases.epay.tradeNo)).reason, 'not-found');
  eq((await gap014.queryTopUpStatus(DB, 2, 'MISSING')).reason, 'not-found');
  eq((await gap014.queryTopUpStatus(DB, 2, '')).reason, 'invalid-trade-no');
  await gap014.settleVerifiedCallback(DB, 'epay', channels(), await signedCallback('epay', bases.epay.tradeNo), { quotaPerUnit: QPU, now: NOW });
  const settled = await gap014.queryTopUpStatus(DB, 2, bases.epay.tradeNo);
  eq(settled.order.status, 'success');
  eq(settled.order.settled, true);
  eq(settled.order.complete_time, NOW);
});

function sessionCookie(uid) {
  const enc = new TextEncoder();
  const b64url = (bytes) => Buffer.from(bytes).toString('base64url');
  const body = b64url(enc.encode(JSON.stringify({ uid, exp: NOW + 3600 })));
  const sig = b64url(createHmac('sha256', env.JWT_SECRET).update(body).digest());
  return `newapi_session=${body}.${sig}`;
}

await ta('GET /api/user/topup/status authenticates and returns one order', async () => {
  const DB = await freshDB();
  await newOrder(DB, 'epay');
  const environment = { DB, JWT_SECRET: env.JWT_SECRET };
  const url = new URL(`https://app.example.test${gap014.TOPUP_STATUS_PATH}?trade_no=${bases.epay.tradeNo}`);
  const mine = new Request(url, { headers: { cookie: sessionCookie(2) } });
  const res = await gap014.handleTopUpStatusRequest(mine, environment, url);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.success, true);
  eq(data.data.trade_no, bases.epay.tradeNo);
  eq(data.data.status, 'pending');
  const stranger = await gap014.handleTopUpStatusRequest(
    new Request(url, { headers: { cookie: sessionCookie(3) } }), environment, url);
  assert.equal(stranger.status, 404);
  const anonymous = await gap014.handleTopUpStatusRequest(new Request(url), environment, url);
  assert.equal(anonymous.status, 401);
  const missingUrl = new URL(`https://app.example.test${gap014.TOPUP_STATUS_PATH}`);
  assert.equal((await gap014.handleTopUpStatusRequest(new Request(missingUrl), environment, missingUrl)).status, 200);
});

await ta('production router mounts the GAP-014 top-up surface', () => {
  // The verifier-worker entry is not the deployed worker: wrangler.toml uses
  // src/index.js. Assert the real router imports/dispatches these paths. After
  // the parallel GAP-013 refactor the route set lives in the shared activation
  // gate (src/billing/activation.js); the older index-local set is also
  // accepted so the acceptance assertion describes behaviour, not a variable
  // name. Either way the gate must actually answer true for every route.
  const router = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  const activation = readFileSync(new URL('../src/billing/activation.js', import.meta.url), 'utf8');
  assert.match(router, /import \{ handleTopUpStatusRequest, TOPUP_STATUS_PATH \} from '\.\/billing\/payment\/gap014\.js'/);
  assert.match(router, /request\.method === 'GET' && path === TOPUP_STATUS_PATH/);
  assert.match(router, /return handleTopUpStatusRequest\(request, env, url\)/);
  assert.match(router, /if \((?:isBillingActivationPath\(path, request\.method\)|isGap014BillingPath\(request\.method, path\))\)/);
  const routes = [
    'POST /api/user/pay', 'GET /api/user/epay/notify', 'POST /api/user/epay/notify',
    'POST /api/user/stripe/pay', 'POST /api/user/creem/pay',
    'POST /api/user/waffo/amount', 'POST /api/user/waffo/pay',
    'POST /api/user/waffo-pancake/amount', 'POST /api/user/waffo-pancake/pay',
    'POST /api/stripe/webhook', 'POST /api/creem/webhook', 'POST /api/waffo/webhook',
  ];
  for (const route of routes) {
    const [method, path] = route.split(' ');
    assert.ok(router.includes(`'${route}'`) || activation.includes(`'${route}'`), `missing route: ${route}`);
    assert.equal(isFirstBatchBillingPath(path, method), true, `activation gate refuses ${route}`);
  }
  assert.ok(router.includes("path.startsWith('/api/waffo-pancake/webhook/')")
    || activation.includes("p.startsWith('/api/waffo-pancake/webhook/')"));
  assert.equal(isFirstBatchBillingPath('/api/waffo-pancake/webhook/test', 'POST'), true);
});

console.log(`\nGAP-014 unit: ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
