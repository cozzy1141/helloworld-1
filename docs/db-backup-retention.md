# bridge.db 备份同路径保留（backup retention）

本文件说明 `bridge.db` 备份生成后的同路径保留实现。目标是在写备份的同一路径立即
触发清理，避免每次部署在 DB 旁累积 `bridge.db.bak-pre<sha7>-<YYYYMMDD>` 直到撑满
控制面磁盘；不引入仓外脚本，不改变既有 cron 调度。

## 1. 单一策略 manifest 与回滚

- 内嵌默认：`internal/bridgedb/backup_policy.json`（`go:embed`）。
- 部署侧镜像副本：`deploy/bridge-db-backup-policy.json`（测试强制与内嵌副本一致）。
- schema：`bridge-db-backup-policy/v1`；当前 revision：`2026-12-24-r1`。
- 参数语义复用已批准的保留策略：
  - `retention.keep_count=1`：至少保留最新 1 份，且最新备份永不删除；
  - `retention.max_age_hours=24`：更旧的备份可清理（严格大于阈值，最新一份豁免）；
  - `retention.verify_latest=true`：删除任何旧备份前，必须只读打开最新备份并
    通过 `PRAGMA integrity_check == ok`；损坏/不可读时整轮 fail-closed 零删除。
  - `naming.backup_prefix=".bak-pre"`、`date_layout="20060102"`、
    `patterns=[".bak-pre",".db.bak"]`：覆盖生产 `.bak-pre<sha7>-<date>` 与
    `.db.bak` 家族，仅匹配 DB 同目录普通文件，跳过符号链接/目录。
- 回滚：无需改代码。
  - 参数回滚：`BRIDGE_DB_BACKUP_POLICY=/path/to/old-manifest.json` 或
    `--policy /path/to/old-manifest.json`。
  - 逃生开关：`BRIDGE_DB_BACKUP_RETENTION_DISABLED=1`（`1/true/yes/on`）跳过全部
    清理，零删除，日志 `status=disabled`。

## 2. 生成 + 清理同一路径

`internal/bridgedb/backup.go`：

- `CreateBackup(ctx, BackupOptions{...})`：
  1. 获取 per-DB 备份锁 `<db>.backup.lock`（`internal/fslock`，与单写者锁同风格）；
  2. 对源库执行 SQLite `VACUUM INTO` 生成临时单文件备份；
  3. `fsync` 临时文件，只读 `PRAGMA integrity_check` 校验，`chmod 0600`；
  4. 以无覆盖硬链接发布到 `<dir>/<base>.bak-pre<rev>-<YYYYMMDD>`（同日冲突加
     `-2`/`-3` 后缀），`fsync` 目录并计算 SHA-256；
  5. 仍在同一把备份锁内立即调用 `pruneCandidatesLocked` 做保留清理。
- `PruneBackups(ctx, PruneOptions{...})`：手工/维护入口，默认 dry-run（`-apply`
  才删除）；空目录 noop 且不落任何文件。
- 启动钩子 `RunStartupBackupRetention(ctx, dbPath)`：在 `stateowner.Serve`
  和 `bridge reconciler-owner serve` 打开 DB 后运行一次，锁等待 2s，失败只记录
  日志不阻塞启动；`bridge db migrate` 成功后也调用一次。
- CLI：`bridge db backup`、`bridge db prune-backups`。

## 3. 失败分类与可观测性

- 单一分类点：`bridgedb.ClassifyBackupFailure(err)`，输出 `transient` /
  `permanent`；备份生成、清理、CLI JSON 与启动日志共用这一处。
  - transient：取消/超时、备份锁忙、候选在扫描后变化、`EAGAIN`/`EINTR`/
    `EBUSY`/`ETIMEDOUT`/`EIO`；
  - permanent：最新备份损坏/不可读、策略 manifest 非法、权限/路径/不存在、
    磁盘满等；清理遇到 permanent 时 fail-closed 并保留全部候选。
- 日志：每次清理输出
  `event=bridge-db-backup-retention <json>`（含 `status/mode/candidates/kept/
  would_delete/deleted/deleted_bytes/deleted_paths/kept_paths/newest/
  newest_verified/failure_class`）。
- 状态文件：原子写入 `<db>.backup-retention.json`（0600），供后续巡检/告警读取。
- CLI 输出：`bridge db prune-backups -json` 返回完整 retention 结果；`backup`
  文本行显示 `retention: status=... deleted=... newest_verified=...`。

## 4. 与既有统一保留的关系

`deploy/disk-retention-policy.json` 的 `db_baks` 仍由定时任务
`deploy/disk-retention.py` 负责周期扫描；本次新增的是**写备份同路径即时触发**
与最新备份完整性门禁，参数语义与其 `keep_per_family=1` / `canary_hours=24`
及 `deploy/session-backups-retention.py` 的“最新一份永不删除”保持一致，并在
`deploy/retention-surface-manifest.json` 的 `db_backup_retention` 登记；不改变
`changes_live_cron_behavior=false` 与既有 cron 安装状态。

## 5. 验证命令

```sh
# 单元/验收 fixture（先红后绿证据见 settlement 日志）
go test ./internal/bridgedb -run 'TestBackup|TestPrune|TestCreateBackup|TestConcurrentBackup|TestDefaultBackup' -count=1

# 临时目录真实 CLI smoke（不触碰生产备份）
bridge db migrate -db /tmp/dbbak/bridge.db
bridge db backup -db /tmp/dbbak/bridge.db -revision deadbee -json
bridge db prune-backups -db /tmp/dbbak/bridge.db -json          # dry-run 清单
bridge db prune-backups -db /tmp/dbbak/bridge.db -apply -json   # 真删旧留新
```
