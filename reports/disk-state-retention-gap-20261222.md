# 磁盘 P0 retention 覆盖缺口修复（2026-12-22）

- Lane / 分支：`fix/disk-state-retention-gap-20261222`
- 仓库：`bridge`；基线 `ca060e4`（含 beta `33067f6` / 7773 merge 载荷）
- Marker：`DISK-STATE-RETENTION-GAP-DONE`
- 提交：`4ec2df9`（先红夹具）；`f7bc240`（实现 + 文档）
- 范围：只补此前未覆盖的增长源 `lane-inbox` 与 `bridge.db`（WAL + `lane_events`）。
  **未合并 beta/main、未部署、未在生产目录执行 `--apply`**；本支只推自己的分支。

## 0. Gate0

- `hostname` = `e5193a88cdbd`（≠ 控制面 `hcss-ecs-47d5`）；
- `/work` 存在，`/work/bridge` 为 git 仓；
- `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadOf=https://github.com/`
  且 `origin` 走 broker（`cred-git-helper`），未匿名直连 `github.com`；
- `df` overlay：108G / Used 3.3G / Avail 105G / 4%，充足；
- 未读取/输出任何凭据值；凭据由 capability broker 提供。

## 1. 缺口确认与去重

- 已覆盖（不重复造轮子）：transcripts、session-backups、session-git、过期归档；
  水位告警复用 `disk-watermark-governor.py:write_lane_alert`；策略阈值来自
  `deploy/disk-retention-policy.json`，不写事故数字。
- 实际缺口：
  1. `~/.local/state/bridge/lane-inbox` 中已结算旧 `done` lane 目录无清理；
  2. `bridge.db` 的 WAL 与 `lane_events` 只增不减，`disk-retention.py` 未复核/治理。
- 去重方式：`disk-retention.py` 不在 Python 内直接删库或复制第二套 lane 解析；
  Go 侧在 `internal/bridgedb` 新增双限 `PruneLaneEvents` 与 `CheckpointWAL`，
  CLI 走既有 `bridge db` 模式；lane-inbox 复用 `deploy/lane_inbox.py` 的
  `EVENT_RE`/`KINDS`/`list_lanes`/`load_lane`/`classify`。

## 2. 验收先行（先红后绿）

- `4ec2df9` 先落红夹具 `DiskRetentionUncoveredSourcesTest`（真实 schema v13 DB +
  非空 WAL + 旧/近期/未结算/gap/告警 lane）。实现前运行 rc=2：
  `disk-retention.py: error: unrecognized arguments: --bridge-bin /tmp/...`（3 FAIL）。
- `f7bc240` 实现后同一夹具 3/3 PASS；期间修正夹具自身两处问题：
  1. 近期 lane 原用 1 天边界导致偶发超过 24h，改为 0.5 天，避免时钟边界抖动；
  2. SQLite `TRUNCATE` checkpoint 后 `-wal` 可能直接消失，断言改为“不存在或大小为 0”。

PASS_TO_PASS 覆盖：未结算（start/blocked）、gap/畸形、近期、告警 lane 绝不入选；
normal tier 显式 `defer-tier-normal`；escape 开关命中零写；dry-run 树摘要不变；
apply 字节与清单一致且二次 apply 幂等为 0。

## 3. 实现摘要

- `internal/bridgedb/retention.go`：
  - `LaneEventRetentionPolicy{MaxAgeMS,MaxRows,DryRun}`，默认 30 天 / 200,000 行；
  - `PruneLaneEvents`：单事务 age-first 后 newest-row cap 双限，0=该维不限；
    dry-run 不删除；负值/降级报 `ErrInvalid`；返回 `BytesEstimated`（ESTIMATE）；
  - `CheckpointWAL` / `InspectWALCheckpoint`：支持 PASSIVE/FULL/RESTART/TRUNCATE；
    dry-run 仅 `os.Stat -wal` 零打开，apply 用 `PRAGMA wal_checkpoint(mode)`。
- `cmd/bridge/db.go`：新增 `prune-lane-events`（`-max-age-days/-max-rows/-dry-run/-json`）
  与 `checkpoint-wal`（`-wal-mode`，dry-run 零写），缺库返回 `ok=true,missing_db=true`
  且不建库；dry-run 走 `OpenPassiveReadOnly`；60s 超时。
- `deploy/disk-retention.py`：
  - 新增 `--bridge-bin`、`--bridge-db`；`--root` 时相关路径相对 root 解析；
  - lane-inbox planner 复用 `lane_inbox.py`，仅删除尾部合法 `done` 且全目录事件
    > `settled_after_hours=24` 的目录；删除前复验目录快照（文件名/size/inode/mtime，
    拒绝符号链接/未知条目/隐藏目录）并 fsync 父目录；
  - bridge-db planner 调用 `bridge db` dry-run；`data_class` 为
    `lane-events`/`wal` 两类；WAL 回收按“计划初始 WAL - apply 后 WAL”结算净减，
    避免 prune 期间 WAL 临时增长导致虚报；busy 时不计数；
  - tier gating：normal 显式 skip `defer-tier-normal`；low/critical 才启用；
  - escape 命中时 `escape=on`/`halted=true` 且零写；执行仍受 `--apply` gate、
    flock、单轮 2GiB cap、审计日志与告警限制。
- `deploy/disk-retention-policy.json`：normal=false/false，low/critical=true/true；
  新增 `lane_inbox`（`settled_after_hours=24`、告警 lane）与 `bridge_db`
  （`lane_events{max_age_days=30,max_rows=200000}`、`wal_checkpoint_mode=TRUNCATE`）。
- `deploy/test_disk_retention.py`、`internal/bridgedb/retention_test.go`：红绿夹具与 Go 单测。
- `docs/disk-retention.md`：单一真相源表、数据类表、输出字段、ESTIMATE 口径、
  已知欠账同步更新。

## 4. 真冒烟（冷启 + 夹具 dry-run / 真删，附确切命令与 rc 原文）

在 `/tmp/disk-gap-smoke` 构造独立夹具树（真实 schema v13 `bridge.db` + 非空 WAL；
`lane-done-old` 2 个合法 done 事件 60 天前；`lane-start-old` 未结算），
`go build -o /tmp/disk-gap-smoke/bridge ./cmd/bridge` 后**直接以新进程冷启**：

```sh
env -u BRIDGE_DISK_RETENTION_DISABLED TMPDIR=/tmp/disk-gap-smoke \
  python3 deploy/disk-retention.py \
  --root /tmp/disk-gap-smoke/tree \
  --config deploy/disk-retention-policy.json \
  --index /tmp/disk-gap-smoke/index.jsonl \
  --lock /tmp/disk-gap-smoke/lock \
  --state /tmp/disk-gap-smoke/state.json \
  --bridge-bin /tmp/disk-gap-smoke/bridge \
  --lane-inbox-root /tmp/disk-gap-smoke/alert-inbox \
  --disk-free-gib 8.0
```

rc 原文：

```text
DRY_RC=0 BEFORE=9928f7aaf5e0e4dfa31548ddfc7a6b4153ec9d9501672b0bdba8561af11fb309 AFTER=9928f7aaf5e0e4dfa31548ddfc7a6b4153ec9d9501672b0bdba8561af11fb309
ITEM {"data_class": "lane-inbox", "action": "delete-lane-inbox", "bytes": 343, "path": "/tmp/disk-gap-smoke/tree/lane-inbox/lane-done-old", "reason": "settled-done-lane:age=1440.00h>=24h:events=2"}
ITEM {"data_class": "lane-inbox", "action": "skip", "bytes": 0, "path": "/tmp/disk-gap-smoke/tree/lane-inbox/lane-start-old", "reason": "unsettled-lane:last-kind=start"}
ITEM {"data_class": "bridge-db-lane-events", "action": "prune-lane-events", "bytes": 2780, "path": "/tmp/disk-gap-smoke/tree/bridge.db", "reason": "lane-events:age=5:cap=0:cutoff_ms=1795314320781"}
ITEM {"data_class": "bridge-db-wal", "action": "checkpoint-wal", "bytes": 20632, "path": "/tmp/disk-gap-smoke/tree/bridge.db", "reason": "wal-bytes=20632:mode=TRUNCATE"}
SUMMARY {"mode": "dry-run", "tier": "critical", "escape": "off", "halted": false, "actions": 3, "reclaimed_bytes": 23755, "actions_log": "tier=critical archive=True trim_backups=True reclaim_session_git=True delete_expired_archives=True lane_inbox_cleanup=True bridge_db_maintenance=True escape=off", "roots_scanned": 2, "errors": 0}
```

dry-run 树前后哈希一致（零写入）。随后加 `--apply --apply-ack keeper-reviewed-dryrun`：

```text
APPLY_RC=0
APPLY_SUMMARY {"mode": "apply", "tier": "critical", "escape": "off", "halted": false, "actions": 3, "reclaimed_bytes": 23755, "actions_log": "tier=critical archive=True trim_backups=True reclaim_session_git=True delete_expired_archives=True lane_inbox_cleanup=True bridge_db_maintenance=True escape=off"}
APPLIED_ITEM {"data_class": "lane-inbox", "action": "delete-lane-inbox", "bytes": 343, "applied": true, "reason": "settled-done-lane:age=1440.00h>=24h:events=2:deleted-lane-inbox"}
APPLIED_ITEM {"data_class": "bridge-db-lane-events", "action": "prune-lane-events", "bytes": 2780, "applied": true, "reason": "lane-events:age=5:cap=0:cutoff_ms=1795314326980:pruned-lane-events:5"}
APPLIED_ITEM {"data_class": "bridge-db-wal", "action": "checkpoint-wal", "bytes": 20632, "applied": true, "reason": "wal-bytes=20632:mode=TRUNCATE:wal-checkpoint:TRUNCATE"}
DONE_OLD_EXISTS False
START_OLD_EXISTS True
WAL_SIZE_OR_ABSENT absent
LANE_EVENTS_LANE_IDS ['recent-lane-0', 'recent-lane-1', 'wal-lane']
```

第二次 `--apply --apply-ack keeper-reviewed-dryrun`：

```text
SECOND_APPLY_RC=0
{"mode": "apply", "tier": "critical", "actions": 0, "reclaimed_bytes": 0}
```

说明：`reclaimed_bytes` 中 `bridge-db-lane-events=2780` 与 `bridge-db-wal=20632`
为 **ESTIMATE**（实际由 CLI 估算/WAL 净减结算；生产受单轮 2GiB cap 截断，精确值以
控制面 dry-run 为准）。夹具 apply 后 `bridge.db.writer.lock` 为 Go DB 正常 0 字锁文件。

## 5. 整树门与测试命令（rc 原文）

```text
$ gofmt -w internal/bridgedb/retention.go internal/bridgedb/retention_test.go cmd/bridge/db.go
$ go build ./... && go vet ./...
GO_GATES_OK  (rc=0)

$ go test ./internal/bridgedb -run 'TestPruneLaneEvents|TestCheckpointWAL|TestPruneEvents' -count=1
ok  github.com/stickland1101/bridge/internal/bridgedb  1.162s
GOTEST_TARGET_RC=0

$ go test ./internal/bridgedb -count=1
ok  github.com/stickland1101/bridge/internal/bridgedb  7.109s
GOTEST_PKG_RC=0

$ make test-disk-retention
Ran 16 tests in 44.785s
OK
RET_RC=0

$ make test-disk-retention-wiring
Ran 3 tests in 4.620s
OK
WIRE_RC=0

$ make test-disk-retention-cron
Ran 12 tests in 14.670s
OK
CRON_RC=0
```

## 6. 新问题 / 阻塞与绕行

1. **工作区被同步回滚（已绕行）**：02:02–02:03 UTC 发生整包迁移同步，
   `.bridge-preserve/{d86f9324,28ce643c,8aa4c52e,02706e08}/` 记录 `work.patch` 0 字节，
   `/work/bridge` 工作树被替换为旧内容（约 90 个 `M`；`deploy/test_disk_retention.py`
   553 行而 HEAD 836 行，`internal/bridgedb/retention.go` 追加丢失）。
   为避免在脏树提交，本路改为在 detached worktree
   `/work/bridge-gap-20261222`（@ `4ec2df9`）重做并推送；
   `/work/bridge` 的 90 个 `M` 与既存未跟踪 `.pi/mcp.json` 未提交。
   提醒 keeper：该工作树当前是回滚后的旧内容，勿直接在其上 `git commit`。
2. **推送网络抖动**：首次 push 返回 HTTP 520；重试成功
   `4ec2df9..f7bc240`；收尾 `ls-remote` 曾遇 HTTP 522，需重试自核（见文末）。
3. **兼容性注意**：SQLite `TRUNCATE` 后 `-wal` 可能被删除而不是 0 字节；
   dry-run/幂等断言按“不存在或 0”判断，已写入夹具。
4. **夹具时钟边界**：近期 lane 若恰为 24h 会因运行延迟变成已结算；夹具改用 0.5 天，
   避免不确定性（不是放宽生产阈值，生产仍为 24h）。

## 7. 缺失时怎么办（fail-closed / 零写）

- 缺策略/缺根目录/空树：沿用既有行为，输出 missing/空结果且 rc=0，不崩溃；
- `--bridge-bin` 缺失或 CLI 非 0/非 JSON：不删任何东西，`bridge-db-*` 记 `skip` +
  `summary.errors` 递增，并输出 `event=error`；
- 缺 `bridge.db`：两个 DB 动作不执行、不建库；
- lane-inbox 目录有符号链接/未知非隐藏条目/隐藏非普通文件/缺事件/载荷畸形：
  全部 `skip`（`uncertain-*`），不删；
- normal tier：两类新动作显式 `defer-tier-normal` 零写；
- escape env 命中：`escape=on`/`halted=true`，零写；apply 缺 ack：rc=2，建锁前返回。

## 8. 全流程与欠账入 PLAN

- 触碰/新建文件：
  - 改：`internal/bridgedb/retention.go`、`internal/bridgedb/retention_test.go`、
    `cmd/bridge/db.go`、`deploy/disk-retention.py`、
    `deploy/disk-retention-policy.json`、`deploy/test_disk_retention.py`、
    `docs/disk-retention.md`；
  - 新建：本报告 `reports/disk-state-retention-gap-20261222.md`；
  - 未改生产目录、未新增定时任务、未合 beta/main、未部署。
- 流程：Gate0 → 只读去重调研 → 红夹具 checkpoint `4ec2df9` → Go/CLI/policy 实现 →
  retention 编排接线 → 绿夹具与回归 → 整树 build/vet/test → /tmp 隔离冷启真冒烟 →
  报告提交推送 → `ls-remote` 自核 → `lane_notify done`。
- 欠账（需同步 Muse PLAN / keeper）：
  1. beta `33067f6` 的 retention 载荷仍待 7774 审计后发车部署；本支不合并、不部署；
  2. 生产控制面 `hcss-ecs-47d5` 需现场 dry-run 审核后再启用 `--apply`；
     `deploy/disk-retention-cron/install.sh --enable --apply --apply-ack ...` 尚未执行；
  3. session-backups 迁移门 `SETTLED-SESSIONS-MIGRATED` 若缺失仍 fail-closed，
     需 keeper 现场核对 marker，工具不绕过；
  4. 周期镜像保留（image-retention.py）与 codeg DB `prune-events` 仍为独立欠账；
  5. `/work/bridge` 同步回滚脏树与 `.pi/mcp.json` 未跟踪由控制面迁移方处理；
  6. PLAN 正文不在本仓，以上欠账随本报告待 keeper 同步。

## 9. 完成标记

`DISK-STATE-RETENTION-GAP-DONE`
