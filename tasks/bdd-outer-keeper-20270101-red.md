phase: red
# bdd-outer-keeper-20270101 red段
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
红卡=0, 可进红。
scenarios全文:
| S1 | happy | ready行带scenarios结构化表 | keeper派发 | 派发包带scenarios全文结构化JSON |
| S2 | boundary | scenarios字符串形态;example_mapping红卡=0 | 归一+派发 | 字符串解析结构化;红卡=0照常派发 |
| S3 | error | infra缺S6/S7;页面含Error | 覆盖门+探针判定 | 包内点名缺口+R13打回;页面Error断言UNKNOWN |
| S4 | wiring | keeper tick/batch;探针抓取 | 真入口 | tick/batch富集scenarios随包;探针page_text生产抓取 |
| S5 | regression | code行;普通ready行 | 覆盖门+派发 | code不强求S6/S7;普通ready仍派发;全套仅基线4红 |
| S6 | behavior | owner打开派发包 | 阅读包文 | 包内可指认scenarios全文+红卡段 |
| S7 | lifecycle | 运营决策移除源/关ensure/停用/域名变更 | tick扫描 | 自动建lifecycle行带S7四问,幂等去重 |
| S8 | presentation | 页面预期无数据 | 页面断言 | 无Error红字断言,故障才红 |

背景: 四件已本地落地 keeper.py sha256 1fa4454c + receipt_validator.py sha256 5244e623
(本地keeper代码不在本仓), 本地红测 test_bdd_outer_20270101.py
sha256 dd99fb34 首跑14测6fail+4error后14/14绿, then_hash锚scenarios整表。
本段在Actions侧冻结同口径红测。

任务: 只创建 scripts/session_actions/bdd_outer/test_bdd_outer.py 一个测试文件,
用 unittest, sys.path插入本目录后 from bdd_outer import normalize_scenarios, missing_scenario_kinds, lifecycle_rows, red_cards, judge_page_assertions。
断言口径(Then冻结, 绿/蓝禁改测):
- normalize_scenarios([{"id":"S1","kind":"happy","then":"x"}]) 原样保留id/kind; normalize_scenarios("S1 happy x;S6 behavior y") 解析出id=S1/S6两条结构化
- missing_scenario_kinds("infra", 只有S1-S5) 含S6与S7; missing_scenario_kinds("code", 只有S1-S5) 不含S6/S7; missing_scenario_kinds("ui", 只有S1-S5) 含S6与S8
- lifecycle_rows([{"id":"r1","ops_decision":"移除源 colab"}]) 建出1行 id以lifecycle-r1-开头且带S7场景; 普通行(任务含停用旧flag、无ops_decision)不建; 同输入重复调用结果id相同(幂等)
- red_cards([{"id":"r2","example_mapping":{"rules":[],"examples":[],"open_questions":["未决?"]}}]) 收r2且红卡数=1; open_questions=[]不收
- judge_page_assertions(page_text="状态 正常", assertions=[{"contains":"正常"},{"not_contains":"Error"}], ancestry_ok=True) -> verdict=PASS, source=页面断言; page_text含Error -> verdict=UNKNOWN; ancestry_ok=False -> verdict=UNKNOWN
禁创建/修改任何实现文件。写完运行 python3 -m unittest discover -s scripts/session_actions/bdd_outer
预期失败 (bdd_outer.py 不存在), 在回复中列冻结清单+失败名单。不要改其他文件。
