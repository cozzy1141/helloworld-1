phase: red
# evidence-surface-20270102 red段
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
scenario_author: main-20270102 (author!=owner 71218240, 盲写step)
evidence_spec: {"component": "relay", "surface": "db", "keyword": "evidence_events"}
example_mapping: {"rules": ["符号/泛词不PASS"], "examples": ["sym:policy_audit UNKNOWN"], "open_questions": []}
红卡=0, 可进红。

背景: 证据面全套已本地落地 keeper.py sha256 2ac5ed1c (本地 keeper 代码不在本仓),
validator R16, 本地红测 test_evidence_surface_20270102.py 首跑 6fail+5error 后
14/14 绿。keeper 2027-01-02 16:44 tick: 本行 ready attempt=1, 探针 DB 段
(db:/audit: 计数+snapshot_source=db) 尚无实跑句柄, 真行 UNKNOWN 不假填。
本段在 Actions 侧冻结同口径红测。

任务: 只创建 scripts/session_actions/evidence_surface/test_evidence_surface.py
一个测试文件, 用 unittest, sys.path 插入本目录后
from evidence_surface import judge_evidence, keyword_specific, snapshot_pick, ancestry_target
断言口径 (Then 冻结, 绿/蓝禁改测):
- judge_evidence({"db:evidence_events": 2}, ancestry="ok")
  -> verdict="PASS", hits_prod 含 "db:evidence_events", source="生产持久面"
- judge_evidence({"audit:flag_audit": 1}, ancestry="ok") -> verdict="PASS"
- judge_evidence({"sym:policy_audit": 3}, ancestry="ok")
  -> verdict="UNKNOWN" (符号面只作候选), hits_sym 含 "sym:policy_audit",
  hits_prod 为空, successor 含 "DB"
- judge_evidence({"kw:policy_audit": 1}, ancestry="ok") -> verdict="UNKNOWN"
- judge_evidence({"db:applied": 5}, ancestry="ok")
  -> verdict="UNKNOWN" (泛词黑名单即使 DB 命中不 PASS)
- judge_evidence({"db:evidence_events": 1}, ancestry="unknown")
  -> verdict="UNKNOWN" 不是 "FAIL" (compare 失败/跨仓不回红)
- judge_evidence({}, ancestry="ok") -> verdict="UNKNOWN", hits_prod/hits_sym 均空
- keyword_specific("evidence_events", row_id="evidence-surface-20270102",
  corpus=["evidence_events"]) -> True
- keyword_specific("applied", ...) -> False (泛词); keyword_specific("short", ...) -> False (长度<8);
  keyword_specific("evidence_events", corpus=["evidence_events","evidence_events"]) -> False (同词多行不唯一)
- snapshot_pick(db_row={"ts": 1}, api_row={"ts": 2}) -> ("db", {"ts": 1}) (DB 直读优先);
  snapshot_pick(db_row=None, api_row={"ts": 2}) -> ("api", {"ts": 2})
- ancestry_target("dash") 与 ancestry_target("broker") 含 "cozzy1141/helloworld-1";
  ancestry_target("relay") 与 ancestry_target("mcp") 含 "stickland1101/bridge"
禁创建/修改任何实现文件。写完运行
python3 -m unittest discover -s scripts/session_actions/evidence_surface
预期失败 (evidence_surface.py 不存在), 在回复中列冻结清单+失败名单。不要改其他文件。

scenarios全文 (runner P0-4 任务书门要求随包):
| S1 | happy | db:evidence_events命中+ancestry ok | judge_evidence判定 | PASS来源生产持久面 |
| S2 | boundary | audit命中;snapshot DB直读优先;存量ready无spec exempt | 判定+snapshot_pick | PASS;source=db;exempt不卡 |
| S3 | error | 符号面/泛词命中;compare失败 | judge_evidence判定 | UNKNOWN不PASS不FAIL |
| S4 | wiring | 探针DB段immutable+ancestry按component+validator R16 | 真入口 | db:/audit:计数,snapshot_source=db |
| S5 | regression | ci/tree/dash/absent口径;基线4红 | 全套回归 | 口径不变,基线不变 |
| S6 | behavior | owner看evidence字段 | 阅读evidence | 可指认hits_sym候选+snapshot_source=db |
| S7 | lifecycle | evidence_spec随行登记 | 入口门判定 | 特异性机器判,lifecycle行带spec |
| S8 | presentation | UNKNOWN呈现 | 阅读successor | 中性补DB证据面不报FAIL |

<!-- retrigger: session run 53274311002 cancelled by concurrency -->

<!-- retrigger 2 -->

<!-- retrigger 3 -->

<!-- retrigger 4 -->

<!-- retrigger 5 -->

<!-- retrigger 6 -->

<!-- retrigger 7 -->

<!-- retrigger 8 -->

<!-- retrigger 9 -->

<!-- retrigger 10 -->

<!-- retrigger 11 -->
