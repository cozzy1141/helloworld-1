phase: red
# evidence-events-table red段 (owner 2b7949d3, 2027-01-02)
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 集成/验收/回归 (免 mutation/property)
then_hash: 51176df0954844b4a10893e3f7b65e6d538421ff6d58e24a1efe58d555b0b01e
scenario_count=8 bdd-trace: 由CI产出 trace_bound/trace_total 不手填; 每条测注释标 S<n>
example_mapping: {"rules":["五类真实动作与证据同事务,涉flag同事务写flag_audit","三关键词只认生产持久面bridge.db,stdout/dash候选不算","同row_id+keyword+revision幂等去重,旧revision不覆盖新命中","空value/空revision冻结口径=拒绝且不写半行(S2 Then授权红测冻结)","事务/迁移失败全回滚,探针UNKNOWN不报命中","无证据中性文案禁Error红字,真故障才红带原因"],"examples":["enable翻flag成功->evidence_events行+flag_audit行同事务","同三元组重复写->行数不变计数可查","证据写失败注入->动作回滚无假PASS","迁移中途失败->回滚旧schema可启动存量不丢","无证据行打开dash->暂无证据中性态"],"open_questions":[]}
红卡=0, 可进红。

任务(红只写测+失败名单,禁写实现、禁改Then): 在 bridge 仓
(feature-bridge 主干)新增 *_test.go 冻结 S1-S8:
- S1 集成: 临时 bridge.db 迁移建 evidence_events(row_id,keyword,value,
  component,revision,ts)+flag_audit; 五入口动作替身同事务写证据,
  断言三关键词 evidence_event_written/flag_audit_written/
  evidence_events_migrated 落表可探。
- S2 集成: 重复三元组幂等、空value/空revision拒绝无半行、同秒多行
  全序复读、旧revision不覆盖。
- S3 集成: 失败注入(证据写失败/动作失败/WAL锁竞争/schema不匹配)
  全回滚、迁移回滚可启动、探针UNKNOWN。
- S4 wiring/验收: 五生产入口 caller 命中断言(入口->单写者WAL->
  keeper探针读表), component 区分来源; 无caller=红。
- S5 回归: 迁移前后存量行数/内容不变、回滚恢复、enable/登录/派发/
  healthz 既有测不回归(base红candidate绿差分)。
- S6 behavior: dash证据命中区 snapshot/Playwright文本断言(徽标+
  keyword+component+revision+ts), 截图为辅。
- S7 lifecycle: 来源注册/移除/重启/投影重建/恢复四问断言, 历史行
  只读保留、无残留假命中。
- S8 presentation: 无证据=暂无证据中性文案禁Error红字; 写失败/
  迁移回滚才红带原因。
每测注释 S<n> 与 then_hash 前缀 51176df0。跑相关包 go test,
预期新测失败(红,实现未建),既有测不回归;回复列冻结清单+
失败名单+每S覆盖映射。若发现已全覆盖全绿,如实报 no_gap 列映射,
不要造假红。
true_row_keywords: evidence_event_written, flag_audit_written, evidence_events_migrated

scenarios全文:
| S1 | happy | bridge.db已迁移建evidence_events(row_id,keyword,value,component,revision,ts)与flag_audit表;enable/接线/部署/dash登录/Actions账号添加派发五类真实动作入口可用 | 任一真实动作在生产入口执行成功(如enable翻flag或Actions账号添加后派发) | 动作与证据同事务落盘:evidence_events新增行含row_id/keyword/value/component/revision/ts且keyword命中evidence_event_written,涉flag动作同事务写flag_audit且命中flag_audit_written,迁移完成命中evidence_events_migrated;三词均在生产持久面bridge.db可探(非容器stdout非dash快照候选) |
| S2 | boundary | 同row_id+keyword+revision重复写入;value为空;ts临界(同秒多行);revision为空或旧revision迟到写入 | 重复/临界证据写入触发 | 幂等确定性:同row_id+keyword+revision不产生重复行(去重或唯一约束冲突被吞且计数可查),空value/空revision被拒或规范化口径冻结于红测不写半行,同秒多行以自增序/ts+row_id可全序复读,旧revision不覆盖新revision命中状态 |
| S3 | error | 事务中途失败(动作成功证据写失败或反之);bridge.db被单写者占用/WAL锁竞争;schema版本不匹配或迁移中途失败 | 真实动作执行或schema迁移触发失败路径 | 同事务原子性:动作与evidence_events/flag_audit要么全落要么全回滚,无动作成功无证据、无证据命中假PASS;迁移失败自动回滚到迁移前schema且bridge可启动,失败留持久日志带原因,keeper探针报UNKNOWN不报命中 |
| S4 | wiring | 生产caller真入口:enable/接线/部署/dash登录/Actions账号添加派发五入口->单写者WAL写evidence_events+flag_audit->keeper true_row探针读evidence_events->task-table销账 | 五入口各跑一发真实动作全链 | 每环命中非dead code:五入口均写证据行(component区分来源),keeper探针以row_id+keyword命中生产evidence_events且ancestry为已部署祖先才算真行,泛词/dash候选不算PASS |
| S5 | regression | 现行enable/dash登录/Actions派发/healthz路径与迁移前bridge.db存量数据 | schema迁移+回滚演练后回放原路径,base与candidate差分 | 迁移不丢存量行,回滚恢复迁移前schema与数据可启动;enable/登录/派发/healthz行为不回归(base红candidate绿差分无新增失败),旧探针面在过渡期不假命中 |
| S6 | behavior | 用户/keeper打开dash或keeper报告查一行已有证据命中的任务 | 查看该行证据命中状态 | 截图可指认证据命中状态:命中徽标+keyword+component+revision+ts可见,未命中显未命中态而非空白;Playwright文本断言命中keyword/徽标文案,截图为辅单独不算PASS |
| S7 | lifecycle | 证据来源(component)注册/移除;bridge/dash重启;投影(projection)重建;来源恢复 | 重启服务、重建投影、移除一证据来源后观察再恢复该来源 | 四问齐:谁注册(生产入口component登记入evidence_events写路径)/谁移除(运营决策移除来源入口)/移除后呈现(历史证据行保留只读可查、dash/keeper无残留假命中、重启不丢证据、投影重建不丢证据)/恢复路径(来源重新注册后新动作继续写证据行且历史链可查) |
| S8 | presentation | 一行尚无证据=预期无数据;另有证据写失败/schema迁移失败真故障 | 打开dash证据命中区与keeper报告 | 预期无数据显中性文案(暂无证据)禁Error红字不显假命中;真故障才红且带原因文案(证据写失败/迁移已回滚),不显假keyword假revision |
