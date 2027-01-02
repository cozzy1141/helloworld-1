phase: green
# keeper-simple-20270102 green段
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
scenario_author: main-20270102 (author!=owner, 盲写step)
scenario_count=8 追溯=0/0 (bdd-trace.json 由 CI 产出, 数字不手填)
example_mapping: {"rules": ["keeper只发SEND抄REPORT"], "examples": ["main包FORWARD"], "open_questions": []}
红卡=0, 可进绿。

背景: 红段 run 53277680972 artifact 18457901291 冻结测
scripts/session_actions/keeper_simple/test_keeper_simple.py
sha256 69389a68adcb3ed6c14810001525a2930e01307673a569c98f158b1ba028daf2
已原样落仓 (绿段禁改测一字), 红失败 ModuleNotFoundError: keeper_simple。
本地 keeper.py 已有 _kt_pkg_route/_kt_report_block 同口径落地, 本段在
Actions 侧实现同契约模块使冻结测绿。

任务: 只创建 scripts/session_actions/keeper_simple/keeper_simple.py 一个
实现文件, 最小实现两函数, 禁创建/修改任何测试文件:
- pkg_route(owner, mapped): owner 含 "(main)" -> {"action":"forward","reason":"main"}
  (优先于 mapped); owner 在 mapped 中 -> {"action":"send","reason":""} 或等价
  action/reason 对; 其余 -> {"action":"forward","reason":"unmapped"};
  返回值不得含 mapped 的 chat_id 值 (不猜 chat_id)。
- report_block(line, sends, forwards, blocks): 返回 str, 依次含:
  "===REPORT" 头行; line 原文独占一行且只出现一次; 一行固定发送失败占位
  (含"发送失败", 跨调用文本恒定); 每个 sends 包原文 (以 ===SEND 开头);
  每个 forwards 一行 "FORWARD owner=<owner> reason=<reason>" 形态
  (同行含 FORWARD+owner+reason, 不得以 ===FORWARD 开头);
  blocks 每块原文且保持输入顺序。空 sends/forwards/blocks 时仍出中性
  REPORT (含 line+占位行, 不含 Error/Traceback/Exception, 无空行,
  无上次调用残留, 同输入同输出)。
  动作块头只许 ===SEND 与 ===REPORT。
写完运行:
python3 -m unittest discover -s scripts/session_actions/keeper_simple
预期全绿, 在回复中列失败名单 (应为空) 与实现文件清单。不要改其他文件。

scenarios全文 (runner P0-4 任务书门要求随包; 指针为仓内契约路径):
| S1 | happy | g | w | 映射owner SEND,main FORWARD进REPORT,keeper不分类 |
| S2 | boundary | g | w | 无包无块REPORT仍出中性 |
| S3 | error | g | w | 未映射FORWARD reason=unmapped不猜chat_id |
| S4 | wiring | g | w | --batch真入口REPORT含ACCEPT等结构化块 |
| S5 | regression | g | w | SEND块头/keeper一行格式不变,基线红不变 |
| S6 | behavior | g | w | keeper只见SEND+REPORT两类动作块 |
| S7 | lifecycle | g | w | 空表REPORT无残留行 |
| S8 | presentation | g | w | 空态中性禁Error |

<!-- retrigger-green-3 1798884995 -->
