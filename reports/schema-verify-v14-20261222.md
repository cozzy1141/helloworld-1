# schema v14 校验脚本修复：verify-schema-v12-rollback（20261222）

- Marker：`SCHEMA-VERIFY-V14-DONE`
- 任务分支：`fix/schema-verify-v14-20261222`
- 基线：`origin/beta` = `33067f60`（`merge(beta): fix/relay-keepersnap-rebase-beta-20261222 (7773)`）；分支自其建立
- 隔离工作区：`/work/bridge-lane`（`git worktree`，独立 checkout；未改动 `/work/bridge` 里他人的未提交改动）
- 复现工作区：`/work/bridge-repro954`（detached `954daa10`）
- Gate0 正面证据：`hostname=e5193a88cdbd`（12 位 hex 只作记录，**不作为**沙箱判据）；`/work` 存在；`/work/bridge` 是 git 工作树；origin 经 `insteadOf` rewrite 到 `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`（broker）；`df -h /work` = `overlay 108G 6.7G used 102G avail 7%`
- 凭据面：只使用 broker rewrite + `cred-git-helper`；未匿名直连 `github.com` 私仓；凭据值未写入日志、报告或提交

## 0. 结论

`scripts/verify-schema-v12-rollback-20261221.sh` 的断言把“当前 schema”硬编码成 13，且 `strip()` 只回退 v13/v12 两层。当前 beta 树是 v14（`pipeline_tables` 时间戳迁移），因此 v12 夹具 DB 里残留 v14 的迁移行和三张 pipeline 表，导致升级/降级/旧二进制/冒烟共 6 项失败。

修复后：`CURRENT_SCHEMA` 从被测二进制的真实迁移集派生（单真相源），`strip()` 覆盖 v14，并在当前 beta 树上实跑得到 **RC=0，14 PASS / 0 FAIL / 0 UNKNOWN**。

产品行为本身是正确的：复现中旧 v10 二进制对 v14 库 fail-closed，`degraded_reason=schema_newer`、`schema_version=14`、`binary_schema_version=10`，且 health/migrate 均非零退出、DB 逻辑状态未变。

## 1. 失败证据（先红，修复前）

确切命令（在 `954daa10` 的干净 worktree，脚本为本分支修复前的版本）：

```bash
cd /work/bridge-repro954 && SCHEMA_V12_WORK=/tmp/lane-schemav14-repro954 bash scripts/verify-schema-v12-rollback-20261221.sh
echo "RC=$?"
```

原文摘要：

```text
RC=1
SUMMARY pass=7 fail=6 unknown=0 work=/tmp/lane-schemav14-repro954
```

6 个 FAIL：

| id | 现象 | 根因 |
| --- | --- | --- |
| `coldstart_empty_db` | 期望 `max=13`、迁移 1..13，实际 `max=14`（多 `20261221214736_pipeline_tables`） | 硬编码当前版本 |
| `old_v11_upgrade_through_v12` | 升级后 `max=14`，断言 `max=13` | 同上 |
| `v12_upgrade_to_current` | 升级后 `max=14`，断言 `max=13` | 同上 |
| `schema_downgrade_v12_to_v11_reapply` | strip 到 11 后仍 `max=14`（v14 行未删） | `strip()` 未处理 v14 |
| `old_v10_binary_on_v12` | 夹具 DB 仍是 v14，旧 v10 报 `schema_version=14` 而非 12 | `strip()` 未处理 v14 |
| `real_consumer_smoke` | 冒烟迁移后 health `schema_version=14`，断言 13 | 硬编码当前版本 |

7 个 PASS（同名用例全部保留）：`build_current_binary`、`snapshot_backup_restore_v12`、`repeated_start_idempotent`、`bad_corrupt_file`、`bad_half_missing_v12_table`、`bad_half_missing_v12_row`、`bad_v12_checksum_drift`。

## 2. 修复内容

单文件：`scripts/verify-schema-v12-rollback-20261221.sh`。

1. **当前版本单真相源**：构建后先用被测二进制迁移一个 scratch DB，从 `schema_migrations` 的 `MAX(version)` 得到 `CURRENT_SCHEMA` 并导出；不再写死 13 或 14。
2. **冷启动交叉校验**：`max == CURRENT_SCHEMA`、迁移版本连续 `1..CURRENT_SCHEMA`、health 的 `schema_version`/`binary_schema_version` 都等于派生值；保留 v12 dynconc 表/索引与 v13 `lane_events` 断言；当派生版本 ≥14 时追加 `changes/trains/pipeline_events` 存在性断言。
3. **`strip()` 覆盖 v14**：`target < 14` 时 drop `pipeline_events/trains/changes`；`target < 13` 时 drop `lane_events`；`target < 12` 时 drop dynconc 四表；最后统一 `DELETE FROM schema_migrations WHERE version > target`（时间戳迁移版本是动态分配的，因此按范围删，不写死 id）。
4. 5 处“当前版本”断言全部改为 `CURRENT_SCHEMA`（冷启动、v11 升级、v12 升级、downgrade reapply、consumer smoke）。
5. **PASS_TO_PASS 未删减**：原有 13 个用例 id 全部保留，只新增 `derive_current_schema`；夹具只增不减（新增 v14 pipeline 表回退与冷启动断言）。

## 3. 整树门

在 `/work/bridge-lane`（33067f60 + 本分支改动）：

```text
$ go build ./...
BUILD_RC=0

$ go vet ./...
VET_RC=0        # 无输出

$ go test ./internal/bridgedb/
TEST_RC=0
ok  github.com/stickland1101/bridge/internal/bridgedb  7.701s
```

## 4. 修改模块冒烟（真实运行，不是 unit/build）

模块：schema v12 rollback/upgrade/downgrade 校验脚本（真实 bridge 二进制 + 真实 SQLite 夹具 + 真实旧 v10 二进制）。

确切命令：

```bash
cd /work/bridge-lane && SCHEMA_V12_WORK=/tmp/lane-schemav14-fixed bash scripts/verify-schema-v12-rollback-20261221.sh
echo "RC=$?"
```

结果原文：

```text
RC=0
SUMMARY pass=14 fail=0 unknown=0 work=/tmp/lane-schemav14-fixed
```

逐项（全部 PASS）：

```text
PASS build_current_binary
PASS derive_current_schema: CURRENT_SCHEMA=14 from built binary migration set (single source of truth)
PASS coldstart_empty_db
PASS old_v11_upgrade_through_v12
PASS v12_upgrade_to_current
PASS snapshot_backup_restore_v12
PASS schema_downgrade_v12_to_v11_reapply
PASS old_v10_binary_on_v12
PASS repeated_start_idempotent
PASS bad_corrupt_file
PASS bad_half_missing_v12_table
PASS bad_half_missing_v12_row
PASS bad_v12_checksum_drift
PASS real_consumer_smoke
```

## 5. 新问题节

无新增阻塞问题。一个维护性观察（非欠账、未登记 PLAN）：`strip()` 的反向 drop 是按历史层显式列出的；将来若再有“新增表”的时间戳迁移，v12 夹具需要同步补一行反向 drop，否则会残留表。当前 v14 层已覆盖。

## 6. 全流程节

- 碰到的资源：
  - `/work/bridge`：源 git 仓库；只读（`git worktree add`），其 92 个未提交改动保持原样未碰。
  - `/work/bridge-lane`：本 lane 的独立 worktree（分支 `fix/schema-verify-v14-20261222`，基线 `33067f60`）。
  - `/work/bridge-repro954`：detached `954daa10` 复现 worktree。
  - `/tmp/lane-schemav14-repro954`、`/tmp/lane-schemav14-fixed`：脚本夹具/二进制临时目录。
  - `origin/fix/schema-verify-v14-20261222`：只推本支；未合 beta/main，未部署。
- 不存在时怎么办：`/work` 缺失或主机是 `hcss-ecs-47d5` 即 BLOCKED（零写停）；worktree 缺失时从 `origin/beta` 重建；broker 首次返回 502 时重试（本次第 3 次成功），仍不通则如实 blocked。
- 欠账：无新增欠账，因此无 PLAN 写入（仓库根也没有现成 PLAN 文件可追加）。
- 推送自核：`git ls-remote origin fix/schema-verify-v14-20261222` 返回本支头，头 ≠ 基线 `33067f60`，本支相对基线独有提交 >0。
