# 磁盘 P0：retention/session-git prune 接线核查与补齐（0948）

- Lane/branch: `fix/disk-retention-apply-next-0948-20261223`
- Marker: `DISK-RETENTION-APPLY-NEXT-0948-DONE`
- Repo: `bridge`
- Clone: `/tmp/lane-0948-2025`（隔离目录；共享 `/work/bridge` 未修改）
- Base: `origin/beta` ls-remote 实测 `4bfd3867`（任务书写的 `9008646` 不是本次 beta 头；按“ls-remote 实测为准”使用实测头）
- Code checkpoint: `ab781697`（最终分支头以 `git ls-remote origin refs/heads/fix/disk-retention-apply-next-0948-20261223` 为准）
- Settlement: 已推本任务支；不直推 main/beta，不自行合 beta。

## 0. Gate0

| 条件 | 观测 | 结果 |
|---|---|---|
| hostname | `b7ee6bd610a4`（执行器容器，不是控制面 `hcss-ecs-47d5`） | 非控制面主机；按任务配方需 `/work` 落地 |
| `/work` | 存在，当前仓 `/work/bridge` | PASS（走 `/work` 分支） |
| `df` | `overlay 108G total, 4.4G used, 104G avail, 5%` | PASS（>20GiB 租约预检线） |
| broker remote | `origin=https://code.stickland.top/.../stickland1101/bridge.git`；`insteadOf` 已含 GitHub/CNB rewrite；`credential.helper=!cred-git-helper` | PASS，未匿名直连 GitHub |
| clone 配方 | 隔离 `/tmp/lane-0948-2025`，未用 `--no-filter`/`--unshallow`/`--find-object` | PASS |

控制面真实磁盘不是本执行器磁盘；本节 `df` 只作为租约预检，不代表控制面水位。

## 1. 核查结论：生产是否已接线启用

**结论：控制面生产 apply 未被证据证明启用（UNKNOWN，不当 PASS）；仓内接线存在但部署形态有真实缺口。**

- 8217 只读证据：控制面 `~/.local/state/bridge/disk-retention-heartbeat.json`、
  `disk-retention-shadow.json`、`disk-retention-state.json`、`disk-retention.log` 与
  `lane-inbox/disk-watermark-alerts` 全部 `FileNotFoundError`。每轮（含 dry-run）都会写
  heartbeat/shadow，因此“从未运行”比“apply 被门挡住”更符合证据。
- 部署形态：仓内 `deploy/cron/bridge-disk-retention.cron`、`deploy/systemd/bridge-disk-retention.{service,timer}`、
  `deploy/docker/run-control-{compose,docker}.sh` 的安装/检查步骤都真实存在；冷启测试会从
  已安装文件取活跃行并真跑（见第 4 节）。
- 真实缺口：控制面容器是 Alpine/busybox，`/etc/cron.d` 不存在，busybox crond 读
  `/etc/crontabs/<user>`；旧安装器只会写 SysV 文件，可能出现“装好了但调度器不消费”。
  本支已补 busybox 目标、无 user 列、0600 权限。
- 本支合入 8217（retention-check 报告）与 8219（session-git prune 修复）的已结算载荷：
  8219 把“repo path 随租约消失”从无限期 `uncertain-repo-missing` 改为有界年龄窗
  （`source_gone_after_hours=168`、每会话保留最新恢复点、整会话 720h 上限）。

## 2. df 骤降构成（只读证据，来自 8217/8219）

| 类别 | 证据 | 判读 |
|---|---|---|
| session-git | 1719 个根级 latest 合计 559,990,816 B（0.52GiB）+ 1705 个历史目录；任务书实测约 4.6G | 最大可回收增长源；writer 每 90s 写、8 份/64MiB 帽，旧 retention 因 repo path 消失永不回收 |
| bridge.db 家族 | `bridge.db=731713536`、`-wal=58784192`、`.bak-pre493e724-20261223=656105472` B，约 1.35GiB | 已结算的 0803 归因；WAL checkpoint/备份清理由 retention low/critical 档负责 |
| transcripts / session-backups | policy 根在控制面视图 `FileNotFoundError` | 路径映射 UNKNOWN；不能当作“0 字节”或已治理 |
| 已结存水位 | 4.5-4.9 GiB free（critical < 8.5GiB） | 已 critical；不是阈值误报 |

## 3. 本支改动

1. `deploy/disk-retention-cron/install.sh`
   - 新增 `--cron-style auto|sysv|busybox`；`auto` 在 `/etc/cron.d` 不存在且
     `/etc/crontabs` 存在时自动切 busybox 目标 `/etc/crontabs/<user>`。
   - busybox 模式去掉 user 列与 SysV env 行；目标文件 0600（root 安装时 chown 给运行用户）。
   - `--check`/`--status` 用同一 style 渲染并比对，避免“装 A 查 B”。
2. `deploy/disk-retention-policy.json` + `deploy/disk-retention.py`
   - shadow 增加机器可读 `verify_within_hours=24`、`halt_rollback_within_hours=24`；
     shadow records、summary `shadow.*` 与顶层 `shadow_verify_within_hours`/
     `shadow_halt_rollback_within_hours` 都会输出。切流条件与 ≤24h 出口仍是硬约束，
     `exit_date=2026-12-28` 不变。
3. 合入 8219 的 session-git prune（`deploy/disk-retention.py`、policy session_git、验收脚本）
   与 8217 的核查报告。
4. 逃生开关与水位告警沿用既有接线并实测：`BRIDGE_DISK_RETENTION_DISABLED=1` / disabled marker
   全停零写；critical 写 `disk-watermark-alerts` lane 的
   `DISK-WATERMARK-CRITICAL-ALERT`，消费侧 `internal/diskalert` 已存在。

## 4. 冒烟（真实执行，非仅 unit/build）

| 命令 | rc | 关键输出原文 |
|---|---|---|
| `python3 deploy/test_disk_retention_cron_install.py` | 0 | `Ran 13 tests in 4.530s` / `OK`（含 busybox 目标冷启） |
| `python3 deploy/test_disk_retention_wiring.py` | 0 | `Ran 4 tests in 2.310s` / `OK`（从真实 cron/systemd entrypoint 取行真跑） |
| `python3 deploy/test_session_git_prune_acceptance.py` | 0 | `Ran 1 test in 1.293s` / `OK`（真 dry-run+apply，源消失形态） |
| `python3 deploy/test_disk_retention.py` | 0 | `Ran 19 tests in 57.221s` / `OK` |
| `python3 deploy/test_retention_apply_prod.py` | 0 | `Ran 8 tests in 14.562s` / `OK` |
| `python3 deploy/test_disk_retention_apply_gate.py` | 0 | `Ran 5 tests in 0.829s` / `OK` |
| `go test ./cmd/acp-remote -run 'TestPruneSnapshotHistoryByteBudget\|TestSnapshotSkipRules' -count=1` | 0 | `ok github.com/stickland1101/bridge/cmd/acp-remote 0.047s` |
| `bash scripts/acceptance/disk-retention-enable-r2-20261223/run.sh` | 0 | `APPLY_RC=0`；`ASSERT ok mode=apply reclaimed=34937 backups=3`；`CHECK_WITH_HEARTBEAT_RC=0`；`CHECK_MISSING_HEARTBEAT_RC=1`；`SYSTEMD_TIMER_SMOKE_RC=0`；`SMOKE_RC=0` |

手动 busybox 接线冒烟（隔离目录）：

```
$ bash deploy/disk-retention-cron/install.sh --enable --cron-dir <tmp>/crontabs \
    --cron-style busybox --log <tmp>/state/log
ENABLE_RC=0
已安装（幂等覆盖，不会重复）：<tmp>/crontabs/collin（模式 dry-run）
*/15 * * * * /usr/bin/python3 /home/collin/bridge/deploy/disk-retention.py ...
$ bash deploy/disk-retention-cron/install.sh --check --cron-dir <tmp>/crontabs \
    --cron-style busybox --log <tmp>/state/log --no-smoke
CHECK_RC=0
```

## 5. 登记面清单

| 面 | 结论 |
|---|---|
| registry | 无新增行。沿用 `disk-retention-dryrun-owner`（shadow/24h exit/escape）、`disk-retention-round-cap-2gib`、`disk-alert-cooldown-3600s`、`disk-alert-lane-inbox`、`disk-retention-disabled`。`--cron-style` 是安装器 CLI 选项，不是新生命周期资源。 |
| env | 无新增 env。沿用 `BRIDGE_DISK_RETENTION_DISABLED`、`BRIDGE_DISK_RETENTION_APPLY_ACK`、`BRIDGE_DISK_RETENTION_MAX_RECLAIM_BYTES`、`BRIDGE_DISK_RETENTION_DISABLED_FILE`。 |
| 双写面 | 无新增 writer。`deploy/disk-retention.py` 仍是唯一破坏性 retention writer；`disk-watermark-alerts` 仍是 alert lane 单一真相源（governor + retention 写兼容 v1，`internal/diskalert` 只读消费）。 |
| 冲突面 | 本支已合入 8217/8219；两者载荷不再“待合”。`deploy/disk-retention.py` 的 session-git 切面与 retention 切面已在一个分支上验证。 |
| schema/表 | 无 DB schema/表变更。policy 仍是 `bridge-disk-retention-policy/v1`，只新增可选 shadow 字段；shadow JSON 仍是 `bridge-disk-retention-shadow/v1`，新增可选字段；heartbeat/alert schema 未变。 |

## 6. 新问题（不当作 PASS）

1. **控制面无 retention 运行产物**：heartbeat/shadow/state/log/alert lane 全缺失，生产 apply 仍 UNKNOWN；需 keeper 在控制面真跑一轮 dry-run 并核对。
2. **policy 根与实际目录不匹配**：转录、`.pi`、session-backups 根在控制面视图不存在；即使 apply，这些类别也是 no-op。需先解释“确实无数据”还是路径映射错误。
3. **宿主调度面不可见**：`/etc/cron.d`、`/etc/crontabs`、systemd 状态在容器外；本支补了 busybox 目标，但宿主实际是否消费仍 UNKNOWN。
4. **宿主 checkout 过旧**：`/home/collin/bridge` 曾停在 2026-11 分支且无 retention 模块；若它是部署源，任何安装命令都不可执行。
5. **旧双写手未完全收敛**：`retention-converge.sh` 未覆盖 `session_backup_cron.sh` 与 `~/.pi` rsync 行；当前 crontab 不可见。
6. **bridge.db 家族约 1.35GiB**：需在 low/critical 档由 `bridge db prune-*` + `checkpoint-wal` 处理，并保留 0600 备份边界。

## 7. 结算

- 分支：`fix/disk-retention-apply-next-0948-20261223`（只推本支）。
- Marker：`DISK-RETENTION-APPLY-NEXT-0948-DONE`
- 未在生产路径执行 apply，未删除生产数据，未修改生产配置。
- 生产磁盘/apply 状态：UNKNOWN（有 critical 水位证据，无运行证据）。
