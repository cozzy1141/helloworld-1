phase: red
# keeper-simple-20270102 red段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
scenarios指针: scenarios/keeper-simple-20270102.scenarios.json
then_hash: 2f1fa3bc404e928bb6ebd86f86810e543e709525bde5aca2806d3454d4cd2804
scenario_author: main-20270102 (author!=owner 71218240, 盲写step)
scenario_count=8 追溯=0/0 (bdd-trace.json 由 CI 产出, 数字不手填)
example_mapping: {"rules": ["keeper只发SEND抄REPORT"], "examples": ["main包FORWARD"], "open_questions": []}
红卡=0, 可进红。

背景: keeper 简单化已本地落地 keeper.py sha 62f3a856, cron 体 801B->592B
三步, 本地测 test_keeper_simple_20270102.py 3/3, 审计
keeper-simple-audit-20270102.md。keeper 2027-01-02 16:36 真轮 tick 已跑
(dispatch.json ts=16:36 counts ready18/蓝10/blocked5/红3, accept 段在场)。
本段在 Actions 侧冻结同口径红测。

任务: 只创建 scripts/session_actions/keeper_simple/test_keeper_simple.py 一个
测试文件, 用 unittest, sys.path 插入本目录后
from keeper_simple import pkg_route, report_block
断言口径 (Then 冻结, 绿/蓝禁改测):
- pkg_route(owner, mapped): 映射 owner -> "send"; owner 含 "(main)" -> "forward"
  且 reason="main"; 未映射 -> "forward" 且 reason="unmapped" (不猜 chat_id)
- report_block(line, sends, forwards, blocks): 输出含 keeper 一行原文+
  发送失败固定占位行+FORWARD 块 (owner+reason)+全部结构化块
  (ACCEPT/ESCALATE/REDCARD/BDD-BLOCK/RECONCILE 原样); 无包无块时仍出中性
  REPORT (不含 "Error"); 空表无残留行
- SEND 块头格式不变: send 包以 ===SEND 开头 (回归)
禁创建/修改任何实现文件。写完运行
python3 -m unittest discover -s scripts/session_actions/keeper_simple
预期失败 (keeper_simple.py 不存在), 在回复中列冻结清单+失败名单。不要改其他文件。

scenarios全文 (runner P0-4 任务书门要求随包; 指针为仓内契约路径):
| S1 | happy | g | w | 映射owner SEND,main FORWARD进REPORT,keeper不分类 |
| S2 | boundary | g | w | 无包无块REPORT仍出中性 |
| S3 | error | g | w | 未映射FORWARD reason=unmapped不猜chat_id |
| S4 | wiring | g | w | --batch真入口REPORT含ACCEPT等结构化块 |
| S5 | regression | g | w | SEND块头/keeper一行格式不变,基线红不变 |
| S6 | behavior | g | w | keeper只见SEND+REPORT两类动作块 |
| S7 | lifecycle | g | w | 空表REPORT无残留行 |
| S8 | presentation | g | w | 空态中性禁Error |

<!-- rerun 1798881297: prior session runs cancelled by concurrency -->
<!-- retrigger-1711 keeper-simple red -->
