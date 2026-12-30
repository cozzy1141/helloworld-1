#!/usr/bin/env node
/**
 * V6 独立断言集（verify lane 自写，不使用被测 tests/test_credential_scan_guard.mjs）
 * 只 import scanText。断言口径与 V2 矩阵一致：real = verdict ∈ {credential, weak}。
 */
const SUT = process.argv[2];
const { scanText } = await import(SUT);
const realOf = (t) => scanText(t).filter((h) => h.verdict === 'credential' || h.verdict === 'weak');
const verdictsOf = (t) => scanText(t).map((h) => `${h.category}:${h.verdict}`);

function mk(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const rnd = mk(777001);
const pick = (al, n) => { let s = ''; for (let i = 0; i < n; i++) s += al[Math.floor(rnd() * al.length)]; return s; };
const U = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const HEXL = '0123456789abcdef', HEXU = '0123456789ABCDEF';
const AN = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const B64 = AN + '+/';

const HEX32 = pick(HEXL, 32);
const HEX40L = pick(HEXL, 40);
const HEX40U = pick(HEXU, 40);
const HEX64 = pick(HEXL, 64);

const pad = (n) => Array.from({ length: n }, (_, i) => `// filler line ${i + 1}`).join('\n');

const A = [
  // --- 形态边界 / 大小写 ---
  ['A01 全大写 BEARER+40 应红', 'Authorization: BEARER QZ' + pick(U, 38), 'RED'],
  ['A02 全小写 bearer+40 应红（大小写不变式）', 'Authorization: bearer qz' + pick(AN, 38).toLowerCase(), 'RED'],
  ['A03 头名混写 AuThOrIzAtIoN: Bot 应红', 'AuThOrIzAtIoN: Bot QZ' + pick(U, 62), 'RED'],
  ['A04 阈值下界 Bot+19 字符应绿', 'Authorization: Bot QZ' + pick(U, 17), 'GREEN'],
  ['A05 阈值上界 Bot+20 字符应红', 'Authorization: Bot QZ' + pick(U, 18), 'RED'],
  // --- 长度阈值 ---
  ['A06 hex31 应绿（低于 32 阈值）', 'token = "' + pick(HEXL, 31) + '"', 'GREEN'],
  ['A07 hex32 应红（=阈值）', 'token = "' + HEX32 + '"', 'RED'],
  ['A08 hex64 应红', 'secret: ' + HEX64, 'RED'],
  ['A09 40hex 小写凭据位置应红', 'api_key = "' + HEX40L + '"', 'RED'],
  ['A10 40hex 大写凭据位置应红', 'api_key = "' + HEX40U + '"', 'RED'],
  // --- 非凭据上下文豁免（结构判据）---
  ['A11 Cloudflare 32-hex 资源 id 应绿', "kv_namespaces: [{ binding: 'KV', id: '" + HEX32 + "' }]", 'GREEN'],
  ['A12 同值改绑 token 应红（对照 A11）', 'token = "' + HEX32 + '"', 'RED'],
  ['A13 哈希上下文 sha256=<hex64> 应绿', 'sha256 = ' + HEX64, 'GREEN'],
  ['A14 同 hex64 距哈希词 20 行应红', 'sha256 digest 记录见下\n' + pad(20) + '\nkey = ' + HEX64, 'RED'],
  ['A15 占位连接串口令应绿', 'postgres://user:<password>@localhost:5432/app', 'GREEN'],
  ['A16 内联图片资产上下文应绿', "const PNG =\n  '" + pick(B64, 88) + '==\';' + '\n// image/png fixture', 'GREEN'],
  // --- base64 / 连接串边界 ---
  ['A17 带 padding base64 应红', 'payload = "' + pick(B64, 50) + '=="', 'RED'],
  ['A18 无 padding base64(44) 应红', 'token = "' + 'QZ' + pick(B64, 42) + '"', 'RED'],
  ['A19 JWT 三段式应红', 'tok = eyJ' + pick(AN, 24) + '.' + pick(AN, 32) + '.' + pick(AN, 43), 'RED'],
  ['A20 postgres 连接串口令应红', 'postgres://probe:' + pick(AN, 24) + '@db.probe.internal:5432/app', 'RED'],
  ['A21 redis 空用户名连接串应红', 'redis://:' + pick(AN, 20) + '@cache.probe.internal:6379/0', 'RED'],
];

let pass = 0, fail = 0;
const fails = [];
for (const [label, text, expect] of A) {
  const real = realOf(text);
  const actual = real.length ? 'RED' : 'GREEN';
  const ok = actual === expect;
  ok ? pass++ : (fail++, fails.push(label));
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}  expect=${expect} actual=${actual}${real.length ? ' cats=' + [...new Set(real.map((h) => h.category))].join(',') : ''}`);
}
console.log(`\n#V6 ${pass} PASS / ${fail} FAIL (total ${A.length})`);
if (fail) console.log('FAILED:', fails.join(' | '));
