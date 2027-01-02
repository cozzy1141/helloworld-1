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
then_hash: 86dca280001f9067a01a5902591222605ca3fb5a208671ed3d7e8053fc99ad12
then_hash注: keeper _kt_then_hash 规范(id/kind/then.strip, sort_keys compact)复算全64hex,
与 task-table 锚 86dca280001f 前缀一致; 红任务书曾用全文hash 071cbabb... 非规范锚, 以本值为准, 执行者不改Then。
scenarios指针: scenarios/db-hub-p1-envelope.scenarios.json scenario_count=8 author=main-20270102
example_mapping: rules=['游标幂等不重计','整包zstd跨文件字典','畸形隔离不入表'] examples=['日增501触发告警','重复收割不重计'] open_questions=[] 红卡=0
bdd-trace: S1 happy->test_harvest_incremental_cursor_keyword_and_zero_drift; S2 boundary->test_harvest_daily_boundary_500_501_and_empty_delta; S3 error->test_harvest_quarantine_isolation_and_idempotent_replay; S4 wiring->test_harvest_result_shape_supports_keeper_db_segment; S5 regression->test_legacy_replay_same_batch_matches_cursor_without_reapply; S6 behavior->test_harvest_result_shape_supports_keeper_db_segment; S7 lifecycle->test_cursor_lifecycle_restore_resumes_without_gap_or_duplicate; S8 presentation->test_expected_empty_is_neutral_and_alert_only_on_overlimit; 另 test_reconcile_six_dimensions_all_equal_and_missing_keys_zero, test_bundle_unbundle_zstd_roundtrip_nonempty
true_row_keywords: [envelope_cursor_harvest]

红判: run 53282248115 artifact session-db-hub-p1-envelope-red-red verdict=红,
9测 FAILED errors=9 (ModuleNotFoundError: envelope_cursor), 冻结测
scripts/db_hub/test_envelope_cursor.py sha256 e3699633916b22d8facbebdd4098164286b6dc30fac403538dc28313d99346a7
已落 feature-agent-test 同路径。绿段禁改测 (一字不改, 改测=打回)。

任务: 最小实现 scripts/db_hub/envelope_cursor.py 使冻结9测全绿:
- harvest(files, cursor) 入库计数对账零差, evidence keyword envelope_cursor_harvest, 游标单调;
- 日增>500 超限告警, 空增量游标不回退, 流量预算口径按测;
- 畸形隔离点名不入表, 重复指纹幂等不重计;
- reconcile 六维对账, bundle/unbundle zstd 跨文件字典往返;
- keeper DB段结果形, lifecycle 停用恢复游标续收不重不漏, 预期空态中性仅超限告警。
跑 python3 -m unittest scripts.db_hub.test_envelope_cursor (或 discover) 全绿后
推 feat/db-hub-p1-envelope-20270102 分支开 PR 到 feature-bridge, envelope 带
then_hash+rgb(red=53282248115,green=本run)+head_sha+ci.ok (green-gate 实证, 不自称绿)。
生产真行 (evidence_events envelope_cursor_harvest L2+L3) 部署后另判, 本段不冒充 done。
