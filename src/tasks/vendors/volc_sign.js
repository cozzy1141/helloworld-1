// newapi · GAP-033: Volcengine V4 request signature (Jimeng direct channels)
//
// The Jimeng plugin talks to `open.volcengineapi.com` with a V4 HMAC-SHA256
// signature when the channel key is `ak|sk` (upstream
// `utils.volcSignV4`, region cn-north-1, service cv). When the channel points
// at another new-api gateway (key `sk-...`) the same bodies travel over
// Bearer auth under `/jimeng/api/common/v3/...`.
//
// Implemented with WebCrypto so it runs unchanged in Workers and Node 18+.
// Unit tests pin the canonical request/scope layout; an end-to-end signature
// can only be confirmed against a real Volcengine account (see the lane
// report — code + mock verification only, no credentials in this repo).

import { hmacSha256, sha256Hex } from './shared.js';

function rfc3986(value) {
  return encodeURIComponent(String(value)).replace(/[!*'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function volcDate(now = new Date()) {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

export function canonicalQuery(url) {
  const params = [...url.searchParams.entries()]
    .map(([k, v]) => [rfc3986(k), rfc3986(v)])
    .sort(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : 1) : (a < b ? -1 : 1)));
  return params.map(([k, v]) => `${k}=${v}`).join('&');
}

export async function volcSignV4({
  method, url, headers = {}, body = '', accessKey, secretKey,
  region = 'cn-north-1', service = 'cv', now = new Date(),
}) {
  const target = url instanceof URL ? url : new URL(String(url));
  const ak = String(accessKey || '').trim();
  const sk = String(secretKey || '').trim();
  if (!ak || !sk) throw new Error('jimeng 直连需要 ak|sk 形式的密钥');
  const xDate = volcDate(now);
  const date = xDate.slice(0, 8);
  const payloadHash = await sha256Hex(body);
  const contentType = String(headers['Content-Type'] || headers['content-type'] || 'application/json');
  const signedHeaders = 'content-type;host;x-content-sha256;x-date';
  const canonicalHeaders = [
    `content-type:${contentType}`,
    `host:${target.host}`,
    `x-content-sha256:${payloadHash}`,
    `x-date:${xDate}`,
    '',
  ].join('\n');
  const canonicalRequest = [
    String(method || 'POST').toUpperCase(),
    target.pathname || '/',
    canonicalQuery(target),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const scope = `${date}/${region}/${service}/request`;
  const stringToSign = ['HMAC-SHA256', xDate, scope, await sha256Hex(canonicalRequest)].join('\n');
  let key = await hmacSha256(new TextEncoder().encode(sk), new TextEncoder().encode(date));
  key = await hmacSha256(key, new TextEncoder().encode(region));
  key = await hmacSha256(key, new TextEncoder().encode(service));
  key = await hmacSha256(key, new TextEncoder().encode('request'));
  const signature = [...await hmacSha256(key, new TextEncoder().encode(stringToSign))]
    .map((b) => b.toString(16).padStart(2, '0')).join('');
  return {
    'Content-Type': contentType,
    'X-Date': xDate,
    'X-Content-Sha256': payloadHash,
    Authorization: `HMAC-SHA256 Credential=${ak}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}
