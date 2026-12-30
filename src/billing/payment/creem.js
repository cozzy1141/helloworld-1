// newapi · iteration E · Creem channel (checkout API + signed webhooks).
//
// Mirrors upstream controller/topup_creem.go:
//   POST {https://api.creem.io | https://test-api.creem.io}/v1/checkouts
//        header x-api-key: <CreemApiKey>
//        body   {product_id, request_id, customer:{email}, metadata:{...}}
//        resp   {id, checkout_url, ...}
//   webhook header `creem-signature` (lowercase)
//        = hex(HMAC-SHA256(raw body, CreemWebhookSecret)); secret empty +
//          CreemTestMode => verification skipped (upstream behaviour).
//   event  {id, eventType, object:{request_id, order:{status, type,
//           amount_paid, ...}, customer:{email, name}, product:{name}}}
//        "checkout.completed" + order.status == "paid" completes the order;
//        Creem top-ups credit `topup.amount` credits (Amount is already in
//        credits for this channel), subscriptions complete by request_id.
//        Event ids are de-duplicated provider-wide.

import { constantTimeEqual } from './epay.js';
import { safeQuota } from '../safe_quota.js';

// Capture the host's WebCrypto object (Workers exposes it per isolate).

function isPlainObject(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }

const hmacKeys = new Map();
async function hmacSha256Hex(secret, text) {
  let kp = hmacKeys.get(secret);
  if (!kp) {
    kp = globalThis.crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    hmacKeys.set(secret, kp);
  }
  const key = await kp;
  const sig = await globalThis.crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function parseCreemProducts(raw) {
  try {
    const arr = JSON.parse(raw || '[]');
    if (!Array.isArray(arr)) return [];
    return arr.filter(isPlainObject).map((p) => ({
      product_id: String(p.productId || p.product_id || ''),
      name: String(p.name || ''),
      price: Number(p.price) || 0,
      currency: String(p.currency || 'USD'),
      // GAP-041a: a product's advertised quota is a wallet credit, so it
      // shares the same saturation boundary as the crediting path.
      quota: safeQuota(p.quota),
      count: Number.isFinite(Number(p.count)) ? Number(p.count) : 1,
    })).filter((p) => p.product_id);
  } catch { return []; }
}

// Async only: WebCrypto HMAC has no synchronous variant on Workers.
export async function verifyCreemWebhook(rawBody, signature, secret, testMode = false) {
  if (!secret) {
    if (testMode === true) return { ok: true, skipped: true };
    return { ok: false, reason: 'webhook secret not configured' };
  }
  if (!signature) return { ok: false, reason: 'missing signature' };
  const expected = await hmacSha256Hex(secret, rawBody);
  if (!constantTimeEqual(expected, String(signature).toLowerCase())) return { ok: false, reason: 'signature mismatch' };
  try {
    const event = JSON.parse(rawBody);
    if (!isPlainObject(event) || typeof event.eventType !== 'string') return { ok: false, reason: 'invalid event' };
    return { ok: true, event };
  } catch { return { ok: false, reason: 'invalid json' }; }
}

export function creemRequestId(event) {
  const v = event?.object?.request_id;
  return v === undefined || v === null ? '' : String(v);
}
export function creemOrder(event) {
  const o = event?.object?.order;
  return isPlainObject(o) ? o : {};
}
export function creemCustomer(event) {
  const c = event?.object?.customer;
  return isPlainObject(c) ? c : {};
}

// ---------------------------------------------------------------------------
// Channel: checkout-session creation against the Creem REST API.

export function createCreemChannel(env, options, { fetchImpl } = {}) {
  const apiKey = String(options.CreemApiKey || '');
  const webhookSecret = String(env.CREEM_WEBHOOK_SECRET || '');
  const testMode = String(options.CreemTestMode || '') === 'true';
  const products = parseCreemProducts(options.CreemProducts);
  const apiBase = env.PAYMENT_API_BASE
    ? String(env.PAYMENT_API_BASE).replace(/\/+$/, '')
    : (testMode ? 'https://test-api.creem.io' : 'https://api.creem.io');
  const doFetch = fetchImpl || ((url, init) => fetch(url, init));

  return {
    name: 'creem',
    webhookSecret, testMode, products,
    findProduct(id) { return products.find((p) => p.product_id === String(id)) || null; },
    topUpEnabled: () => !!apiKey && products.length > 0 && (!!webhookSecret || testMode),
    async createCheckout({ productId, requestId, email, username, productName, quota }) {
      const body = {
        product_id: productId,
        request_id: requestId,
        customer: { email: email || '' },
        metadata: { username: username || '', reference_id: requestId, product_name: productName || '', quota: String(quota || 0) },
      };
      const res = await doFetch(`${apiBase}/v1/checkouts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      if (!res.ok) throw new Error(`creem: HTTP ${res.status}`);
      if (!json?.checkout_url) throw new Error('creem: response has no checkout_url');
      return { url: json.checkout_url, id: json.id || '' };
    },
  };
}
