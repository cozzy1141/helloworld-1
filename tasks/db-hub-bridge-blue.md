phase: blue
# db-hub-bridge blue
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
任务(blue重构更优实现,测不变): 当前 db_hub.py 305行 diff覆盖72.6%<80。精简重构到<=130行:删防御性冗余/合并重复/短函数,14测仍全绿,测 sha 不变,目标 diff_pct>=80。

冻结测: scripts/db_hub_bridge/test_db_hub.py sha256 4a5c1b7c1052c2f3ae4dcf8f4b4fcc92363bb26110bfc1364ce0a6806fa28bc9 禁改测。
实现文件: scripts/db_hub_bridge/db_hub.py, API 以测为准:
MAX_BATCH=100; 异常 Denied/AuditFailed/DialectRejected/SqliteFull/Backpressure(status=429,retry_after>0);
issue_grant(op)->cbd_前缀token; open_dialect 仅 sqlite 其余 DialectRejected; redact 去 cbd_ 明文;
renew_grant_file(path,op) 0600 且旧 grant 失效; restore(bak,db)->Hub 写 litestream_restore_ok restore_total>=1;
Hub(db): migrate() 五表 keeper_tasks/envelopes/handles/blobs/evidence_events + db_hub_migrated 证据;
append_batch(grant,items,cursor) op=append 才许, 超 MAX_BATCH 抛 Backpressure 并写 data_backpressure_429,
cursor 幂等(重放 applied=0), 成功写 data_append_ok 返回 {applied,cursor};
单批 body 总字节 >512000 视为存储配额满抛 SqliteFull 且 metrics sqlite_full_total+1 无半写;
fail_audit=True 时 append 抛 AuditFailed 且零落行(fail-closed);
read(grant,table) op=read 才许(执行侧零读); metrics() 六件 append_total/append_latency/backpressure_429_total/queue_depth/sqlite_full_total/restore_total;
backup(path); card() 含 已迁移/keeper_tasks/data_append_ok; presentation() 空态 暂无证据行 无 Error, fault 时含故障码;
register_writer/remove_writer/writers; enable_blobcas(retention_verified=False) 抛 Denied, True 返回 True。
验证: python3 -m unittest discover -s scripts/db_hub_bridge -v 全绿。
true_row_keywords: db_hub_migrated,data_append_ok,data_backpressure_429,litestream_restore_ok

| S1 | happy | bridge.db SQLite(WAL,单写者)已迁移 keeper_tasks/envelopes/handles/blobs/evidence_events 五表,dialect薄缝仅 sqlite 实现,cred KindData 已发 cbd_ 前缀 grant(分op:append/read/admin) | keeper 经 broker POST /v1/data micro-batch 追加 task/envelope/handle/blob 引用与 evidence_events 行 | 同事务落五表且 evidence_events 写 data_append_ok 与 db_hub_migrated 行;响应含 applied 计数与 cursor;dialect 薄缝接口不变(PG 仅触发线:单写者吞吐/多机写需求达阈值才立项,MySQL 不做) |
| S2 | boundary | 压测六场景:①并发 append ②micro-batch 上限批(条数/字节临界±1) ③429 背压风暴 ④SQLITE_FULL 注入 ⑤Litestream 恢复演练 ⑥keeper 8h 续期竞态 | 逐场景压 broker /v1/data 至限流/队列上限 | 超限返回 429+Retry-After 且 evidence_events 写 data_backpressure_429,已受理批次不丢不重(cursor 幂等);metrics 六件齐全可读:append_total/append_latency/backpressure_429_total/queue_depth/sqlite_full_total/restore_total |
| S3 | error | 畸形 batch/越权 op/执行侧(session)持 cbd_ grant 试图直读 DB/审计写入失败/SQLITE_FULL | 请求到达 broker /v1/data 与 cred 裁决分op校验 | 执行侧零读:直读一律拒绝;裁决按 op 分别 allow/deny,deny 与审计失败 fail-closed(不落数据行);错误响应与日志脱敏(无 cbd_ 明文/无行内容);SQLITE_FULL 返回明确错误码且事务回滚无半写,metrics sqlite_full_total+1 |
| S4 | wiring | 生产 caller:keeper(8h 周期续期 cbd_ grant,落盘 0600)、broker /v1/data、dash 只读面 | 真入口调用:keeper 续期→broker append→dash 读 evidence_events | keeper 续期文件权限 0600 且过期前完成、旧 grant 失效;broker caller 命中五表写入冒烟 rc0;dash 读到 db_hub_migrated/data_append_ok 持久行(非容器 stdout) |
| S5 | regression | 旧路径 task-table.json/envelope 文件流仍在,bridge.db 为新仓储;Litestream 副本可用 | 删/损坏本地 bridge.db 后走 Litestream restore 并重放 cursor 之后增量;同时请求 mysql dialect | 恢复后五表行数/cursor 与备份点一致且 evidence_events 写 litestream_restore_ok;mysql dialect 请求被明确拒绝(不做);旧文件流行为不变、无双写分叉 |
| S6 | behavior | dash.stickland.top 已部署含 DB 中枢状态卡 | 用户打开 dash 概览页 | 页面可指认物:DB中枢卡显示「已迁移」徽标与 keeper_tasks/envelopes 行数、最近 data_append_ok 时间;Playwright 文本断言命中徽标文案,截图为辅 |
| S7 | lifecycle | 数据源=keeper/broker writer 注册态;blobcas 内容寻址存储待启用 | 停用/移除某 writer,或启用 blobcas | 四问齐:谁注册=keeper/broker 启动登记 writer;谁移除=主会话/keeper 停用登记;移除后呈现=dash 该源中性空态且历史 evidence_events 保留;恢复路径=重新登记+cursor 续传/Litestream restore;blobcas 必须 retention sweep 落地并验 ref_count 后才启用,未过 retention 禁 enable |
| S8 | presentation | evidence_events 暂无行/某源未注册(预期无数据)与 SQLITE_FULL/审计 fail-closed(真故障)两种态 | 打开 dash DB中枢卡 | 预期无数据显示中性空态文案(如「暂无证据行」)禁 Error 红字;仅真故障红字告警并带错误码 |
