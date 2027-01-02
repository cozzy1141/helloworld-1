phase: red
# bdd-machine-keeper-20270102 red段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
scenarios指针: scenarios/bdd-machine-keeper-20270102.scenarios.json
then_hash: 94c61f25fe381968cd2fc99b151cb1964aff4ed7fae54f933f9e96b4ebc2268a
scenario_author: main-20270102 (author!=owner 71218240, 盲写step)
scenario_count=8 追溯=0/0 (bdd-trace.json 由 CI 产出, 数字不手填)
example_mapping: {"rules": ["三数缺一不派"], "examples": ["bound<total R13"], "open_questions": []}
红卡=0, 可进红。

背景: 四件已本地落地 keeper.py sha256 975c1e04 + receipt_validator.py
sha256 4eb1efcc (本地 keeper 代码不在本仓), 契约 bdd-trace-contract-20270102.md
sha e4292771, 本地红测 test_bdd_machine_20270102.py sha256 37d2ce84
首跑 2fail+7error 后 9/9 绿。keeper 2027-01-02 16:20 tick 真行:
BDD门 checked=1 anchored=1 trace=0/0 scenario_count=8 exempt=10 blocked=[]
migrated=20。本段在 Actions 侧冻结同口径红测, 场景表只带指针不带全文散文。

任务: 只创建 scripts/session_actions/bdd_machine/test_bdd_machine.py 一个测试文件,
用 unittest, sys.path 插入本目录后
from bdd_machine import compute_then_hash, bdd_gate, migrate_exempt, pkg_pointer
断言口径 (Then 冻结, 绿/蓝禁改测):
- compute_then_hash 规范算法: 对 [{id,kind,then}] (then strip) 做
  sha256(json.dumps(...,ensure_ascii=False,sort_keys=True,separators=(",",":")));
  同输入同 hash, then 改一字 hash 变, then 首尾空白不影响
- bdd_gate(row) 三数门: row 带 scenario_ref+then_hash 对锚+
  bdd{scenario_count:8,trace_bound:8,trace_total:8}+scenario_author!=owner
  -> {"ok": True, "codes": []};
  trace_bound<trace_total -> ok=False 且 codes 含 "R13";
  scenario_count=0 -> codes 含 "R13";
  scenario_author==owner 或缺失 -> codes 含 "R13";
  then_hash 与 scenarios 复算不一致 -> codes 含 "R11"
- bdd_gate 豁免: row 无 scenario_ref 但 bdd_exempt_until="2027-01-05",
  today="2027-01-02" -> ok=True 且 exempt=True;
  today="2027-01-06" (过期) -> ok=False codes 含 "R13"
- migrate_exempt(rows, today="2027-01-02"): 蓝/红/ready 无指针行被标
  bdd_exempt_until="2027-01-05" 并返回被迁移 id 列表;
  已有 scenario_ref 行不标; bdd_no_exempt=True 新行不标
- pkg_pointer(row): 返回文本含 scenario_ref 指针+then_hash 前缀+scenario_count,
  不含 scenarios 全文 Then 散文
禁创建/修改任何实现文件。写完运行
python3 -m unittest discover -s scripts/session_actions/bdd_machine
预期失败 (bdd_machine.py 不存在), 在回复中列冻结清单+失败名单。不要改其他文件。

scenarios全文 (runner P0-4 任务书门要求随包; 指针为仓内契约路径):
| S1 | happy | 行带scenario_ref+then_hash对锚+追溯8/8+count8+author!=owner | bdd_gate判定+派发 | 门过,包带指针不带全文 |
| S2 | boundary | 存量行exempt至2027-01-05;过期2027-01-06 | bdd_gate判定 | 豁免期不卡在飞,过期拦派R13 |
| S3 | error | Then无绑定/count=0/author=owner/锚不对 | bdd_gate判定 | R13/R11拦 |
| S4 | wiring | keeper tick/harvest/validator | 真入口 | tick三数进一行,harvest同步bdd,validator R13 |
| S5 | regression | 红卡门/缺类R13/基线4红 | 全套回归 | 口径保留,基线不变 |
| S6 | behavior | owner看keeper一行 | 阅读一行 | 可指认BDD门三数 |
| S7 | lifecycle | lifecycle自动建行 | tick扫描 | 带指针+author!=owner |
| S8 | presentation | 派发包呈现 | 阅读包文 | 无scenarios全文散文 |
