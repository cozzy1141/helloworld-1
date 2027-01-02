phase: blue
# db-hub-p1-envelope blue段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
then_hash: 86dca280001f9067a01a5902591222605ca3fb5a208671ed3d7e8053fc99ad12
scenarios指针: scenarios/db-hub-p1-envelope.scenarios.json scenario_count=8
example_mapping: rules=[游标幂等不重计, 整包zstd跨文件字典, 畸形隔离不入表] examples=[日增501触发告警, 重复收割不重计] open_questions=[] 红卡=0
rgb: red run 53282248115 verdict=红 9 failures; green run 53282865248 verdict=绿 9/9 OK
冻结测: scripts/db_hub/test_envelope_cursor.py sha256=e3699633916b22d8facbebdd4098164286b6dc30fac403538dc28313d99346a7 禁改一字
绿实现已入仓: scripts/db_hub/envelope_cursor.py sha256=dd2ab62478bc6da3d0fdd4bac660e1ea1c4aaf548b51eec3fe0c1d66e2f67e50

任务: 蓝步更优实现, 只改 scripts/db_hub/envelope_cursor.py:
- zstd 后端优先 stdlib compression.zstd (py3.14+, 无第三方依赖), 次选 zstandard,
  都无明确 ImportError; 往返格式兼容绿段自产帧 (同后端往返即可, 注明跨后端帧互读 zstd 标准帧)。
- 抽小 helper 去重 (fingerprint 校验/计数), 保持公开 API 与行为不变。
禁改测试/scenarios/tasks。运行 python3 -m unittest discover -s scripts/db_hub -v 须 9/9 OK,
回复贴结果+改后 sha256。真行关键词: envelope_cursor_harvest

重触发注: 上轮 blue session 53283865270 cancelled (pending槽被后续push替换), 本次重触发蓝段, 任务不变。

重触发2: pending槽替换, 任务不变。

重触发3: pending槽替换, 任务不变。
