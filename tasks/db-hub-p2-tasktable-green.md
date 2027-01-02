phase: green
# db-hub-p2-tasktable green段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
then_hash: 633f2e5b2238ec02c230c6cd8a9a0c8a89c82d18416983e65f935a36ff316f51
scenario_author: main-20270102
executor: f8a43d32
change_kind: infra
scenario_ref: scenarios/db-hub-p2-tasktable.scenarios.json
scenario_count=8 追溯=0/0 (bdd-trace.json 由 CI 产出, 数字不手填)
example_mapping: {"rules": ["epoch栅栏拒旧写", "降级UNKNOWN不假0", "冲突不自动裁决"], "examples": ["断broker降级恢复零差", "旧epoch写拒绝"], "open_questions": []}
红卡=0, 可进红。
true_row_keywords: ["tasktable_db_truth", "tasktable_epoch_fence", "snapshot_degraded"]

背景: DB中枢P2: task-table DB真相+epoch栅栏+快照降级; 超限机器判
DB>2G/df>70%; 传输整批zstd全期<2MB/日。rules: epoch栅栏拒旧写、
降级UNKNOWN不假0、冲突不自动裁决 (CAS三方进冲突队列)。
生产 caller 是 keeper tick (本地 keeper.py 不在本仓; 本段在 Actions 侧
冻结 task-table DB 真相契约红测, 绿段实现后由 keeper 接线)。
真行证据面红阶段定死: evidence_events 持久 DB 行含
tasktable_epoch_fence 关键词 + tasktable_db_truth (禁容器 stdout),
keeper 一行文本断言 epoch/真相源/对账五数; 200/healthy 单独不算 PASS。

任务: 只创建 scripts/session_actions/db_hub_p2_tasktable/tasktable_db.py
一个实现文件 (最小实现过冻结红测 8 用例), 禁改测
test_tasktable_db.py (sha256 663c80ed 冻结)、禁改 scenarios。
契约口径同红段 Then (见下), 实现 TaskTableTruth 全部方法:
switch_to_db/write/overlimit/tick/read/recover/keeper_tick/rollback/
render_line/register_writer/unregister_writer/export_snapshot/db_rows/
reconcile/conflict_queue/events/status/truth_source 等以红测为准,
先读红测全文再实现, 不得改断言迁就实现。
写完运行 python3 -m unittest discover -s scripts/session_actions/db_hub_p2_tasktable
预期 8/8 ok, 回复贴测试输出尾行。不要改其他文件。
写完必须执行 git add -N scripts/session_actions/db_hub_p2_tasktable/tasktable_db.py
使新文件进 git diff patch (runner 只收 git diff, untracked 新文件会丢),
并在回复中贴 git diff --stat 输出。

scenarios全文 (runner 任务书门要求随包):
| S1 | happy | P1 入库销账零差,DB 为 task-table 真相候选 | epoch 栅栏切换 DB 真相,文件快照降级为导出 | 切换后 keeper 读写走 DB,evidence_events 写 tasktable_epoch_fence;快照与 DB 对账零差 |
| S2 | boundary | epoch 临界/旧 epoch 写请求/DB 体积临界2G | 并发写与超限判 | 旧 epoch 写被栅栏拒绝;DB>2G 或 df>70% 机器触发超限,先告警不静默膨胀 |
| S3 | error | 断 broker/DB 不可达/冲突写 | keeper 一轮 tick | 降级读快照并标 DB=UNKNOWN 不假0;冲突进冲突队列 CAS 三方不自动裁决;恢复后对账零差才回 DB 真相 |
| S4 | wiring | 生产 caller keeper tick 全链 | 真入口一轮 | tick 读写 DB 真相,快照导出可回读,keeper 一行 DB 段 epoch 可指认 |
| S5 | regression | 旧 task-table.json 文件真相路径 | 切换后回滚演练 | 回滚 epoch 后文件真相恢复且零差,无双写分叉 |
| S6 | behavior | keeper 一行含 DB 段 | 用户看 keeper 汇报 | 一行可指认 epoch/真相源(DB或快照降级)/对账五数 |
| S7 | lifecycle | 真相源注册态 | 停用 DB 真相/移除 writer 后恢复 | 四问齐:keeper 注册/主会话移除/移除后快照降级呈现/恢复 epoch 续写对账零差 |
| S8 | presentation | DB=UNKNOWN 降级态与真故障 | 打开 keeper 一行/dash | 降级中性标注 UNKNOWN 禁假0禁Error红字;仅冲突/超限红 |

bdd-trace:
S1 -> test_S1_happy_epoch_switch_db_truth_snapshot_zero_diff
S2 -> test_S2_boundary_old_epoch_write_rejected_overlimit_machine_judged
S3 -> test_S3_error_broker_down_snapshot_unknown_conflict_queue_recover_zero_diff
S4 -> test_S4_wiring_keeper_tick_db_truth_snapshot_readback_epoch_line
S5 -> test_S5_regression_rollback_file_truth_zero_diff_no_dual_write
S6 -> test_S6_behavior_render_line_epoch_source_reconcile_counts
S7 -> test_S7_lifecycle_register_remove_snapshot_degraded_recover_epoch
S8 -> test_S8_presentation_unknown_neutral_conflict_overlimit_red
冻结测位置: feature-agent-pi 分支 scripts/session_actions/db_hub_p2_tasktable/test_tasktable_db.py (blob cd8d0276872a, sha256 663c80ed 前缀, 红 run 53296034552); 本分支无此文件时先从 feature-agent-pi 原样取回该测文件(禁改一字)再实现 tasktable_db.py, patch 须含实现文件, 测文件与冻结版逐字节一致。
