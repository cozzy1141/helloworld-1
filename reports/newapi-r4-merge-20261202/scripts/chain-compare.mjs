#!/usr/bin/env node
// 双侧账法比对（V2）：被测 148 段 vs 主头 145 段。
// 断言：
//  A 段数 148 / 145
//  B 公共段（1..145）命令序列逐段相同
//  C 公共段 rc 向量逐段相同（SKIP 段 115 单列，不计 PASS）
//  D FAIL 集对称差为空（双方均不含段 115）
//  E PASS+FAIL+SKIP == 段数（各侧）
//  F 内部 skip 扫描为空（SKIP-ENV 不得计 PASS）
// 用法: node chain-compare.mjs <under.json> <mainpin.json>
import { readFileSync } from 'node:fs';

const [, , aPath, bPath] = process.argv;
const A = JSON.parse(readFileSync(aPath, 'utf8')); // under 148
const B = JSON.parse(readFileSync(bPath, 'utf8')); // mainpin 145
const checks = [];
const ck = (id, desc, ok, detail) => { checks.push({ id, desc, ok, detail }); };

const N_COMMON = Math.min(A.segs, B.segs);
ck('A', '段数：被测 148 / 主头 145', A.segs === 148 && B.segs === 145, `under=${A.segs} mainpin=${B.segs}`);

const cmdsA = A.rows.map((r) => r.cmd);
const cmdsB = B.rows.map((r) => r.cmd);
const cmdDiff = [];
for (let i = 0; i < N_COMMON; i++) if (cmdsA[i] !== cmdsB[i]) cmdDiff.push({ seg: i + 1, under: cmdsA[i], mainpin: cmdsB[i] });
ck('B', `公共段(1..${N_COMMON})命令序列逐段相同`, cmdDiff.length === 0, cmdDiff.length ? JSON.stringify(cmdDiff.slice(0, 5)) : 'identical');

const rcA = A.rc_vector; const rcB = B.rc_vector;
const rcDiff = [];
for (let i = 0; i < N_COMMON; i++) if (i + 1 !== 115 && rcA[i] !== rcB[i]) rcDiff.push({ seg: i + 1, under: rcA[i], mainpin: rcB[i] });
ck('C', '公共段 rc 向量逐段相同（段 115 单列）', rcDiff.length === 0, rcDiff.length ? JSON.stringify(rcDiff.slice(0, 5)) : `seg115: under rc=${rcA[114]} mainpin rc=${rcB[114]} (SKIP-ENV)`);

const failA = new Set(A.fail_set); const failB = new Set(B.fail_set);
const sym = [...[...failA].filter((s) => !failB.has(s)).map((s) => ({ side: 'under', seg: s })), ...[...failB].filter((s) => !failA.has(s)).map((s) => ({ side: 'mainpin', seg: s }))];
ck('D', 'FAIL 集对称差为空', sym.length === 0, sym.length ? JSON.stringify(sym) : `under=${JSON.stringify([...failA])} mainpin=${JSON.stringify([...failB])}`);

const ledgerOk = (X) => X.ledger.PASS + X.ledger.FAIL + X.ledger.SKIP === X.segs && X.ledger.total === X.segs;
ck('E', 'PASS+FAIL+SKIP == 段数（双侧）', ledgerOk(A) && ledgerOk(B), `under=${JSON.stringify(A.ledger)} mainpin=${JSON.stringify(B.ledger)}`);

// 内部 skip：实测双侧各有 3 段「无活服务时自跳过但 rc=0」（63 BILLING_E2E / 119 GAP032 / 121 GAP033）。
// 口径：预登记允许集 = {63,119,121}；双侧必须同集；新出现的内部 skip 一律 RED（禁 skip 洗成 PASS）。
const ALLOWED_INTERNAL = [63, 119, 121];
const iskA = [...new Set(A.internal_skip.map((x) => x.seg))].sort((x, y) => x - y);
const iskB = [...new Set(B.internal_skip.map((x) => x.seg))].sort((x, y) => x - y);
const subset = (X) => X.every((s) => ALLOWED_INTERNAL.includes(s));
ck('F', '内部 skip 段集 = 预登记 {63,119,121} 且双侧相同', subset(iskA) && subset(iskB) && JSON.stringify(iskA) === JSON.stringify(iskB), `under=${JSON.stringify(iskA)} mainpin=${JSON.stringify(iskB)}`);
const strictA = A.ledger.PASS - iskA.length, strictB = B.ledger.PASS - iskB.length;
ck('H', '严格口径 PASS（扣内部 skip；SKIP 不计 PASS）', strictA === 144 && strictB === 141, `under=${strictA}/148 mainpin=${strictB}/145（rc口径 ${A.ledger.PASS}/${B.ledger.PASS}）`);
ck('G', '段 115 双方均不计 PASS', A.pass_set.includes(115) === false && B.pass_set.includes(115) === false, `under_pass115=${A.pass_set.includes(115)} mainpin_pass115=${B.pass_set.includes(115)}`);

const pass = checks.every((c) => c.ok);
for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'} ${c.id} ${c.desc} :: ${c.detail}`);
console.log(`RESULT: ${pass ? 'GREEN' : 'RED'}`);
process.exit(pass ? 0 : 1);
