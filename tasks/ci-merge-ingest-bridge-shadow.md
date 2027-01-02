phase: blue
# ci-merge-ingest-bridge 影子对账段 (D1/D2 shadow)
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
then_hash: a71519242c0ef8d125eeb1933c4df3822b656f190bb75e238502e3f9ac6c20a1
scenario_author: main-20270102
executor: shadow-20270102
change_kind: infra
scenario_ref: scenarios/ci-merge-ingest-bridge.scenarios.json
scenario_count=8 追溯=8/8 (bdd-trace.json 由 CI 产出, 数字不手填)
example_mapping: {"rules": ["ci.ok才标绿", "judge不进broker"], "examples": ["ingest零差"], "open_questions": []}
红卡=0, 可进绿。
true_row_keywords: ["ci_merge_ingest_event", "gate_events", "ci_probe"]

背景: 蓝已落 feature-agent-pi 9b9ab8f8 (ci_merge_ingest.py 171行 sha256
c4866934, 冻结测 sha256 73b1f4bb 8/8, rgb red53292588613/green53293175339/
blue53293565586)。本段=keeper影子接线对账零差: 用真实 envelope 样本
(2027-01-02 keeper 现判口径: ci.ok=true 且 head 对齐才绿, 其余红,
workflow success 不算绿) 喂 CiMergeIngest.keeper_tick 影子并行判,
与 keeper 现判逐项对账, 差分须 0; 回滚口径=keeper ci_probe 为准不变。
禁改测、禁改 scenarios、禁改 ci_merge_ingest.py 行为。

真实样本 (row_id, head_sha, ci_ok, keeper_verdict):
1. dash-actions-single-field, aa0d974e55a5, true, green
2. db-hub-bridge, a04dedb0fa48, false, red
3. pipeline-gate-events-wire, 9321802824d9, UNKNOWN, red
4. gate-events-bridge-table, 0321c3f96de8, true, green
5. db-hub-data-api, 637488c907f0, UNKNOWN, red
6. provider-fallback, a7c2db8ba1a9, true, green
7. pipeline-merge-queue, 0d65d3daeec4, true, green
8. ci-merge-ingest-bridge, 9b9ab8f8dcba, null, red
另重复样本1一次 (同 input_hash) 验去重: 样本数仍 8、差分 0。
expected_head_sha=head_sha (envelope 记录对齐); ci_ok UNKNOWN/null 传 None;
input_hash=sha256(row_id+head_sha) 前16位; source=keeper。

任务: 新建 scripts/session_actions/ci_merge_ingest/shadow_reconcile.py
(影子对账入口, 样本表内嵌注明来源 envelope 文件名口径), 运行打印
render_line() 一行 + shadow_compare() 差分 + promote_ready(min_samples=3);
断言 samples=8 diffs=0 promote_ready=True, 不满足 rc!=0。
新文件须 git add -N 否则 patch 丢失 untracked。
自验: python3 scripts/session_actions/ci_merge_ingest/shadow_reconcile.py rc0
且 python3 -m unittest discover -s scripts/session_actions/ci_merge_ingest -v 8/8。
回执贴两命令输出、render_line 原文、samples/diffs 数值。
envelope 带 change_kind=infra+test_types integration/acceptance/regression+
coverage S1-S8+true_row_keywords, diff/mutation/property UNKNOWN 不编造,
ci.ok 不冒充 (session workflow 非 green-gate)。
