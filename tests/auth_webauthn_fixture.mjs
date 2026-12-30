// Test-only software authenticator for tests/test_webauthn.mjs.
// Uses Node's own WebCrypto to mint real credentials/signatures so the
// verifier under test is exercised end-to-end (nothing is stubbed).
import { cborEncode } from '../src/auth/webauthn.js';

const enc = new TextEncoder();
export function b64u(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return Buffer.from(s, 'binary').toString('base64url');
}
export function b64uDecode(s) { return new Uint8Array(Buffer.from(s, 'base64url')); }
function cat(...a) {
  const n = a.reduce((x, y) => x + y.length, 0);
  const o = new Uint8Array(n); let p = 0;
  for (const x of a) { o.set(x, p); p += x.length; }
  return o;
}
async function sha(b) { return new Uint8Array(await crypto.subtle.digest('SHA-256', b)); }

export class SoftAuthenticator {
  static AllowedAlgs = [-7, -257];

  constructor({ rpId, alg = -7, uv = true, be = false, bs = false, counter = 0 }) {
    Object.assign(this, { rpId, alg, uv, be, bs, counter });
    this.credentialId = crypto.getRandomValues(new Uint8Array(16));
    this.aaguid = crypto.getRandomValues(new Uint8Array(16));
  }

  async init() {
    if (this.alg === -7) {
      this.keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
      const jwk = await crypto.subtle.exportKey('jwk', this.keys.publicKey);
      this.cose = { 1: 2, 3: -7, '-1': 1, '-2': b64uDecode(jwk.x), '-3': b64uDecode(jwk.y) };
    } else {
      this.keys = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
      const jwk = await crypto.subtle.exportKey('jwk', this.keys.publicKey);
      this.cose = { 1: 3, 3: -257, '-1': b64uDecode(jwk.n), '-2': b64uDecode(jwk.e) };
    }
    return this;
  }

  async buildAuthData({ counter, up = true, uv = this.uv, be = this.be, bs = this.bs, includeAt = false }) {
    const rpHash = await sha(enc.encode(this.rpId));
    let flags = 0;
    if (up) flags |= 0x01;
    if (uv) flags |= 0x04;
    if (be) flags |= 0x08;
    if (bs) flags |= 0x10;
    if (includeAt) flags |= 0x40;
    const head = new Uint8Array(37);
    head.set(rpHash, 0);
    head[32] = flags;
    new DataView(head.buffer).setUint32(33, counter);
    if (!includeAt) return head;
    const cose = cborEncode(this.cose);
    const len = new Uint8Array(2);
    new DataView(len.buffer).setUint16(0, this.credentialId.length);
    return cat(head, this.aaguid, len, this.credentialId, cose);
  }

  async clientData(type, challenge, { origin, crossOrigin } = {}) {
    const raw = enc.encode(JSON.stringify({
      type, challenge, origin: origin || `https://${this.rpId}`, crossOrigin: crossOrigin || false,
    }));
    return raw;
  }

  async sign(data) {
    if (this.alg === -7) {
      // Node's WebCrypto (as workerd's) emits IEEE P1363 r||s already.
      return new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, this.keys.privateKey, data));
    }
    return new Uint8Array(await crypto.subtle.sign({ name: 'RSASSA-PKCS1-v1_5' }, this.keys.privateKey, data));
  }

  // Returns registration input for verifyRegistrationResponse.
  async register(challenge, opts = {}) {
    const authData = await this.buildAuthData({ ...opts, counter: 0, includeAt: true });
    const cd = opts.clientDataRaw || await this.clientData('webauthn.create', challenge, opts);
    const att = cborEncode({ fmt: opts.fmt || 'none', attStmt: opts.attStmt || {}, authData });
    return { attestationObject: b64u(att), clientDataJSON: b64u(cd), credentialId: b64u(this.credentialId) };
  }

  // Returns assertion input for verifyAuthenticationResponse.
  async assert(challenge, opts = {}) {
    this.counter += 1;
    const counter = opts.counter ?? this.counter;
    const authData = await this.buildAuthData({ ...opts, counter });
    const cd = opts.clientDataRaw || await this.clientData('webauthn.get', challenge, opts);
    const data = cat(authData, await sha(cd));
    const sig = opts.sigRaw ? b64uDecode(opts.sigRaw) : await this.sign(data);
    return { authenticatorData: b64u(authData), clientDataJSON: b64u(cd), signature: b64u(sig), credentialId: b64u(this.credentialId) };
  }
}

function derToRaw(der) {
  let p = 0;
  const rd = () => { let n = der[p++]; if (n & 0x80) { const k = n & 0x7f; n = 0; for (let i = 0; i < k; i++) n = (n << 8) | der[p++]; } return n; };
  if (der[p++] !== 0x30) throw new Error('bad der');
  rd();
  const parts = [];
  for (let i = 0; i < 2; i++) {
    if (der[p++] !== 0x02) throw new Error('bad der');
    const len = rd();
    let v = der.slice(p, p + len); p += len;
    while (v.length > 32 && v[0] === 0) v = v.slice(1);
    parts.push(v);
  }
  const out = new Uint8Array(64);
  out.set(parts[0], 32 - parts[0].length);
  out.set(parts[1], 64 - parts[1].length);
  return out;
}

// Public JWK (as JSON string) for the stored credential row.
export async function publicJwkJson(keys) { return JSON.stringify(await crypto.subtle.exportKey('jwk', keys.publicKey)); }

export { cat, sha };
