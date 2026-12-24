# bridge.db 备份保留 r2 结算报告

- marker: BRIDGE-DB-BACKUP-RETENTION-R2-DONE
- 分支: `fix/bridge-db-backup-retention-r2-20261224`
- 基线/源支头: `ff072f9fc212fab68ad50a1e817c87f0f9027fd3`（`fix/bridge-db-backup-retention-20261224`）
- 独有提交（源支）: `ff072f9f fix(bridgedb): retain bridge.db backups in the write path`（父 `f880fcff`，仅此 1 个）
- 本支改动: 仅新增本结算报告，不改实现代码。
- 根因说明: 8511 merge-r26 跳过 8510，源支 `fix/bridge-db-backup-retention-20261224@ff072f9f` 树内缺少 `reports/结算报告/` 下的 marker、冒烟结果节；本支以源支头为基线补入结算报告并真跑冒烟。

## Gate0 与仓库绑定

- `hostname`: `iZt4ne9ksbcci0hfki66o3Z`（非 `hcss-ecs-47d5`）；`/work` 存在；Gate0 通过。
- `workdir`: `/work/bridge`；独立 worktree: `/work/bridge-wt-dbbak-r2-20261224`（基于 `ff072f9f` 创建）。
- remote 绑定: `origin` fetch=`https://github.com/stickland1101/bridge.git`（`tree:0`），pushurl=`https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`（broker）；未写死 broker 作 fetch 源，未全量 clone/fetch。
- 绑仓核验 `git ls-remote origin refs/heads/beta refs/heads/fix/bridge-db-backup-retention-20261224 refs/heads/fix/bridge-db-backup-retention-r2-20261224`:
  - `c48aaca2a83374490ef605b3cba42ca833a0435a refs/heads/beta`
  - `ff072f9fc212fab68ad50a1e817c87f0f9027fd3 refs/heads/fix/bridge-db-backup-retention-20261224`
  - 推送前 r2 分支不存在。
- 本支单支显式 refspec、filter `tree:0`；推送前后均以 `ls-remote` 复核。传输字节数 UNKNOWN（未采集）。

## 冒烟结果（真实执行）

环境: `go1.27.0 linux/amd64`；二进制构建到 `/tmp/bridge-dbbak-r2-bin`；夹具目录 `/tmp/bridge-db-backup-retention-r2-20261224`，不触碰生产备份。

### 1) 构建与模块测试

```sh
cd /work/bridge-wt-dbbak-r2-20261224
go build -o /tmp/bridge-dbbak-r2-bin ./cmd/bridge
# rc=0

go test ./internal/bridgedb -run 'TestBackup|TestPrune|TestCreateBackup|TestConcurrentBackup|TestDefaultBackup' -count=1
# rc=0
# ok  	github.com/stickland1101/bridge/internal/bridgedb	0.885s

python3 deploy/test_retention_surface_manifest.py
# rc=0
# Ran 6 tests in 0.075s
# OK
```

### 2) prune-backups dry-run / apply 夹具目录

夹具生成（真实 migrate 生成有效 SQLite，再复制 3 份候选并设置新旧 mtime；最旧两份应被清理，最新一份保留）：

```sh
/tmp/bridge-dbbak-r2-bin db migrate -db /tmp/bridge-db-backup-retention-r2-20261224/prune/bridge.db
# rc=0
# migrated: /tmp/bridge-db-backup-retention-r2-20261224/prune/bridge.db
# schema: 22 (binary 22)
# status: ok

cp .../prune/bridge.db .../prune/bridge.db.bak-pre1111111-20261220
cp .../prune/bridge.db .../prune/bridge.db.bak-pre2222222-20261223
cp .../prune/bridge.db .../prune/bridge.db.db.bak
touch -d '2026-12-20 00:00:00 UTC' .../prune/bridge.db.bak-pre1111111-20261220
touch -d '2026-12-21 00:00:00 UTC' .../prune/bridge.db.db.bak
touch -d '2026-12-23 00:00:00 UTC' .../prune/bridge.db.bak-pre2222222-20261223
```

dry-run 命令与结果原文:

```sh
/tmp/bridge-dbbak-r2-bin db prune-backups -db /tmp/bridge-db-backup-retention-r2-20261224/prune/bridge.db -dry-run -json
# rc=0
2026/12/24 07:58:00 event=bridge-db-backup-retention {"status":"dry-run","mode":"dry-run","db_path":"/tmp/bridge-db-backup-retention-r2-20261224/prune/bridge.db","dir":"/tmp/bridge-db-backup-retention-r2-20261224/prune","policy_schema":"bridge-db-backup-policy/v1","policy_revision":"2026-12-24-r1","keep_count":1,"max_age_hours":24,"candidates":3,"kept":1,"would_delete":2,"deleted":0,"deleted_bytes":0,"deleted_paths":null,"kept_paths":["/tmp/bridge-db-backup-retention-r2-20261224/prune/bridge.db.bak-pre2222222-20261223"],"newest":"/tmp/bridge-db-backup-retention-r2-20261224/prune/bridge.db.bak-pre2222222-20261223","newest_size":1191936,"newest_verified":true,"at":"2026-12-23T23:58:00Z"}
{
  "ok": true,
  "retention": {
    "status": "dry-run",
    "mode": "dry-run",
    "db_path": "/tmp/bridge-db-backup-retention-r2-20261224/prune/bridge.db",
    "dir": "/tmp/bridge-db-backup-retention-r2-20261224/prune",
    "policy_schema": "bridge-db-backup-policy/v1",
    "policy_revision": "2026-12-24-r1",
    "keep_count": 1,
    "max_age_hours": 24,
    "candidates": 3,
    "kept": 1,
    "would_delete": 2,
    "deleted": 0,
    "deleted_bytes": 0,
    "deleted_paths": null,
    "kept_paths": [
      "/tmp/bridge-db-backup-retention-r2-20261224/prune/bridge.db.bak-pre2222222-20261223"
    ],
    "newest": "/tmp/bridge-db-backup-retention-r2-20261224/prune/bridge.db.bak-pre2222222-20261223",
    "newest_size": 1191936,
    "newest_verified": true,
    "at": "2026-12-23T23:58:00Z"
  }
}
```

dry-run 后文件仍在（`ls -l` 摘要）: 3 份候选均存在（`bridge.db.bak-pre1111111-20261220`、`bridge.db.bak-pre2222222-20261223`、`bridge.db.db.bak`），仅新增状态文件 `bridge.db.backup-retention.json` 与锁文件。

apply 命令与结果原文:

```sh
/tmp/bridge-dbbak-r2-bin db prune-backups -db /tmp/bridge-db-backup-retention-r2-20261224/prune/bridge.db -apply -json
# rc=0
2026/12/24 07:58:00 event=bridge-db-backup-retention {"status":"ok","mode":"apply","db_path":"/tmp/bridge-db-backup-retention-r2-20261224/prune/bridge.db","dir":"/tmp/bridge-db-backup-retention-r2-20261224/prune","policy_schema":"bridge-db-backup-policy/v1","policy_revision":"2026-12-24-r1","keep_count":1,"max_age_hours":24,"candidates":3,"kept":1,"would_delete":0,"deleted":2,"deleted_bytes":2383872,"deleted_paths":["/tmp/bridge-db-backup-retention-r2-20261224/prune/bridge.db.db.bak","/tmp/bridge-db-backup-retention-r2-20261224/prune/bridge.db.bak-pre1111111-20261220"],"kept_paths":["/tmp/bridge-db-backup-retention-r2-20261224/prune/bridge.db.bak-pre2222222-20261223"],"newest":"/tmp/bridge-db-backup-retention-r2-20261224/prune/bridge.db.bak-pre2222222-20261223","newest_size":1191936,"newest_verified":true,"at":"2026-12-23T23:58:00Z"}
{
  "ok": true,
  "retention": {
    "status": "ok",
    "mode": "apply",
    "db_path": "/tmp/bridge-db-backup-retention-r2-20261224/prune/bridge.db",
    "dir": "/tmp/bridge-db-backup-retention-r2-20261224/prune",
    "policy_schema": "bridge-db-backup-policy/v1",
    "policy_revision": "2026-12-24-r1",
    "keep_count": 1,
    "max_age_hours": 24,
    "candidates": 3,
    "kept": 1,
    "would_delete": 0,
    "deleted": 2,
    "deleted_bytes": 2383872,
    "deleted_paths": [
      "/tmp/bridge-db-backup-retention-r2-20261224/prune/bridge.db.db.bak",
      "/tmp/bridge-db-backup-retention-r2-20261224/prune/bridge.db.bak-pre1111111-20261220"
    ],
    "kept_paths": [
      "/tmp/bridge-db-backup-retention-r2-20261224/prune/bridge.db.bak-pre2222222-20261223"
    ],
    "newest": "/tmp/bridge-db-backup-retention-r2-20261224/prune/bridge.db.bak-pre2222222-20261223",
    "newest_size": 1191936,
    "newest_verified": true,
    "at": "2026-12-23T23:58:00Z"
  }
}
```

apply 后文件核对: 仅保留最新 `bridge.db.bak-pre2222222-20261223`；旧 `.db.bak` 与 `.bak-pre1111111-20261220` 已删除；`newest_verified=true`。

### 3) 冷启 `db serve` 空目录

```sh
mkdir -p /tmp/bridge-db-backup-retention-r2-20261224/serve/data \
         /tmp/bridge-db-backup-retention-r2-20261224/serve/run
chmod 700 /tmp/bridge-db-backup-retention-r2-20261224/serve/run \
          /tmp/bridge-db-backup-retention-r2-20261224/serve/data
/tmp/bridge-dbbak-r2-bin db serve \
  -db /tmp/bridge-db-backup-retention-r2-20261224/serve/data/bridge.db \
  -socket /tmp/bridge-db-backup-retention-r2-20261224/serve/run/bridge-db.sock \
  >/tmp/bridge-db-backup-retention-r2-20261224/serve/stdout.log \
  2>/tmp/bridge-db-backup-retention-r2-20261224/serve/stderr.log &
# 就绪探测: PID=143728 alive=yes socket=yes db=yes

/tmp/bridge-dbbak-r2-bin db health \
  -db /tmp/bridge-db-backup-retention-r2-20261224/serve/data/bridge.db -json
# rc=0
2026/12/24 07:58:06 event=bridge-db-backup-retention {"status":"noop","mode":"apply","db_path":"/tmp/bridge-db-backup-retention-r2-20261224/serve/data/bridge.db","dir":"/tmp/bridge-db-backup-retention-r2-20261224/serve/data","policy_schema":"bridge-db-backup-policy/v1","policy_revision":"2026-12-24-r1","keep_count":1,"max_age_hours":24,"candidates":0,"kept":0,"would_delete":0,"deleted":0,"deleted_bytes":0,"deleted_paths":null,"kept_paths":null,"newest_verified":false,"at":"2026-12-23T23:58:06Z"}
{
  "health": {
    "status": "ok",
    "schema_version": 22,
    "binary_schema_version": 22,
    "path": "/tmp/bridge-db-backup-retention-r2-20261224/serve/data/bridge.db",
    "instance_id": "3e4d2ff9-4f94-4a14-96d8-8566951c357b",
    "role": "db-cli",
    "source": "bridge"
  },
  "ok": true,
  "stats": {
    "lane_queue": {
      "total": 0,
      "queued": 0,
      "granted": 0,
      "dispatched": 0,
      "completed": 0,
      "cancelled": 0,
      "expired": 0,
      "failed": 0,
      "unknown": 0,
      "depth": 0
    },
    "provider_status": 0,
    "relay_groups": 0
  }
}

kill -TERM <serve-pid>; wait <serve-pid>
# SERVE_RC=0
# serve stderr:
2026/12/24 07:58:05 event=bridge-db-backup-retention {"status":"noop","mode":"apply","db_path":"/tmp/bridge-db-backup-retention-r2-20261224/serve/data/bridge.db","dir":"/tmp/bridge-db-backup-retention-r2-20261224/serve/data","policy_schema":"bridge-db-backup-policy/v1","policy_revision":"2026-12-24-r1","keep_count":1,"max_age_hours":24,"candidates":0,"kept":0,"would_delete":0,"deleted":0,"deleted_bytes":0,"deleted_paths":null,"kept_paths":null,"newest_verified":false,"at":"2026-12-23T23:58:05Z"}
```

空目录冷启成功：生成 `bridge.db`（schema 22）与私有 Unix socket，health ok，SIGTERM 正常退出 rc=0，空目录备份清理为 noop 且不落备份候选/状态文件。

## 登记面清单

- `deploy/retention-surface-manifest.json`: `owner.db_backup_retention` 与 `db_backup_retention` 段（policy/embedded_policy/schema/trigger/env/state_file/log_marker/rollback/changes_live_cron_behavior/control_plane_state=UNKNOWN）。
- `docs/lifecycle-registry.md`: 环境变量行 `BRIDGE_DB_BACKUP_POLICY`、`BRIDGE_DB_BACKUP_RETENTION_DISABLED`；保留策略行 `db-backup-keep-1-age-24h`；kill-switch 行 `db-backup-retention-disabled`。
- `deploy/bridge-db-backup-policy.json`: 策略 manifest 部署侧镜像（与内嵌副本一致性测试覆盖）。
- `internal/bridgedb/backup_policy.json`: 内嵌默认策略 manifest（`go:embed`）。
- `docs/db-backup-retention.md`: 实现说明、回滚/逃生开关、失败分类、验证命令。
- CLI/接口面: `cmd/bridge/db.go` 的 `bridge db backup` / `bridge db prune-backups` 及 `-policy/-revision/-no-prune/-dry-run/-apply/-json`。
- 运行期入口面: `internal/bridgedb`（`CreateBackup` / `PruneBackups` / `RunStartupBackupRetention`），启动钩子 `internal/stateowner/owner.go`、`cmd/bridge/reconciler_owner.go`；`bridge db health` 路径亦触发 `PruneBackups`。
- 可观测面: 日志 `event=bridge-db-backup-retention`、状态文件 `<db>.backup-retention.json`、CLI JSON/text 输出。
- 验证面: `internal/bridgedb/backup_test.go`（保留/损坏最新 fail-closed/并发/空目录/dry-run/回滚与禁用/策略镜像一致性）与 `deploy/test_retention_surface_manifest.py`。

## 全流程

1. 写备份：`bridge db backup` → `bridgedb.CreateBackup` 获取 `<db>.backup.lock` → 对源库 `VACUUM INTO` 生成临时备份 → fsync + 只读 `PRAGMA integrity_check` + `0600` → 无覆盖硬链接发布为 `<db>.bak-pre<rev>-<YYYYMMDD>`（同日冲突加 `-2/-3` 后缀）→ 计算 SHA-256。
2. 同路径清理：仍在同一把备份锁内调用 `pruneCandidatesLocked`；扫描 DB 同目录普通文件，匹配命名 patterns（`.bak-pre` / `.db.bak`），按 mtime 新→旧排序。
3. 安全门禁：最新备份始终保留；删除任何旧备份前必须校验最新备份 `integrity_check=ok`，失败则 fail-closed 零删除并输出 permanent/transient 分类。
4. 保留判定：按 manifest `keep_count=1` / `max_age_hours=24` 选择候选；默认 `bridge db prune-backups` 为 dry-run，仅 `-apply` 才删除；删除前再次校验候选未变化。
5. 启动/维护钩子：`stateowner.Serve` 与 `reconciler-owner serve` 打开 DB 后调用 `RunStartupBackupRetention`（锁等待 2s，失败只记日志不阻塞启动）；`bridge db health` 成功时也触发 `PruneBackups`。
6. 可观测与回滚：每次清理输出 `event=bridge-db-backup-retention <json>`，原子写 `<db>.backup-retention.json`；`BRIDGE_DB_BACKUP_POLICY`/`--policy` 可切换旧 manifest，`BRIDGE_DB_BACKUP_RETENTION_DISABLED=1` 零删除跳过清理。
7. 本次 r2 流程：以源支头 `ff072f9f` 建独立 worktree/分支 → 不实现代码改动 → 真跑模块测试与 CLI 夹具 dry-run/apply、空目录冷启 serve → 写本报告 → 显式 refspec 仅推本分支 → `ls-remote` 复核。

## 新问题

- 无新增阻断问题。理由：本支仅新增结算报告、未改实现代码；模块测试、保留面清单测试、prune-backups dry-run/apply 夹具与空目录冷启 serve 均 rc=0。
- 附注（源支既有文档-实现偏差，非本支引入、未改代码）：`docs/db-backup-retention.md` 写 `bridge db migrate` 成功后调用一次 retention，但实际源码 `cmd/bridge/db.go:316` 是在 `dbHealth` 成功后调用 `PruneBackups`，`dbMigrate` 内无该调用；`reconciler_owner.go` 与 `stateowner/owner.go` 启动钩子与文档一致。
- 生产 df 回收未部署：UNKNOWN（本次只在 `/tmp` 夹具执行，不触碰生产 DB/备份；生产清理未执行、不可观测）。

## 推送与复核

- 仅推本分支 `fix/bridge-db-backup-retention-r2-20261224`（显式 refspec），不推 beta、不直推 main。
- 推送后 `git ls-remote origin refs/heads/fix/bridge-db-backup-retention-r2-20261224` 复核本支头（结果见交付记录）。
