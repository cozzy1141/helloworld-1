# storage-db-events 2026-12-24（本地实现路，与远程 session 8580 竞速）

基线：本地最新副本 tmp-cred12-integrate/bridge 复制到 tmp-storage-db-events/bridge（无 .git，基线 head 不可考，集成时以文件 sha 对齐）。

## 改动
1. lane_events 聚合：迁移 20261224110400_lane_events_aggregate 加 repeat_count/first_seen/last_seen，存量 illegal_transition/activity_after_terminal 按 (lane_id,kind,from_state,to_state) CTE 聚合去重（20 万重复行夹具 8.6s→207 行，生产 148.6 万行预计约 1 分钟级、迁移事务内），partial unique index 执法；AppendLaneEvent 对聚合 kind upsert（count+1、last_seen/reason 更新），其余 kind 保持 append-only；ListLaneEvents 返回新字段。
2. cred_events 索引瘦身 v5（CredSchemaVersion 4→5）：删前缀冗余 idx_cred_events_repo（被 repo_ref 覆盖）、idx_cred_events_lane（被 lane_decision 覆盖）；trace/cap/ref 改 partial WHERE col<>''，QueryEvents 加非空守卫使 partial 可用。
3. auto_vacuum：bridgedb/credevents DSN 加 auto_vacuum(INCREMENTAL)（新库默认；存量库 pragma 单独设置不生效、无副作用）；MigrateAutoVacuumIncremental(ctx,path,enabled) 一次性迁移（VACUUM INTO→pragma→VACUUM→integrity_check→换文件留 .pre-autovacuum），默认不自动执行，须停写维护窗调用。

## 验收证据
- fail-first：TestLaneEventAggregateIllegalTransition100 先红 RC=1（RepeatCount 不存在），实现后 PASS（100 次同条件→1 行 count=100 first=1000 last=1099，非聚合 kind 仍 3 行）。
- EXPLAIN（TestCredIndexSlimmingExplain PASS）：repo→idx_cred_events_repo_ref、lane→idx_cred_events_lane_decision、trace/ref/cap→各自 partial 索引，全部 SEARCH USING COVERING INDEX，无全表扫；公共查询结果不变。
- 冒烟：TestMigrateAutoVacuumIncrementalSmoke PASS（开关关 no-op、开转换+integrity ok、幂等）；go vet 三包 RC=0；cmd/bridge build 见 REPORT。
- 全包：lanelledger ok 80.6s、credevents ok 26.5s；bridgedb 全包仅 TestSchemaV9MigrationAndRollbackOrder 一红（回滚清单未含新迁移，已补回滚步骤单跑 PASS），其余过。

## 冲突面
internal/lanelledger/events.go、internal/bridgedb/{migration_20261224110400_lane_events_aggregate.go,autovacuum.go,schema_verify.go,store.go,schema_v9_test.go}、internal/credevents/{schema.go,query_test.go} + 3 个新测试文件。cred schema 版本 4→5 与 cred12 集成包同文件冲突需对齐；lane_events 列新增与 retention 路（§2.3）读端兼容（新列有默认值）。
未做：allow 行聚合（审计语义待裁决）、生产迁移执行、部署。
