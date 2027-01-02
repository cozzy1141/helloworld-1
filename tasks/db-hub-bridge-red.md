phase: red
# db-hub-bridge red段: DB中枢bridge侧红测冻结
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=api+infra 必需类 单元/集成/契约/验收/回归
then_hash: 509ca7e7d17a384604daf8b68de8aa32ca74b8bbd1de9dd5301618202fd1455e
scenarios指针: scenarios/db-hub-bridge.scenarios.json
bdd-trace: S1-S8
场景表全文:
| S1 | happy | bridge.db SQLite(WAL,单写者)已迁移 keeper_tasks/envelopes/handles/blobs/evidence_events 五表,dialect薄缝仅 sqlite 实现,cred KindData 已发 cbd_ 前缀 grant(分op:append/read/admin) | keeper 经 broker POST /v1/data micro-batch 追加 task/envelope/handle/blob 引用与 evidence_events 行 | 同事务落五表且 evidence_events 写 data_append_ok 与 db_hub_migrated 行;响应含 applied 计数与 cursor;dialect 薄缝接口不变(PG 仅触发线:单写者吞吐/多机写需求达阈值才立项,MySQL 不做) |
| S2 | boundary | 压测六场景:①并发 append ②micro-batch 上限批(条数/字节临界±1) ③429 背压风暴 ④SQLITE_FULL 注入 ⑤Litestream 恢复演练 ⑥keeper 8h 续期竞态 | 逐场景压 broker /v1/data 至限流/队列上限 | 超限返回 429+Retry-After 且 evidence_events 写 data_backpressure_429,已受理批次不丢不重(cursor 幂等);metrics 六件齐全可读:append_total/append_latency/backpressure_429_total/queue_depth/sqlite_full_total/restore_total |
| S3 | error | 畸形 batch/越权 op/执行侧(session)持 cbd_ grant 试图直读 DB/审计写入失败/SQLITE_FULL | 请求到达 broker /v1/data 与 cred 裁决分op校验 | 执行侧零读:直读一律拒绝;裁决按 op 分别 allow/deny,deny 与审计失败 fail-closed(不落数据行);错误响应与日志脱敏(无 cbd_ 明文/无行内容);SQLITE_FULL 返回明确错误码且事务回滚无半写,metrics sqlite_full_total+1 |
| S4 | wiring | 生产 caller:keeper(8h 周期续期 cbd_ grant,落盘 0600)、broker /v1/data、dash 只读面 | 真入口调用:keeper 续期→broker append→dash 读 evidence_events | keeper 续期文件权限 0600 且过期前完成、旧 grant 失效;broker caller 命中五表写入冒烟 rc0;dash 读到 db_hub_migrated/data_append_ok 持久行(非容器 stdout) |
| S5 | regression | 旧路径 task-table.json/envelope 文件流仍在,bridge.db 为新仓储;Litestream 副本可用 | 删/损坏本地 bridge.db 后走 Litestream restore 并重放 cursor 之后增量;同时请求 mysql dialect | 恢复后五表行数/cursor 与备份点一致且 evidence_events 写 litestream_restore_ok;mysql dialect 请求被明确拒绝(不做);旧文件流行为不变、无双写分叉 |
| S6 | behavior | dash.stickland.top 已部署含 DB 中枢状态卡 | 用户打开 dash 概览页 | 页面可指认物:DB中枢卡显示「已迁移」徽标与 keeper_tasks/envelopes 行数、最近 data_append_ok 时间;Playwright 文本断言命中徽标文案,截图为辅 |
| S7 | lifecycle | 数据源=keeper/broker writer 注册态;blobcas 内容寻址存储待启用 | 停用/移除某 writer,或启用 blobcas | 四问齐:谁注册=keeper/broker 启动登记 writer;谁移除=主会话/keeper 停用登记;移除后呈现=dash 该源中性空态且历史 evidence_events 保留;恢复路径=重新登记+cursor 续传/Litestream restore;blobcas 必须 retention sweep 落地并验 ref_count 后才启用,未过 retention 禁 enable |
| S8 | presentation | evidence_events 暂无行/某源未注册(预期无数据)与 SQLITE_FULL/审计 fail-closed(真故障)两种态 | 打开 dash DB中枢卡 | 预期无数据显示中性空态文案(如「暂无证据行」)禁 Error 红字;仅真故障红字告警并带错误码 |

任务(red只写测+失败名单,禁改Then,禁写实现):
在 feature-bridge 分支对应 bridge 仓代码树下,为 DB 中枢写红测:
SQLite仓储五表 keeper_tasks/envelopes/handles/blobs/evidence_events、dialect薄缝(sqlite实现,PG触发线/MySQL不做)、
cred KindData cbd_ grant分op裁决/执行侧零读/脱敏/审计fail-closed/keeper8h续期0600、
broker /v1/data micro-batch+429背压+metrics六件+SQLITE_FULL、blobcas retention后启用、Litestream恢复、压测六场景。
红测须对当前 main 失败(功能未实现),列失败名单;绿/蓝禁改测。
true_row_keywords: db_hub_migrated,data_append_ok,data_backpressure_429,litestream_restore_ok

retrigger: 1 (prev session run 53275295174 cancelled by concurrency)
redispatch 2027-01-02 18:20 owner b294c80a: retrigger run 53282602756 cancelled by concurrency, execute this red task now, write tests + failure list only.
redispatch 2027-01-02 18:20 owner b294c80a: retrigger run 53282602756 cancelled by concurrency, execute this red task now, write tests + failure list only.
redispatch 2027-01-02 18:20 owner b294c80a: retrigger run 53282602756 cancelled by concurrency, execute this red task now, write tests + failure list only.
<!-- retrigger: session-cancel-fix-20270102 concurrency group per-sha -->
redispatch 2027-01-02 18:20 owner b294c80a: retrigger run 53282602756 cancelled by concurrency, execute this red task now, write tests + failure list only.
