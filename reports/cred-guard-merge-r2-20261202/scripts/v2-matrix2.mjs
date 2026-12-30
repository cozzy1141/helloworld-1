#!/usr/bin/env node
/**
 * V2 独立复验矩阵（v2）— verify lane 自写，不复用被测 lane 的 makeSyntheticSamples/selfTestCases
 * 只 import scanText（SUT）。样本由本 lane 的 mulberry32(seed=20261202) 确定性生成。
 * 输出仅含「前缀4 + 长度」，不回显完整样本值。
 */
const SUT = process.argv[2];
const OUT = process.argv[3];

function mk(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mk(20261202);
const pick = (alpha, n) => { let s = ''; for (let i = 0; i < n; i++) s += alpha[Math.floor(rnd() * alpha.length)]; return s; };
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const LOWERHEX = '0123456789abcdef';
const UPPERHEX = '0123456789ABCDEF';
const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const B64 = ALNUM + '+/';
const B64URL = ALNUM + '-_';

const { scanText } = await import(SUT);
const isReal = (h) => h.verdict === 'credential' || h.verdict === 'weak';
const realOf = (t) => scanText(t).filter(isReal);

// ---- 18 个样本：6 形态 × 3 ----
const defs = [
  // 形态1 全大写 bearer
  ['F1-upperBearer-1', 'Authorization: BEARER ' + 'QZ' + pick(UPPER, 30), 'RED'],
  ['F1-upperBearer-2', 'authorization = "BEARER ' + 'QZ' + pick(UPPER, 22) + '"', 'RED'],
  ['F1-upperBearer-3', 'Proxy-Authorization: BEARER ' + 'QZ' + pick(UPPER, 38), 'RED'],
  // 形态2 纯 hex（32 / 64大写 / 40=git-sha1 长度）
  ['F2-hex-1', 'token = "' + pick(LOWERHEX, 32) + '"', 'RED'],
  ['F2-hex-2', 'client_secret: ' + pick(UPPERHEX, 64), 'RED'],
  ['F2-hex-3', 'api_key = "' + pick(LOWERHEX, 40) + '"', 'RED'],
  // 形态3 base64（带 padding 标准 / 带 + 与 / / 无 padding 标准 base64）
  ['F3-base64-1', 'payload = "' + 'QZ' + pick(B64, 46) + '=="', 'RED'],
  ['F3-base64-2', 'resp_b64_2 = "' + pick(B64, 54) + '+' + '/' + '=="', 'RED'],
  ['F3-base64-3', 'token = "' + 'QZ' + pick(B64, 42) + '"', 'RED'],
  // 形态4 Bot 头 / API key 头
  ['F4-botHeader-1', 'Authorization: Bot ' + 'QZ' + pick(UPPER, 62), 'RED'],
  ['F4-botHeader-2', 'authorization: bot ' + pick(ALNUM, 32), 'RED'],
  ['F4-botHeader-3', 'X-Api-Key: ' + pick(ALNUM, 40), 'RED'],
  // 形态5 连接串（含 redis 空用户名形态）
  ['F5-connStr-1', 'postgres://probe:' + pick(ALNUM, 24) + '@db.probe.internal:5432/app', 'RED'],
  ['F5-connStr-2', 'mongodb+srv://svc:' + pick(ALNUM, 20) + '@c0.probe.internal/db', 'RED'],
  ['F5-connStr-3', 'redis://:' + pick(ALNUM, 20) + '@cache.probe.internal:6379/0', 'RED'],
  // 形态6 JWT
  ['F6-jwt-1', 'tok = eyJ' + pick(B64URL, 24) + '.' + pick(B64URL, 32) + '.' + pick(B64URL, 43), 'RED'],
  ['F6-jwt-2', 'Authorization: Bearer eyJ' + pick(B64URL, 20) + '.' + pick(B64URL, 24) + '.' + pick(B64URL, 30), 'RED'],
  ['F6-jwt-3', 'JWT_TOKEN: "eyJ' + pick(B64URL, 18) + '.' + pick(B64URL, 22) + '.' + pick(B64URL, 28) + '"', 'RED'],
];

const rows = [];
for (const [id, text, expect] of defs) {
  const real = realOf(text);
  const val = text.replace(/^[A-Za-z_-]+\s*[:=]\s*/, '').replace(/"/g, '');
  const seedSafe = val.slice(0, 4) + '…(len=' + val.length + ')';
  rows.push({
    id, expect,
    actual: real.length ? 'RED' : 'GREEN',
    ok: (expect === 'RED') === (real.length > 0),
    realHits: real.length,
    cats: [...new Set(real.map((h) => h.category))].join(',') || '-',
    verdicts: [...new Set(real.map((h) => h.verdict))].join(',') || '-',
    sample: seedSafe,
  });
}
const fs = await import('node:fs');
fs.writeFileSync(OUT, JSON.stringify({ sut: SUT, seed: 20261202, rows, mismatches: rows.filter((r) => !r.ok).map((r) => r.id) }, null, 2));
for (const r of rows) console.log(`${r.id.padEnd(18)} expect=${r.expect} actual=${r.actual} ${r.ok ? 'PASS' : 'FAIL'} cat=${r.cats} ${r.sample}`);
console.log('MISMATCH:', rows.filter((r) => !r.ok).map((r) => r.id).join(',') || '(none)');
