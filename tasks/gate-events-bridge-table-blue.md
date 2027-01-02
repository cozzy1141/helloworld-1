phase: blue
# gate-events-bridge-table blue段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
scenarios指针: scenarios/gate-events-bridge-table.scenarios.json
then_hash: 30b6add39f56ee85e8479d085174706f41669906a1d11174174cb040c27b24f8
scenario_author: main-20270102 (author!=owner 71218240, 盲写step)
scenario_count=8 追溯=0/0 (bdd-trace.json 由 CI 产出, 数字不手填)
evidence_spec: {"component": "relay", "surface": "db", "keyword": "keeper_gate_events_bridge"}
example_mapping: {"rules": ["事件append-only", "同input_hash只判一次"], "examples": ["双写对账零差"], "open_questions": []}
红卡=0。红段 run 53284874465 verdict=红 artifact 18461165940; 绿段 run 53285967506 verdict=绿 artifact 18461551028, 实现 gate_events_bridge.py sha256 52ae1cdf 已落仓,

任务: 蓝段重构 (更优实现, 测不改): 只改
scripts/session_actions/gate_events_bridge/gate_events_bridge.py 一个文件,
删冗余/合并重复逻辑/简化结构 (如哈希规范化、事件字段组装、sqlite DDL 与
对账计数抽共用 helper), 五函数 event_id/input_hash/judge_once/append_sqlite/
reconcile_counts 签名与行为不变, 冻结测 sha256 a1ef3d36 不变禁改测
(改测=phase violation), 禁改其他文件。重构后运行
python3 -m unittest discover -s scripts/session_actions/gate_events_bridge
预期 17 测全绿, 回复列重构点+测试结果+实现文件 sha256。

scenarios全文 (runner P0-4 任务书门要求随包; 指针为仓内契约路径):
| S1 | happy | gate-events-bridge-table契约冻结(D0) | 影子并行判/写 | 与keeper现行口径逐项对账零差,evidence_events写keeper_gate_events_bridge;event_id幂等INSERT OR IGNORE,触发器拒UPDATE/DELETE |
| S2 | boundary | 样本临界/同input_hash重复 | 推进判 | 临界不提前转正,同输入只判一次 |
| S3 | error | bridge故障/差分>0/红线触发 | 判读 | 故障域隔离keeper本地照常,差分进冲突队列,红线拒判 |
| S4 | wiring | 生产caller keeper tick | 真入口一轮 | 一行聚合可指认,session执行与发包留Muse不变 |
| S5 | regression | 旧三门/收割口径 | 回归路径 | 拦派与销账口径零回归 |
| S6 | behavior | keeper一行 | 用户看汇报 | 一行可指认gate-events-bridge-table样本/差分/分期 |
| S7 | lifecycle | 状态文件->DB->指针化 | 移除旧真相/恢复 | 四问齐:keeper注册/主会话移除/移除后中性降级/epoch恢复零差 |
| S8 | presentation | 样本0/bridge不可达与差分>0 | 读一行 | 预期降级中性禁Error,差分>0才红带数值 |
