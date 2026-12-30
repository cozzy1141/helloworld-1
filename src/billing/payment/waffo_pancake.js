// newapi · iteration E · Waffo Pancake channel (order.completed webhooks).
//
//   checkout : POST {PANCAKE_API_BASE|https://api.waffo-pancake.com}/v1/checkout/sessions
//              {product_id, buyer_identity, price_snapshot:{amount, tax_category},
//               buyer_email, expires_in_seconds, order_merchant_external_id}
//              -> {checkout_url, session_id, expires_at, token, token_expires_at}
//   webhook  : POST /api/waffo-pancake/webhook/:env  (env = test | prod)
//              header `X-Waffo-Signature`: base64 RSASSA-PKCS1-v1_5-SHA256 of the
//              raw body with the partner private key; PANCAKE public keys are
//              shipped in the SDK and rotated, so operators set the verification
//              key through the worker secret PANCAKE_WEBHOOK_PUBLIC_KEY /
//              PANCAKE_WEBHOOK_PUBLIC_KEY_TEST (skipped only in test mode when
//              unset, like creem test mode).
//              body {id, type, mode, data:{order_id,
//              order_merchant_external_id, merchant_provided_buyer_identity}}
//              only type=order.completed and mode == :env are processed;
//              subscription orders carry the SUB- trade-no prefix.
//   reply    : plain "OK"; "retry" + 500 asks Pancake to redeliver.
//
// Trade nos: `WAFFO_PANCAKE-...` for top-ups, `WAFFO_PANCAKE_SUB-...` for
// subscription orders (upstream trade_no prefixes drive webhook dispatch).
// Upstream options: WaffoPancakeProductID, WaffoPancakeMinTopUp; secrets
// PANCAKE_MERCHANT_ID / PANCAKE_PRIVATE_KEY (+ _TEST for the test env).

import { importPrivateRsa, importPublicRsa, signSha256Rsa, verifySha256Rsa } from './pem.js';


export const PANCAKE_SUB_PREFIX = 'WAFFO_PANCAKE_SUB-';
export const PANCAKE_TOPUP_PREFIX = 'WAFFO_PANCAKE-';

function isPlainObject(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }

function tradeNo(prefix) {
  const rnd = [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}${Date.now()}-${rnd}`;
}
export const pancakeTopUpTradeNo = () => tradeNo(PANCAKE_TOPUP_PREFIX);
export const pancakeSubscriptionTradeNo = () => tradeNo(PANCAKE_SUB_PREFIX);

export function parsePancakeEvent(rawBody) {
  let ev;
  try { ev = JSON.parse(rawBody); } catch { return null; }
  if (!isPlainObject(ev)) return null;
  const d = isPlainObject(ev.data) ? ev.data : {};
  const type = String(ev.type || '');
  return {
    id: String(ev.id || ''),
    type,
    normalizedType: type === 'order.completed' ? 'order.completed' : type,
    mode: String(ev.mode || ''),
    orderId: String(d.order_id || ''),
    orderMerchantExternalId: String(d.order_merchant_external_id || ''),
    buyerIdentity: String(d.merchant_provided_buyer_identity || ''),
  };
}

export function createPancakeChannel(env, options, { fetchImpl } = {}) {
  const envMode = String(options.WaffoPancakeEnv || 'test') === 'prod' ? 'prod' : 'test';
  const merchantId = String((envMode === 'prod' ? env.PANCAKE_MERCHANT_ID : env.PANCAKE_MERCHANT_ID_TEST) || '');
  const privateKey = String((envMode === 'prod' ? env.PANCAKE_PRIVATE_KEY : env.PANCAKE_PRIVATE_KEY_TEST) || '');
  const webhookPublicKey = String((envMode === 'prod' ? env.PANCAKE_WEBHOOK_PUBLIC_KEY : env.PANCAKE_WEBHOOK_PUBLIC_KEY_TEST) || '');
  const productId = String(options.WaffoPancakeProductID || '');
  const minTopUp = Math.max(1, Math.trunc(Number(options.WaffoPancakeMinTopUp) || 1));
  const apiBase = String(env.PANCAKE_API_BASE || 'https://api.waffo-pancake.com').replace(/\/+$/, '');
  const doFetch = fetchImpl || ((url, init) => fetch(url, init));
  const keyCache = { priv: null, pub: null };

  return {
    name: 'waffo_pancake',
    envMode, minTopUp,
    topUpEnabled: () => !!merchantId && !!privateKey && !!productId,
    async verify(rawBody, signature) {
      if (!webhookPublicKey) {
        if (envMode === 'test') return { ok: true, skipped: true };
        return { ok: false, reason: 'webhook public key not configured' };
      }
      if (!signature) return { ok: false, reason: 'missing signature' };
      if (typeof globalThis.__pancakeNote === 'function') globalThis.__pancakeNote(signature, rawBody);
      try {
        const pub = keyCache.pub || (keyCache.pub = await importPublicRsa(webhookPublicKey));
        return (await verifySha256Rsa(pub, rawBody, signature)) ? { ok: true } : { ok: false, reason: 'signature mismatch' };
      } catch { return { ok: false, reason: 'bad key' }; }
    },
    async signResponse(message) {
      const priv = keyCache.priv || (keyCache.priv = await importPrivateRsa(privateKey));
      return signSha256Rsa(priv, message);
    },
    async createCheckout({ productId: perProduct, amount, buyerId, buyerEmail, orderExternalId, title }) {
      const body = {
        product_id: perProduct || productId,
        buyer_identity: String(buyerId || ''),
        price_snapshot: { amount: Number(amount).toFixed(2), tax_category: 'saas' },
        buyer_email: buyerEmail || '',
        expires_in_seconds: 45 * 60,
        order_merchant_external_id: orderExternalId,
        order_description: title || '',
      };
      const res = await doFetch(`${apiBase}/v1/checkout/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${merchantId}` },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      if (!res.ok) throw new Error(`waffo-pancake: HTTP ${res.status}`);
      const url = json?.checkout_url || json?.checkoutUrl;
      if (!url) throw new Error('waffo-pancake: response has no checkout_url');
      return {
        checkoutUrl: url,
        sessionId: json.session_id || json.sessionId || '',
        expiresAt: json.expires_at || json.expiresAt || '',
        token: json.token || '',
        tokenExpiresAt: json.token_expires_at || json.tokenExpiresAt || '',
      };
    },
  };
}
