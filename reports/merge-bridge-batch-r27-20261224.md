# Merge bridge batch r27 → beta（MERGE-BRIDGE-R27-DONE）

marker: `MERGE-BRIDGE-R27-DONE`

- repo: `bridge`；主 workdir `/work/bridge`；本路隔离 linked worktree
  `/work/bridge-wt-merge-r27-20261224-r2`
- 工作分支: `merge/bridge-batch-r27-20261224`（只推 beta，未推 main）
- beta 起点（ls-remote 实核）: `c48aaca2a83374490ef605b3cba42ca833a0435a`
- main 起点（ls-remote 实核）: `7526cbb0ea002d296a263d1331dfdd67405203d7`（本路未推 main）
- 本批源支: `fix/bridge-db-backup-retention-r2-20261224`
  @ `ff43e550a67675b77e458ab5b44c1402cfd97dd7`（8513，基线 8510 `ff072f9f`）
- 结论: 源支核对通过，**干净并入 beta**；合并 commit
  `4916ded514d71e0022d7a2b5a8a7c0f006c63a63`（parents `c48aaca2` + `ff43e550`）。

## 0. Gate0 / 环境 / 仓绑定

- Gate0: 当前 `hostname` = `5a27d0ac3994`（非控制面 `hcss-ecs-47d5`）；`/work` 存在；
  Gate0 通过，未在控制面构建。注：本会话中途因网关错误发生会话迁移；迁移前
  hostname 为 `iZt4ne9ksbcci0hfki66o3Z`，同样通过 Gate0。迁移保留了原 worktree
  路径 `/work/bridge-wt-merge-r27-20261224/.bridge-preserve/`（无 `.git`），
  故在新隔离路径 `/work/bridge-wt-merge-r27-20261224-r2` 从 beta `c48aaca2` 重建
  worktree 并重跑全部检查；远端未被提前修改。
- 磁盘：`df -h /work /tmp` 均显示 `overlay 8.0T`、可用约 `2.5T`；未因磁盘拒绝。
- remote 绑定（`/work/bridge`）：
  - `origin` fetch = `https://github.com/stickland1101/bridge.git`（直连 GitHub）
  - `origin` pushurl = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`
    （broker）；未把 broker 写死为 fetch 源
  - `remote.origin.promisor=true`，`partialclonefilter=tree:0`
  - 未全量 clone/fetch，未用 `--no-filter`/`--unshallow`/`--find-object`；
    本路直接使用既有对象库 + `git worktree add`，未新增全量传输。
- 绑仓 `git ls-remote origin refs/heads/beta refs/heads/main refs/heads/fix/bridge-db-backup-retention-r2-20261224`:
  - `c48aaca2a83374490ef605b3cba42ca833a0435a refs/heads/beta`
  - `7526cbb0ea002d296a263d1331dfdd67405203d7 refs/heads/main`
  - `ff43e550a67675b77e458ab5b44c1402cfd97dd7 refs/heads/fix/bridge-db-backup-retention-r2-20261224`
- 推送 refspec: `HEAD:refs/heads/beta`（单次 push）；头/refspec 已记录，
  传输/推送字节数 **UNKNOWN**（未采集）。

## 1. 合并前核对

| 项 | 实核结果 | 判定 |
|---|---|---|
| 源支头 | `ff43e550a67675b77e458ab5b44c1402cfd97dd7`，与 ls-remote 一致 | PASS |
| merge-base | `f880fcffe614491425630f9e3ba1c1b8b36a94fe` | 有共同基线 |
| 独有 commit（`c48aaca2..ff43e550`） | 2：`ff072f9f` 代码实现 + `ff43e550` r2 结算报告 | >0，PASS |
| 源支树内报告 | `reports/bridge-db-backup-retention-r2-20261224.md` 存在 | PASS |
| 报告 marker | `BRIDGE-DB-BACKUP-RETENTION-R2-DONE`（第 3 行） | PASS |
| 报告必需节 | `## 冒烟结果（真实执行）`、`## 登记面清单`、`## 全流程`、`## 新问题` 均在树内 | PASS |
| 源支冒烟证据 | 报告含 `prune-backups` dry-run/apply 真实输出（would_delete=2/deleted=2）与空目录冷启 `db serve` rc=0 | PASS |
| 冲突预判 | beta `f880fcff..c48aaca2` 仅新增 `reports/merge-bridge-batch-r26-20261224.md`；源支 `f880fcff..ff43e550` 改 10 个代码/文档文件并新增 r2 报告；文件集合不重叠 | 无冲突 |
| 实际合并 | `git merge --no-ff ff43e550` 使用 `ort` 策略，无冲突，生成 `4916ded5` | PASS |
| 合并后保留 | r2 报告与 r26 报告同时在树内 | PASS |

## 2. 合后整树门与修改模块真冒烟

环境: `go version go1.27.5 linux/amd64`；构建产物 `/tmp/merge-r27-20261224/bin/bridge`；
夹具根目录 `/tmp/merge-r27-20261224/fixture`；不触碰生产 DB/备份，不在控制面构建。

### 2.1 整树 build / vet（真实执行）

```sh
cd /work/bridge-wt-merge-r27-20261224-r2
go version
# go version go1.27.5 linux/amd64

go build ./...
# BUILD_RC=0（无输出）

go vet ./...
# VET_RC=0（无输出）
```

### 2.2 修改模块测试与保留面清单测试（真实执行）

```sh
cd /work/bridge-wt-merge-r27-20261224-r2
go test ./internal/bridgedb -run 'TestBackup|TestPrune|TestCreateBackup|TestConcurrentBackup|TestDefaultBackup' -count=1
# BRIDGEDB_TEST_RC=0
# ok  	github.com/stickland1101/bridge/internal/bridgedb	3.392s

python3 deploy/test_retention_surface_manifest.py
# SURFACE_TEST_RC=0
# ......
# ----------------------------------------------------------------------
# Ran 6 tests in 0.920s
#
# OK
```

### 2.3 二进制构建

```sh
cd /work/bridge-wt-merge-r27-20261224-r2
go build -o /tmp/merge-r27-20261224/bin/bridge ./cmd/bridge
# BIN_BUILD_RC=0
```

### 2.4 `prune-backups` dry-run / apply 夹具（真实执行）

夹具生成（真实 migrate 生成 SQLite，再复制 3 份候选并设置新旧 mtime）：

```sh
BIN=/tmp/merge-r27-20261224/bin/bridge
ROOT=/tmp/merge-r27-20261224/fixture
PRUNE=$ROOT/prune
DB=$PRUNE/bridge.db
rm -rf "$PRUNE" "$ROOT/serve"
mkdir -p "$PRUNE" "$ROOT/serve/data" "$ROOT/serve/run"
chmod 700 "$ROOT/serve/data" "$ROOT/serve/run"
"$BIN" db migrate -db "$DB"
# migrated: /tmp/merge-r27-20261224/fixture/prune/bridge.db
# schema: 22 (binary 22)
# status: ok
# MIGRATE_RC=0
cp "$DB" "$PRUNE/bridge.db.bak-pre1111111-20261220"
cp "$DB" "$PRUNE/bridge.db.bak-pre2222222-20261223"
cp "$DB" "$PRUNE/bridge.db.db.bak"
touch -d '2026-12-20 00:00:00 UTC' "$PRUNE/bridge.db.bak-pre1111111-20261220"
touch -d '2026-12-21 00:00:00 UTC' "$PRUNE/bridge.db.db.bak"
touch -d '2026-12-23 00:00:00 UTC' "$PRUNE/bridge.db.bak-pre2222222-20261223"
```

dry-run 命令与原文:

```sh
"$BIN" db prune-backups -db "$DB" -dry-run -json
# DRYRUN_RC=0
2026/12/24 00:20:35 event=bridge-db-backup-retention {"status":"dry-run","mode":"dry-run","db_path":"/tmp/merge-r27-20261224/fixture/prune/bridge.db","dir":"/tmp/merge-r27-20261224/fixture/prune","policy_schema":"bridge-db-backup-policy/v1","policy_revision":"2026-12-24-r1","keep_count":1,"max_age_hours":24,"candidates":3,"kept":1,"would_delete":2,"deleted":0,"deleted_bytes":0,"deleted_paths":null,"kept_paths":["/tmp/merge-r27-20261224/fixture/prune/bridge.db.bak-pre2222222-20261223"],"newest":"/tmp/merge-r27-20261224/fixture/prune/bridge.db.bak-pre2222222-20261223","newest_size":1191936,"newest_verified":true,"at":"2026-12-24T00:20:35Z"}
{
  "ok": true,
  "retention": {
    "status": "dry-run",
    "mode": "dry-run",
    "db_path": "/tmp/merge-r27-20261224/fixture/prune/bridge.db",
    "dir": "/tmp/merge-r27-20261224/fixture/prune",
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
      "/tmp/merge-r27-20261224/fixture/prune/bridge.db.bak-pre2222222-20261223"
    ],
    "newest": "/tmp/merge-r27-20261224/fixture/prune/bridge.db.bak-pre2222222-20261223",
    "newest_size": 1191936,
    "newest_verified": true,
    "at": "2026-12-24T00:20:35Z"
  }
}
```

dry-run 后 `ls -1 "$PRUNE"` 原文（3 份候选均仍在）:

```text
bridge.db
bridge.db.backup-retention.json
bridge.db.backup.lock
bridge.db.bak-pre1111111-20261220
bridge.db.bak-pre2222222-20261223
bridge.db.db.bak
bridge.db.writer.lock
```

apply 命令与原文:

```sh
"$BIN" db prune-backups -db "$DB" -apply -json
# APPLY_RC=0
2026/12/24 00:20:36 event=bridge-db-backup-retention {"status":"ok","mode":"apply","db_path":"/tmp/merge-r27-20261224/fixture/prune/bridge.db","dir":"/tmp/merge-r27-20261224/fixture/prune","policy_schema":"bridge-db-backup-policy/v1","policy_revision":"2026-12-24-r1","keep_count":1,"max_age_hours":24,"candidates":3,"kept":1,"would_delete":0,"deleted":2,"deleted_bytes":2383872,"deleted_paths":["/tmp/merge-r27-20261224/fixture/prune/bridge.db.db.bak","/tmp/merge-r27-20261224/fixture/prune/bridge.db.bak-pre1111111-20261220"],"kept_paths":["/tmp/merge-r27-20261224/fixture/prune/bridge.db.bak-pre2222222-20261223"],"newest":"/tmp/merge-r27-20261224/fixture/prune/bridge.db.bak-pre2222222-20261223","newest_size":1191936,"newest_verified":true,"at":"2026-12-24T00:20:36Z"}
{
  "ok": true,
  "retention": {
    "status": "ok",
    "mode": "apply",
    "db_path": "/tmp/merge-r27-20261224/fixture/prune/bridge.db",
    "dir": "/tmp/merge-r27-20261224/fixture/prune",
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
      "/tmp/merge-r27-20261224/fixture/prune/bridge.db.db.bak",
      "/tmp/merge-r27-20261224/fixture/prune/bridge.db.bak-pre1111111-20261220"
    ],
    "kept_paths": [
      "/tmp/merge-r27-20261224/fixture/prune/bridge.db.bak-pre2222222-20261223"
    ],
    "newest": "/tmp/merge-r27-20261224/fixture/prune/bridge.db.bak-pre2222222-20261223",
    "newest_size": 1191936,
    "newest_verified": true,
    "at": "2026-12-24T00:20:36Z"
  }
}
```

apply 后 `ls -1 "$PRUNE"` 原文（旧 `.db.bak` 与旧 `pre1111111` 已删，仅留最新）:

```text
bridge.db
bridge.db.backup-retention.json
bridge.db.backup.lock
bridge.db.bak-pre2222222-20261223
bridge.db.writer.lock
```

### 2.5 冷启 `db serve` 空目录（真实执行）

```sh
"$BIN" db serve -db "$SERVE/data/bridge.db" -socket "$SERVE/run/bridge-db.sock" \
  >"$SERVE/stdout.log" 2>"$SERVE/stderr.log" &
# 就绪探测原文:
# SERVE_ALIVE=yes
# SOCKET=yes
# DB=yes

"$BIN" db health -db "$SERVE/data/bridge.db" -json
# HEALTH_RC=0
2026/12/24 00:20:36 event=bridge-db-backup-retention {"status":"noop","mode":"apply","db_path":"/tmp/merge-r27-20261224/fixture/serve/data/bridge.db","dir":"/tmp/merge-r27-20261224/fixture/serve/data","policy_schema":"bridge-db-backup-policy/v1","policy_revision":"2026-12-24-r1","keep_count":1,"max_age_hours":24,"candidates":0,"kept":0,"would_delete":0,"deleted":0,"deleted_bytes":0,"deleted_paths":null,"kept_paths":null,"newest_verified":false,"at":"2026-12-24T00:20:36Z"}
{
  "health": {
    "status": "ok",
    "schema_version": 22,
    "binary_schema_version": 22,
    "path": "/tmp/merge-r27-20261224/fixture/serve/data/bridge.db",
    "instance_id": "87ec79c6-2edf-464c-9b13-73338fa632a9",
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
```

serve stderr 原文:

```text
2026/12/24 00:20:36 event=bridge-db-backup-retention {"status":"noop","mode":"apply","db_path":"/tmp/merge-r27-20261224/fixture/serve/data/bridge.db","dir":"/tmp/merge-r27-20261224/fixture/serve/data","policy_schema":"bridge-db-backup-policy/v1","policy_revision":"2026-12-24-r1","keep_count":1,"max_age_hours":24,"candidates":0,"kept":0,"would_delete":0,"deleted":0,"deleted_bytes":0,"deleted_paths":null,"kept_paths":null,"newest_verified":false,"at":"2026-12-24T00:20:36Z"}
```

### 2.6 存量红与本路红

- 存量红：本次所执行的全树 `go build ./...`、`go vet ./...` 与修改模块
  `internal/bridgedb` 定向测试、`deploy/test_retention_surface_manifest.py`
  全部 rc=0，未观察到红；未执行全量 `go test ./...`，不把未运行项报 PASS。
- 本路红：无。

## 3. 登记面清单（bridge.db 备份保留）

- 状态文件: `<db>.backup-retention.json`（原子写，记录 status/mode/policy/
  candidates/kept/would_delete/deleted/deleted_bytes/deleted_paths/kept_paths/
  newest/newest_size/newest_verified/at）。
- 锁文件: `<db>.backup.lock`（备份/清理串行化）；夹具中同时观察到既有
  `<db>.writer.lock`。
- 内嵌策略（go:embed）: `internal/bridgedb/backup_policy.json`
  （`policy_schema=bridge-db-backup-policy/v1`、`policy_revision=2026-12-24-r1`、
  `keep_count=1`、`max_age_hours=24`）。
- 部署侧策略镜像: `deploy/bridge-db-backup-policy.json`（与内嵌副本一致性由测试覆盖）。
- 保留面登记: `deploy/retention-surface-manifest.json` 的
  `owner.db_backup_retention` / `db_backup_retention` 段；
  `docs/lifecycle-registry.md` 的 env（`BRIDGE_DB_BACKUP_POLICY`、
  `BRIDGE_DB_BACKUP_RETENTION_DISABLED`）、保留策略与 kill-switch 行；
  `docs/db-backup-retention.md`。
- CLI/运行期面: `cmd/bridge/db.go`（`bridge db backup` /
  `bridge db prune-backups`，`-policy/-revision/-no-prune/-dry-run/-apply/-json`）；
  `internal/bridgedb/backup.go`（`CreateBackup`/`PruneBackups`/
  `RunStartupBackupRetention`）；启动钩子 `internal/stateowner/owner.go`、
  `cmd/bridge/reconciler_owner.go`；`bridge db health` 路径触发清理。
- 可观测面: 日志 `event=bridge-db-backup-retention <json>` 与 CLI JSON/text 输出。
- 新表: **无**。理由：本次仅文件级备份保留与状态 JSON/锁文件，不新增 SQLite
  schema/migration/表；夹具 migrate 与 health 均显示 schema 22（binary 22）。
- 冲突面（beta `c48aaca2` 报告支）: beta 侧仅新增
  `reports/merge-bridge-batch-r26-20261224.md`；源支改动 10 个代码/文档文件并
  新增 `reports/bridge-db-backup-retention-r2-20261224.md`，无文件重叠，合并无冲突；
  两份报告均保留。

## 4. 全流程

1. Gate0：核 hostname（非 `hcss-ecs-47d5`）、`/work` 存在、磁盘可用；核
   `origin` fetch=GitHub 直连、pushurl=broker、`tree:0`，未全量 clone/fetch。
2. 绑仓与源支核对：`ls-remote` 核 beta=`c48aaca2`、main=`7526cbb`、
   源支=`ff43e550`；核源支独有 commit=2、树内 r2 报告含 marker/冒烟/登记面/
   全流程/新问题；预判与 beta r26 报告支无冲突。
3. 隔离 worktree：从 beta `c48aaca2` 建 `merge/bridge-batch-r27-20261224`
   （`/work/bridge-wt-merge-r27-20261224-r2`）；`git merge --no-ff ff43e550`
   干净生成 `4916ded5`。
4. 合后整树门：`go build ./...` rc=0、`go vet ./...` rc=0；`internal/bridgedb`
   定向测试 rc=0、保留面清单测试 rc=0。
5. 修改模块真冒烟：`/tmp` 夹具 `db migrate` rc=0 →
   `prune-backups -dry-run` rc=0（candidates=3/kept=1/would_delete=2）→
   `-apply` rc=0（deleted=2/deleted_bytes=2383872，仅留最新）→ 空目录
   `db serve` 冷启就绪、`db health` rc=0、SIGTERM 退出 rc=0。
6. 结算与交付：写本报告并提交到工作分支；仅一次 `git push origin
   HEAD:refs/heads/beta`（broker pushurl）；push 后 `ls-remote` 复核 beta 新头、
   源支祖先、报告在 beta 树、ahead-behind/P1 年龄；源支按 merged-only 尝试
   删除并复核（403 则列清单不重试）；未直推 main、未改源支语义、未触碰生产
   备份/DB、未在控制面构建。

## 5. 新问题

- 无新增阻断问题。理由：源支报告齐全，合并无冲突，整树 build/vet、修改模块
  定向测试与保留面测试、prune-backups dry-run/apply 夹具、空目录冷启 serve
  均 rc=0。
- 既有非阻断附注（源支报告已列，非本路引入）：`docs/db-backup-retention.md`
  对 migrate 触发 retention 的描述与源码实际在 `dbHealth` 成功路径触发
  `PruneBackups` 有文档-实现偏差；生产备份清理未部署/不可观测（UNKNOWN）。
- P1 年龄：**UNKNOWN / FAIL（缺口点名）**。本 executor 无 taskboard / lane queue
  priority 数据源，仓库与 git 历史不含 P1 标记，无法从租约侧算出；不猜测。
- 因无新增阻断问题，本次未触发 `lane_notify`；既有缺口按任务要求点名记录。
