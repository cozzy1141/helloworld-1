
// newapi · iteration E · payment gateway key/MIME helpers.
//
// Epay (RSA sign mode) and Waffo both take RSA keys as PEM text, bare base64 of
// DER, or base64 of a PEM document, and sign like Go's RSASSA-PKCS1-v1_5:
//
//   epay rsa.go rsaSignContent / rsa.VerifyPKCS1v15(crypto.SHA256)
//   waffo-com/waffo-go utils.Sign/Verify: sha256(body) -> PKCS1v15 -> base64
//
// WebCrypto only imports RSASSA-PKCS1-v1_5 keys as JWK, so this module turns
// the PEM/DER material into a JWK and leaves the crypto to `crypto.subtle`
// (the same SubtleCryptoProvider path stripe-node recommends on Workers).
// Nothing is hand-rolled beyond DER parsing of a handful of fixed shapes.

const encoder = new TextEncoder();

function b64ToBytes(text) {
  const clean = String(text).replace(/\s+/g, '');
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64Text(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s);
}

function bytesToB64url(bytes) {
  return bytesToB64Text(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Normalise whatever an admin pasted into the PEM/DER forms we understand.
// Returns { type: 'pkcs8'|'pkcs1'|'spki'|'pkcs1-public', der } or null.
export function decodeKeyMaterial(input) {
  if (!input) return null;
  const text = String(input).trim();
  let match = text.match(/-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/);
  if (match) {
    const label = match[1];
    try {
      const der = b64ToBytes(match[2]);
      if (label === 'PRIVATE KEY') return { type: 'pkcs8', der };
      if (label === 'RSA PRIVATE KEY') return { type: 'pkcs1', der };
      if (label === 'PUBLIC KEY') return { type: 'spki', der };
      if (label === 'RSA PUBLIC KEY') return { type: 'pkcs1-public', der };
    } catch { return null; }
    return null;
  }
  let der;
  try { der = b64ToBytes(text); } catch { return null; }
  // Base64-wrapped PEM without the header lines (go-epay accepts this).
  try {
    const inner = new TextDecoder().decode(der);
    if (inner.includes('-----BEGIN')) return decodeKeyMaterial(inner);
  } catch { /* binary DER */ }
  // Raw DER: sniff the SEQUENCE prefix.
  if (der.length < 2 || der[0] !== 0x30) return null;
  // DER length header: we can't tell PKCS#1 from PKCS#8 by the prefix alone,
  // callers pass `hint` for raw DER.
  return { type: 'unknown-der', der };
}

// ---- tiny DER reader (definite lengths only; keys are small) ----
function readTlv(buf, pos) {
  if (pos + 2 > buf.length) throw new Error('DER truncated');
  const tag = buf[pos];
  let len = buf[pos + 1];
  let off = pos + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 3) throw new Error('DER length unsupported');
    len = 0;
    for (let i = 0; i < n; i++) len = (len << 8) | buf[off++];
  }
  if (off + len > buf.length) throw new Error('DER truncated');
  return { tag, value: buf.subarray(off, off + len), end: off + len };
}

function children(buf) {
  const out = [];
  let pos = 0;
  while (pos < buf.length) {
    const tlv = readTlv(buf, pos);
    out.push(tlv);
    pos = tlv.end;
  }
  return out;
}

function unsignedBytes(bytes) {
  let i = 0;
  while (i < bytes.length - 1 && bytes[i] === 0) i++;
  return bytes.subarray(i);
}

function intToB64url(bytes) {
  return bytesToB64url(unsignedBytes(bytes));
}

export function pkcs1ToJwk(der) {
  const top = readTlv(der, 0);
  const [version, n, e, d, p, q, dp, dq, qi] = children(top.value);
  if (!version || version.tag !== 0x02 || !qi) throw new Error('not a PKCS#1 RSA private key');
  return {
    kty: 'RSA', n: intToB64url(n.value), e: intToB64url(e.value), d: intToB64url(d.value),
    p: intToB64url(p.value), q: intToB64url(q.value),
    dp: intToB64url(dp.value), dq: intToB64url(dq.value), qi: intToB64url(qi.value),
  };
}

export function pkcs8ToJwk(der) {
  const top = readTlv(der, 0);
  const parts = children(top.value);
  if (parts.length < 3 || parts[1].tag !== 0x30) throw new Error('not a PKCS#8 key');
  if (parts[2].tag !== 0x04) throw new Error('PKCS#8 private key expected');
  return pkcs1ToJwk(parts[2].value);
}

function rsaPublicJwkFromPkcs1(der) {
  const top = readTlv(der, 0);
  const [n, e] = children(top.value);
  return { kty: 'RSA', n: intToB64url(n.value), e: intToB64url(e.value) };
}

export function spkiToJwk(der) {
  const top = readTlv(der, 0);
  const parts = children(top.value);
  if (parts.length < 2 || parts[1].tag !== 0x03) throw new Error('not a SubjectPublicKeyInfo key');
  // BIT STRING: first byte is the unused-bits count (0 for keys).
  const inner = parts[1].value.subarray(1);
  return rsaPublicJwkFromPkcs1(inner);
}

// Import an RSA private key (any supported encoding) for RSASSA-PKCS1-v1_5.
export async function importPrivateRsa(input, hint = 'auto') {
  const mat = decodeKeyMaterial(input);
  if (!mat) throw new Error('unreadable private key');
  let jwk;
  try {
    if (mat.type === 'pkcs8') jwk = pkcs8ToJwk(mat.der);
    else if (mat.type === 'pkcs1') jwk = pkcs1ToJwk(mat.der);
    else if (mat.type === 'unknown-der' && hint === 'spki') throw new Error('public key where private expected');
    else if (mat.type === 'unknown-der') jwk = pkcs8ToJwk(mat.der);
    else throw new Error('expected a private key');
  } catch (e) {
    if (mat.type === 'unknown-der') jwk = pkcs1ToJwk(mat.der);
    else throw e;
  }
  return globalThis.crypto.subtle.importKey('jwk', { ...jwk, ext: true, key_ops: ['sign'] }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
}

export async function importPublicRsa(input, hint = 'auto') {
  const mat = decodeKeyMaterial(input);
  if (!mat) throw new Error('unreadable public key');
  let jwk;
  if (mat.type === 'spki') jwk = spkiToJwk(mat.der);
  else if (mat.type === 'pkcs1-public') jwk = rsaPublicJwkFromPkcs1(mat.der);
  else if (mat.type === 'unknown-der') {
    if (hint === 'spki') jwk = spkiToJwk(mat.der);
    else { try { jwk = spkiToJwk(mat.der); } catch { jwk = rsaPublicJwkFromPkcs1(mat.der); } }
  } else throw new Error('expected a public key');
  return globalThis.crypto.subtle.importKey('jwk', { ...jwk, ext: true, key_ops: ['verify'] }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
}

export async function signSha256Rsa(privateKey, text) {
  const sig = await globalThis.crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, encoder.encode(text));
  return bytesToB64Text(sig);
}

export async function verifySha256Rsa(publicKey, text, signatureB64) {
  try {
    return await globalThis.crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, b64ToBytes(signatureB64), encoder.encode(text));
  } catch { return false; }
}

// Exported for the unit tests.
export const _internal = { bytesToB64Text, b64ToBytes };
