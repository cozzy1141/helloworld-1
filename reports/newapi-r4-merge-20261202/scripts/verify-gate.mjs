#!/usr/bin/env node
// V2/V5 门禁：对单侧整链结果 + package.json 做账法断言（可被消融反向击穿）。
// 用法: node verify-gate.mjs <tree> <chain.json> <expect_segs>
// 退出码 0=GREEN 1=RED
import { readFileSync } from 'node:fs';
import path from 'node:path';

const [, , tree, chainPath, expectArg] = process.argv;
const EXPECT = Number(expectArg);
const R4 = ['node tests/test_respdir_registry.mjs', 'node tests/test_responses_input_file.mjs', 'node tests/test_reasoning_effort.mjs'];
const RES = JSON.parse(readFileSync(chainPath, 'utf8'));
const segs = String(JSON.parse(readFileSync(path.join(tree, 'package.json'), 'utf8')).scripts['test:unit'])
  .split('&&').map((s) => s.trim()).filter(Boolean);

const checks = [];
const ck = (id, d, ok, detail) => checks.push({ id, d, ok, detail });

ck('G1', `段数 == ${EXPECT}`, segs.length === EXPECT && RES.segs === EXPECT, `pkg=${segs.length} run=${RES.segs}`);
const pos = R4.map((c) => segs.indexOf(c) + 1);
const tailOk = pos[0] > 0 && pos.every((p, i) => p === pos[0] + i) && pos[0] === EXPECT - 2;
ck('G2', 'R4 三段位于链尾连续 3 段（③④⑥）', tailOk, `段号=${JSON.stringify(pos)}`);
ck('G3', '账法配平 PASS+FAIL+SKIP==段数', RES.ledger.PASS + RES.ledger.FAIL + RES.ledger.SKIP === RES.segs, JSON.stringify(RES.ledger));
ck('G4', 'FAIL 集为空', RES.fail_set.length === 0, JSON.stringify(RES.fail_set));
ck('G5', 'SKIP 集恰为 {115}（不计 PASS）', JSON.stringify(RES.skip_set) === JSON.stringify([115]) && !RES.pass_set.includes(115), `skip=${JSON.stringify(RES.skip_set)} pass115=${RES.pass_set.includes(115)}`);
// 预登记的环境缺口自跳过段（无活服务时 rc=0 + SKIP 行）：63/119/121。允许存在，但不计入严格 PASS；
// 任何预登记集合之外的内部 skip => RED（禁 skip 洗成 PASS）。
const ALLOWED_INTERNAL = [63, 119, 121];
const isk = [...new Set(RES.internal_skip.map((x) => x.seg))].sort((a, b) => a - b);
ck('G6', '内部 skip ⊆ 预登记 {63,119,121}（禁新 skip 洗成 PASS）', isk.every((s) => ALLOWED_INTERNAL.includes(s)), JSON.stringify(RES.internal_skip));
ck('G6b', '严格口径 PASS == 段数-1(段115)-预登记内部skip数', RES.ledger.PASS - isk.length === EXPECT - 1 - ALLOWED_INTERNAL.length, `rc口径PASS=${RES.ledger.PASS} 内部skip=${JSON.stringify(isk)} 严格PASS=${RES.ledger.PASS - isk.length} 期望=${EXPECT - 1 - ALLOWED_INTERNAL.length}`);
const r4rc = pos.map((p) => RES.rows.find((r) => r.seg === p)?.rc);
ck('G7', 'R4 三段真跑 rc==0', r4rc.every((rc) => rc === 0), `rc=${JSON.stringify(r4rc)}`);
// 公共段 rc 向量必须与实测结果一致（防篡改/吞错）
const vecOk = RES.rc_vector.length === RES.segs && RES.rc_vector.every((rc, i) => rc === (RES.rows[i]?.rc ?? NaN));
ck('G8', 'rc_vector 与逐段行一致', vecOk, vecOk ? 'consistent' : 'mismatch');

const green = checks.every((c) => c.ok);
for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'} ${c.id} ${c.d} :: ${c.detail}`);
console.log(`RESULT: ${green ? 'GREEN' : 'RED'}`);
process.exit(green ? 0 : 1);
