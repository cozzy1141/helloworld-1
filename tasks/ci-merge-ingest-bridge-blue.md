phase: blue
# ci-merge-ingest-bridge blue段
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
executor: f8a43d32
change_kind: infra
scenario_ref: scenarios/ci-merge-ingest-bridge.scenarios.json
scenario_count=8 追溯=8/8 (bdd-trace.json 由 CI 产出, 数字不手填)
example_mapping: {"rules": ["ci.ok才标绿", "judge不进broker"], "examples": ["ingest零差"], "open_questions": []}
红卡=0, 可进绿。
true_row_keywords: ["ci_merge_ingest_event", "gate_events", "ci_probe"]

背景: 红段已冻结 scripts/session_actions/ci_merge_ingest/test_ci_merge_ingest.py
(585行 sha256 73b1f4bb, run 53292588613 8/8断言红)。CI/merge 结果入
bridge ingest: ci_probe/auto_merge 判读事件化入 gate_events, D1/D2 影子期
并行, 退出=ingest 事件与 keeper 现判零差, 回滚=keeper ci_probe 为准。
rules: ci.ok 才标绿 (workflow run success 不算绿), judge 不进 broker。

任务: 只创建 scripts/session_actions/ci_merge_ingest/ci_merge_ingest.py
一个实现文件, 最小实现过冻结红测 8/8。禁改测、禁改 scenarios、禁改任务书。
新文件须 git add -N 否则 patch 丢失 untracked 文件。
实现口径以红测断言为准 (Then 冻结): CiMergeIngest/CiObservation,
ingest/shadow_compare/promote_ready/keeper_tick/legacy_harvest/render_line
等红测引用的全部符号与语义 (ci.ok才绿/head对齐/input_hash去重/
bridge_down回退/conflict_queue/broker红线拒判/空态中性禁Error)。
自验: python3 -m unittest discover -s scripts/session_actions/ci_merge_ingest -v
须 8/8 ok, 回执贴结果。envelope 带 change_kind=infra+
test_types integration/acceptance/regression+coverage S1-S8+
true_row_keywords, diff/mutation/property UNKNOWN 不编造。

蓝段追加: 绿实现已落分支 (ci_merge_ingest.py 188行, run 53293175339 8/8)。
蓝只重构 ci_merge_ingest.py 为更优实现 (删冗余/合并/简化, 行为不变),
测一字不改, 8/8 仍绿; 无可重构则明示 no_blue 并保持文件不变自验 8/8。
