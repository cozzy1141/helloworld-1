phase: red
# ci-merge-ingest-bridge red段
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
scenario_count=8 追溯=0/0 (bdd-trace.json 由 CI 产出, 数字不手填)
example_mapping: {"rules": ["ci.ok才标绿", "judge不进broker"], "examples": ["ingest零差"], "open_questions": []}
红卡=0, 可进红。
true_row_keywords: ["ci_merge_ingest_event", "gate_events", "ci_probe"]

背景: CI/merge 结果入 bridge ingest: ci_probe/auto_merge 判读事件化入
gate_events, D1/D2 影子期并行, 退出=ingest 事件与 keeper 现判零差,
回滚=keeper ci_probe 为准。rules: ci.ok 才标绿 (workflow run success
不算绿), judge 不进 broker (broker 只传输/鉴权, 不判读)。
生产 caller 是 keeper tick (本地 keeper.py 不在本仓; 本段在 Actions 侧
冻结 ingest 判定契约红测, 绿段实现后由 keeper 接线影子对账)。
真行证据面红阶段定死: evidence_events/gate_events 持久 DB 行含
ci_merge_ingest_event 关键词 (禁容器 stdout), keeper 一行文本断言;
200/healthy 单独不算 PASS。

任务: 只创建 scripts/session_actions/ci_merge_ingest/test_ci_merge_ingest.py
一个测试文件, 用 unittest, sys.path 插入本目录后
from ci_merge_ingest import CiMergeIngest, CiObservation
导入失败时不得 collection error: 用 try/except 包导入, 缺失时每个用例
以断言失败报 "ci_merge_ingest not implemented" (断言红非编译红)。
CiObservation 字段: row_id, run_id, head_sha, expected_head_sha,
ci_ok (True/False/None), workflow_conclusion, keeper_verdict,
input_hash, source (默认 "keeper")。
断言口径 (Then 冻结, 绿/蓝禁改测):
- S1 happy: ingest 一条 ci_ok=True 且 head_sha==expected 的观测 ->
  verdict green; shadow_compare() 与 keeper_verdict 逐项零差
  (diffs=[]); events 含一条 ci_merge_ingest_event (字段含
  row_id/run_id/head_sha/verdict); ci_ok=None 但
  workflow_conclusion="success" 时 verdict 不得 green (run success
  不算绿); head_sha 不对齐时 verdict 不得 green
- S2 boundary: 同 input_hash 重复 ingest 只判一次 (events 不增、
  返回 deduped 标记); promote_ready(min_samples) 样本数
  min_samples-1 时 False、达 min_samples 且零差时 True, 临界不提前转正
- S3 error: bridge_down=True 时 ingest 不抛错、verdict 回退 keeper
  现判 (fallback 标记) 且本地照常; keeper_verdict 与 ingest 判读
  不一致时 diff 进 conflict_queue (含 row_id/两判值) 不静默吞;
  source="broker" 的判读请求被拒 (redline 标记, judge 不进 broker)
- S4 wiring: keeper_tick(observations) 真入口一轮返回一行聚合
  (含样本数/差分数/分期字段), 且不改变入参观测顺序与内容
  (session 执行与发包留 Muse 不变)
- S5 regression: legacy_harvest(observations) 旧收割口径结果与
  keeper_verdict 逐项一致 (拦派与销账口径零回归), 不写 events
- S6 behavior: render_line() 文本可指认 ci-merge-ingest-bridge
  样本数/差分数/分期 (shadow 字样), 文本断言命中, 不含 "Error"
- S7 lifecycle: register_source/unregister_source 四问字段齐
  (source/registered_by/removed_by/resume_path); 移除后 render_line
  中性降级不含 "Error"; recover(epoch) 后 shadow_compare 仍零差
- S8 presentation: 样本 0 或 bridge 不可达时 render_line 中性文案
  不含 "Error"; 差分>0 时 render_line 含差分数值且带 red/alert 标记
禁创建/修改任何实现文件。写完运行
python3 -m unittest discover -s scripts/session_actions/ci_merge_ingest
预期断言失败 (ci_merge_ingest.py 不存在), 在回复中列冻结清单+失败名单。
不要改其他文件。用例名必须与 scenarios trace 绑定一致:
test_S1_happy_shadow_zero_diff_ci_merge_ingest_event
test_S2_boundary_same_input_hash_judged_once_no_early_promote
test_S3_error_bridge_fault_isolated_diff_conflict_redline_refused
test_S4_wiring_keeper_tick_one_line_aggregate
test_S5_regression_legacy_harvest_unchanged
test_S6_behavior_render_line_sample_diff_phase
test_S7_lifecycle_source_questions_epoch_recovery_zero_diff
test_S8_presentation_empty_neutral_diff_red_with_number
写完必须执行 git add -N scripts/session_actions/ci_merge_ingest/test_ci_merge_ingest.py
使新文件进 git diff patch (runner 只收 git diff, untracked 新文件会丢),
并在回复中贴 git diff --stat 输出。

scenarios全文 (runner 任务书门要求随包):
| S1 | happy | ci-merge-ingest-bridge契约冻结(D0) | 影子并行判/写 | 与keeper现行口径逐项对账零差,evidence_events写ci_merge_ingest_event;ci.ok/head_sha对齐口径不变,run success不算绿 |
| S2 | boundary | 样本临界/同input_hash重复 | 推进判 | 临界不提前转正,同输入只判一次 |
| S3 | error | bridge故障/差分>0/红线触发 | 判读 | 故障域隔离keeper本地照常,差分进冲突队列,红线拒判 |
| S4 | wiring | 生产caller keeper tick | 真入口一轮 | 一行聚合可指认,session执行与发包留Muse不变 |
| S5 | regression | 旧三门/收割口径 | 回归路径 | 拦派与销账口径零回归 |
| S6 | behavior | keeper一行 | 用户看汇报 | 一行可指认ci-merge-ingest-bridge样本/差分/分期 |
| S7 | lifecycle | 状态文件->DB->指针化 | 移除旧真相/恢复 | 四问齐:keeper注册/主会话移除/移除后中性降级/epoch恢复零差 |
| S8 | presentation | 样本0/bridge不可达与差分>0 | 读一行 | 预期降级中性禁Error,差分>0才红带数值 |
