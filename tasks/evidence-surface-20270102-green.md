phase: green
# evidence-surface-20270102 green段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
then_hash: 3cb010fde0e2935dab044a054a4d1025bf8b445839992c1d9615b6e7bf3c4500
scenario_author: main-20270102 (author!=owner 50adada1, 盲写step)
evidence_spec: {"component": "relay", "surface": "db", "keyword": "evidence_events"}
example_mapping: {"rules": ["符号/泛词不PASS"], "examples": ["sym:policy_audit UNKNOWN"], "open_questions": []}
bdd-trace: trace_bound/trace_total 只认 CI bdd-trace.json, 不手填
红卡=0, 可进绿。冻结测已入仓:
scripts/session_actions/evidence_surface/test_evidence_surface.py
sha256 15835b59a79c36405c0143ffad2c45159a79bfa33cbf96c73338a6d37d7e455e
绿/蓝禁改测 (改测 = phase violation blocked)。
红 run 53275646194 artifact 18456927855 verdict=红 ModuleNotFoundError evidence_surface。

任务: 只创建实现文件 scripts/session_actions/evidence_surface/evidence_surface.py,
使冻结测全绿, 四函数口径 (Then 冻结):
- judge_evidence(hits: dict[str,int], ancestry="ok") -> dict 含
  verdict/hits_prod/hits_sym/source/successor:
  db:/audit: 前缀命中且关键词特异(非泛词黑名单, 如 applied) 且 ancestry=="ok"
  -> verdict="PASS", hits_prod 含该键, source="生产持久面";
  sym: 前缀命中 -> hits_sym 含该键, verdict="UNKNOWN", hits_prod 空,
  successor 含 "DB" (补 DB 证据面);
  kw: 前缀命中 -> verdict="UNKNOWN" (只作候选);
  db:applied 等泛词即使 DB 命中 -> verdict="UNKNOWN";
  ancestry!="ok" (如 "unknown", compare失败/跨仓) -> verdict="UNKNOWN" 不是 "FAIL";
  空 hits -> verdict="UNKNOWN", hits_prod/hits_sym 均空, successor 中性含 "DB"
- keyword_specific(keyword, row_id=..., corpus=[...]) -> bool:
  泛词黑名单 (applied 等) -> False; 长度<8 -> False;
  corpus 中同词出现 >1 次 (不唯一) -> False;
  长>=8 且含下划线或 row_id 片段且唯一 -> True
  (evidence_events, corpus=["evidence_events"] -> True)
- snapshot_pick(db_row=..., api_row=...) -> (source, row):
  db_row 非 None -> ("db", db_row) DB直读优先;
  db_row 为 None -> ("api", api_row)
- ancestry_target(component) -> str 含目标仓:
  dash/broker -> 含 "cozzy1141/helloworld-1";
  relay/mcp -> 含 "stickland1101/bridge"
禁修改任何测试文件, 禁改其他文件。写完运行
python3 -m unittest discover -s scripts/session_actions/evidence_surface -v
预期全绿 (15 用例), 回复列测试结果 + 实现文件 sha256。

scenarios全文 (runner P0-4 任务书门要求随包):
| S1 | happy | db:evidence_events命中+ancestry ok | judge_evidence判定 | PASS来源生产持久面 |
| S2 | boundary | audit命中;snapshot DB直读优先;存量ready无spec exempt | 判定+snapshot_pick | PASS;source=db;exempt不卡 |
| S3 | error | 符号面/泛词命中;compare失败 | judge_evidence判定 | UNKNOWN不PASS不FAIL |
| S4 | wiring | 探针DB段immutable+ancestry按component+validator R16 | 真入口 | db:/audit:计数,snapshot_source=db |
| S5 | regression | ci/tree/dash/absent口径;基线4红 | 全套回归 | 口径不变,基线不变 |
| S6 | behavior | owner看evidence字段 | 阅读evidence | 可指认hits_sym候选+snapshot_source=db |
| S7 | lifecycle | evidence_spec随行登记 | 入口门判定 | 特异性机器判,lifecycle行带spec |
| S8 | presentation | UNKNOWN呈现 | 阅读successor | 中性补DB证据面不报FAIL |

<!-- retrigger 1 -->

<!-- retrigger 7 -->
