phase: blue
# keeper-simple-20270102 blue段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
then_hash: 2f1fa3bc404e928bb6ebd86f86810e543e709525bde5aca2806d3454d4cd2804
scenarios指针: scenarios/keeper-simple-20270102.scenarios.json scenario_count=8
bdd-trace: rules=[keeper只发SEND抄REPORT] examples=[main包FORWARD]

任务: 蓝段重构。绿段已落地 keeper_simple.py (commit 9bf85b8ce, run 53283700636)。
只重构实现 (删冗余/合并/简化/table-driven), 冻结测一字不改, 跑绿段同一测试命令全绿。
若 helpers 已最小无可重构, 明示 no_blue 理由并复跑测试证绿。不要改其他文件。
