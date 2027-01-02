phase: blue
# pipeline-merge-queue blue段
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
红卡=0, 可进蓝。
true_row_keywords: ["pipeline_merged", "merge_queue", "gate_events"]

背景: 绿段已过 (run 53278735396, 8/8 ok, merge_queue.py 152 行
已落本分支)。红测 test_merge_queue.py sha256
ec4a80b07043a898cb1e697fdf51dafcb96cdce38e6bb242c0e677c3766af023
冻结, 蓝段禁改测、禁改 scenarios、禁改任务书。

任务: 只重构 scripts/session_actions/merge_queue/merge_queue.py
一个文件, 更优实现: 删冗余/合并重复分支/简化状态表达, 行为不变,
8 测全绿。若确无可重构处, 回复明示 no_blue 理由且不改文件。
写完运行
python3 -m unittest discover -s scripts/session_actions/merge_queue -v
预期 8 测全过, 回复列每测结果 + 重构前后行数。贴 git diff --stat
(runner 只收 git diff)。不要改其他任何文件。
