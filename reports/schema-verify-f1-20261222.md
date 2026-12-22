# schema-verify v14 派生断言 F1：核验与硬化（20261222）

- Marker：`SCHEMA-VERIFY-F1-DONE`
- 任务分支：`fix/schema-verify-f1-20261222`
- 基线：`origin/beta` = `358e4f7`（`docs(merge-batch): settle 1948 merge report`）
- 隔离工作区：`/work/bridge-fix-schema-verify-f1-20261222`（独立 `git worktree`，名含 lane 标识）
- 会话专属临时目录：`/tmp/schemavf1.poPC64`
- 源仓库：`/work/bridge`（只读检查；未改其未提交的 `.pi/mcp.json`）

## Gate0 正面证据

- `hostname` = `4fa0691ba9bd`（不是 `hcss-ecs-47d5`，非 BLOCKED 主机）。
- `/work` 存在；`/work/bridge` 是 git 工作树。
- `origin` 经 `insteadOf` rewrite 到 broker：
  `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`。
- `df -h /work`：`overlay 108G 1.7G used 107G avail 2%`（余量充足）。
- 未匿名直连 `github.com` 私仓；凭据值未写入日志、报告或提交。

## 0. 结论

基线 `origin/beta` 已包含上一轮合并进来的 F1 manifest 投影与脚本改造：
`cmd/bridge-schema manifest --json`、`SchemaManifestSnapshot()`、脚本从 manifest
派生 `CURRENT_SCHEMA` / `strip()` / 冷启动表索引断言均已存在。本 lane 不再重复造一套
投影，而是按“断言必须与真实 executor 落盘 ledger 一致”的口径补齐核验并硬化：

1. 新增 Go 夹具 `TestSchemaManifestMatchesFreshExecutorLedger`：用真实
   `bridgedb.Open` 迁移空库，逐行核对 executor 写入的 `schema_migrations`
   与 `SchemaManifestSnapshot()` 的 compatibility version / identity / legacy name。
2. 脚本 `derive_current_schema` 除核对 `MAX(version)` 外，增加逐 identity 交叉核对：
   manifest 每个 migration 的 `version` 必须对应 executor ledger 中同名行
   （legacy 用迁移名，timestamp 用完整 `YYYYMMDDHHMMSS_slug` identity），且版本连续。
3. 在隔离 worktree 真跑整树门与 schema 校验脚本冒烟：`go test` 全绿，
   `SCRIPT_RC=0`、`SUMMARY pass=15 fail=0 unknown=0`。

本支只推 fix 分支，未合 `beta`/`main`，未部署。

## 1. 修改模块

- `internal/bridgedb/schema_verify_f1_test.go`
  - 新增 `TestSchemaManifestMatchesFreshExecutorLedger`：真实 executor 空库迁移后的
    ledger 与 manifest 投影逐项一致（含 legacy `legacy:<n>`、timestamp identity、
    版本号）。
  - 保留原有 `TestSchemaVerifyScriptDerivesLayerAssertionsF1PullForward`
    （禁止脚本写死 layer）与 `TestSchemaManifestRegistersV14Layer`。
- `scripts/verify-schema-v12-rollback-20261221.sh`
  - `derive_current_schema` 在 `manifest current_version == migrated DB max` 基础上，
    新增 manifest per-identity version 与 executor ledger 行的逐项核对；不匹配即
    `FAIL` 退出，避免 manifest 描述出 executor 从未应用的形状。

## 2. 测试与整树门

确切命令：

```bash
cd /work/bridge-fix-schema-verify-f1-20261222
go build ./...; echo BUILD_RC=$?
go vet ./internal/bridgedb ./cmd/bridge-schema; echo VET_RC=$?
go test ./internal/bridgedb ./cmd/bridge-schema -count=1; echo TEST_RC=$?
```

结果原文：

```text
BUILD_RC=0
VET_RC=0
ok  	github.com/stickland1101/bridge/internal/bridgedb	7.879s
?   	github.com/stickland1101/bridge/cmd/bridge-schema	[no test files]
TEST_RC=0
```

## 3. 冒烟（真实运行）

修改模块：schema v12 rollback/upgrade/downgrade 校验脚本 + schema manifest 投影
（真实 `bridge` / `bridge-schema` 二进制 + 真实 SQLite 夹具 + 真实旧 v10 二进制）。

前置：本机浅克隆缺旧提交 `09bff67`，按 bounded 历史抓取（非 `--unshallow`）：

```bash
cd /work/bridge-fix-schema-verify-f1-20261222
git fetch --depth 500 origin beta
```

确切命令：

```bash
cd /work/bridge-fix-schema-verify-f1-20261222
SCHEMA_V12_WORK=/tmp/schemavf1.poPC64/smoke2 \
  bash scripts/verify-schema-v12-rollback-20261221.sh
echo SCRIPT_RC=$?
```

结果原文（无凭据/无敏感路径）：

```text
PASS build_current_binary: built current bridge binary
PASS build_schema_binary: built bridge-schema manifest/verify binary
PASS derive_current_schema: CURRENT_SCHEMA=18 from built binary registry manifest (single source of truth), migrated DB max=18 and every manifest identity/version matches the executor ledger
PASS coldstart_empty_db: bridge db migrate+health rc=0, schema=18, all manifest tables/indexes present
PASS old_v11_upgrade_through_v12: v11 -> v18 applied v12 dynconc + v13 lane_events, old row preserved
PASS v12_upgrade_to_current: v12 -> v18, dynconc rows/policy and old row preserved
PASS snapshot_backup_restore_v12: online snapshot/restore rolled v13 path back to v12 snapshot then reopened cleanly
PASS schema_downgrade_v12_to_v11_reapply: dropped v13/v12 additive tables+rows to v11, reapply rebuilt cleanly preserving older row
PASS old_v10_binary_on_v12: v10 health/migrate exit non-zero degraded=schema_newer, v12 DB logical state unchanged
PASS repeated_start_idempotent: two extra db migrate runs rc=0; migration rows/checksums and v12 rows unchanged
PASS bad_corrupt_file: migrate rc=1, file hash unchanged
PASS bad_half_missing_v12_table: migrate rc=1 health rc=1, migration rows/checksums and data unchanged
PASS bad_half_missing_v12_row: migrate rc=1, no row12 inserted and data/meta unchanged
PASS bad_v12_checksum_drift: migrate rc=1, checksum/data unchanged
PASS real_consumer_smoke: bridge db migrate + bridge dynconc status + bridge dynconc tick rc=0 on restored snapshot
SUMMARY pass=15 fail=0 unknown=0 work=/tmp/schemavf1.poPC64/smoke2
SCRIPT_RC=0
```

## 4. 新问题节

非阻塞、已登记观察：`internal/bridgedb/schema_registry.go` 按 timestamp ID 时间序派生
compatibility version（当前：pipeline=14、trunk_queue_gate=15、docs_channel=16、
branch_events_sla=17、train_changes=18，fresh executor ledger 与之一致）；而
`internal/bridgedb/schema.go` 中历史常量/注释仍按旧合并落库顺序写为
train_changes=15、branch_events=16、trunk_queue_gate=17、docs_channel=18。
`CurrentSchemaVersion` 与 `MAX(version)` 仍同为 18，且当前 v12 夹具 `strip()` 到
11/12 会移除全部 timestamp 层，故本次冒烟不受影响；但若后续在既有 beta 库上按
manifest 的 per-identity version 做层选择，需先统一该历史版本映射或从实际 ledger
读取。未在本 lane 改动该跨模块注册表，留作后续 PLAN。

## 5. 全流程与结算

- 资源：
  - `/work/bridge`：源仓只读检查，未改其未提交改动。
  - `/work/bridge-fix-schema-verify-f1-20261222`：本 lane 独立 worktree（分支
    `fix/schema-verify-f1-20261222`，基线 `358e4f7`）。
  - `/tmp/schemavf1.poPC64`：会话专属临时目录（夹具与二进制输出）。
  - `origin/fix/schema-verify-f1-20261222`：只推本支；未合 `beta`/`main`，未部署，
    未删分支。
- 推送后以 `git ls-remote origin refs/heads/fix/schema-verify-f1-20261222` 自核 HEAD
  等于本分支提交且提交为本支增量。
- 结算状态：**已结算待合**（等待进入 `beta`/crawl 合并批）。

## PLAN / 欠账

- `[PLAN-1]` 统一 `schema.go` 历史常量/注释与 `schema_registry.go` 派生版本映射（见第 4 节），
  或在脚本层改为读取实际 ledger 的 identity→version 映射，避免既有 beta 库与 fresh 库
  映射差异。
- `[PLAN-2]` 本支未合 `beta`/`main`；按流程由后续 merge 批处理。
