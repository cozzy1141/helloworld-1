phase: red
# bdd-threegate-keeper-20270102 red段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
scenarios指针: scenarios/bdd-threegate-keeper-20270102.scenarios.json
then_hash: 3e3e59132fb47d4650a593b94b220c75ee621de0ed5bfada349c60bd61de841b
scenario_author: main-20270102 (author!=owner 71218240, 盲写step)
scenario_count=8 追溯=0/0 (bdd-trace.json 由 CI 产出, 数字不手填)
example_mapping: {"rules": ["入口只判一次", "追溯只在出口判R15"], "examples": ["红行0/0可派绿", "共用断言不计bound"], "open_questions": []}
红卡=0, 可进红。

背景: 三门压缩已本地落地 keeper.py sha ce6828e2 + receipt_validator.py
sha 03f42078 (本地 keeper 代码不在本仓), 契约 bdd-trace-contract-20270102.md
sha 102618d9, 本地测 test_bdd_machine_20270102.py 13/13。keeper 2027-01-02
16:36 tick 真行: BDD门入口2/2 出口0/0 豁免16 拦0。本段在 Actions 侧冻结
同口径红测。

任务: 只创建 scripts/session_actions/bdd_threegate/test_bdd_threegate.py 一个
测试文件, 用 unittest, sys.path 插入本目录后
from bdd_threegate import gate, anchor_regress, effective_bound
断言口径 (Then 冻结, 绿/蓝禁改测):
- gate(row, "ready->red"): row 带 scenario_ref+scenario_author!=owner+
  kinds 含八类+example_mapping open_questions=[] -> {"ok": True, "codes": []};
  缺 scenario_ref -> ok=False codes 含 "R13"; author==owner -> R13;
  kinds 缺 behavior -> R13; open_questions 非空(红卡>0) -> R13
- gate(row, "red->green"): 红行 bdd trace 0/0 -> ok=True (死锁修复, 追溯不在此判)
- gate(row, "green->blue"): trace_bound=trace_total=8 且 diff_pct>=80 -> ok=True;
  bound<total -> codes 含 "R15"; bound=total=0 -> R15; diff_pct<80 -> R13
- gate(row, "blue->done"): bindings 含 S6/S8 且 status="pass" -> ok=True;
  S6 绑定 status!="pass" 或缺 S6 -> codes 含 "R15"
- gate 豁免: row 无 scenario_ref 但 bdd_exempt_until="2027-01-05",
  today="2027-01-02" -> ok=True exempt=True; today="2027-01-06" 过期 ready->red -> R13
- anchor_regress(row, envelope_then_hash): 行在绿/蓝且锚不一致 -> True (自动回红);
  锚一致 -> False; 行在红锚不一致 -> False
- effective_bound(bindings): 多 Then 共用同一断言点(file,line,name)只计 1;
  唯一断言点数即有效 bound
禁创建/修改任何实现文件。写完运行
python3 -m unittest discover -s scripts/session_actions/bdd_threegate
预期失败 (bdd_threegate.py 不存在), 在回复中列冻结清单+失败名单。不要改其他文件。

scenarios全文 (runner P0-4 任务书门要求随包; 指针为仓内契约路径):
| S1 | happy | g | w | 入口四条件齐过,出口bound=total且diff>=80过 |
| S2 | boundary | g | w | 存量exempt至2027-01-05三门全免,过期入口拦 |
| S3 | error | g | w | 入口缺ref/author=owner/缺类/红卡R13,出口bound<total R15 |
| S4 | wiring | g | w | tick只拦ready入口与绿出口,一行三数拦清单带门名 |
| S5 | regression | g | w | 死锁回归红行0/0可派绿;改场景then_hash变自动回红 |
| S6 | behavior | g | w | keeper一行可指认入口x/y出口bound/total豁免拦门名 |
| S7 | lifecycle | g | w | lifecycle自动建行带指针author!=owner入口过 |
| S8 | presentation | g | w | 包带指针不带全文;蓝->done须S6/S8绑定pass |
