phase: blue
# evidence-surface-20270102 blue段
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
红卡=0。冻结测已入仓 scripts/session_actions/evidence_surface/test_evidence_surface.py
sha256 15835b59a79c36405c0143ffad2c45159a79bfa33cbf96c73338a6d37d7e455e
绿实现已入仓 evidence_surface.py (green run 53277701515 verdict=绿)。
蓝/绿禁改测 (改测 = phase violation blocked)。

任务: 只重构实现文件 scripts/session_actions/evidence_surface/evidence_surface.py
(更优实现: 抽常量表/辅助函数, 删冗余分支, 保持四函数
judge_evidence/keyword_specific/snapshot_pick/ancestry_target 行为不变),
禁修改任何测试文件, 禁改其他文件。写完运行
python3 -m unittest discover -s scripts/session_actions/evidence_surface -v
预期全绿 (15 用例, 测不变), 回复列测试结果 + 实现文件 sha256 + 重构说明。

scenarios全文 (runner P0-4 任务书门要求随包):
| S1 | happy | db:evidence_events命中+ancestry ok | judge_evidence判定 | PASS来源生产持久面 |
| S2 | boundary | audit命中;snapshot DB直读优先;存量ready无spec exempt | 判定+snapshot_pick | PASS;source=db;exempt不卡 |
| S3 | error | 符号面/泛词命中;compare失败 | judge_evidence判定 | UNKNOWN不PASS不FAIL |
| S4 | wiring | 探针DB段immutable+ancestry按component+validator R16 | 真入口 | db:/audit:计数,snapshot_source=db |
| S5 | regression | ci/tree/dash/absent口径;基线4红 | 全套回归 | 口径不变,基线不变 |
| S6 | behavior | owner看evidence字段 | 阅读evidence | 可指认hits_sym候选+snapshot_source=db |
| S7 | lifecycle | evidence_spec随行登记 | 入口门判定 | 特异性机器判,lifecycle行带spec |
| S8 | presentation | UNKNOWN呈现 | 阅读successor | 中性补DB证据面不报FAIL |
