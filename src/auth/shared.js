// newapi · iteration G · shared helpers for the auth modules.
//
// Every module in src/auth/ is self-contained and additive: nothing here is
// imported by src/index.js yet (integration notes live in each module header and
// in reports/iteration-g-auth.md). Only src/lib.js and WebCrypto are used, so
// the modules load unchanged under `node` (for tests) and under workerd.

import { nowSec } from '../lib.js';

export { nowSec };
export { nowSec as nowSecSync };

function bytesToB64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Strict base64url decode: throws on any character outside [A-Za-z0-9_-] and on
// a length that cannot be a byte string (len % 4 === 1). `atob` is lenient,
// which would let "AAAA/AAA" or "AAAA.continue" decode partially.
export function b64urlDecodeStrict(s) {
  const v = String(s ?? '');
  if (!/^[A-Za-z0-9_-]*$/.test(v)) throw new Error('invalid base64url');
  if (v.length % 4 === 1) throw new Error('invalid base64url length');
  const b64 = v.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (v.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export { bytesToB64url };

export function b64urlEncode(bytes) { return bytesToB64url(bytes); }

export function b64urlEncodeUtf8(str) { return bytesToB64url(new TextEncoder().encode(String(str))); }

// Node 20+ / workerd both expose Buffer; fall back to the strict decoder only
// when it is missing so the modules never depend on the Node Buffer type.
export function bytesToHex(bytes) {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

export function hexToBytes(hex) {
  const v = String(hex ?? '');
  if (v.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(v)) throw new Error('invalid hex');
  const out = new Uint8Array(v.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(v.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

export async function sha256Hex(str) {
  return bytesToHex(await sha256(typeof str === 'string' ? new TextEncoder().encode(str) : str));
}

export function concatBytes(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

export function utf8(str) { return new TextEncoder().encode(String(str)); }

export function randomBytes(n) { return crypto.getRandomValues(new Uint8Array(n)); }

// Hex-encoded 32-byte random identifier (64 chars, URL-safe, no padding).
export function randomId(bytes = 32) { return bytesToHex(randomBytes(bytes)); }

// SQLite/D1 bind only null, numbers, strings, BigInt and byte arrays.
// Timestamps go through integer coercion so a fractional or numeric-string
// value can never reach a driver as an unsupported type.
export function intArg(v) {
  let n;
  if (typeof v === 'bigint') {
    const max = BigInt(Number.MAX_SAFE_INTEGER);
    n = v > max ? Number.MAX_SAFE_INTEGER : v < -max ? -Number.MAX_SAFE_INTEGER : Number(v);
  } else {
    n = Number(v);
  }
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

// SQLite bindings in workerd store JS numbers as REAL: an INTEGER column can
// receive 3.0 and a TEXT column can receive '3.0'. Integer values are therefore
// bound as their decimal TEXT, which SQLite converts back to an INTEGER under
// column affinity; no SQL rewriting is involved. `values` is the ordered
// argument list for a statement using anonymous `?` placeholders.
export function sqlArgs(values = []) {
  return values.map((v) => {
    // A stray Promise must never reach the driver silently (sql.js would bind
    // "[object Promise]"; D1 would reject with an opaque error).
    if (v && typeof v.then === 'function') throw new Error('sqlArgs: refusing to bind a Promise');
    if (v === undefined || v === null) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (typeof v === 'number') return Number.isInteger(v) ? String(v) : v;
    if (typeof v === 'bigint') return String(v);
    return v;
  });
}

// Constant-time string comparison. Length is compared in constant time first;
// both sides are UTF-8 encoded so multi-byte characters compare by bytes.
export function timingSafeEqualStr(a, b) {
  const x = typeof a === 'string' ? utf8(a) : (a || new Uint8Array(0));
  const y = typeof b === 'string' ? utf8(b) : (b || new Uint8Array(0));
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export function toInt(v) {
  if (v === '' || v === null || v === undefined) return 0;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

export function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// ---- D1 helpers ----
// All auth modules use these instead of touching env.DB directly so a single
// missing binding produces one clear error instead of a TypeError deep inside a
// handler.
export function requireDb(env) {
  const DB = env && env.DB;
  if (!DB || typeof DB.prepare !== 'function') throw new Error('D1 binding "DB" is not configured');
  return DB;
}

// D1: stmt.bind(...).first() / .all() / .run() are the terminating calls; the
// statement object itself is not a promise, so every helper must await the
// call result, never the handle.
export async function dbFirst(DB, sql, ...args) {
  return await DB.prepare(sql).bind(...args).first();
}

export async function dbAll(DB, sql, ...args) {
  const res = await DB.prepare(sql).bind(...args).all();
  return (res && res.results) || [];
}

export async function dbRun(DB, sql, ...args) {
  return await DB.prepare(sql).bind(...args).run();
}

// ---- request helpers ----
export function clientIp(request) {
  if (!request || !request.headers) return '';
  const h = request.headers;
  const cf = h.get('cf-connecting-ip');
  if (cf) return cf.trim();
  const xff = h.get('x-forwarded-for');
  if (xff) return xff.split(',')[0].trim();
  return '';
}

export function userAgent(request) {
  return String((request && request.headers && request.headers.get('user-agent')) || '').slice(0, 512);
}

// Route-shape normalisation, upstream style ("GET /api/token/:id"). Numeric path
// segments become ":id"; segments that look like opaque ids (session sids,
// access-token ids after the upstream pattern) stay literal so they are simply
// "not in the table" — that never grants anything, enforcement fails closed.
export function normalizeRouteKey(method, path) {
  const p = String(path || '/').replace(/\/+$/, '') || '/';
  const shape = p.split('/').map((seg) => (/^\d+$/.test(seg) ? ':id' : seg)).join('/');
  return `${String(method || 'GET').toUpperCase()} ${shape}`;
}

// Header lookup that is case-insensitive even for plain caller-supplied objects
// (tests pass a Headers instance; a custom store passes a Headers instance too).
export function getBearer(request) {
  const auth = request && request.headers && request.headers.get('authorization');
  if (!auth) return null;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(auth);
  return m ? m[1] : null;
}

// Single-line, control-character-free JSON-safe error message.
export function errorMessage(err, fallback = 'auth error') {
  const m = err && err.message ? String(err.message) : '';
  return (m || fallback).replace(/[\u0000-\u001f]+/g, ' ').slice(0, 300);
}
