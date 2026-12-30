// newapi · iteration G · unit tests for src/auth/webauthn.js
// Run: node tests/test_webauthn.mjs
import assert from 'node:assert/strict';
import {
  cborDecode, cborEncode, parseAuthenticatorData, coseToJwk, derToRawSignature, rawToDerSignature,
  verifyRegistrationResponse, verifyAuthenticationResponse, checkOrigin, verifyClientData,
} from '../src/auth/webauthn.js';
import { SoftAuthenticator, publicJwkJson, b64u, b64uDecode, cat } from './auth_webauthn_fixture.mjs';

const RP = 'newapi.example.com';
const CH = 'challenge-abcdef0123456789';
let pass = 0; let fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  PASS ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + e.message); }
}
const enc = new TextEncoder();
const sha = async (b) => new Uint8Array(await crypto.subtle.digest('SHA-256', b));

// ---------- CBOR ----------
await t('cbor round-trips integers, strings, bytes, arrays, maps, bools', () => {
  const v = { a: 1, b: -65, c: 'hi', d: new Uint8Array([1, 2, 255]), e: [true, false, null], f: { g: 500 } };
  const out = cborDecode(cborEncode(v));
  assert.deepEqual(out.d, v.d);
  delete out.d; delete v.d;
  assert.deepEqual({ ...out, f: { ...out.f } }, v);
});
await t('cbor rejects trailing bytes', () => {
  assert.throws(() => cborDecode(cat(cborEncode(1), Uint8Array.of(0))), /trailing/);
});
await t('cbor rejects truncation', () => {
  assert.throws(() => cborDecode(Uint8Array.of(0x58, 0x10, 0x00)), /unexpected end/);
});
await t('cbor rejects unsupported float / reserved', () => {
  assert.throws(() => cborDecode(Uint8Array.of(0xfa, 0, 0, 0, 0)), /simple\/float/);
  assert.throws(() => cborDecode(Uint8Array.of(0x1c)), /reserved/);
});
await t('cbor rejects nesting bombs', () => {
  const bytes = new Uint8Array(40).fill(0x81);
  bytes[39] = 0x01;
  assert.throws(() => cborDecode(bytes), /too deep/);
});
await t('cbor bignum tag 2 decodes big unsigned integers', () => {
  assert.equal(cborDecode(Uint8Array.of(0xc2, 0x43, 0x01, 0x00, 0x00)), 65536);
});

// ---------- COSE ----------
const armBytes = (() => { const b = new Uint8Array(256); b[0] = 1; b[255] = 1; return b; })();
await t('coseToJwk accepts ES256 and rejects oddities', () => {
  const j = coseToJwk({ 1: 2, 3: -7, '-1': 1, '-2': new Uint8Array(32), '-3': new Uint8Array(32) });
  assert.equal(j.jwk.kty, 'EC');
  assert.throws(() => coseToJwk({ 1: 2, 3: -7, '-1': 2, '-2': new Uint8Array(32), '-3': new Uint8Array(32) }), /curve/);
  assert.throws(() => coseToJwk({ 1: 2, 3: -7, '-1': 1, '-2': new Uint8Array(31), '-3': new Uint8Array(32) }), /x coordinate/);
  assert.throws(() => coseToJwk({ 1: 2, 3: -7, '-1': 1, '-2': new Uint8Array(32), '-3': new Uint8Array(32), '-4': new Uint8Array(32) }), /private/);
  assert.throws(() => coseToJwk({ 1: 2, 3: -8, '-1': 1 }), /kty/);
  assert.throws(() => coseToJwk({ 1: 3, 3: -257, '-1': new Uint8Array(128), '-2': Uint8Array.of(1, 0, 1) }), /2048/);
  assert.throws(() => coseToJwk({ 1: 1, 3: -99 }), /not supported/);
});
await t('coseToJwk accepts RSA 2048 and OKP Ed25519', () => {
  const rsa = coseToJwk({ 1: 3, 3: -257, '-1': armBytes, '-2': Uint8Array.of(1, 0, 1) });
  assert.equal(rsa.alg, -257);
  const okp = coseToJwk({ 1: 1, 3: -8, '-1': 6, '-2': new Uint8Array(32) });
  assert.equal(okp.jwk.crv, 'Ed25519');
});

// ---------- DER ----------
await t('derToRawSignature normalises padding and rejects garbage', () => {
  const inner = cat(Uint8Array.of(0x02, 33, 0x00), padTo(32, 0x11), Uint8Array.of(0x02, 32), padTo(32, 0x22));
  const der = cat(Uint8Array.of(0x30, inner.length), inner);
  const raw = derToRawSignature(der);
  assert.equal(raw.length, 64);
  assert.equal(raw[1], 0x11); // sign-ext 0x00 stripped, value left-padded to 32 bytes
  assert.equal(raw[63], 0x22);
  assert.throws(() => derToRawSignature(Uint8Array.of(0x31, 0x00)), /SEQUENCE/);
  assert.throws(() => derToRawSignature(Uint8Array.of(0x30, 0x05, 0x02, 0x01, 0x01)), /length/);
  assert.deepEqual(derToRawSignature(rawToDerSignature(raw)), raw);
});
function padTo(n, v) { return new Uint8Array(n).fill(v); }

// ---------- authenticator data ----------
await t('parseAuthenticatorData reads flags / counter and rejects short input', () => {
  const ad = new Uint8Array(37); ad[32] = 0x05; new DataView(ad.buffer).setUint32(33, 7);
  const p = parseAuthenticatorData(ad);
  assert.equal(p.up, true); assert.equal(p.uv, true); assert.equal(p.ed, false); assert.equal(p.signCount, 7);
  assert.throws(() => parseAuthenticatorData(new Uint8Array(36)), /too short/);
});
await t('parseAuthenticatorData rejects truncated attested data', () => {
  const ad = new Uint8Array(37); ad[32] = 0x41; ad[53] = 0xff;
  assert.throws(() => parseAuthenticatorData(ad), /truncated/);
});

// ---------- origin ----------
await t('checkOrigin: exact, sub-domain, cross-origin and http rules', () => {
  assert.equal(checkOrigin('https://newapi.example.com', RP), true);
  assert.equal(checkOrigin('https://admin.newapi.example.com', RP), true);
  assert.equal(checkOrigin('https://evil-newapi.example.com', RP), false);
  assert.equal(checkOrigin('https://newapi.example.com.evil.io', RP), false);
  assert.equal(checkOrigin('http://newapi.example.com', RP), false);
  assert.equal(checkOrigin('http://localhost:8787', 'localhost', ['http://localhost:8787']), true);
  assert.equal(checkOrigin('not a url', RP), false);
  assert.equal(checkOrigin('https://other.example.com', RP, ['https://other.example.com']), true);
});

// ---------- registration ----------
const reg = await new SoftAuthenticator({ rpId: RP, alg: -7 }).init();
await t('registration (none, ES256) succeeds and yields a usable credential', async () => {
  const r = await verifyRegistrationResponse(await reg.register(CH), { expectedChallenge: CH, rpId: RP });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.credential.alg, -7);
  assert.equal(r.credential.rpId, RP);
  assert.equal(r.credential.backupEligible, 0);
  assert.deepEqual(JSON.parse(r.credential.publicKey).kty, 'EC');
  assert.equal(r.credential.credentialId, b64u(reg.credentialId));
});
await t('registration fails on wrong challenge', async () => {
  const r = await verifyRegistrationResponse(await reg.register('other'), { expectedChallenge: CH, rpId: RP });
  assert.equal(r.ok, false); assert.match(r.error, /challenge/);
});
await t('registration fails on wrong rpId (rpIdHash mismatch)', async () => {
  const input = await reg.register(CH, { origin: 'https://other.example.com' });
  const r = await verifyRegistrationResponse(input, { expectedChallenge: CH, rpId: 'other.example.com' });
  assert.equal(r.ok, false); assert.match(r.error, /rpIdHash/);
});
await t('registration fails on disallowed origin', async () => {
  const input = await reg.register(CH, { origin: 'https://evil.example.org' });
  const r = await verifyRegistrationResponse(input, { expectedChallenge: CH, rpId: RP });
  assert.equal(r.ok, false); assert.match(r.error, /origin/);
});
await t('registration fails on crossOrigin flag', async () => {
  const input = await reg.register(CH, { crossOrigin: true });
  const r = await verifyRegistrationResponse(input, { expectedChallenge: CH, rpId: RP });
  assert.equal(r.ok, false); assert.match(r.error, /cross-origin/);
});
await t('registration requires user verification and presence', async () => {
  let r = await verifyRegistrationResponse(await reg.register(CH, { uv: false }), { expectedChallenge: CH, rpId: RP });
  assert.match(r.error, /user verification/);
  r = await verifyRegistrationResponse(await reg.register(CH, { up: false }), { expectedChallenge: CH, rpId: RP });
  assert.match(r.error, /user presence/);
  r = await verifyRegistrationResponse(await reg.register(CH, { uv: false }), { expectedChallenge: CH, rpId: RP, requireUV: false });
  assert.equal(r.ok, true, r.error);
});
await t('registration rejects BS without BE', async () => {
  const r = await verifyRegistrationResponse(await reg.register(CH, { bs: true, be: false }), { expectedChallenge: CH, rpId: RP });
  assert.match(r.error, /backup state/);
});
await t('registration accepts a syncable passkey (BE+BS)', async () => {
  const a = await new SoftAuthenticator({ rpId: RP, be: true, bs: true }).init();
  const r = await verifyRegistrationResponse(await a.register(CH), { expectedChallenge: CH, rpId: RP });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.credential.backupEligible, 1); assert.equal(r.credential.backupState, 1);
});
await t('registration rejects an alg outside allowedAlgs', async () => {
  const a = await new SoftAuthenticator({ rpId: RP, alg: -257 }).init();
  const input = await a.register(CH); // register() carries no counter state
  const r = await verifyRegistrationResponse(input, { expectedChallenge: CH, rpId: RP, allowedAlgs: [-7] });
  assert.equal(r.ok, false, JSON.stringify(r));
  // The first attempt consumed no server state (challenge replay is the RP's
  // job), so the same soft authenticator can register again under -257.
  const r2 = await verifyRegistrationResponse(await a.register(CH), { expectedChallenge: CH, rpId: RP, allowedAlgs: [-257] });
  assert.equal(r2.ok, true, r2.error); assert.equal(r2.credential.alg, -257);
});
await t('registration rejects tampered authData (bad credential key)', async () => {
  const input = await reg.register(CH);
  const payload = cborDecode(b64uDecode(input.attestationObject));
  // Corrupt the first byte of the COSE key (after the 37-byte header, AAGUID,
  // and 2-byte credential-id length + 16-byte credential id).
  payload.authData[37 + 16 + 2 + 16] = 0xff;
  const r = await verifyRegistrationResponse({ attestationObject: b64u(cborEncode(payload)), clientDataJSON: input.clientDataJSON }, { expectedChallenge: CH, rpId: RP });
  assert.equal(r.ok, false);
});
await t('registration rejects "none" with a non-empty attStmt', async () => {
  const input = await reg.register(CH, { fmt: 'none', attStmt: { x: 1 } });
  const r = await verifyRegistrationResponse(input, { expectedChallenge: CH, rpId: RP });
  assert.match(r.error, /empty attStmt/);
});
await t('registration verifies packed self attestation', async () => {
  const a = await new SoftAuthenticator({ rpId: RP }).init();
  const authData = await a.buildAuthData({ counter: 0, includeAt: true });
  const cd = await a.clientData('webauthn.create', CH);
  const sig = await a.sign(cat(authData, await sha(cd)));
  const att = cborEncode({ fmt: 'packed', attStmt: { alg: -7, sig }, authData });
  const r = await verifyRegistrationResponse({ attestationObject: b64u(att), clientDataJSON: b64u(cd) }, { expectedChallenge: CH, rpId: RP });
  assert.equal(r.ok, true, r.error); assert.equal(r.credential.attestationType, 'self');
});
await t('registration rejects packed self attestation with a bad signature', async () => {
  const a = await new SoftAuthenticator({ rpId: RP }).init();
  const authData = await a.buildAuthData({ counter: 0, includeAt: true });
  const cd = await a.clientData('webauthn.create', CH);
  const sig = await a.sign(enc.encode('something else'));
  const att = cborEncode({ fmt: 'packed', attStmt: { alg: -7, sig }, authData });
  const r = await verifyRegistrationResponse({ attestationObject: b64u(att), clientDataJSON: b64u(cd) }, { expectedChallenge: CH, rpId: RP });
  assert.match(r.error, /signature invalid/);
});
await t('registration rejects packed self attestation alg mismatch', async () => {
  const a = await new SoftAuthenticator({ rpId: RP }).init();
  const authData = await a.buildAuthData({ counter: 0, includeAt: true });
  const cd = await a.clientData('webauthn.create', CH);
  const att = cborEncode({ fmt: 'packed', attStmt: { alg: -257, sig: new Uint8Array(256) }, authData });
  const r = await verifyRegistrationResponse({ attestationObject: b64u(att), clientDataJSON: b64u(cd) }, { expectedChallenge: CH, rpId: RP });
  assert.match(r.error, /alg does not match/);
});
await t('registration accepts unknown / TPM / apple formats as unverified', async () => {
  for (const fmt of ['tpm', 'apple', 'android-key', 'vendor-x']) {
    const r = await verifyRegistrationResponse(await reg.register(CH, { fmt, attStmt: { alg: -7, sig: new Uint8Array(64) } }), { expectedChallenge: CH, rpId: RP });
    assert.equal(r.ok, true, `${fmt}: ${r.error}`);
    assert.equal(r.credential.attestationType, 'unverified');
  }
});
await t('registration rejects malformed base64url and oversized payloads', async () => {
  let r = await verifyRegistrationResponse({ attestationObject: 'a/b+c=', clientDataJSON: 'x' }, { expectedChallenge: CH, rpId: RP });
  assert.match(r.error, /base64url/);
  r = await verifyRegistrationResponse({ attestationObject: b64u(new Uint8Array(70 * 1024)), clientDataJSON: b64u(Uint8Array.of(123, 125)) }, { expectedChallenge: CH, rpId: RP });
  assert.match(r.error, /too large/);
});
await t('verifyClientData rejects non-JSON and wrong type', async () => {
  let r = await verifyClientData(enc.encode('not-json'), { type: 'webauthn.get', challenge: CH, rpId: RP });
  assert.equal(r.ok, false);
  r = await verifyClientData(enc.encode(JSON.stringify({ type: 'webauthn.create', challenge: CH, origin: `https://${RP}` })), { type: 'webauthn.get', challenge: CH, rpId: RP });
  assert.match(r.error, /type/);
});

// ---------- authentication ----------
async function credFrom(a) {
  const r = await verifyRegistrationResponse(await a.register(CH), { expectedChallenge: CH, rpId: RP, allowedAlgs: [-7, -257] });
  assert.equal(r.ok, true, r.error);
  return { credentialId: r.credential.credentialId, publicKey: r.credential.publicKey, alg: r.credential.alg, signCount: r.credential.signCount };
}
for (const alg of [-7, -257]) {
  await t(`assertion (ES256/RS256 alg=${alg}) verifies and advances the counter`, async () => {
    const a = await new SoftAuthenticator({ rpId: RP, alg }).init();
    const cred = await credFrom(a);
    const r1 = await verifyAuthenticationResponse(await a.assert(CH), cred, { expectedChallenge: CH, rpId: RP });
    assert.equal(r1.ok, true, r1.error);
    assert.equal(r1.newSignCount, 1);
    const r2 = await verifyAuthenticationResponse(await a.assert(CH), { ...cred, signCount: r1.newSignCount }, { expectedChallenge: CH, rpId: RP });
    assert.equal(r2.ok, true, r2.error);
    assert.equal(r2.newSignCount, 2);
  });
}
await t('assertion rejects a cloned-authenticator counter regression', async () => {
  const a = await new SoftAuthenticator({ rpId: RP }).init();
  const cred = await credFrom(a);
  const r = await verifyAuthenticationResponse(await a.assert(CH), { ...cred, signCount: 5 }, { expectedChallenge: CH, rpId: RP });
  assert.equal(r.ok, false); assert.match(r.error, /counter regression/);
});
await t('assertion accepts authenticators that never increment (0 -> 0)', async () => {
  const a = await new SoftAuthenticator({ rpId: RP }).init();
  const cred = await credFrom(a);
  const r = await verifyAuthenticationResponse(await a.assert(CH, { counter: 0 }), cred, { expectedChallenge: CH, rpId: RP });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.newSignCount, 0);
});
await t('assertion rejects a tampered signature / authenticator data', async () => {
  const a = await new SoftAuthenticator({ rpId: RP }).init();
  const cred = await credFrom(a);
  const good = await a.assert(CH);
  const badSig = { ...good, signature: b64u(new Uint8Array(64).fill(1)) };
  assert.match((await verifyAuthenticationResponse(badSig, cred, { expectedChallenge: CH, rpId: RP })).error, /signature/);
  const ad = b64uDecode(good.authenticatorData); ad[33] ^= 1; // flip a counter byte
  assert.match((await verifyAuthenticationResponse({ ...good, authenticatorData: b64u(ad) }, cred, { expectedChallenge: CH, rpId: RP })).error, /signature/);
});
await t('assertion rejects a different challenge and a different RP', async () => {
  const a = await new SoftAuthenticator({ rpId: RP }).init();
  const cred = await credFrom(a);
  assert.match((await verifyAuthenticationResponse(await a.assert('zzz'), cred, { expectedChallenge: CH, rpId: RP })).error, /challenge/);
  // An HTTPS sibling sub-domain of the WRONG rp id is a valid origin for it, so
  // the request reaches the rpIdHash check (the intended assertion).
  const other = await a.assert(CH, { origin: 'https://sub.x.example.com' });
  assert.match((await verifyAuthenticationResponse(other, cred, { expectedChallenge: CH, rpId: 'x.example.com' })).error, /rpIdHash/);
});
await t('assertion enforces the user handle binding', async () => {
  const a = await new SoftAuthenticator({ rpId: RP }).init();
  const cred = await credFrom(a);
  const good = await a.assert(CH);
  const r = await verifyAuthenticationResponse({ ...good, userHandle: b64u(enc.encode('42')) }, cred, { expectedChallenge: CH, rpId: RP, allowedHandle: '42' });
  assert.equal(r.ok, true, r.error);
  const r2 = await verifyAuthenticationResponse({ ...good, userHandle: b64u(enc.encode('43')) }, { ...cred, signCount: 0 }, { expectedChallenge: CH, rpId: RP, allowedHandle: '42' });
  assert.match(r2.error, /user handle mismatch/);
});
await t('assertion rejects disallowed backup eligibility and garbage public keys', async () => {
  const a = await new SoftAuthenticator({ rpId: RP, be: true, bs: true }).init();
  const cred = await credFrom(a);
  const r = await verifyAuthenticationResponse(await a.assert(CH), cred, { expectedChallenge: CH, rpId: RP, allowBackup: false });
  assert.match(r.error, /backup-eligible/);
  const r2 = await verifyAuthenticationResponse(await a.assert(CH), { ...cred, publicKey: '{not json' }, { expectedChallenge: CH, rpId: RP });
  assert.match(r2.error, /public key invalid/);
});
await t('assertion rejects malformed inputs instead of throwing', async () => {
  const r = await verifyAuthenticationResponse({ authenticatorData: '@@', clientDataJSON: 'x', signature: 'y' }, { publicKey: '{}' }, { expectedChallenge: CH, rpId: RP });
  assert.equal(r.ok, false);
  const r2 = await verifyAuthenticationResponse({ authenticatorData: 'AAAA', clientDataJSON: 'x', signature: 'y' }, { publicKey: '{}' }, { expectedChallenge: CH, rpId: RP });
  assert.equal(r2.ok, false);
});
await t('verify functions require challenge and rpId options', async () => {
  assert.equal((await verifyRegistrationResponse({}, {})).ok, false);
  assert.equal((await verifyAuthenticationResponse({}, {}, {})).ok, false);
});

console.log(`\nwebauthn: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
