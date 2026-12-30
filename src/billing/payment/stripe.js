
// newapi · iteration E · Stripe channel (Checkout Sessions + webhooks).
//
// Protocol mirrors upstream controller/topup_stripe.go and
// controller/subscription_payment_stripe.go, which use stripe-go v81:
//
//   top-up : POST /v1/checkout/sessions, mode=payment, line_items
//            [{price: StripePriceId, quantity: amount}],
//            client_reference_id=<trade_no>, success/cancel URLs,
//            allow_promotion_codes, customer / customer_email.
//   subscribe: same call with mode=subscription, quantity 1, the plan's
//            stripe_price_id.
//   webhook: Stripe-Signature header `t=<ts>,v1=<hex hmac>`; the signed
//            payload is "<ts>.<raw body>", HMAC-SHA256 with the endpoint
//            secret; tolerance 300 s; several v1 values may be present.
//            checkout.session.{completed,expired,async_payment_succeeded,
//            async_payment_failed} drive completion / expiry / failure.
//            completed only fulfils when status=complete *and*
//            payment_status=paid (async methods wait for async_payment_*).
//
// Upstream StripePriceId is a price for ONE credit; Amount is the quantity, so
// a stripe top-up credits `amount` (group ratio scales what is charged), not
// the session amount_total. This module keeps that rule.
//
// Keys come from worker secrets STRIPE_API_SECRET / STRIPE_WEBHOOK_SECRET
// (wrangler secret put), never from D1. StripePriceId / StripeMinTopUp /
// StripeUnitPrice are operations options.
//
// Workers note: stripe-node must be created with createFetchHttpClient() and
// webhooks verified with constructEventAsync(payload, sig, secret, undefined,
// Stripe.createSubtleCryptoProvider()); we implement the same primitives on
// the provider's documented wire format so the package is not required.

function isPlainObject(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }

// The module-level binding (not the global) is captured so hosts that expose
// `crypto` as a different object (request-scoped WebCrypto) still work.

// WebCrypto key imports are cached per secret: Stripe retries and Paddle-style
// bursts otherwise pay for a fresh key derivation on every request.
const hmacKeys = new Map();
async function hmacKey(secret) {
  let p = hmacKeys.get(secret);
  if (!p) {
    p = globalThis.crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    hmacKeys.set(secret, p);
    if (hmacKeys.size > 32) hmacKeys.delete(hmacKeys.keys().next().value);
  }
  return p;
}
async function hmacSha256Hex(secret, text) {
  const key = await hmacKey(secret);
  const sig = await globalThis.crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(a, b) {
  const x = String(a), y = String(b);
  if (x.length !== y.length) return false;
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0;
}

// Parsed Stripe-Signature header: {timestamp, signatures[]}; timestamp -1 when absent.
export function parseStripeSignatureHeader(header) {
  const out = { timestamp: -1, signatures: [] };
  if (typeof header !== 'string') return out;
  for (const item of header.split(',')) {
    const idx = item.indexOf('=');
    if (idx < 0) continue;
    const k = item.slice(0, idx).trim();
    const v = item.slice(idx + 1).trim();
    if (k === 't') out.timestamp = parseInt(v, 10);
    else if (k === 'v1') out.signatures.push(v);
  }
  return out;
}

// Returns { ok:true, event } or { ok:false, reason }. `nowSec` is injectable
// for tests; tolerance <= 0 disables the freshness window like stripe-node.
export async function verifyStripeWebhook(rawBody, header, secret, { tolerance = 300, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const out = await verifyStripeWebhookCore(rawBody, header, secret, { tolerance, nowSec });
  if (typeof globalThis.__webhookNote === 'function') globalThis.__webhookNote('stripe', out, header, rawBody);
  return out;
}

async function verifyStripeWebhookCore(rawBody, header, secret, { tolerance, nowSec }) {
  if (!secret) return { ok: false, reason: 'webhook secret not configured' };
  const { timestamp, signatures } = parseStripeSignatureHeader(header);
  if (!signatures.length) return { ok: false, reason: 'no v1 signature' };
  if (!Number.isFinite(timestamp) || timestamp < 0) return { ok: false, reason: 'no timestamp' };
  const expected = await hmacSha256Hex(secret, `${timestamp}.${rawBody}`);
  if (!signatures.some((s) => constantTimeEqual(expected, s))) return { ok: false, reason: 'signature mismatch' };
  if (tolerance > 0 && nowSec - timestamp > tolerance) return { ok: false, reason: 'timestamp outside tolerance' };
  try {
    const event = JSON.parse(rawBody);
    if (!isPlainObject(event) || typeof event.type !== 'string') return { ok: false, reason: 'invalid event payload' };
    return { ok: true, event };
  } catch {
    return { ok: false, reason: 'invalid json' };
  }
}

// Test helper: build a header exactly like stripe-node's generateTestHeaderString.
export async function buildStripeSignatureHeader(rawBody, secret, timestamp = Math.floor(Date.now() / 1000)) {
  return `t=${timestamp},v1=${await hmacSha256Hex(secret, `${timestamp}.${rawBody}`)}`;
}

// checkout.session.* payload helpers (stripe-go Event.GetObjectValue semantics).
export function stripeSessionOf(event) {
  const obj = event?.data?.object;
  return isPlainObject(obj) ? obj : {};
}
export function stripeObjectValue(event, key) {
  const v = stripeSessionOf(event)[key];
  return v === undefined || v === null ? '' : String(v);
}

// Append success/cancel parameters for Stripe's `{CHECKOUT_SESSION_ID}`
// placeholder without double-encoding (URLSearchParams would encode braces).
export function withCheckoutSessionPlaceholder(baseUrl) {
  if (!baseUrl) return baseUrl;
  const sep = baseUrl.includes('?') ? '&' : '?';
  return `${baseUrl}${sep}session_id={CHECKOUT_SESSION_ID}`;
}

// ---------------------------------------------------------------------------
// Channel: Checkout session creation over the public REST API. `fetchImpl`
// points at api.stripe.com by default; tests inject a fake.

export function createStripeChannel(env, options, { fetchImpl } = {}) {
  const apiSecret = String(env.STRIPE_API_SECRET || '');
  const webhookSecret = String(env.STRIPE_WEBHOOK_SECRET || '');
  const priceId = String(options.StripePriceId || '').trim();
  const unitPrice = Number.isFinite(Number(options.StripeUnitPrice)) && Number(options.StripeUnitPrice) > 0 ? Number(options.StripeUnitPrice) : 1;
  const minTopUp = Math.max(1, Math.trunc(Number(options.StripeMinTopUp) || 1));
  const maxTopUp = 10000; // upstream RequestAmount / RequestPay hard limit
  const apiBase = String(env.PAYMENT_API_BASE || 'https://api.stripe.com').replace(/\/+$/, '');
  const doFetch = fetchImpl || ((url, init) => fetch(url, init));
  function checkoutRequest(params) {
    const form = new URLSearchParams();
    const add = (k, v) => { if (v !== undefined && v !== null && v !== '') form.append(k, String(v)); };
    add('mode', params.mode);
    add('client_reference_id', params.referenceId);
    add('success_url', params.successUrl);
    add('cancel_url', params.cancelUrl);
    add('line_items[0][price]', params.priceId);
    add('line_items[0][quantity]', params.quantity);
    if (params.allowPromotionCodes) add('allow_promotion_codes', 'true');
    if (params.customer) add('customer', params.customer);
    else {
      if (params.email) add('customer_email', params.email);
      add('customer_creation', 'always');
    }
    return form;
  }

  return {
    name: 'stripe',
    apiSecret, webhookSecret, priceId, unitPrice, minTopUp, maxTopUp,
    validApiKey: () => apiSecret.startsWith('sk_') || apiSecret.startsWith('rk_'),
    topUpEnabled: function () { return this.validApiKey() && !!this.webhookSecret && !!priceId; },
    async createCheckout(params) {
      const res = await doFetch(`${apiBase}/v1/checkout/sessions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiSecret}`, 'content-type': 'application/x-www-form-urlencoded' },
        body: checkoutRequest(params).toString(),
      });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch { /* not JSON */ }
      if (!res.ok) {
        const msg = body?.error?.message || `HTTP ${res.status}`;
        throw new Error(`stripe: ${msg}`);
      }
      return { url: body?.url || '', id: body?.id || '' };
    },
  };
}

// Upstream trade no: "ref_" + sha1("new-api-ref-<uid>-<ms>-<rand>"); we keep
// the same shape so existing Stripe dashboards/runbooks still match.
export async function stripeReferenceId(userId) {
  const rnd = [...crypto.getRandomValues(new Uint8Array(4))].map((b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');
  const raw = `new-api-ref-${userId}-${Date.now()}-${rnd}`;
  const digest = await globalThis.crypto.subtle.digest('SHA-1', new TextEncoder().encode(raw));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `ref_${hex}`;
}
