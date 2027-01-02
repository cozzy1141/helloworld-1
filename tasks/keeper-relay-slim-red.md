phase: red
# keeper-relay-slim red段 D2影子
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
scenarios指针: scenarios/keeper-relay-slim.scenarios.json then_hash=9dbf0967ca76 author=main-20270102
scenario_count=8 追溯=0/8 (bdd-trace 由 CI 产出, 数字不手填)
example_mapping: {"rules": ["发包永久留Muse", "keeper不做触发器外判读"], "examples": ["真轮REPORT原样"], "open_questions": []}
红卡=0, 可进红。

背景: keeper relay瘦身 D2收割影子->D3转正后keeper只relay(发包永久留Muse,不判读不spawn)。
D2影子零差后进D3; 退出=keeper体只剩exec/发SEND/抄REPORT且真轮零差; 回滚=恢复keeper本地判定。
红段只写测+失败名单, 禁创建/修改任何实现文件, 禁改 Then。
真行证据面红阶段定死: 持久面 keeper_relay_shadow_diff (轮次id+diff_count+report_hash), 禁容器stdout。

任务: 只创建 scripts/session_actions/keeper_relay_slim/test_keeper_relay_slim.py
用 unittest, sys.path 插入本目录后
from keeper_relay_slim import relay_round, shadow_diff, render_relay_status
断言口径 (Then 冻结, 绿/蓝禁改测):
- S1 relay_round(tick_output={"send":[...],"report":"REPORT x"}) -> 原样透传 send/report, 不判读不改写
- S2 shadow_diff(old={"send":[],"report":"R"}, new={"send":[],"report":"R"}) -> diff_count=0 零差; 空轮不崩
- S3 shadow_diff 影子与本地判定不一致 -> diff_count>0 且落持久面 keeper_relay_shadow_diff, 不转正
- S4 wiring: relay_round 只允许 exec/send/report 三动作, 出现 spawn/judge 动作 -> 拒绝并记录
- S5 旧keeper本地判定回放: shadow_diff 对历史轮次样本判定与旧口径一致不回归
- S6 render_relay_status(state) 文本含 diff_count 与 report_hash 字面量 (截图可指认+文本断言)
- S7 回滚: relay关闭/恢复本地判定四问字段 registered_by/removed_by/presentation/recovery 可查, 恢复后判定不丢轮
- S8 render_relay_status({}) -> 中性空态文本, 不含 Error 红字标记
写完运行 python3 -m unittest discover -s scripts/session_actions/keeper_relay_slim
预期失败 (keeper_relay_slim.py 不存在), 回复列冻结清单+失败名单。不要改其他文件。

scenarios全文:
| S1 | happy | tick产出SEND+REPORT | keeper relay | 原样透传不判读 |
| S2 | boundary | 空轮/零差 | D2影子比对 | diff_count=0不崩 |
| S3 | error | 影子不一致 | 比对判定 | diff>0落持久面不转正 |
| S4 | wiring | 生产keeper体 | 真轮执行 | 只exec/发SEND/抄REPORT,spawn/judge被拒 |
| S5 | regression | 历史轮次样本 | 回放 | 与旧判定口径一致 |
| S6 | behavior | 查relay状态 | 打开呈现面 | 截图可指认diff_count/report_hash |
| S7 | lifecycle | D3转正/回滚 | 关闭relay恢复本地判定 | 四问齐不丢轮 |
| S8 | presentation | 无影子记录预期空态 | 打开呈现面 | 中性文案禁Error红字 |
<!-- retrigger: session-cancel-fix-20270102 concurrency group per-sha -->
