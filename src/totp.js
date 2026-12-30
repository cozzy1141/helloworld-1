// newapi · TOTP two-factor authentication (iteration 7)
// Faithful to upstream common/totp.go: RFC 6238, SHA-1, 6 digits, 30s period,
// ±1 step validation window (pquerna/otp default skew). Base32 = RFC 4648.
// HMAC is done with WebCrypto (SHA-1 import is supported in Workerd).

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes) {
  let buffer = 0, bitsLeft = 0, out = '';
  for (const b of new Uint8Array(bytes)) {
    buffer = (buffer << 8) | b;
    bitsLeft += 8;
    while (bitsLeft >= 5) {
      bitsLeft -= 5;
      out += B32[(buffer >>> bitsLeft) & 31];
      buffer &= (1 << bitsLeft) - 1;
    }
  }
  if (bitsLeft > 0) out += B32[(buffer << (5 - bitsLeft)) & 31];
  return out;
}

export function base32Decode(str) {
  const s = String(str || '').toUpperCase().replace(/=+$/, '').replace(/[\s-]/g, '');
  let buffer = 0, bitsLeft = 0;
  const out = [];
  for (const ch of s) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error('invalid base32 secret');
    buffer = (buffer << 5) | idx;
    bitsLeft += 5;
    if (bitsLeft >= 8) {
      bitsLeft -= 8;
      out.push((buffer >>> bitsLeft) & 0xff);
      buffer &= (1 << bitsLeft) - 1;
    }
  }
  return new Uint8Array(out);
}

export function generateTotpSecret() {
  return base32Encode(crypto.getRandomValues(new Uint8Array(20)));
}

export function otpauthUri(secret, account, issuer = 'NewAPI') {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`
    + `?secret=${secret}&issuer=${encodeURIComponent(issuer)}&digits=6&period=30`;
}

// RFC 6238 HOTP truncation → 6-digit code for a given 30s counter.
export async function totpCode(secretB32, counter) {
  const key = await crypto.subtle.importKey(
    'raw', base32Decode(secretB32), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']
  );
  const buf = new ArrayBuffer(8);
  const dv = new DataView(buf);
  dv.setUint32(0, Math.floor(counter / 0x100000000));
  dv.setUint32(4, counter >>> 0);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, buf));
  const off = sig[sig.length - 1] & 0x0f;
  const bin = (((sig[off] & 0x7f) << 24) | ((sig[off + 1] & 0xff) << 16)
    | ((sig[off + 2] & 0xff) << 8) | (sig[off + 3] & 0xff)) >>> 0;
  return String(bin % 1000000).padStart(6, '0');
}

// Validate a 6-digit code with a ±1 step window, matching upstream totp.Validate.
export async function verifyTotp(secretB32, code, nowSec) {
  const clean = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(clean)) return false;
  const step = Math.floor(nowSec / 30);
  for (const d of [-1, 0, 1]) {
    if (await totpCode(secretB32, step + d) === clean) return true;
  }
  return false;
}

// Backup codes: 4 codes, 8 uppercase alphanumeric chars, displayed XXXX-XXXX.
export function generateBackupCodes(count = 4) {
  const charset = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const rand = crypto.getRandomValues(new Uint8Array(count * 8));
  const codes = [];
  for (let i = 0; i < count; i++) {
    let s = '';
    for (let j = 0; j < 8; j++) s += charset[rand[i * 8 + j] % charset.length];
    codes.push(s.slice(0, 4) + '-' + s.slice(4));
  }
  return codes;
}

export function normalizeBackupCode(code) {
  return String(code || '').toUpperCase().replace(/[\s-]/g, '');
}
