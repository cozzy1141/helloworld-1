phase: red
# db-hub-p1-envelope red段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
then_hash: 86dca280001f
scenarios指针: scenarios/db-hub-p1-envelope.scenarios.json scenario_count=8
bdd-trace: rules=[游标幂等不重计, 整包zstd跨文件字典, 畸形隔离不入表] examples=[日增501触发告警, 重复收割不重计]
场景表:
| S1 | happy | envelope文件批 | 游标收割入库 | 行数=文件数, 游标前进 |
| S2 | boundary | 日增501 | 收割 | 触发告警 |
| S3 | error | 畸形envelope | 收割 | 隔离不入表, 其余正常 |
| S4 | wiring | keeper双写对账 | 五数含gate_events维 | 零差 |
| S5 | regression | 重复收割同批 | 游标幂等 | 不重计, 行数不变 |
| S6 | behavior | dash对账面 | 查看 | 显示envelope_cursor_harvest计数非Error |
| S7 | lifecycle | envelope源文件 | 入库后 | 源保留/归档策略明确, 停入库可回滚文件收割 |
| S8 | presentation | 无新envelope | 收割 | 空结果正常显示, 禁Error红字 |

任务: 只创建 scripts/db_hub/test_envelope_cursor.py 一个测试文件 (unittest),
测同目录 envelope_cursor.py (尚不存在) 的契约:
- harvest(files, cursor) -> {inserted, quarantined, cursor, alert}: 正常envelope入库计数,
  畸形隔离计数不入表; 同cursor重复harvest inserted=0 (幂等不重计);
  单批日增>500 alert=True, =500 alert=False。
- reconcile(file_counts, db_counts) -> 五数差值 dict 含 gate_events 维, 全零差返回全0。
sys.path 插入本目录后 from envelope_cursor import harvest, reconcile。
禁创建/修改任何实现文件。写完运行 python3 -m unittest discover -s scripts/db_hub
预期失败 (envelope_cursor.py 不存在), 回复列失败名单。不要改其他文件。
真行关键词: envelope_cursor_harvest

重推注: 上轮session run 53275544629 cancelled (并发取消), 本次重触发红段。
