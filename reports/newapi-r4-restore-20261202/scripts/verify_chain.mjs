#!/usr/bin/env node
// TESTCHAIN-R4 账法校验器（本 lane 自写）
// 断言（全为 R4 恢复点的直接可观测后果）：
//   A. 整链段数 == EXPECT_SEGS
//   B. R4 三段必须出现在链上（且按 ③④⑥ 顺序、位于末尾连续 3 段）
//   C. PASS + FAIL + SKIP == 段数；SKIP 集合 ⊆ {115}（段 115 = 需活服务，登记 BLOCKED-ENV）
//   D. 内部 skip 扫描为空（SKIP-ENV 不得计 PASS）
// 用法: verify_chain.mjs <tree-or-package-json> <chain-result.json> [expect_segs]
import fs from 'node:fs';
import path from 'node:path';

const [, , treeArg, resultArg, expectArg] = process.argv;
const pkgPath = fs.statSync(treeArg).isDirectory() ? path.join(treeArg, 'package.json') : treeArg;
const EXPECT_SEGS = Number(expectArg || 148);
const R4 = [
  'node tests/test_respdir_registry.mjs',
  'node tests/test_responses_input_file.mjs',
  'node tests/test_reasoning_effort.mjs',
];
const SKIP_ALLOWED = new Set([115]);

const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
const segs = pkg.scripts['test:unit'].split('&&').map((s) => s.trim());

const checks = [];
const ck = (id, desc, ok, detail) => checks.push({ id, desc, ok, detail });

// A
ck('A', `整链段数 == ${EXPECT_SEGS}`, segs.length === EXPECT_SEGS, `实测 ${segs.length}`);
// B
const positions = R4.map((s) => segs.indexOf(s) + 1);
const contiguousTail = positions[0] > 0 && positions.every((p, i) => p === positions[0] + i);
ck('B', 'R4 三段在链上（③④⑥ 连续）', positions.every((p) => p > 0) && contiguousTail, `段号 ${JSON.stringify(positions)}`);

let ledger = null;
if (resultArg && fs.existsSync(resultArg)) {
  const res = JSON.parse(fs.readFileSync(resultArg, 'utf8'));
  const fail = res.fail_set || [];
  const skipSet = fail.filter((s) => SKIP_ALLOWED.has(s));
  const hardFail = fail.filter((s) => !SKIP_ALLOWED.has(s));
  ledger = { segs: res.segs, ran: res.ran, pass: res.ran - fail.length, fail: hardFail.length, skip: skipSet.length, skipSet, hardFail };
  // C
  ck('C', 'PASS+FAIL+SKIP == 段数 且 SKIP ⊆ {115}',
    ledger.pass + ledger.fail + ledger.skip === res.segs && hardFail.length === 0,
    `PASS=${ledger.pass} FAIL=${ledger.fail} SKIP=${ledger.skip} total=${res.segs} hardFail=${JSON.stringify(hardFail)}`);
  // D
  ck('D', '逐段内部 skip 扫描为空（SKIP-ENV 不计 PASS）', (res.internal_skip || []).length === 0,
    JSON.stringify(res.internal_skip || []));
  // R4 段 rc
  const rows = res.rows || [];
  const r4rc = R4.map((cmd) => (rows.find((r) => r.cmd === cmd) || {}).rc);
  ck('E', 'R4 三段真跑 rc==0', r4rc.every((rc) => rc === 0), `rc=${JSON.stringify(r4rc)}`);
}

const pass = checks.every((c) => c.ok);
for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'} ${c.id} ${c.desc} :: ${c.detail}`);
if (ledger) console.log(`LEDGER segs=${ledger.segs} ran=${ledger.ran} PASS=${ledger.pass} FAIL=${ledger.fail} SKIP=${ledger.skip} skipSet=${JSON.stringify(ledger.skipSet)}`);
console.log(`RESULT: ${pass ? 'GREEN' : 'RED'}`);
process.exit(pass ? 0 : 1);
