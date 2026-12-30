// 本 lane 自写确定性 PRNG（sfc32 + FNV-1a 种子派生）。
// 与 1945（mulberry32 20261202 / 777001）、被测 lane（xorshift FNV）都不同，
// 保证样本值不是复制既有脚本的序列。全部样本仅用于合成假值。
export function sfc32(seedString) {
  let h = 2166136261 >>> 0;
  for (const ch of String(seedString)) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619) >>> 0;
  }
  let a = h;
  let b = (h ^ 0x9e3779b9) >>> 0;
  let c = (h + 0x7f4a7c15) >>> 0;
  let d = (h ^ 0x85ebca6b) >>> 0;
  const next = () => {
    a >>>= 0; b >>>= 0; c >>>= 0; d >>>= 0;
    let t = (a + b) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    d = (d + 1) | 0;
    t = (t + d) | 0;
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  };
  for (let i = 0; i < 16; i++) next(); // warm up
  return next;
}

export const ALPHA = {
  lowerHex: '0123456789abcdef',
  upperHex: '0123456789ABCDEF',
  upper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
  alnum: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
  b64: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/',
  b64url: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_',
};

export function makePicker(seedString) {
  const rnd = sfc32(seedString);
  return (alphabet, n) => {
    let s = '';
    for (let i = 0; i < n; i++) s += alphabet[Math.floor(rnd() * alphabet.length)];
    return s;
  };
}

/** 只回显「前缀 4 + 长度」，绝不出完整样本值（本函数仅用于日志/报告）。 */
export function safeSummary(value) {
  const v = String(value);
  return `${v.slice(0, 4)}…(len=${v.length})`;
}
