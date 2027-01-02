phase: green
# pipeline-merge-queue green段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=deploy 必需类 integration/acceptance/regression
then_hash: 200bc3a079aaf50dcae5be50a75bf2cbcc8f839cad99c54f0d249e286c74ef81
scenario_author: main-20270102
executor: f8a43d32
change_kind: deploy
scenario_ref: scenarios/pipeline-merge-queue.scenarios.json
scenario_count=8 追溯=0/0 (bdd-trace.json 由 CI 产出, 数字不手填)
example_mapping: {"rules": ["同trunk串行", "毒候选踢出不堵队", "合并事件逐发落持久面"], "examples": ["两feat并发绿串行合并", "毒候选回红其余继续"], "open_questions": []}
红卡=0, 可进绿。
true_row_keywords: ["pipeline_merged", "merge_queue", "gate_events"]

背景: 红段已冻结 (run 53277994468, 8 用例全断言红
"merge_queue not implemented")。红测文件
scripts/session_actions/merge_queue/test_merge_queue.py
sha256 ec4a80b07043a898cb1e697fdf51dafcb96cdce38e6bb242c0e677c3766af023
在本分支, Then 冻结, 绿段禁改测、禁改 scenarios、禁改任务书。

任务: 只创建 scripts/session_actions/merge_queue/merge_queue.py
一个实现文件, 最小实现使 8 测全绿 (MergeQueue/Candidate 及测中
用到的全部接口: decide/manual_merge/render_queue/disable/enable/
register_source/unregister_source/event_sink 等, 以测文件为准)。
不做 SSH secret/GitHub merge queue/自托管 runner/全自动 enable;
生产接线 (keeper auto_merge + dash) 是 successor, 本段只做队列
判定契约实现。
写完运行
python3 -m unittest discover -s scripts/session_actions/merge_queue -v
预期 8 测全过, 回复列每测结果。必须执行
git add -N scripts/session_actions/merge_queue/merge_queue.py
使新文件进 git diff patch (runner 只收 git diff, untracked 会丢),
并贴 git diff --stat。不要改其他任何文件。
