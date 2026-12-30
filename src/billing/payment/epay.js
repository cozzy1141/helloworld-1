// newapi · iteration E · Epay (易支付) channel — MD5 and RSA sign modes.
//
// Wire protocol follows go-epay v0.0.6 (the SDK upstream new-api imports,
// `github.com/Calcium-Ion/go-epay/epay`):
//
//   purchase : POST <pay_address>/submit.php  (MD5) | /api/pay/submit (RSA)
//              form fields type,out_trade_no,notify_url,name,money,device,
//              return_url,pid,sign[,sign_type[,timestamp]]
//              MD5 sign = md5(sorted "k=v&..." of non-empty params, minus
//              sign/sign_type) + key, lowercase. RSA sign =
//              base64(RSASSA-PKCS1-v1_5-SHA256(content)) with sign_type=RSA.
//   notify   : provider GET/POST form or query params; we recompute the sign
//              over every received field and compare, require
//              trade_status=TRADE_SUCCESS, and reply the plain text "success"
//              (anything else makes the provider retry).
//
// Upstream options (setting/operation_setting/payment_setting*.go):
// PayAddress, EpayId, EpayKey, PayMethods [{name,type,color}].

import { importPrivateRsa, importPublicRsa, signSha256Rsa, verifySha256Rsa } from './pem.js';

export const EPAY_RETURN_TEXT = '<html><body><h1>支付完成</h1><p>支付成功，请返回控制台查看充值结果。</p></body></html>';

// UTF-8 bytes -> lowercase hex (MD5 output is 16 raw bytes).
function md5Hex(bytes) {
  const M = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
  const msg = new Uint8Array(bytes.length + 1 + ((56 - (bytes.length + 1) % 64) + 64) % 64 + 8);
  msg.set(bytes);
  msg[bytes.length] = 0x80;
  const bitLen = bytes.length * 8;
  const dv = new DataView(msg.buffer);
  dv.setUint32(msg.length - 8, bitLen >>> 0, true);
  dv.setUint32(msg.length - 4, Math.floor(bitLen / 4294967296), true);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const w = new Uint32Array(16);
  for (let off = 0; off < msg.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      const tmp = D;
      D = C; C = B;
      B = (B + rotl(((A + F + K[i] + w[g]) >>> 0), M[i])) >>> 0;
      A = tmp;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  const out = new DataView(new ArrayBuffer(16));
  out.setUint32(0, a0, true); out.setUint32(4, b0, true); out.setUint32(8, c0, true); out.setUint32(12, d0, true);
  let hex = '';
  for (let i = 0; i < 16; i++) hex += out.getUint8(i).toString(16).padStart(2, '0');
  return hex;
}

function rotl(x, c) { return ((x << c) | (x >>> (32 - c))) >>> 0; }

export const epayMd5Hex = (text) => md5Hex(new TextEncoder().encode(text));

function isPlainObject(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }

// go-epay ParamsFilter + ParamsSort + CreateUrlStringWithError.
// Throws on node-style framing characters so a crafted value can never shift
// the signing boundary (go-epay returns ErrInvalidParams for the same input).
export function epaySignContent(params) {
  if (!isPlainObject(params)) throw new Error('epay: invalid parameter map');
  const keys = Object.keys(params)
    .filter((k) => k !== 'sign' && k !== 'sign_type' && params[k] !== '' && params[k] !== undefined && params[k] !== null)
    .sort();
  const parts = [];
  for (const k of keys) {
    const v = String(params[k]);
    if (!k || k.includes('&') || k.includes('=')) throw new Error('epay: invalid parameter name');
    if (v.includes('&')) throw new Error('epay: parameter value contains "&"');
    parts.push(`${k}=${v}`);
  }
  return parts.join('&');
}

export function epaySignMd5(params, key) {
  return epayMd5Hex(epaySignContent(params) + String(key || ''));
}

// ---------------------------------------------------------------------------
// Channel registry: options-backed configuration + request helpers.
// `options` is a flat {key: string} map (see payment/index.js loadPaymentOptions).

export function createEpayChannel(env, options) {
  const signType = String(options.EpaySignType || 'MD5').toUpperCase() === 'RSA' ? 'RSA' : 'MD5';
  const payAddress = String(options.PayAddress || '').trim().replace(/\/+$/, '');
  const pid = String(options.EpayId || '').trim();
  const key = String(options.EpayKey || '');
  const merchantPrivateKey = options.EpayMerchantPrivateKey || '';
  const platformPublicKey = options.EpayPlatformPublicKey || '';
  const configured = signType === 'RSA'
    ? !!(payAddress && pid && merchantPrivateKey && platformPublicKey)
    : !!(payAddress && pid && key);
  const baseUrl = String(options.PublicBaseUrl || env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');

  // Parse the admin-managed PayMethods option ([{name,type,color}]).
  let payMethods = [];
  try {
    const parsed = JSON.parse(options.PayMethods || '[]');
    if (Array.isArray(parsed)) {
      payMethods = parsed.filter((m) => isPlainObject(m) && String(m.type || '').trim())
        .map((m) => ({ name: String(m.name || m.type), type: String(m.type).trim(), color: String(m.color || '') }));
    }
  } catch { payMethods = []; }

  return {
    name: 'epay',
    payMethods,
    hasPayMethod(type) { return payMethods.some((m) => m.type === type); },
    configured,
    signType,
    submitUrl() { return payAddress + (signType === 'RSA' ? '/api/pay/submit' : '/submit.php'); },
    notifyUrl() { return baseUrl + '/api/user/epay/notify'; },
    async purchase(params) {
      const signed = { ...params, pid };
      if (signType === 'RSA') {
        signed.timestamp = String(Math.floor(Date.now() / 1000));
        const priv = await importPrivateRsa(merchantPrivateKey);
        signed.sign = await signSha256Rsa(priv, epaySignContent(signed));
        signed.sign_type = 'RSA';
      } else {
        signed.sign = epaySignMd5(signed, key);
        signed.sign_type = 'MD5';
      }
      return { url: this.submitUrl(), params: signed };
    },
    async verify(params) {
      if (!isPlainObject(params) || Object.keys(params).length === 0) return { ok: false, reason: 'empty' };
      const given = String(params.sign || '');
      if (!given) return { ok: false, reason: 'no signature' };
      let verified = false;
      if (signType === 'RSA') {
        try {
          const pub = await importPublicRsa(platformPublicKey);
          verified = await verifySha256Rsa(pub, epaySignContent(params), given);
        } catch { verified = false; }
      } else {
        const expected = epaySignMd5(params, key);
        verified = constantTimeEqual(expected, given.toLowerCase());
      }
      if (!verified) return { ok: false, reason: 'bad signature' };
      return {
        ok: true,
        type: String(params.type || ''),
        trade_no: String(params.trade_no || ''),
        out_trade_no: String(params.out_trade_no || ''),
        name: String(params.name || ''),
        money: String(params.money || ''),
        trade_status: String(params.trade_status || ''),
      };
    },
  };
}

export function constantTimeEqual(a, b) {
  const x = String(a), y = String(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

export function validEpayTradeNo(tradeNo) {
  return typeof tradeNo === 'string' && tradeNo.length > 0 && tradeNo.length <= 64 && !/\s/.test(tradeNo);
}

// Preferred product/name passed to Epay; upstream uses "TUC<amount>" for
// top-ups and "SUB:<plan title>" for subscriptions.
export const epayTopUpName = (amount) => `TUC${amount}`;
export const epaySubscriptionName = (planTitle) => `SUB:${planTitle}`;

// Form payload of a notify callback (GET query string or POST body). Returns a
// plain {key: string} object; the last value wins, like Go's PostForm.Get /
// Query().Get. A bare key (e.g. "a=1&flag") maps to "".
export function notifyParamsFromText(text) {
  const out = {};
  for (const [k, v] of new URLSearchParams(text || '')) out[k] = v;
  return out;
}
