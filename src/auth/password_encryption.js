// newapi · GAP-027 · browser password encryption (upstream
// controller/user.go:GetPasswordEncryptionKey + model/password_crypto.go).
//
// The private key is generated on the server and stored in D1 as a JWK; it is
// never written to source or to a report. The endpoint exposes only the kid and
// the RSA-OAEP public key (SPKI PEM), exactly as upstream does. The feature is
// opt-in via PASSWORD_LOGIN_ENCRYPTION=true so the existing plaintext login
// path (and the backtest oracle) is unchanged by default.

import { randomKey, sha256Hex } from '../lib.js';

const SLOT = 'active';
const ALGORITHM = {
  name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
};
const DDL = [
  `CREATE TABLE IF NOT EXISTS login_encryption_keys (
     slot          TEXT PRIMARY KEY,
     kid           TEXT NOT NULL,
     public_jwk    TEXT NOT NULL,
     private_jwk   TEXT NOT NULL,
     created_at    INTEGER NOT NULL
   )`,
];
const ready = new WeakSet();

export function passwordEncryptionEnabled(env) {
  return String(env?.PASSWORD_LOGIN_ENCRYPTION || '') === 'true';
}

async function ensureSchema(env) {
  const DB = env.DB;
  if (!DB) return null;
  if (!ready.has(DB)) {
    for (const sql of DDL) await DB.prepare(sql).run();
    ready.add(DB);
  }
  return DB;
}

function decodeBase64(s) {
  const str = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(str + '='.repeat((4 - (str.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function pemFromSpki(der) {
  const b64 = btoa(String.fromCharCode(...new Uint8Array(der))).match(/.{1,64}/g).join('\n');
  return `-----BEGIN PUBLIC KEY-----\n${b64}\n-----END PUBLIC KEY-----\n`;
}

async function loadOrCreateKey(env) {
  const DB = await ensureSchema(env);
  if (!DB) return null;
  let row = await DB.prepare('SELECT kid, public_jwk, private_jwk FROM login_encryption_keys WHERE slot = ?').bind(SLOT).first();
  if (!row) {
    const pair = await crypto.subtle.generateKey(ALGORITHM, true, ['encrypt', 'decrypt']);
    const [publicJwk, privateJwk] = await Promise.all([
      crypto.subtle.exportKey('jwk', pair.publicKey),
      crypto.subtle.exportKey('jwk', pair.privateKey),
    ]);
    const kid = await sha256Hex(randomKey('kid-'));
    const createdAt = Math.floor(Date.now() / 1000);
    row = { kid, public_jwk: JSON.stringify(publicJwk), private_jwk: JSON.stringify(privateJwk) };
    await DB.prepare(
      'INSERT OR IGNORE INTO login_encryption_keys (slot, kid, public_jwk, private_jwk, created_at) VALUES (?, ?, ?, ?, ?)'
    ).bind(SLOT, row.kid, row.public_jwk, row.private_jwk, createdAt).run();
    row = await DB.prepare('SELECT kid, public_jwk, private_jwk FROM login_encryption_keys WHERE slot = ?').bind(SLOT).first();
  }
  return row;
}

// GET /api/user/login/encryption-key -> {enabled:false} or {enabled,kid,public_key}.
export async function loginEncryptionKey(env) {
  if (!passwordEncryptionEnabled(env)) return { enabled: false };
  const row = await loadOrCreateKey(env);
  if (!row) return { enabled: false };
  const jwk = JSON.parse(row.public_jwk);
  const spki = await crypto.subtle.importKey('jwk', jwk, ALGORITHM, true, ['encrypt']);
  const der = await crypto.subtle.exportKey('spki', spki);
  return { enabled: true, kid: row.kid, public_key: pemFromSpki(der) };
}

// Decrypt a browser-side RSA-OAEP ciphertext for /api/user/login.
// Returns null when disabled, the key id is wrong, or the payload is malformed.
export async function decryptLoginPassword(env, encrypted, kid) {
  if (!passwordEncryptionEnabled(env) || !encrypted || !kid) return null;
  const DB = await ensureSchema(env);
  const row = await DB.prepare('SELECT private_jwk FROM login_encryption_keys WHERE kid = ? AND slot = ?')
    .bind(String(kid).slice(0, 128), SLOT).first();
  if (!row) return null;
  try {
    const key = await crypto.subtle.importKey('jwk', JSON.parse(row.private_jwk), ALGORITHM, false, ['decrypt']);
    const plain = await crypto.subtle.decrypt(ALGORITHM, key, decodeBase64(encrypted));
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}
