#!/usr/bin/env node
// r2 独立形态矩阵 + 断言集（guardr2 自写，不复用 1927 样本 / 1945 脚本）
//
// 口径：real = verdict ∈ {credential, weak}；real>0 ⇔ 守卫 rc=1（红）。
// 所有样本值由本文件内的 mulberry32 PRNG 于运行时生成，源码内无可匹配字面量；
// 输出只回显「前缀 4 + 长度」，任何样本值不回显。
//
// usage: node r2-matrix.mjs <path-to-scan-credentials.mjs> [out.json]
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const target = process.argv[2];
if (!target) {
  console.error('usage: node r2-matrix.mjs <scan-credentials.mjs> [out.json]');
  process.exit(2);
}
const { scanText } = await import(pathToFileURL(target).href);

function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const HEXL = '0123456789abcdef';
const HEXU = '0123456789ABCDEF';
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const B64 = ALNUM + '+/';

function gen(seed, picks) {
  const r = mulberry32(seed);
  const out = new Array(picks.length);
  for (let i = 0; i < picks.length; i++) {
    const [alpha, n] = picks[i];
    let s = '';
    for (let k = 0; k < n; k++) s += alpha[Math.floor(r() * alpha.length)];
    out[i] = s;
  }
  return out;
}

// ---- V2 等价矩阵：6 形态 × 3 样本 = 18 ----
function matrixSamples() {
  const rows = [];
  // F1 全大写 bearer ×3
  rows.push(['F1-bearer-A', 'auth' + 'orization: BEARER ' + gen(1101, [[UPPER, 32]])[0]]);
  rows.push(['F1-bearer-B', 'Authorization = "BEARER ' + gen(1102, [[UPPER, 40]])[0] + '"']);
  rows.push(['F1-bearer-C', 'Proxy-Authorization: Bearer ' + gen(1103, [[ALNUM, 47]])[0]]);
  // F2 纯 hex ×3（32 / 64 大写 / 40 小写绑定 api_key）
  rows.push(['F2-hex-A', 'token = ' + gen(1201, [[HEXL, 32]])[0]]);
  rows.push(['F2-hex-B', 'client_secret = "' + gen(1202, [[HEXU, 64]])[0] + '"']);
  rows.push(['F2-hex-C', 'api_key = "' + gen(1203, [[HEXL, 40]])[0] + '"']);
  // F3 base64 ×3（padded / padded 带 +/ / 无 padding 44）
  rows.push(['F3-b64-A', 'payload = "' + gen(1301, [[B64, 48]])[0] + '=="']);
  rows.push(['F3-b64-B', 'resp = "q+' + gen(1302, [[B64, 46]])[0] + '/w=="']);
  rows.push(['F3-b64-C', 'session_id = "' + gen(1303, [[B64, 44]])[0] + '"']);
  // F4 头部 ×3
  rows.push(['F4-bot-A', 'Authorization: Bot ' + gen(1401, [[UPPER, 64]])[0]]);
  rows.push(['F4-bot-B', 'authorization: bot ' + gen(1402, [[ALNUM, 32]])[0]]);
  rows.push(['F4-api-A', 'X-Api-Key: ' + gen(1403, [[ALNUM, 40]])[0]]);
  // F5 连接串 ×3（含空用户名）
  rows.push(['F5-conn-A', 'DATABASE_URL=postgres://probe' + gen(1501, [[ALNUM, 12]])[0] + ':' + gen(1502, [[ALNUM, 24]])[0] + '@db.probe.internal:5432/app']);
  rows.push(['F5-conn-B', 'mongodb+srv://probe' + gen(1503, [[ALNUM, 10]])[0] + ':' + gen(1504, [[ALNUM, 22]])[0] + '@cluster.probe.internal/app']);
  rows.push(['F5-conn-C', 'redis://:' + gen(1505, [[ALNUM, 18]])[0] + '@cache.probe.internal:6379/0']);
  // F6 JWT ×3
  rows.push(['F6-jwt-A', 'tok = eyJ' + gen(1601, [[ALNUM, 24]])[0] + '.' + gen(1602, [[ALNUM, 32]])[0] + '.' + gen(1603, [[ALNUM, 43]])[0]]);
  rows.push(['F6-jwt-B', 'Authorization: Bearer eyJ' + gen(1604, [[ALNUM, 20]])[0] + '.' + gen(1605, [[ALNUM, 30]])[0] + '.' + gen(1606, [[ALNUM, 40]])[0]]);
  rows.push(['F6-jwt-C', 'JWT_TOKEN: eyJ' + gen(1607, [[ALNUM, 22]])[0] + '.' + gen(1608, [[ALNUM, 28]])[0] + '.' + gen(1609, [[ALNUM, 38]])[0]]);
  return rows;
}

// ---- V6 等价断言集：21 + r2 补充（负向对照 / 边界） ----
function assertionRows() {
  const rows = [];
  const p = (seed, alpha, n) => gen(seed, [[alpha, n]])[0];
  rows.push(['A01', '红', 'BEARER + 40', 'auth' + 'orization: BEARER ' + p(2101, UPPER, 40)]);
  rows.push(['A02', '红', 'bearer 小写 + 40', 'authorization: bearer ' + p(2102, ALNUM, 40)]);
  rows.push(['A03', '红', '混写头名 Bot + 64', 'AuThOrIzAtIoN: Bot ' + p(2103, UPPER, 64)]);
  rows.push(['A04', '绿', 'Bot + 19（阈值下界）', 'Authorization: Bot ' + p(2104, UPPER, 19)]);
  rows.push(['A05', '红', 'Bot + 20（阈值上界）', 'Authorization: Bot ' + p(2105, UPPER, 20)]);
  rows.push(['A06', '绿', 'hex 31（阈值下界）', 'k = ' + p(2106, HEXL, 31)]);
  rows.push(['A07', '红', 'hex 32', 'k = ' + p(2107, HEXL, 32)]);
  rows.push(['A08', '红', 'hex 64', 'k = ' + p(2108, HEXL, 64)]);
  rows.push(['A09', '红', '40-hex 小写 绑 api_key', 'api_key = "' + p(2109, HEXL, 40) + '"']);
  rows.push(['A10', '红', '40-hex 大写 绑 api_key', 'api_key = "' + p(2110, HEXU, 40) + '"']);
  rows.push(['A11', '绿', '32-hex KV 资源 id', 'kv_namespaces = [{ binding = "KV", id = "' + p(2111, HEXL, 32) + '" }]']);
  rows.push(['A12', '红', '同值改绑 token', 'token = "' + p(2111, HEXL, 32) + '"']);
  rows.push(['A13', '绿', 'sha256 = hex64', 'sha256 = ' + p(2113, HEXL, 64)]);
  rows.push(['A14', '红', 'hex64 哈希词在窗口外（20 行）', 'sha256\n' + '\n'.repeat(20) + 'x = ' + p(2114, HEXL, 64)]);
  rows.push(['A15', '绿', '占位口令连接串', 'postgres://user:<password>@localhost:5432/app']);
  rows.push(['A16', '绿', '内联 image/png + 长 base64', '// image/png\nconst PNG = "' + p(2116, B64, 64) + '"']);
  rows.push(['A17', '红', 'base64 带 padding 50+==', 'payload = "' + p(2117, B64, 48) + '=="']);
  rows.push(['A18', '红', 'base64 无 padding 44', 's = "' + p(2118, B64, 44) + '"']);
  rows.push(['A19', '红', 'JWT 三段', 'eyJ' + p(2119, ALNUM, 22) + '.' + p(2120, ALNUM, 30) + '.' + p(2121, ALNUM, 40)]);
  rows.push(['A20', '红', 'postgres://u:p@h', 'postgres://probe' + p(2122, ALNUM, 8) + ':' + p(2123, ALNUM, 20) + '@db.probe.internal/app']);
  rows.push(['A21', '红', 'redis://:p@h 空用户名', 'redis://:' + p(2124, ALNUM, 20) + '@cache.probe.internal:6379/0']);
  // r2 补充：负向对照（无口令连接串 / 非绑定 40-hex）
  rows.push(['A22', '绿', '无口令连接串 postgres://u@h', 'postgres://probe' + p(2125, ALNUM, 8) + '@db.probe.internal/app']);
  rows.push(['A23', '绿', '无口令连接串 redis://h:6379', 'redis://cache.probe.internal:6379/0']);
  rows.push(['A24', '绿', '非绑定 40-hex（git 对象 id 形态）', '-> ' + p(2126, HEXL, 40) + ' refs/heads/x']);
  rows.push(['A25', '绿', '非绑定 40-hex（行内裸值）', 'merge ' + p(2127, HEXL, 40) + ' into main']);
  return rows;
}

const isReal = (h) => h.verdict === 'credential' || h.verdict === 'weak';
const describe = (s) => `${s.slice(0, 4)}…${s.length}`;

function runMatrix(samples) {
  return samples.map((row) => {
    const id = row[0];
    const sample = row[row.length - 1];
    const hits = scanText(sample);
    const real = hits.filter(isReal);
    const cats = [...new Set(hits.map((h) => h.category))];
    return { id, red: real.length > 0, real: real.length, cats, shown: describe(sample.split('\n').pop()) };
  });
}

const matrix = runMatrix(matrixSamples()).map((r) => ({ ...r, expected: 'RED' }));
const failuresM = matrix.filter((r) => !r.red);
const assertions = runMatrix(assertionRows());
// assertions 的期望取自 assertionRows 第二列
const aRows = assertionRows();
const aOut = assertions.map((r, i) => ({ ...r, id: aRows[i][0], expect: aRows[i][1], label: aRows[i][2] }));
const failuresA = aOut.filter((r) => (r.expect === '红' ? !r.red : r.red));

const out = { matrix, assertions: aOut, failuresMatrix: failuresM.map((r) => r.id), failuresAssertions: failuresA.map((r) => r.id) };
const jsonPath = process.argv[3];
if (jsonPath) writeFileSync(jsonPath, JSON.stringify(out, null, 2));

console.log('== V2 等价矩阵（18，期望全红）==');
for (const r of matrix) console.log(`${r.red ? 'RED  ' : 'GREEN'}  ${r.id.padEnd(12)} ${r.shown}  cats=${r.cats.join(',') || '-'}`);
console.log(`矩阵：${matrix.length - failuresM.length}/${matrix.length} RED`);
console.log('\n== V6 等价断言集（21 + 4 补充）==');
for (const r of aOut) {
  const ok = r.expect === '红' ? r.red : !r.red;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${r.id}  期望${r.expect}  实得${r.red ? '红' : '绿'}  ${r.label}  cats=${r.cats.join(',') || '-'}`);
}
console.log(`断言：${aOut.length - failuresA.length}/${aOut.length} PASS`);
console.log(`\nFAIL_MATRIX=${failuresM.map((r) => r.id).join(',') || 'none'}`);
console.log(`FAIL_ASSERT=${failuresA.map((r) => r.id).join(',') || 'none'}`);
process.exit(failuresM.length + failuresA.length === 0 ? 0 : 1);
