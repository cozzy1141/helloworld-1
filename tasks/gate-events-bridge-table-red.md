phase: red
# gate-events-bridge-table red段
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
红卡=0, 可进红。

背景: keeper_gate_events 本地真相已落地 keeper-state/gate-events.db
(sqlite append-only, 触发器拒 UPDATE/DELETE, event_id=
sha256(row|gate|transition|input_hash) 幂等, 同 input_hash 只判一次,
keeper 一行 gate_events 聚合)。本行随 db-hub p0/p1 双写入 bridge DB 表,
对账五数含 gate_events 维; 退出=对账零差, 回滚=本地 sqlite 为准。
红线: bridge 不判自己的行, judge 不进 broker, 发包永久留 Muse。
本段在 Actions 侧冻结同口径红测。

任务: 只创建 scripts/session_actions/gate_events_bridge/test_gate_events_bridge.py
一个测试文件, 用 unittest, sys.path 插入本目录后
from gate_events_bridge import event_id, input_hash, judge_once, append_sqlite, reconcile_counts
断言口径 (Then 冻结, 绿/蓝禁改测):
- event_id(row_id, gate, transition, input_hash) ==
  sha256(f"{row_id}|{gate}|{transition}|{input_hash}") hexdigest, 同输入同 id,
  任一字段变 id 变 (S1/S2)
- input_hash(row, transition): 同 row+transition 同 hash; then_hash/author/
  kinds/red_cards/evidence_spec 任一变 hash 变 (S2)
- judge_once(store, row, transition, judge_fn): 首次调用 judge_fn 写事件
  (verdict pass/block/exempt, codes, input_refs, judge, revision 字段齐),
  同 input_hash 第二次不重判 (judge_fn 只调一次) 复用缓存裁决 (S1/S2/S5)
- append_sqlite(path, events): 建 keeper_gate_events 表, INSERT OR IGNORE
  幂等 (同 event 重复 append 新插入数=0), 触发器拒 UPDATE/DELETE
  (sqlite3.IntegrityError 或 DatabaseError), evidence 关键词
  keeper_gate_events_bridge 可指认 (S1/S3)
- reconcile_counts(local_ids, bridge_ids): 双写对账五数
  {local, bridge, matched, only_local, only_bridge}; 零差时 only_*=0;
  差分>0 时冲突 id 进 conflict 列表不自动裁决 (S1/S3);
  bridge 不可达 (bridge_ids=None) 时 verdict="UNKNOWN" 中性不假 0
  不含 "Error" (S8); 空集对账零差中性 (S2/S8)
- 一行聚合段含 gate_events 判/复用/过/拦/豁免/总 可指认 (S4/S6)
禁创建/修改任何实现文件。写完运行
python3 -m unittest discover -s scripts/session_actions/gate_events_bridge
预期失败 (gate_events_bridge.py 不存在), 在回复中列冻结清单+失败名单。
不要改其他文件。

scenarios全文 (runner P0-4 任务书门要求随包; 指针为仓内契约路径):
| S1 | happy | gate-events-bridge-table契约冻结(D0) | 影子并行判/写 | 与keeper现行口径逐项对账零差,evidence_events写keeper_gate_events_bridge;event_id幂等INSERT OR IGNORE,触发器拒UPDATE/DELETE |
| S2 | boundary | 样本临界/同input_hash重复 | 推进判 | 临界不提前转正,同输入只判一次 |
| S3 | error | bridge故障/差分>0/红线触发 | 判读 | 故障域隔离keeper本地照常,差分进冲突队列,红线拒判 |
| S4 | wiring | 生产caller keeper tick | 真入口一轮 | 一行聚合可指认,session执行与发包留Muse不变 |
| S5 | regression | 旧三门/收割口径 | 回归路径 | 拦派与销账口径零回归 |
| S6 | behavior | keeper一行 | 用户看汇报 | 一行可指认gate-events-bridge-table样本/差分/分期 |
| S7 | lifecycle | 状态文件->DB->指针化 | 移除旧真相/恢复 | 四问齐:keeper注册/主会话移除/移除后中性降级/epoch恢复零差 |
| S8 | presentation | 样本0/bridge不可达与差分>0 | 读一行 | 预期降级中性禁Error,差分>0才红带数值 |

<!-- rerun 1798884657: prior session run 53282741964 cancelled by concurrency -->

<!-- rerun 1798884689 try1 -->

<!-- rerun 1798885236: pi produced no files run 53282929207, must create test file -->

<!-- rerun 1798885808 try1 pi must create scripts/session_actions/gate_events_bridge/test_gate_events_bridge.py -->
