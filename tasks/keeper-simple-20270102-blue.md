phase: blue
# keeper-simple-20270102 blue段 (retrigger: 补场景表全文, 上轮 run 53289067481 runner blocked 缺场景表)
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
then_hash: 2f1fa3bc404e928bb6ebd86f86810e543e709525bde5aca2806d3454d4cd2804
scenarios指针: scenarios/keeper-simple-20270102.scenarios.json scenario_count=8 author=main-20270102
example_mapping: rules=[keeper只发SEND抄REPORT] examples=[main包FORWARD] open_questions=[] 红卡=0

场景表:
| id | kind | Given | When | Then |
| S1 | happy | 映射owner与main包 | pkg_route/report_block | 映射owner SEND,main FORWARD进REPORT,keeper不分类 |
| S2 | boundary | 无包无块 | report_block | REPORT仍出中性 |
| S3 | error | 未映射owner | pkg_route | FORWARD reason=unmapped不猜chat_id |
| S4 | wiring | --batch真入口 | tick batch | REPORT含ACCEPT等结构化块 |
| S5 | regression | 旧格式 | 渲染 | SEND块头/keeper一行格式不变,基线红不变 |
| S6 | behavior | keeper输出面 | 读输出 | keeper只见SEND+REPORT两类动作块 |
| S7 | lifecycle | 空表 | tick | 空表REPORT无残留行 |
| S8 | presentation | 空态 | 渲染 | 空态中性禁Error |

任务: 蓝段重构。绿实现 keeper_simple.py 已落仓 commit 862909d1 (绿 run 53283700636, 12/12)。
只重构实现 (删冗余/合并/简化/table-driven), 冻结测 test_keeper_simple.py 一字不改,
跑 python3 -m unittest discover -s scripts/session_actions/keeper_simple 全绿。
若 helpers 已最小无可重构, 明示 no_blue 理由并复跑测试证绿。不要改其他文件。
