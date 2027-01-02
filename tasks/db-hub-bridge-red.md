phase: red
# db-hub-bridge red: 冻结测已落仓, 只跑测列失败名单
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=api+infra 必需类 单元/集成/契约/验收/回归
then_hash: 509ca7e7d17a384604daf8b68de8aa32ca74b8bbd1de9dd5301618202fd1455e
scenarios指针: scenarios/db-hub-bridge.scenarios.json
bdd-trace: S1-S8
任务(red只写测+失败名单,禁改Then,禁写实现): 冻结测 scripts/db_hub_bridge/test_db_hub.py
sha256 4a5c1b7c1052c2f3ae4dcf8f4b4fcc92363bb26110bfc1364ce0a6806fa28bc9 已在仓内。
运行 python3 -m unittest discover -s scripts/db_hub_bridge -v, 确认因 db_hub 模块缺失全红,
逐条列 S1-S8 失败名单。不要创建 db_hub.py, 不要改测。
true_row_keywords: db_hub_migrated,data_append_ok,data_backpressure_429,litestream_restore_ok
