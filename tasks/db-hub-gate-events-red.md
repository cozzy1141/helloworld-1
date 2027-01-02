phase: red
# db-hub-gate-events red 冻结（机器门经DB消息传递keeper侧）
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
scenarios指针: scenarios/db-hub-gate-events.scenarios.json then_hash=a2a92879e5c8 author=main-20270102
scenario_count=8 追溯=0/8 (bdd-trace)
example_mapping: {"rules": ["同input_hash只判一次", "事件append-only不改写", "envelope裁决列只是缓存"], "examples": ["同输入二tick复用", "UPDATE事件被触发器拒"], "open_questions": []} 红卡=0
规格: keeper_gate_events append-only裁决真相, event_id幂等, input_hash同输入只判一次(二tick复用既有裁决不重判), 事件禁UPDATE/DELETE(触发器拒), envelope裁决列只是缓存(DB事件为准, 缓存不一致以DB回填), keeper侧经DB读裁决不靠envelope文件判读。
真行证据面(红阶段定死, 持久面禁容器stdout): bridge.db keeper_gate_events行(event_id+input_hash+verdict+created_at) + 持久日志关键词 keeper_gate_event_applied; 探针hits须来源=生产持久面+ancestry已部署祖先才算真行。
红只写测+失败名单, 禁实现, 禁改Then: scripts/session_actions/db_hub_gate_events/test_db_hub_gate_events.py (unittest, sys.path注入, from db_hub_gate_events import GateEventStore, adjudicate_once, read_verdict)。测须当前红(模块不存在/行为未实现), 失败名单逐条列S1-S8。
S1 happy: Given空keeper_gate_events When adjudicate_once(event_id=e1,input_hash=h1,verdict=pass) Then落一行且read_verdict(h1)=pass, 关键词keeper_gate_event_applied
S2 boundary: Given已有h1裁决 When同input_hash二tick adjudicate_once(event_id=e2,h1,verdict=fail) Then不新增行复用pass(同input_hash只判一次), 返回reused=true
S3 error: Given已有事件行 When UPDATE/DELETE该行 Then触发器拒抛错且原行不变(append-only)
S4 wiring: Given生产caller keeper tick读裁决 When真入口read_verdict(h1) Then命中DB事件不读envelope文件, caller冒烟rc0
S5 regression: Givenenvelope裁决列缓存与DB不一致 When读裁决 Then以DB为准回填缓存不回归旧文件判读
S6 behavior: Givenkeeper REPORT呈现裁决 When打开/读REPORT Then截图可指认gate verdict字样与event_id, 文本断言命中keeper_gate_event_applied
S7 lifecycle: Given裁决事件数据源注册态 When停用DB消息/恢复 Then四问齐: 谁注册(keeper)/谁移除(主会话决策)/移除后呈现UNKNOWN不填0/恢复后事件续写不改写历史
S8 presentation: Given无裁决事件预期空态 When读呈现面 Then中性文案禁Error红字, 真故障(DB不可达)才红且标UNKNOWN
<!-- retrigger: session-cancel-fix-20270102 concurrency group per-sha -->
