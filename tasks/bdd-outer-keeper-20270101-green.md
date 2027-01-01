phase: green
# bdd-outer-keeper-20270101 green段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
then_hash: 3357a53da36bea37cc1856017036dc4e790cc316a86c395e11a084d3c2124764
example_mapping: {"rules": ["S6 ui/infra/deploy,S7 infra/deploy/涉源,S8 ui"], "examples": ["infra缺behavior/lifecycle R13"], "open_questions": []}
红卡=0, 可进绿。
scenarios全文:
| S1 | happy | ready行带scenarios结构化表 | keeper派发 | 派发包带scenarios全文结构化JSON |
| S2 | boundary | scenarios字符串形态;example_mapping红卡=0 | 归一+派发 | 字符串解析结构化;红卡=0照常派发 |
| S3 | error | infra缺S6/S7;页面含Error | 覆盖门+探针判定 | 包内点名缺口+R13打回;页面Error断言UNKNOWN |
| S4 | wiring | keeper tick/batch;探针抓取 | 真入口 | tick/batch富集scenarios随包;探针page_text生产抓取 |
| S5 | regression | code行;普通ready行 | 覆盖门+派发 | code不强求S6/S7;普通ready仍派发;全套仅基线4红 |
| S6 | behavior | owner打开派发包 | 阅读包文 | 包内可指认scenarios全文+红卡段 |
| S7 | lifecycle | 运营决策移除源/关ensure/停用/域名变更 | tick扫描 | 自动建lifecycle行带S7四问,幂等去重 |
| S8 | presentation | 页面预期无数据 | 页面断言 | 无Error红字断言,故障才红 |

背景: 红段 run 53143349213 冻结测 scripts/session_actions/bdd_outer/test_bdd_outer.py
sha256 f75fa15fff897cd4cac346d7d15b81a363a7966512dbae80167b1ec080db25eb 已入仓
(commit 9a5322a4), 失败 ModuleNotFoundError bdd_outer。冻结测禁改一字;
只创建 scripts/session_actions/bdd_outer/bdd_outer.py 实现五函数使测绿:
- normalize_scenarios(scenarios): list[dict] 原样保留 id/kind/then 等字段返回 list;
  str 形态 "S1 happy x;S6 behavior y" 按 ; 切段, 每段首词=id 次词=kind 其余=then,
  返回 [{"id":"S1","kind":"happy","then":"x"},...]; JSON 字符串形态解析为结构化;
  None/空 -> []
- missing_scenario_kinds(change_kind, scenarios): 必需 id 集 S1-S5 恒必填;
  ui/infra/deploy 加 S6; infra/deploy 加 S7; ui 加 S8; code 只 S1-S5。
  scenarios 先 normalize, 返回缺失 id 列表 (如 infra 只有 S1-S5 -> ["S6","S7"])
- lifecycle_rows(rows): 仅 ops_decision 非空的行建行, id="lifecycle-<row id>-<ops_decision
  确定性短hash>" (同输入同 id 幂等), 带 scenarios=[{"id":"S7","kind":"lifecycle",
  then 含四问: 来源谁注册/谁移除/移除后呈现什么/恢复路径}] 与 ops_decision 原文;
  无 ops_decision 的普通行不建, 返回 []
- red_cards(rows): example_mapping.open_questions 非空的行每行一张红卡
  {"id": row id, "row_id": row id, "red_cards": len(open_questions),
  "open_questions": [...]}; open_questions 空/缺失不收
- judge_page_assertions(page_text, assertions, ancestry_ok):
  ancestry_ok=False -> {"verdict":"UNKNOWN","source":"页面断言"};
  assertions 逐条判 {"contains":s} 须 s 在 page_text, {"not_contains":s} 须 s 不在,
  任一不满足 -> verdict=UNKNOWN; 全满足 -> {"verdict":"PASS","source":"页面断言"}
写完运行 python3 -m unittest discover -s scripts/session_actions/bdd_outer -v 须全绿 (13测),
回复列文件清单+测试结果。不要改其他文件, 不要提交 __pycache__。
