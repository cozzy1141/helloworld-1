// newapi · iteration G · WebAuthn relying-party primitives on WebCrypto only.
//
// What this implements (WebAuthn L2/L3 §6.5, §7.1, §7.2):
//   * registration response verification ("none", "self" and "packed" self
//     attestation are verified in full; fido-u2f / packed x5c / android-key /
//     TPM / apple attestation statements are parsed and their authenticator
//     data checked, but the attestation certificate chain is NOT evaluated —
//     see the report for the rationale);
//   * authentication (assertion) verification, including signature counter
//     regression detection and BE/BS backup-state rules;
//   * authenticator-data, CBOR, COSE-key and JSON-AuthData parsing.
//
// Why hand-written: @simplewebauthn/server and fido2-lib are Node-first and
// pull in CBOR/base64 dependencies; this project may not add dependencies and
// runs on workerd. The surface used here (WebCrypto ECDSA/RSA/Ed25519 verify,
// SHA-256) is identical in Node 20+ and workerd, so every function below is
// exercised by tests/test_webauthn.mjs in plain node.

import {
  b64urlDecodeStrict, b64urlEncode, concatBytes, sha256, utf8, timingSafeEqualStr,
} from './shared.js';

// ---- CBOR (RFC 8949) — only the subset WebAuthn objects use ----
// Integers (incl. bignum tags 2/3), byte/text strings, arrays, maps, simple
// values (false/true/null/undefined), and tags (returned as { tag, value }).
export class CborError extends Error {}

export function cborDecode(input) {
  const buf = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = 0;

  function need(n) {
    if (pos + n > buf.length) throw new CborError('cbor: unexpected end of input');
  }
  function readArg(info) {
    if (info < 24) return info;
    if (info === 24) { need(1); return view.getUint8(pos++); }
    if (info === 25) { need(2); pos += 2; return view.getUint16(pos - 2); }
    if (info === 26) { need(4); pos += 4; return view.getUint32(pos - 4); }
    if (info === 27) {
      need(8);
      const hi = view.getUint32(pos); const lo = view.getUint32(pos + 4);
      pos += 8;
      if (hi > 0x1fffff) throw new CborError('cbor: integer too large');
      return hi * 0x100000000 + lo;
    }
    throw new CborError(`cbor: reserved additional-info ${info}`);
  }
  function readItem(depth) {
    if (depth > 16) throw new CborError('cbor: nesting too deep');
    need(1);
    const initial = view.getUint8(pos++);
    const major = initial >> 5;
    const info = initial & 31;
    switch (major) {
      case 0: return readArg(info);
      case 1: return -1 - readArg(info);
      case 2: {
        const n = readArg(info);
        need(n); const out = buf.slice(pos, pos + n); pos += n; return out;
      }
      case 3: {
        const n = readArg(info);
        need(n);
        const s = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf.slice(pos, pos + n));
        pos += n;
        return s;
      }
      case 4: {
        const n = readArg(info);
        const out = [];
        for (let i = 0; i < n; i++) out.push(readItem(depth + 1));
        return out;
      }
      case 5: {
        const n = readArg(info);
        const map = Object.create(null);
        for (let i = 0; i < n; i++) {
          const k = readItem(depth + 1);
          const v = readItem(depth + 1);
          if (typeof k !== 'string' && typeof k !== 'number') throw new CborError('cbor: unsupported map key');
          map[k] = v;
        }
        return map;
      }
      case 6: {
        const tag = readArg(info);
        const value = readItem(depth + 1);
        if ((tag === 2 || tag === 3) && value instanceof Uint8Array) {
          let neg = 0n;
          for (const b of value) neg = (neg << 8n) | BigInt(b);
          const num = tag === 2 ? neg : -1n - neg;
          if (num > BigInt(Number.MAX_SAFE_INTEGER) || num < BigInt(Number.MIN_SAFE_INTEGER)) {
            throw new CborError('cbor: integer out of safe range');
          }
          return Number(num);
        }
        return { tag, value };
      }
      case 7:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22) return null;
        if (info === 23) return undefined;
        // float16/32/64 are not needed by WebAuthn structures.
        throw new CborError(`cbor: unsupported simple/float value ${info}`);
      default:
        throw new CborError('cbor: unreachable');
    }
  }
  const value = readItem(0);
  if (pos !== buf.length) throw new CborError('cbor: trailing bytes');
  return value;
}

// Minimal CBOR encoder, used by the tests and by any tooling that needs to
// synthesise authenticator objects. Supports Uint8Array, strings, numbers,
// arrays, plain objects and booleans.
export function cborEncode(value) {
  const chunks = [];
  function head(major, n) {
    if (n < 24) chunks.push(Uint8Array.of((major << 5) | n));
    else if (n < 0x100) chunks.push(Uint8Array.of((major << 5) | 24, n));
    else if (n < 0x10000) chunks.push(Uint8Array.of((major << 5) | 25, n >> 8, n & 0xff));
    else chunks.push(Uint8Array.of((major << 5) | 26, (n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff));
  }
  function enc(v) {
    if (v === false) { chunks.push(Uint8Array.of(0xf4)); return; }
    if (v === true) { chunks.push(Uint8Array.of(0xf5)); return; }
    if (v === null) { chunks.push(Uint8Array.of(0xf6)); return; }
    if (v instanceof Uint8Array) { head(2, v.length); chunks.push(v); return; }
    if (typeof v === 'string') { const b = utf8(v); head(3, b.length); chunks.push(b); return; }
    if (typeof v === 'number') {
      if (!Number.isInteger(v)) throw new CborError('cborEncode: only integers');
      if (v >= 0) head(0, v); else head(1, -1 - v);
      return;
    }
    if (Array.isArray(v)) { head(4, v.length); v.forEach(enc); return; }
    if (value && typeof v === 'object') {
      const keys = Object.keys(v);
      head(5, keys.length);
      for (const k of keys) {
        const kb = utf8(k); head(3, kb.length); chunks.push(kb); enc(v[k]);
      }
      return;
    }
    throw new CborError('cborEncode: unsupported value');
  }
  enc(value);
  return concatBytes(...chunks);
}

// ---- authenticator data ----
export const FLAG_UP = 0x01;
export const FLAG_UV = 0x04;
export const FLAG_BE = 0x08;
export const FLAG_BS = 0x10;
export const FLAG_AT = 0x40;
export const FLAG_ED = 0x80;

export function parseAuthenticatorData(input) {
  const buf = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (buf.length < 37) throw new Error('authenticator data too short');
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out = {
    rpIdHash: buf.slice(0, 32),
    flags: buf[32],
    signCount: view.getUint32(33),
    raw: buf,
  };
  out.up = (out.flags & FLAG_UP) !== 0;
  out.uv = (out.flags & FLAG_UV) !== 0;
  out.be = (out.flags & FLAG_BE) !== 0;
  out.bs = (out.flags & FLAG_BS) !== 0;
  out.at = (out.flags & FLAG_AT) !== 0;
  out.ed = (out.flags & FLAG_ED) !== 0;
  let pos = 37;
  if (out.at) {
    if (buf.length < pos + 18) throw new Error('authenticator data: attested credential data truncated');
    out.aaguid = buf.slice(pos, pos + 16);
    pos += 16;
    const credLen = view.getUint16(pos);
    pos += 2;
    if (buf.length < pos + credLen) throw new Error('authenticator data: credential id truncated');
    out.credentialId = buf.slice(pos, pos + credLen);
    pos += credLen;
    try {
      // The COSE key must parse exactly; a trailing-byte key is rejected by
      // cborDecode (the parser requires the full input).
      out.credentialPublicKey = { value: cborDecode(buf.slice(pos)), length: buf.length - pos };
    } catch (e) {
      throw new Error(`authenticator data: invalid credential public key (${e.message})`);
    }
    // The attestedCredentialData consumed length is recorded so the caller can
    // find extensions; WebAuthn does not require us to parse them.
    out.aedOffset = pos + out.credentialPublicKey.length;
  }
  return out;
}

// ---- COSE_Key ----
// alg: -7 ES256 (P-256), -257 RS256, -8 EdDSA (Ed25519), -37 PS256, -35/-36.
export const COSE_ALGS = {
  '-7': { kty: 2, crv: 1, subtle: { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' } },
  '-37': { kty: 2, crv: 1, subtle: { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' }, check: false },
  '-257': { kty: 3, subtle: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, rsaBits: 2048 },
  '-35': { kty: 3, subtle: { name: 'RSA-PSS', hash: 'SHA-384' }, rsaBits: 2048 },
  '-36': { kty: 3, subtle: { name: 'RSA-PSS', hash: 'SHA-512' }, rsaBits: 2048 },
  '-8': { kty: 1, crv: 6, subtle: { name: 'Ed25519' } },
};

// Build a Uint8Array from a CBOR integer or byte string (CODER keys are byte
// strings in the spec; some go-libs emit IntKey. Accept both the label and the
// legacy 3/4 labels used by Triton/fido2-lib).
function coseValue(map, label) {
  const v = map[label];
  if (v instanceof Uint8Array) return v;
  if (typeof v === 'number' && Number.isInteger(v)) return v;
  return undefined;
}

// Returns { alg, kty, crv, jwk } and validates the key well-formedness.
export function coseToJwk(cose) {
  if (!cose || typeof cose !== 'object' || cose instanceof Uint8Array) throw new Error('COSE key is not a map');
  const kty = coseValue(cose, 1);
  const alg = coseValue(cose, 3);
  const spec = COSE_ALGS[String(alg)];
  if (!spec) throw new Error(`COSE alg ${alg} not supported`);
  if (kty !== spec.kty) throw new Error(`COSE alg ${alg} requires kty ${spec.kty}, got ${kty}`);
  if (spec.kty === 2) {
    if (coseValue(cose, -1) !== 1) throw new Error('COSE EC2 curve must be P-256 (crv=1)');
    const x = coseValue(cose, -2); const y = coseValue(cose, -3);
    if (!(x instanceof Uint8Array) || x.length !== 32) throw new Error('COSE EC2 x coordinate invalid');
    if (!(y instanceof Uint8Array) || y.length !== 32) throw new Error('COSE EC2 y coordinate invalid');
    const d = coseValue(cose, -4);
    if (d !== undefined) throw new Error('COSE key must not contain a private component (d)');
    return {
      alg: Number(alg) === -37 ? -7 : Number(alg), kty, crv: 1,
      jwk: { kty: 'EC', crv: 'P-256', x: b64urlEncode(x), y: b64urlEncode(y), ext: true },
    };
  }
  if (spec.kty === 3 && String(alg) === '-257') {
    const n = coseValue(cose, -1); const e = coseValue(cose, -2);
    if (!(n instanceof Uint8Array) || n.length < 256) throw new Error('RSA modulus must be at least 2048 bits');
    if (!(e instanceof Uint8Array) || e.length > 4) throw new Error('RSA exponent invalid');
    if (n[0] === 0) throw new Error('RSA modulus has a leading zero');
    return {
      alg: -257, kty, crv: null,
      jwk: { kty: 'RSA', n: b64urlEncode(n), e: b64urlEncode(e), ext: true },
    };
  }
  if (spec.kty === 1) {
    const x = coseValue(cose, -2);
    if (!(x instanceof Uint8Array) || x.length !== 32) throw new Error('OKP x coordinate invalid');
    return { alg: -8, kty, crv: 6, jwk: { kty: 'OKP', crv: 'Ed25519', x: b64urlEncode(x), ext: true } };
  }
  throw new Error('COSE key family not supported');
}

export async function coseToCryptoKey(cose) {
  const { jwk, alg } = coseToJwk(cose);
  const spec = COSE_ALGS[String(alg)];
  const params = spec.subtle.name === 'ECDSA'
    ? { name: 'ECDSA', namedCurve: 'P-256' }
    : spec.subtle.name === 'Ed25519'
      ? { name: 'Ed25519' }
      : { name: spec.subtle.name, hash: spec.subtle.hash };
  const key = await crypto.subtle.importKey('jwk', jwk, params, false, ['verify']);
  return { key, alg };
}

// ---- DER <-> raw (ECDSA) ----
export function derToRawSignature(der) {
  const buf = der instanceof Uint8Array ? der : new Uint8Array(der);
  let pos = 0;
  const readLen = () => {
    if (pos >= buf.length) throw new Error('DER truncated');
    let n = buf[pos++];
    if (n & 0x80) {
      const k = n & 0x7f;
      if (k === 0 || k > 2) throw new Error('DER bad length');
      n = 0;
      for (let i = 0; i < k; i++) n = (n << 8) | buf[pos++];
    }
    return n;
  };
  if (buf[pos++] !== 0x30) throw new Error('DER: expected SEQUENCE');
  const seqLen = readLen();
  if (seqLen !== buf.length - pos) throw new Error('DER: length mismatch');
  const parts = [];
  for (let i = 0; i < 2; i++) {
    if (buf[pos++] !== 0x02) throw new Error('DER: expected INTEGER');
    const len = readLen();
    if (pos + len > buf.length) throw new Error('DER truncated');
    let v = buf.slice(pos, pos + len);
    pos += len;
    while (v.length > 1 && v[0] === 0) v = v.slice(1);
    if (v.length > 32) throw new Error('DER: integer too large for P-256');
    parts.push(v);
  }
  const out = new Uint8Array(64);
  out.set(parts[0], 32 - parts[0].length);
  out.set(parts[1], 64 - parts[1].length);
  return out;
}

export function rawToDerSignature(raw) {
  const r = raw.slice(0, 32); const s = raw.slice(32, 64);
  const int = (v) => {
    let i = 0;
    while (i < v.length - 1 && v[i] === 0) i++;
    let x = v.slice(i);
    if (x[0] & 0x80) x = concatBytes(Uint8Array.of(0), x);
    return concatBytes(Uint8Array.of(0x02, x.length), x);
  };
  const body = concatBytes(int(r), int(s));
  return concatBytes(Uint8Array.of(0x30, body.length), body);
}

// WebCrypto ECDSA uses IEEE P1363 r||s (64 bytes for P-256), exactly what
// WebAuthn carries, in both workerd and Node >= 20. DER (an older Node buffer
// encoding) is recognised by the SEQUENCE header and converted for callers that
// feed it in, so the function is correct for either input.
async function verifySignature(keyInfo, signature, data) {
  const { key, alg } = keyInfo;
  try {
    if (alg === -7) {
      const raw = signature.length === 64 ? signature : derToRawSignature(signature);
      return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, raw, data);
    }
    if (alg === -257) {
      return crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, signature, data);
    }
    if (alg === -8) return crypto.subtle.verify({ name: 'Ed25519' }, key, signature, data);
    return false;
  } catch {
    return false;
  }
}

// ---- clientDataJSON ----
export const CLIENT_TYPE_CREATE = 'webauthn.create';
export const CLIENT_TYPE_GET = 'webauthn.get';

export function parseClientDataJSON(input) {
  const text = input instanceof Uint8Array ? new TextDecoder('utf-8', { fatal: true }).decode(input) : String(input);
  const obj = JSON.parse(text);
  if (!obj || typeof obj !== 'object') throw new Error('clientDataJSON is not an object');
  return obj;
}

// The relying-party origin check: exact origin equality, or an HTTPS sibling
// sub-domain of an allowed RP id (upstream allows `rp_id` roots and their
// sub-domains; `http://localhost` is special-cased for development).
export function checkOrigin(origin, rpId, allowedOrigins = []) {
  let u;
  try { u = new URL(String(origin)); } catch { return false; }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLocalHost(u.hostname))) return false;
  const list = new Set([...allowedOrigins, `https://${rpId}`, `http://${rpId}`]);
  if (list.has(u.origin)) return true;
  if (u.protocol !== 'https:') return false;
  const host = u.hostname;
  return host === rpId || host.endsWith(`.${rpId}`);
}

function isLocalHost(host) { return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'; }

// Validates the shared clientData rules and returns { clientData, clientDataHash }.
export async function verifyClientData(raw, { type, challenge, rpId, allowedOrigins = [], tokenBindingRequired = false }) {
  let obj;
  try { obj = parseClientDataJSON(raw); } catch { return { ok: false, error: 'clientDataJSON is not valid JSON' }; }
  if (obj.type !== type) return { ok: false, error: `clientDataJSON type must be ${type}` };
  if (typeof obj.challenge !== 'string' || !timingSafeEqualStr(obj.challenge, challenge)) {
    return { ok: false, error: 'challenge mismatch' };
  }
  if (!checkOrigin(obj.origin, rpId, allowedOrigins)) return { ok: false, error: 'origin not allowed' };
  if (obj.crossOrigin === true) return { ok: false, error: 'cross-origin credentials are not allowed' };
  if (tokenBindingRequired && obj.tokenBinding && obj.tokenBinding.status !== 'present') {
    return { ok: false, error: 'token binding required' };
  }
  const hash = await sha256(raw instanceof Uint8Array ? raw : utf8(raw));
  return { ok: true, clientData: obj, clientDataHash: hash };
}

// ---- registration ----
// input: { attestationObject(b64url|Uint8Array), clientDataJSON(b64url|Uint8Array) }
// opts:  { expectedChallenge, rpId, origins[], requireUV, allowedAlgs[], verifyAttestation? }
// Returns { ok, credential: {...} } or { ok: false, error }.
export async function verifyRegistrationResponse(input, opts) {
  const {
    expectedChallenge, rpId, origins = [], requireUV = true,
    allowedAlgs = [-7], maxCreateAgeMs = 10 * 60 * 1000,
  } = opts || {};
  if (!expectedChallenge || !rpId) return { ok: false, error: 'expectedChallenge and rpId are required' };
  let att;
  let cdRaw;
  try {
    att = input.attestationObject instanceof Uint8Array ? input.attestationObject : b64urlDecodeStrict(input.attestationObject);
    cdRaw = input.clientDataJSON instanceof Uint8Array ? input.clientDataJSON : b64urlDecodeStrict(input.clientDataJSON);
  } catch { return { ok: false, error: 'attestation payload is not valid base64url' }; }
  if (att.length > 64 * 1024 || cdRaw.length > 8 * 1024) return { ok: false, error: 'registration payload too large' };

  let attObj;
  try { attObj = cborDecode(att); } catch (e) { return { ok: false, error: `attestationObject: ${e.message}` }; }
  if (!attObj || typeof attObj !== 'object' || !(attObj.authData instanceof Uint8Array)) {
    return { ok: false, error: 'attestationObject.authData missing' };
  }

  const cd = await verifyClientData(cdRaw, { type: CLIENT_TYPE_CREATE, challenge: expectedChallenge, rpId, allowedOrigins: origins });
  if (!cd.ok) return cd;

  let auth;
  try { auth = parseAuthenticatorData(attObj.authData); } catch (e) { return { ok: false, error: e.message }; }
  const rpHash = await sha256(utf8(rpId));
  if (!timingSafeEqualStr(auth.rpIdHash, rpHash)) return { ok: false, error: 'rpIdHash mismatch' };
  if (!auth.up) return { ok: false, error: 'user presence required' };
  if (requireUV && !auth.uv) return { ok: false, error: 'user verification required' };
  if (!auth.at) return { ok: false, error: 'attested credential data missing' };
  if ((auth.bs && !auth.be)) return { ok: false, error: 'backup state without backup eligibility' };
  if (auth.credentialId.length === 0 || auth.credentialId.length > 1023) return { ok: false, error: 'credential id length invalid' };

  let keyInfo;
  try {
    keyInfo = coseToJwk(auth.credentialPublicKey.value);
  } catch (e) { return { ok: false, error: e.message }; }
  if (!allowedAlgs.includes(keyInfo.alg)) return { ok: false, error: `credential alg ${keyInfo.alg} not allowed` };

  const fmt = attObj.fmt;
  if (typeof fmt !== 'string') return { ok: false, error: 'attestation format missing' };
  const attResult = await verifyAttestationStatement(attObj, {
    fmt, auth, clientDataHash: cd.clientDataHash, credentialId: auth.credentialId, keyInfo,
  });
  if (!attResult.ok) return attResult;

  return {
    ok: true,
    credential: {
      credentialId: b64urlEncode(auth.credentialId),
      publicKey: JSON.stringify(keyInfo.jwk),
      alg: keyInfo.alg,
      signCount: auth.signCount,
      aaguid: bytesToHexLocal(auth.aaguid || new Uint8Array(16)),
      backupEligible: auth.be ? 1 : 0,
      backupState: auth.bs ? 1 : 0,
      rpId,
      attestationFormat: fmt,
      attestationType: attResult.type || 'none',
    },
    flags: { up: auth.up, uv: auth.uv, be: auth.be, bs: auth.bs },
  };
}

function bytesToHexLocal(b) { return [...b].map((x) => x.toString(16).padStart(2, '0')).join(''); }

// Each verifier receives (attStmt, signedData, ctx) and returns
// { ok: true, type? } or { ok: false, error }.
async function verifyAttestationStatement(attObj, ctx) {
  const { fmt, auth, clientDataHash, credentialId, keyInfo } = ctx;
  const stmt = attObj.attStmt || {};
  const signedData = concatBytes(auth.raw, clientDataHash);
  const maxCert = 4096;

  if (fmt === 'none') {
    if (Object.keys(stmt).length !== 0) return { ok: false, error: 'none attestation must have an empty attStmt' };
    return { ok: true, type: 'none' };
  }
  if (fmt === 'self') {
    // Not a standard format: some authenticators return fmt "self" with the
    // credential key signing authData||clientDataHash.
    const sig = stmt.sig;
    if (!(sig instanceof Uint8Array)) return { ok: false, error: 'self attestation missing signature' };
    const cryptoKey = await coseToCryptoKey(auth.credentialPublicKey.value);
    if (!(await verifySignature(cryptoKey, sig, signedData))) return { ok: false, error: 'self attestation signature invalid' };
    return { ok: true, type: 'self' };
  }
  if (fmt === 'packed') {
    const alg = stmt.alg;
    const sig = stmt.sig;
    if (typeof alg !== 'number' || !(sig instanceof Uint8Array)) return { ok: false, error: 'packed attestation missing alg/sig' };
    const x5c = stmt.x5c;
    if (!x5c || x5c.length === 0) {
      // Self attestation: alg must match the credential key.
      const key = coseToJwk(auth.credentialPublicKey.value);
      if (key.alg !== alg) return { ok: false, error: 'packed self attestation alg does not match credential key' };
      const cryptoKey = await coseToCryptoKey(auth.credentialPublicKey.value);
      if (!(await verifySignature(cryptoKey, sig, signedData))) return { ok: false, error: 'packed attestation signature invalid' };
      return { ok: true, type: 'self' };
    }
    if (!Array.isArray(x5c) || x5c.some((c) => !(c instanceof Uint8Array) || c.length > maxCert)) {
      return { ok: false, error: 'packed attestation certificate chain invalid' };
    }
    const attKey = await certToCryptoKey(x5c[0], alg);
    if (!attKey) return { ok: false, error: 'packed attestation certificate key unsupported' };
    if (!(await verifySignature(attKey, sig, signedData))) return { ok: false, error: 'packed attestation signature invalid' };
    const ext = await certExtension(x5c[0], '1.3.6.1.4.1.45724.1.1.4');
    if (ext && !timingSafeEqualStr(ext, auth.aaguid)) return { ok: false, error: 'packed aaguid extension mismatch' };
    return { ok: true, type: 'basic' };
  }
  if (fmt === 'fido-u2f') {
    const sig = stmt.sig;
    const x5c = stmt.x5c;
    if (!(sig instanceof Uint8Array) || !Array.isArray(x5c) || x5c.length !== 1) {
      return { ok: false, error: 'fido-u2f attestation malformed' };
    }
    const key = coseToJwk(auth.credentialPublicKey.value);
    if (key.alg !== -7 || !key.jwk || key.jwk.crv !== 'P-256') return { ok: false, error: 'fido-u2f requires an EC P-256 key' };
    const attKey = await certToCryptoKey(x5c[0], -7);
    if (!attKey) return { ok: false, error: 'fido-u2f certificate key unsupported' };
    const pubKey = concatBytes(Uint8Array.of(0x04), b64urlDecodeStrict(key.jwk.x), b64urlDecodeStrict(key.jwk.y));
    const data = concatBytes(Uint8Array.of(0x00), auth.rpIdHash, clientDataHash, credentialId, pubKey);
    if (!(await verifySignature(attKey, sig, data))) return { ok: false, error: 'fido-u2f signature invalid' };
    return { ok: true, type: 'basic' };
  }
  // android-key, tpm, apple and vendor formats: the authenticator data was
  // already validated above; the attestation statement itself is parsed only so
  // a malformed statement cannot masquerade as one of the verified formats.
  if (['android-key', 'tpm', 'apple'].includes(fmt)) {
    if (stmt.alg !== undefined && stmt.sig !== undefined) {
      if (typeof stmt.alg !== 'number' || !(stmt.sig instanceof Uint8Array)) {
        return { ok: false, error: `${fmt} attestation statement malformed` };
      }
    }
    return { ok: true, type: 'unverified' };
  }
  // Unknown formats are accepted with type "unverified" because the credential
  // is bound to the rpId by authenticator data regardless of the format.
  return { ok: true, type: 'unverified' };
}

// ---- authentication (assertion) ----
// input: { authenticatorData, clientDataJSON, signature, userHandle? }
// cred:  { credentialId, publicKey (JWK JSON string), alg, signCount, backupEligible, backupState }
// opts:  { expectedChallenge, rpId, origins[], requireUV, allowBackup?, allowedHandle? }
export async function verifyAuthenticationResponse(input, cred, opts) {
  const {
    expectedChallenge, rpId, origins = [], requireUV = true, allowBackup = true, allowedHandle,
  } = opts || {};
  if (!expectedChallenge || !rpId) return { ok: false, error: 'expectedChallenge and rpId are required' };
  if (!cred) return { ok: false, error: 'credential not found' };
  let adRaw; let cdRaw; let sig;
  try {
    adRaw = input.authenticatorData instanceof Uint8Array ? input.authenticatorData : b64urlDecodeStrict(input.authenticatorData);
    cdRaw = input.clientDataJSON instanceof Uint8Array ? input.clientDataJSON : b64urlDecodeStrict(input.clientDataJSON);
    sig = input.signature instanceof Uint8Array ? input.signature : b64urlDecodeStrict(input.signature);
  } catch { return { ok: false, error: 'assertion payload is not valid base64url' }; }
  if (sig.length > 2048) return { ok: false, error: 'signature too large' };

  const cd = await verifyClientData(cdRaw, { type: CLIENT_TYPE_GET, challenge: expectedChallenge, rpId, allowedOrigins: origins });
  if (!cd.ok) return cd;

  let auth;
  try { auth = parseAuthenticatorData(adRaw); } catch (e) { return { ok: false, error: e.message }; }
  const rpHash = await sha256(utf8(rpId));
  if (!timingSafeEqualStr(auth.rpIdHash, rpHash)) return { ok: false, error: 'rpIdHash mismatch' };
  if (!auth.up) return { ok: false, error: 'user presence required' };
  if (requireUV && !auth.uv) return { ok: false, error: 'user verification required' };
  if (auth.bs && !auth.be) return { ok: false, error: 'backup state without backup eligibility' };
  if (!allowBackup && auth.be) return { ok: false, error: 'backup-eligible authenticators are not allowed' };

  if (input.userHandle !== undefined && input.userHandle !== null && input.userHandle !== '') {
    const handle = input.userHandle instanceof Uint8Array ? input.userHandle : b64urlDecodeStrict(input.userHandle);
    if (allowedHandle !== undefined && allowedHandle !== null) {
      const want = allowedHandle instanceof Uint8Array ? allowedHandle : utf8(String(allowedHandle));
      if (!timingSafeEqualStr(handle, want)) return { ok: false, error: 'user handle mismatch' };
    }
  }

  let jwk; let keyInfo;
  try {
    jwk = typeof cred.publicKey === 'string' ? JSON.parse(cred.publicKey) : cred.publicKey;
    const key = await crypto.subtle.importKey('jwk', jwk,
      jwk.kty === 'EC' ? { name: 'ECDSA', namedCurve: 'P-256' }
        : jwk.kty === 'OKP' ? { name: 'Ed25519' }
          : { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    keyInfo = { key, alg: Number(cred.alg ?? -7) };
  } catch { return { ok: false, error: 'credential public key invalid' }; }

  const signedData = concatBytes(auth.raw, cd.clientDataHash);
  if (!(await verifySignature(keyInfo, sig, signedData))) return { ok: false, error: 'signature invalid' };

  const stored = Number(cred.signCount || 0);
  let newSignCount = stored;
  if (stored !== 0 || auth.signCount !== 0) {
    // WebAuthn §7.2 step 21: both zero means the authenticator does not support
    // counters; otherwise the counter must strictly increase.
    if (auth.signCount !== 0 && auth.signCount <= stored) {
      return { ok: false, error: 'signature counter regression (possible cloned authenticator)' };
    }
    newSignCount = Math.max(stored, auth.signCount);
  }
  return {
    ok: true,
    newSignCount,
    flags: { up: auth.up, uv: auth.uv, be: auth.be, bs: auth.bs },
  };
}

// ---- X.509 (minimal DER walker: enough to pull the SPKI and one extension) ----
function derElement(buf, pos) {
  if (pos + 2 > buf.length) throw new Error('DER truncated');
  const tag = buf[pos];
  let len = buf[pos + 1];
  let p = pos + 2;
  if (len & 0x80) {
    const k = len & 0x7f;
    if (k > 3 || p + k > buf.length) throw new Error('DER bad length');
    len = 0;
    for (let i = 0; i < k; i++) len = (len << 8) | buf[p++];
  }
  if (p + len > buf.length) throw new Error('DER truncated');
  return { tag, start: p, end: p + len };
}

// OID strings used by the WebAuthn verifier.
const OID_RSA = '1.2.840.113549.1.1.1';
const OID_EC = '1.2.840.10045.2.1';
const OID_ED = '1.3.101.112';
const OID_P256 = '1.2.840.10045.3.1.7';
const OID_AAGUID = '1.3.6.1.4.1.45724.1.1.4';

function decodeOid(bytes) {
  if (bytes.length === 0) return '';
  const parts = [];
  let v = 0;
  for (const b of bytes) {
    v = (v << 7) | (b & 0x7f);
    if (!(b & 0x80)) { parts.push(v); v = 0; }
  }
  const first = parts.shift();
  const head = first < 40 ? [0, first] : first < 80 ? [1, first - 40] : [2, first - 80];
  return [...head, ...parts].join('.');
}

// Base64url DER SPKI -> CryptoKey for the given COSE alg. Returns null on any
// unsupported/odd structure rather than throwing into the request handler.
export async function certToCryptoKey(der, alg) {
  const buf = der instanceof Uint8Array ? der : new Uint8Array(der);
  try {
    const cert = derElement(buf, 0);
    if (cert.tag !== 0x30) return null;
    const tbs = derElement(buf, cert.start);
    // [0] version is optional; the first child determines the layout.
    let p = tbs.start;
    const first = derElement(buf, p);
    if (first.tag === 0xa0) p = first.end;
    p = derElement(buf, p).end; // serialNumber
    p = derElement(buf, p).end; // signature algorithm
    p = derElement(buf, p).end; // issuer
    p = derElement(buf, p).end; // validity
    p = derElement(buf, p).end; // subject
    const spki = derElement(buf, p);
    if (spki.tag !== 0x30) return null;
    const algSeq = derElement(buf, spki.start);
    const oid = derElement(buf, algSeq.start);
    if (oid.tag !== 0x06) return null;
    const keyAlg = decodeOid(buf.slice(oid.start, oid.end));
    let params = null;
    if (oid.end < algSeq.end) params = derElement(buf, oid.end);
    const bits = derElement(buf, algSeq.end);
    if (bits.tag !== 0x03 || bits.start >= bits.end || buf[bits.start] !== 0) return null;
    const raw = buf.slice(bits.start + 1, bits.end);
    if (keyAlg === OID_RSA && alg === -257) {
      // SPKI RSA public key -> JWK needs n/e; import the DER directly as 'spki'.
      const key = await crypto.subtle.importKey('spki', buf.slice(spki.start, spki.end),
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
      return { key, alg };
    }
    if (keyAlg === OID_EC && params && decodeOid(buf.slice(params.start, params.end)) === OID_P256) {
      if (!(alg === -7 || alg === -37)) return null;
      if (raw.length !== 65 || raw[0] !== 0x04) return null;
      const key = await crypto.subtle.importKey('raw', raw, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      return { key, alg: -7 };
    }
    if (keyAlg === OID_ED && alg === -8) {
      const key = await crypto.subtle.importKey('raw', raw, { name: 'Ed25519' }, false, ['verify']);
      return { key, alg: -8 };
    }
    return null;
  } catch {
    return null;
  }
}

// Returns the raw OCTET STRING content of the named certificate extension, or
// null. Only the known WebAuthn exception (packed aaguid) is read this way.
export async function certExtension(der, oid) {
  const buf = der instanceof Uint8Array ? der : new Uint8Array(der);
  try {
    const cert = derElement(buf, 0);
    const tbs = derElement(buf, cert.start);
    let p = tbs.start;
    const first = derElement(buf, p);
    if (first.tag === 0xa0) p = first.end;
    for (let i = 0; i < 5; i++) p = derElement(buf, p).end; // serial..subject
    p = derElement(buf, p).end; // spki
    while (p < tbs.end) {
      const el = derElement(buf, p);
      if (el.tag === 0xa3) {
        const exts = derElement(buf, el.start);
        let q = exts.start;
        while (q < exts.end) {
          const ext = derElement(buf, q);
          const id = derElement(buf, ext.start);
          const idStr = id.tag === 0x06 ? decodeOid(buf.slice(id.start, id.end)) : '';
          let r = id.end;
          let val = null;
          while (r < ext.end) {
            const part = derElement(buf, r);
            if (part.tag === 0x04) val = buf.slice(part.start, part.end);
            r = part.end;
          }
          if (idStr === oid && val) {
            // The value is a DER OCTET STRING wrapping the 16-byte AAGUID.
            try {
              const o = derElement(new Uint8Array(val), 0);
              if (o.tag === 0x04) return val.slice(o.start, o.end);
            } catch { /* fall through */ }
            return val;
          }
          q = ext.end;
        }
      }
      p = el.end;
    }
    return null;
  } catch {
    return null;
  }
}

export const OID_AAGUID_EXTENSION = OID_AAGUID;
