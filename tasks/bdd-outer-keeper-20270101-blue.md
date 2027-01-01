phase: blue
# bdd-outer-keeper-20270101 blue段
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

背景: 红 53143349213 / 绿 53145126198 verdict=绿 13测全过; 冻结测
scripts/session_actions/bdd_outer/test_bdd_outer.py sha256 f75fa15f 已入仓禁改一字;
绿版实现 scripts/session_actions/bdd_outer/bdd_outer.py sha256 c11671d3 已入仓
(commit 550b33d0)。
蓝段任务: 只重构 bdd_outer.py 更优实现 (抽常量表 REQUIRED_BY_KIND / helper 去重,
行为不变), 禁改测, 禁改其他文件。重构后运行
python3 -m unittest discover -s scripts/session_actions/bdd_outer -v 须 13测全绿,
回复列文件清单+测试结果+重构点。不要提交 __pycache__。
