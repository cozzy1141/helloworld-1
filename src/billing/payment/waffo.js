// newapi · iteration E · Waffo channel (RSA-SHA256 signed JSON webhooks).
//
// The wire format follows waffo-com/waffo-go v1.3.2 (the SDK upstream uses):
//
//   signature : base64(RSASSA-PKCS1-v1_5-SHA256(raw body)) computed with the
//               merchant PKCS#8 private key; verified with the platform X.509
//               public key. Keys are base64 DER without PEM armour.
//   webhook   : header `x-waffo-signature` (case-insensitive); body
//               {eventType, result:{merchantOrderId, orderStatus, ...}}.
//               eventType PAYMENT_NOTIFICATION with
//               orderStatus PAY_SUCCESS completes the order, any other
//               terminal status (ORDER_CLOSE, ...) marks it failed.
//               The reply is JSON {"message":"success"|"failed"} signed with
//               the merchant private key and sent in `x-waffo-signature`.
//   pay       : POST {api|sandbox}/api/v1/order/create with the merchant's
//               api key; the response carries the hosted-checkout redirect
//               URL and the merchant order id.
//
// Upstream settings (setting/payment_waffo.go): WaffoEnabled, WaffoMinTopUp,
// WaffoApiKey / WaffoPrivateKey / WaffoPublicCert and their Sandbox* twins.
// Here the mode selects which of the two secret pairs is used; sandbox uses
// `${base}/sandbox`. Secrets: WAFFO_API_KEY, WAFFO_PRIVATE_KEY,
// WAFFO_PUBLIC_KEY[, WAFFO_SANDBOX_API_KEY, ...]. `waffo_pay_methods` is a
// JSON [{code,name}] list surfaced by /api/user/topup/info.

import { importPrivateRsa, importPublicRsa, signSha256Rsa, verifySha256Rsa } from './pem.js';


function isPlainObject(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }

export function parseWaffoPayMethods(raw) {
  try {
    const arr = JSON.parse(raw || '[]');
    if (!Array.isArray(arr)) return [];
    return arr.filter(isPlainObject).map((m) => ({ code: String(m.code || ''), name: String(m.name || m.code || '') }))
      .filter((m) => m.code);
  } catch { return []; }
}

// Verified fields of a PAYMENT_NOTIFICATION (waffo-go core.PaymentNotificationResult).
export function parseWaffoPaymentEvent(event) {
  const r = isPlainObject(event?.result) ? event.result : {};
  return {
    eventType: String(event?.eventType || ''),
    merchantOrderId: String(r.merchantOrderId || ''),
    orderStatus: String(r.orderStatus || ''),
    orderAmount: String(r.orderAmount || ''),
    orderCurrency: String(r.orderCurrency || ''),
    paymentRequestId: String(r.paymentRequestId || ''),
  };
}

// WaffoMinTopUp (payment_config, upstream setting/payment_waffo.go): minimum
// top-up amount for this channel. Missing/blank keeps the upstream default
// of 1; a present-but-invalid value (< 1 or non-numeric) also falls back to
// 1 but is recorded via console.warn instead of being silently ignored.
export function parseWaffoMinTopUp(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return 1;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) {
    console.warn(`[billing:waffo] invalid WaffoMinTopUp ${JSON.stringify(String(raw))}, falling back to 1`);
    return 1;
  }
  return Math.trunc(n);
}

export const WAFFO_SUCCESS_STATUSES = new Set(['PAY_SUCCESS']);
export const WAFFO_FAILED_STATUSES = new Set(['ORDER_CLOSE']);

export function createWaffoChannel(env, options, { fetchImpl } = {}) {
  const sandbox = String(options.WaffoSandbox || '') === 'true';
  const pick = (prod, sb) => String((sandbox ? env[sb] : env[prod]) || '');
  const apiKey = pick('WAFFO_API_KEY', 'WAFFO_SANDBOX_API_KEY');
  const privateKey = pick('WAFFO_PRIVATE_KEY', 'WAFFO_SANDBOX_PRIVATE_KEY');
  const publicKey = pick('WAFFO_PUBLIC_KEY', 'WAFFO_SANDBOX_PUBLIC_KEY');
  const enabled = String(options.WaffoEnabled || '') === 'true';
  const payMethods = parseWaffoPayMethods(options.WaffoPayMethods);
  const minTopUp = parseWaffoMinTopUp(options.WaffoMinTopUp);
  const apiBase = env.PAYMENT_API_BASE
    ? String(env.PAYMENT_API_BASE).replace(/\/+$/, '') + (sandbox ? '/sandbox' : '')
    : `https://api.waffo.com${sandbox ? '/sandbox' : ''}`;
  const doFetch = fetchImpl || ((url, init) => fetch(url, init));
  const keyCache = { priv: null, pub: null };

  return {
    name: 'waffo',
    sandbox, payMethods, minTopUp,
    topUpEnabled: () => enabled && !!apiKey && !!privateKey && !!publicKey,
    async signResponse(message) {
      const priv = keyCache.priv || (keyCache.priv = await importPrivateRsa(privateKey));
      return signSha256Rsa(priv, message);
    },
    async verify(rawBody, signature) {
      if (!signature) return false;
      try {
        const pub = keyCache.pub || (keyCache.pub = await importPublicRsa(publicKey));
        return await verifySha256Rsa(pub, rawBody, signature);
      } catch { return false; }
    },
    async createOrder({ amount, currency, description, buyerId }) {
      const body = {
        merchantOrderId: `WAFFO-${Date.now()}-${[...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, '0')).join('')}`,
        orderAmount: Number(amount).toFixed(2),
        orderCurrency: currency || 'USD',
        orderDescription: description || '',
        merchantProvidedBuyerIdentity: String(buyerId || ''),
      };
      const res = await doFetch(`${apiBase}/api/v1/order/create`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      if (!res.ok) throw new Error(`waffo: HTTP ${res.status}`);
      const redirect = json?.redirectUrl || json?.data?.redirectUrl || json?.order?.redirectUrl;
      if (!redirect) throw new Error('waffo: response has no redirectUrl');
      return { merchantOrderId: json?.merchantOrderId || json?.data?.merchantOrderId || body.merchantOrderId, redirectUrl: redirect };
    },
  };
}
