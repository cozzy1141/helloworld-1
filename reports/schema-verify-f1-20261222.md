# schema-verify v14 派生断言 F1 拉前（20261222）

- Marker：`SCHEMA-VERIFY-F1-DONE`
- 任务分支：`fix/schema-verify-f1-20261222`
- 基线：`main` = `5cdc51b0`（隔离 clone）
- 隔离工作区：`/work/bridge-schemavf1`；会话专属临时目录：`/tmp/schemavf1.gRVTpX`
- 检查点：`2e2c1199`（F1 实现 + 夹具；报告提交为分支 HEAD，推后以 `ls-remote` 自核）

## Gate0 正面证据

- `hostname` = `373bf9415328`：12 位 hex 只作记录，**不作为**沙箱判据。
- `/work` 存在；`/work/bridge` 是 git 工作树；隔离目录 `/work/bridge-schemavf1` 为独立 clone。
- `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`（broker）。
- `git config --get-regexp insteadOf`：`https://github.com/` 与 `git@github.com:` 均 rewrite 到 `https://code.stickland.top/v1/cred/v1/git/git/github/`。
- `df -h /work`：`overlay 108G 2.6G used 106G avail 3%`（>=20G）。
- 凭据由 capability broker 提供；未匿名直连 github.com 私仓，未把凭据写入日志/报告/提交。

## 0. 结论

F1 是“schema-verify 脚本的 layer 断言必须从 registry 派生，不能写死 v14”。本支在 `main` 上独立补齐：

1. `bridge-schema manifest --json` 输出单一 registry 投影（派生兼容版本 + 每个迁移身份的 table/index 要求）。
2. `verify-schema-v12-rollback-20261221.sh` 的 `strip()`、冷启动断言、v12/v13 名称断言全部改读 manifest，不再出现 `target < 14/13/12`、`if cur >= 14` 或 v14 表名列表。
3. 失败夹具先红后绿；脚本真跑 `SCRIPT_RC=0`，`SUMMARY pass=15 fail=0 unknown=0`。

本支只推 fix 分支，未合 `beta`/`main`，未部署。

## 1. 失败夹具（先红）

夹具：`internal/bridgedb/schema_verify_f1_test.go`（断言脚本不得写死 layer，且必须使用 `bridge-schema`/`manifest`）。

修复前实测：

```text
=== RUN   TestSchemaVerifyScriptDerivesLayerAssertions
    schema_verify_f1_test.go:36: schema verify script still hardcodes layer assertion "target < 14"; derive it from the schema manifest
    schema_verify_f1_test.go:36: schema verify script still hardcodes layer assertion "target < 13"; derive it from the schema manifest
    schema_verify_f1_test.go:36: schema verify script still hardcodes layer assertion "target < 12"; derive it from the schema manifest
    schema_verify_f1_test.go:36: schema verify script still hardcodes layer assertion "if cur >= 14"; derive it from the schema manifest
    schema_verify_f1_test.go:36: schema verify script still hardcodes layer assertion "(\"changes\",\"trains\",\"pipeline_events\")"; derive it from the schema manifest
    schema_verify_f1_test.go:41: schema verify script does not derive assertions from schema bridge-schema
    schema_verify_f1_test.go:41: schema verify script does not derive assertions from schema manifest
--- FAIL: TestSchemaVerifyScriptDerivesLayerAssertions (0.00s)
FAIL
RED_RC=1
```

说明：修复提交时为避免与 7895 支同名测试在 merge 后重复定义，测试改名为 `TestSchemaVerifyScriptDerivesLayerAssertionsF1PullForward`；断言内容不变。

修复后：

```text
=== RUN   TestSchemaVerifyScriptDerivesLayerAssertionsF1PullForward
--- PASS: TestSchemaVerifyScriptDerivesLayerAssertionsF1PullForward (0.00s)
=== RUN   TestSchemaManifestRegistersV14Layer
--- PASS: TestSchemaManifestRegistersV14Layer (0.00s)
PASS
ok  github.com/stickland1101/bridge/internal/bridgedb  0.013s
RC=0
```

## 2. 修改内容

- 新增 `internal/bridgedb/schema_registry.go`：`schemaCompatVersions` / `schemaHighWater` / `legacyHighWater` / `SchemaVersionForMigration` / `SchemaManifestSnapshot`。legacy 保留冻结整数；timestamp 按完整 ID 排序后从 legacy 高水位顺序分配。
- `internal/bridgedb/schema_verify.go`：只给 `schemaTableRequirement` / `schemaIndexRequirement` 增加 `identity()`（timestamp 用 MigrationID，legacy 用 `legacy:<n>`），**未改** `verifySchema` 的签名或判定逻辑。
- `cmd/bridge-schema/main.go`：新增 `manifest [--json]`（始终输出 JSON）。
- `scripts/verify-schema-v12-rollback-20261221.sh`：构建 `bridge-schema`，`CURRENT_SCHEMA` 从 manifest 派生并与迁移后 `MAX(version)` 交叉核对；`strip()` 按 manifest 中 `version > target` 的 layer 反向 drop index/table；冷启动遍历 manifest 全部 tables/indexes。

## 3. 登记面清单

`bridge-schema manifest --json`：

```text
current_version=15 legacy_high_water=13 migrations=15
```

| version | identity | name | legacy/timestamp | tables | indexes |
| --- | --- | --- | --- | --- | --- |
| 1 | `legacy:1` | `initial_unified_schema` | legacy | - | - |
| 2 | `legacy:2` | `cross_executor_mailbox_v1` | legacy | - | - |
| 3 | `legacy:3` | `lane_queue_attempt_epoch` | legacy | - | - |
| 4 | `legacy:4` | `source_observations` | legacy | - | - |
| 5 | `legacy:5` | `deploy_canary_results` | legacy | - | - |
| 6 | `legacy:6` | `executor_memory_telemetry` | legacy | - | - |
| 7 | `legacy:7` | `lane_ledger_evaluations` | legacy | - | - |
| 8 | `legacy:8` | `lane_queue_authority` | legacy | - | - |
| 9 | `legacy:9` | `pool_supply_watermark` | legacy | - | - |
| 10 | `legacy:10` | `sched_telemetry_policy` | legacy | - | - |
| 11 | `legacy:11` | `executor_heartbeat_state` | legacy | - | - |
| 12 | `legacy:12` | `dynconc_shadow_controller` | legacy | dynconc_policy, dynconc_state, dynconc_ticks, dynconc_metrics | idx_dynconc_ticks_at, idx_dynconc_metrics_group |
| 13 | `legacy:13` | `lane_events` | legacy | lane_events | idx_lane_events_lane, idx_lane_events_created, idx_lane_events_kind |
| 14 | `20261221214736_pipeline_tables` | `pipeline_tables` | timestamp | changes, trains, pipeline_events | idx_changes_lane, idx_changes_state_updated, idx_changes_repo_branch, idx_trains_change, idx_trains_state_updated, idx_trains_lane, idx_pipeline_events_change, idx_pipeline_events_train, idx_pipeline_events_lane, idx_pipeline_events_kind_created |
| 15 | `20261222072121_train_changes` | `train_changes` | timestamp | train_changes | idx_train_changes_change, idx_train_changes_lane, idx_train_changes_updated |

v14 的关键面：`changes` / `trains` / `pipeline_events` + 10 个索引；v15 为 `train_changes` + 3 个索引。脚本消费的是这份 manifest，不是数字常量。

## 4. 与 7895（`fix/schema-v14-unify-20261222@ac4df1d7`）冲突面逐项

7895 已结算待下批 merge；本支**未改其分支**。以下为 merge 时必须逐项收敛的面：

| # | 面 | 7895 @ac4df1d7 | 本支 F1 | merge 动作 |
| --- | --- | --- | --- | --- |
| 1 | `internal/bridgedb/schema_registry.go` | 完整 registry + `refreshCurrentSchemaVersion()`；manifest 含 branch_events_sla | 只加 manifest 投影；不刷新 `CurrentSchemaVersion` | 以 7895 的完整 registry 为准，保留本支 manifest 字段/测试 |
| 2 | `internal/bridgedb/store.go` | `CurrentSchemaVersion` 从 const 改为 `schemaHighWater(migrations)` 派生变量 | 未改，仍是 `trainChangesSchemaVersion` | 采用 7895 派生变量；本支 `TestSchemaManifestRegistersV14Layer` 的 `manifest.CurrentVersion == CurrentSchemaVersion` 继续成立 |
| 3 | `internal/bridgedb/schema.go` | 删除 `pipelineTablesSchemaVersion=14`、`trainChangesSchemaVersion=15` 等分支数字常量 | 保留这些常量（verifySchema 仍使用） | 采用 7895 删除；同步改本支 manifest 测试为 identity 断言 |
| 4 | `internal/bridgedb/schema_verify.go` | 重写 `verifySchema` 为 applied-identity 校验，去掉 requirement 的 timestamp `Version` | 只加 `identity()` 方法，`verifySchema` 行为不变 | 以 7895 重写为准；本支 `identity()` 思路已被其 registry 覆盖，保留其一即可 |
| 5 | `cmd/bridge-schema/main.go` | 新增 `manifest` + `verify --db` | 只新增 `manifest` | 合并两个子命令；manifest 输出以 7895 的 16 层（多 branch_events_sla）为准 |
| 6 | `scripts/verify-schema-v12-rollback-20261221.sh` | 同一组 F1 hunk（manifest 派生 strip/冷启动） | 直接复用该组 hunk；manifest 为当前 main 的 15 层 | 文本大概率同块冲突：保留 7895 版本即可，本支无额外语义 |
| 7 | 测试 | `schema_unify_failfirst_test.go`（collision + CurrentSchemaVersion + 脚本 F1 三个夹具） | `schema_verify_f1_test.go`（脚本 F1 改名 + v14 manifest 登记） | 两个文件可共存；不得保留同名 `TestSchemaVerifyScriptDerivesLayerAssertions` 两份 |
| 8 | 报告 | `reports/schema-v14-unify-20261222.md` | 本报告 | 各自保留；本报告不声称已合 beta/main |

冲突结论：本支只拉前 F1 的“脚本从 manifest 派生”这一面；7895 的完整 registry/verifySchema 统一仍是下一批 merge 的收敛目标。两者不是互相替代关系。

## 5. 整树门与相关包测试

```bash
cd /work/bridge-schemavf1
go build ./...; echo "BUILD_RC=$?"
go vet ./internal/bridgedb ./cmd/bridge-schema; echo "VET_RC=$?"
go test ./internal/bridgedb ./cmd/bridge-schema -count=1; echo "TEST_RC=$?"
```

原文结果：

```text
BUILD_RC=0
VET_RC=0
ok  github.com/stickland1101/bridge/internal/bridgedb  9.292s
?   github.com/stickland1101/bridge/cmd/bridge-schema  [no test files]
TEST_RC=0
```

## 6. 修改模块冒烟（真实运行）

模块：schema v12 rollback/upgrade/downgrade 校验脚本（真实 `bridge` / `bridge-schema` 二进制 + 真实 SQLite 夹具 + 真实旧 v10 二进制）。

确切命令：

```bash
cd /work/bridge-schemavf1
SCHEMA_V12_WORK=/tmp/schemavf1.gRVTpX/verify-full2 \
  bash scripts/verify-schema-v12-rollback-20261221.sh
```

结果原文：

```text
SCRIPT_RC=0
PASS build_current_binary: built current bridge binary
PASS build_schema_binary: built bridge-schema manifest/verify binary
PASS derive_current_schema: CURRENT_SCHEMA=15 from built binary registry manifest (single source of truth), migrated DB max=15
PASS coldstart_empty_db: bridge db migrate+health rc=0, schema=15, all manifest tables/indexes present
PASS old_v11_upgrade_through_v12: v11 -> v15 applied v12 dynconc + v13 lane_events, old row preserved
PASS v12_upgrade_to_current: v12 -> v15, dynconc rows/policy and old row preserved
PASS snapshot_backup_restore_v12: online snapshot/restore rolled v13 path back to v12 snapshot then reopened cleanly
PASS schema_downgrade_v12_to_v11_reapply: dropped v13/v12 additive tables+rows to v11, reapply rebuilt cleanly preserving older row
PASS old_v10_binary_on_v12: v10 health/migrate exit non-zero degraded=schema_newer, v12 DB logical state unchanged
PASS repeated_start_idempotent: two extra db migrate runs rc=0; migration rows/checksums and v12 rows unchanged
PASS bad_corrupt_file: migrate rc=1, file hash unchanged
PASS bad_half_missing_v12_table: migrate rc=1 health rc=1, migration rows/checksums and data unchanged
PASS bad_half_missing_v12_row: migrate rc=1, no row12 inserted and data/meta unchanged
PASS bad_v12_checksum_drift: migrate rc=1, checksum/data unchanged
PASS real_consumer_smoke: bridge db migrate + bridge dynconc status + bridge dynconc tick rc=0 on restored snapshot
SUMMARY pass=15 fail=0 unknown=0 work=/tmp/schemavf1.gRVTpX/verify-full2
```

## 7. 新问题节

无新增阻塞问题。

过程记录（非阻塞）：首次冒烟时浅 clone 缺旧提交 `09bff67`，脚本如实 `UNKNOWN old_v10_binary_on_v12` 且 `SCRIPT_RC=1`；按 bounded `git fetch --depth 500 origin beta`（非 `--unshallow`）取得该历史后重跑，`SCRIPT_RC=0`。未绕过 broker，未匿名直连。

## 8. 全流程与结算

- 使用资源：`/work/bridge`（源仓只读检查）；`/work/bridge-schemavf1`（本 lane 独立 clone）；`/tmp/schemavf1.gRVTpX`（会话专属临时目录）。
- 未使用共享 checkout；未改动 `/work/bridge` 中他人的未提交改动。
- 远端分支：`origin/fix/schema-verify-f1-20261222`；推送后以 `git ls-remote` 自核 HEAD。
- 未合 `beta`/`main`，未部署，未删除分支。
- 结算状态：**已结算待合**（merge 后才算完成）。

## PLAN / 欠账

- `[PLAN-1]` 与 7895 `ac4df1d7` 的 merge 必须按第 4 节逐项收敛 registry / `verifySchema` / 测试同名问题。
- `[PLAN-2]` 本支未合 beta/main；由后续 merge 批处理。
