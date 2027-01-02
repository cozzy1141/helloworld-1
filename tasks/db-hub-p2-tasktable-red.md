phase: red
# db-hub-p2-tasktable red段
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

任务: 只创建 scripts/session_actions/db_hub_p2_tasktable/test_tasktable_db.py
一个测试文件, 用 unittest, sys.path 插入本目录后
from tasktable_db import TaskTableTruth
导入失败时不得 collection error: 用 try/except 包导入, 缺失时每个用例
以断言失败报 "tasktable_db not implemented" (断言红非编译红)。
契约口径 (Then 冻结, 绿/蓝禁改测):
- TaskTableTruth(rows: dict[str,dict], epoch: int) 初始真相源 file;
  switch_to_db(epoch) 切 DB 真相: truth_source=="db", events 含一条
  tasktable_epoch_fence (字段含 epoch/keyword), export_snapshot()
  与 db_rows() 对账 reconcile() diffs==[] 零差 (S1)
- write(row_id, fields, epoch): epoch<当前 epoch 旧写被拒
  (accepted=False 且 reason 含 epoch_fence, 行不变); 当前 epoch 写
  accepted=True; overlimit(db_bytes, df_pct): db_bytes>2_000_000_000
  或 df_pct>70 触发 alert=True, 恰等于 2G/70 不触发 (临界不误报),
  触发时含超限数值 (S2)
- tick(broker_down=True) 或 DB 不可达: read() 降级读快照,
  status 标 "UNKNOWN" (不得返回 0/空冒充无数据, 快照行仍可读);
  冲突写 (同行 base 版本不一致) 进 conflict_queue 含 row_id/三方值,
  不自动裁决 (行保持原值); recover() 对账零差后才 truth_source
  回 "db", 对账有差时不得回 DB 真相 (S3)
- keeper_tick() 真入口一轮: 读写走 DB 真相 (写后 db_rows 可见),
  export_snapshot() 可回读且与 DB 零差, 返回一行含 epoch 与
  truth_source 可指认 (S4)
- rollback(epoch) 回滚文件真相: truth_source=="file", 文件行与
  回滚点零差; 回滚后 write 只落文件侧, db 侧标 stale 不双写分叉
  (db_rows 不被回滚后写改动) (S5)
- render_line() 文本可指认 epoch 数值、真相源 (db/snapshot 字样)、
  对账五数 (候选/应用/未知/跳过/不匹配 或等价五计数), 不含 "Error" (S6)
- lifecycle 四问: register_writer/unregister_writer 返回/记录含
  registered_by="keeper"、removed_by、degraded_presentation
  (快照降级)、resume_path; 移除后 render_line 中性降级不含
  "Error"; recover(epoch) 续写后 reconcile() 零差 (S7)
- presentation: DB=UNKNOWN 降级态 render_line 含 "UNKNOWN" 中性
  标注、不含 "Error"、不出现假 0 冒充行数; 冲突>0 或超限时
  render_line 带 red/alert 标记且含冲突/超限数值 (S8)
禁创建/修改任何实现文件。写完运行
python3 -m unittest discover -s scripts/session_actions/db_hub_p2_tasktable
预期断言失败 (tasktable_db.py 不存在), 在回复中列冻结清单+失败名单。
不要改其他文件。用例名必须与 scenarios trace 绑定一致:
test_S1_happy_epoch_switch_db_truth_snapshot_zero_diff
test_S2_boundary_old_epoch_write_rejected_overlimit_machine_judged
test_S3_error_broker_down_snapshot_unknown_conflict_queue_recover_zero_diff
test_S4_wiring_keeper_tick_db_truth_snapshot_readback_epoch_line
test_S5_regression_rollback_file_truth_zero_diff_no_dual_write
test_S6_behavior_render_line_epoch_source_reconcile_counts
test_S7_lifecycle_register_remove_snapshot_degraded_recover_epoch
test_S8_presentation_unknown_neutral_conflict_overlimit_red
写完必须执行 git add -N scripts/session_actions/db_hub_p2_tasktable/test_tasktable_db.py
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
