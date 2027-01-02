phase: green
# evidence-events-table green段 (owner 2b7949d3, 2027-01-02)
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

任务(绿:最小实现使红测转绿,禁改测/禁改Then,测有问题回红新增场景):
前置: 先回收红 run 53275304938 冻结清单+失败名单, 以红 session 推的
feat 分支/PR 为基线续作(无分支则在 feature-bridge 现头切
feat/evidence-events-table-20270102, 先落红测确认红再实现)。
实现(bridge 仓 feature-bridge 主干):
- schema 迁移建 evidence_events(row_id,keyword,value,component,revision,ts)
  +flag_audit, 唯一约束(row_id,keyword,revision)幂等, 空value/空revision
  拒绝无半行, 迁移失败全回滚可启动, 存量不丢; 迁移完成写
  evidence_events_migrated 证据行。
- 单写者 WAL 写路径: 五入口(enable/接线/部署/dash登录/Actions账号
  添加派发)动作与证据同事务, 涉flag同事务写flag_audit
  (evidence_event_written/flag_audit_written), component区分来源,
  失败全回滚无假PASS, 持久日志带原因。
- keeper true_row 探针读 evidence_events(row_id+keyword+ancestry
  已部署祖先才算真行), 失败/缺失报UNKNOWN。
- dash证据命中区: 命中徽标+keyword+component+revision+ts,
  无证据=暂无证据中性文案禁Error红字, 真故障才红带原因(S6/S8)。
- lifecycle S7: 来源注册/移除/重启/投影重建/恢复, 历史行只读保留。
跑相关包 go test+build/vet, 红测全绿、既有测不回归(base差分);
推 feat 分支开 PR 到 feature-bridge, 回复列 PR/head/ci-envelope
ok/verdict+每S覆盖映射+失败名单清零证据。ci.ok=true才标绿。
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

红判回收(2027-01-02 17:15 CST): run 53275304938 completed/success,
artifact session-evidence-events-table-red-red envelope verdict=红
then_hash一致, 9个冻结测文件 internal/evidenceevents/*_test.go
(S1x6 S2x4 S3x4 S4 S5x2 S6 S7 S8x2 共21测, test_blob_freeze sha在
artifact envelope), patch.diff 83442B。绿以该patch落测为冻结基线,
禁改测; 实现后21测全绿+既有不回归才标绿。

<!-- retrigger 1: green run 53277280906 verdict blocked pi repetition + test-file phase violations; impl only internal/bridgedb, do not touch *_test.go -->

<!-- retrigger 2: green run 53280820507 verdict green but patch.diff 0B files[] empty, impl absent on feature-bridge; must produce non-empty impl patch internal/bridgedb, tests unchanged -->
<!-- retrigger: session-cancel-fix-20270102 concurrency group per-sha -->

<!-- retrigger 3: session 53282649926 cancelled by concurrency; non-empty impl patch required -->
