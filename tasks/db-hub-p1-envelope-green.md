phase: green
# db-hub-p1-envelope green段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
then_hash: 071cbabb0e2406c818b05df4dc7f709625f855943b56f3b5099acfc28cf76298
scenarios指针: scenarios/db-hub-p1-envelope.scenarios.json scenario_count=8
example_mapping: rules=[游标幂等不重计, 整包zstd跨文件字典, 畸形隔离不入表] examples=[日增501触发告警, 重复收割不重计] open_questions=[] 红卡=0
红段: run 53282248115 verdict=红 9 tests FAILED errors=9 (envelope_cursor 不存在)
冻结测: scripts/db_hub/test_envelope_cursor.py sha256=e3699633916b22d8facbebdd4098164286b6dc30fac403538dc28313d99346a7 已随本commit入仓, 禁改一字。
场景表全文 (执行者不改Then): 见 scenarios/db-hub-p1-envelope.scenarios.json S1-S8
(happy/boundary/error/wiring/regression/behavior/lifecycle/presentation)。

任务: 只创建 scripts/db_hub/envelope_cursor.py 实现, 使冻结测全绿:
- harvest(files, cursor) -> {inserted, quarantined, cursor, alert, keyword}:
  非dict/缺fingerprint 畸形隔离计数不入cursor; 已在cursor或同批重复不重计;
  cursor 返回 list 单调不回退; 新入库>500 alert=True 否则False;
  keyword="envelope_cursor_harvest"。
- reconcile(file_counts, db_counts) -> candidate/applied/unknown/skipped/mismatch/gate_events 六维差值(file-db), 缺键按0。
- bundle_zstd(files)/unbundle_zstd(data): 整包 JSON+zstd 往返一致 (含空批非空bytes);
  zstd 优先 stdlib compression.zstd (py3.14), 次选 zstandard 模块, 都无则 ImportError 明示, 禁假压缩。
禁改测试/scenarios/tasks。写完运行 python3 -m unittest discover -s scripts/db_hub -v
须 9 tests OK, 回复贴结果。真行关键词: envelope_cursor_harvest
