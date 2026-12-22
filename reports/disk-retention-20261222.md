# 磁盘三源 retention 根治（2026-12-22）

- Lane：`fix/disk-retention-20261222`
- Marker：`DISK-RETENTION-20261222`
- 仓库：`bridge`；基线 `origin/beta @ 33067f6`；结算时已合入最新 `origin/beta @ 63610e48`（含 7779/7781），解决与 7779 的重复实现冲突后再推分支/合 beta
- 实现提交：`fbccf3491ce0ff7a80d6b11004236290c8d6f6fa`（原始唯一实现提交；结算报告提交 `08d0c1e1454cb7635c9de73e08020a23d3503902`；合并 `origin/beta` 的 merge commit 含 7779 冲突解决与 `PruneLaneInbox` 补全；最终分支头/提交数以 `git ls-remote origin refs/heads/fix/disk-retention-20261222` 与 `git rev-list --count` 为准）
- 时间（UTC）：`2026-12-22`
- 范围：三源 retention、`session-backups` 指标修正、7720 wiring 验证/加固、部署成功链清理、shadow 退出日期、`lane-inbox` 与 `bridge.db` WAL/rows。未合 main；未在生产执行 `--apply`；所有 apply 仅在 `/tmp` 隔离夹具。
- 冲突解决说明：`origin/beta` 已先合入 7779 的 `lane-inbox`/`bridge.db` 缺口实现；本支以 7779 的 Go CLI 实现（`bridge db prune-lane-events`/`checkpoint-wal`）为基准，补上 `bridge db prune-lane-inbox`（`internal/bridgedb/retention.go:PruneLaneInbox` + `cmd/bridge/db.go`）使 `lane_inbox` 表也被覆盖，同时保留本支 shadow records、PASS-only 部署清理、count=3 修正与 install smoke 真实加载断言。

## 0. Gate0 / 隔离环境

- `mcp__codeg_mcp__workspace_info()`：`control_host=hcss-ecs-47d5`，`remote_root=/work/bridge`，`control_bash=true`；执行端本机 `hostname=da73e83bcf6c` 为 overlay 沙箱，`/work` 存在。
- 隔离 worktree：`/work/bridge-disk-retention-d403666f`（从 `origin/beta@33067f6` 建 `fix/disk-retention-20261222`），会话临时目录 `/tmp/disk-retention-d403666f`；会话中断后按远端 `fbccf34` 恢复到 `/work/bridge-disk-retention-d403666f-r2` 续推结算报告。共享 checkout `/work/bridge` 未改动。
- 磁盘预检：`df -h /work` overlay 108G，剩 106G（3%，远高于 20G 门），未执行任何 build-type 拒绝操作。
- 未手改生产 cron/systemd；只改仓库源与安装器并给出安装说明。未接触生产数据目录，未输出凭据。

## 1. 根因与修复

### 1.1 7720 wiring 为什么没跑（env 未设置 + 安装器只装 dry-run）

- 消费端真实入口：`deploy/disk-retention-cron/install.sh` 从 `deploy/cron/bridge-disk-retention.cron` / `deploy/systemd/bridge-disk-retention.service` 渲染真实调度行。
- `deploy/docker/run-control-compose.sh` 与 `run-control-docker.sh` 只有在容器环境设置 `BRIDGE_DISK_RETENTION_APPLY_ACK` 时才追加 `--apply --apply-ack`；未设置时只安装默认 dry-run 调度。7720 容器未带该 env，cron 中又无新条目，因此“看似部署、实际未启用删除”，且原 `--check` smoke 只验证 rc=0/字段存在，不能证明消费端读到了哪份 policy/哪组阈值。
- 修复：
  - `install.sh` smoke 断言 `retention.source` 的真实路径 `realpath` 等于传入 `--config` 的 policy，并断言实际加载值 `session_backups.max_count=3`、`lane_inbox.settled_after_hours=72`、`bridge_db.lane_events.max_age_days=30`、`bridge_db.lane_inbox.max_age_days=30`、`shadow.exit_date/owner/cutover_condition` 非空；加载错旧配置会直接失败。
  - 两个部署脚本在 dry-run 模式输出显式 NOTE：未设 `BRIDGE_DISK_RETENTION_APPLY_ACK` 只装 dry-run，不删除任何文件；仍不伪造生产 cron 已安装。
  - 安装/启用/check 命令与审核门见 `docs/disk-retention.md`（`install.sh --enable --apply --apply-ack keeper-reviewed-dryrun`；`--check ... --require-fresh`）。

### 1.2 三源 + 两大缺口（单一机制复用现有 governor）

- 复用 `deploy/disk-retention.py` + `deploy/disk-retention-policy.json` 单一策略/执行器，不写第二套 retention。
- `acp-transcripts` / `.pi sessions`：沿用 settled+mtime 守卫、gzip 校验+索引后删原文件；7 天强守卫与在飞尾部不结算保护保留。
- `session-git`：沿用 settled/clean/merged-or-pushed 验证与每会话/最新保护。
- `session-backups` 指标修正：`max_count` 由 6→3（policy + `session-backups-retention.py` 默认值 + cron 注释 + 文档）；硬链接 apparent-size 高估的缓解按固定 3 份，30 分钟 `:07,:37` 调度，每次新增一份挤掉一份，delete-one-add-one 真实发生。
- `lane-inbox`：仅 `last_kind=done`、seq 从 1 连续、单 lane_id、全 regular `.json`、全目录事件超 `settled_after_hours=72`（默认 >3 天可配）、且不在 live `bridge.db` 活跃 lane 中才可删；`disk-watermark-alerts` 永远保护；不确定/在飞=保留。目录与 `lane_inbox` 表都覆盖。
- `bridge.db`：不在 Python 内直接写库；dry-run 走 Go `bridge db prune-lane-events`/`prune-lane-inbox`/`checkpoint-wal -dry-run`（`OpenPassiveReadOnly` 与只 `stat -wal`，源树 digest 前后逐字节相同）；`--apply` 由 Go 单事务按 `created_at` 过期 + 排除活跃/告警 lane 删除 `lane_events`（30d）/`lane_inbox`（30d）指定行，WAL 用 `PRAGMA wal_checkpoint(TRUNCATE)` 回收（不是直接删库文件）。
- 所有删除前复验 dev/ino；单轮 cap 2GiB、flock 锁、逃生开关 `BRIDGE_DISK_RETENTION_DISABLED`、默认 dry-run、`--apply` 需 keeper ack。

### 1.3 部署链内置清理（仅 PASS）

- 新增 `deploy/deploy-cleanup.py`（`schema=bridge-deploy-cleanup/v1`，JSON-lines 日志/可核对 summary）：`--status PASS` **且** `--apply` 才允许破坏性动作；`FAILED/ROLLED_BACK/UNKNOWN` 零删除；清理失败只记录在 summary/报告，不把成功部署改成失败。
- 镜像清理复用 `deploy/image-retention.py` 作为库（`collect_docker_inventory`/`normalize_inventory`/`plan_retention`/`run_docker_prune`），保 live+2 回滚镜像；DB snapshot 保最新 1 份 + 当前 run snapshot（`bridge-<run_id>.db`），dev/ino 复验后 unlink + fsync 目录；清理 `-bak-*` 容器。
- `deploy/deploy_agent.py` 仅在两个真实 PASS 返回路径调用 `run_deployment_cleanup(...)`；失败/回滚/UNKNOWN 路径不调用且脚本自身再拒一次。

### 1.4 Shadow 退出（有日期、有条件、有 owner）

- `deploy/disk-retention.py --shadow-records` 在 dry-run 写 `~/.local/state/bridge/disk-retention-shadow.json`（`schema=bridge-disk-retention-shadow/v1`）：`would_delete` 清单 + `would_delete_count` + `would_reclaim_bytes` + `exit_date` + `cutover_condition` + `owner`；summary 同步输出这些字段。
- policy/docs/lifecycle-registry 明确：**`exit_date=2026-12-29`**，owner `keeper/main-session (hcss-ecs-47d5 control-plane owner)`，切 `--apply` 条件为 keeper 审阅 shadow 清单/严重告警 ≥7 天、停旧定时器、设置 ack/安装 `--apply` 且 `install.sh --check --apply --apply-ack --require-fresh` 通过；不允许只 shadow 不退出。
- systemd service 与 cron 默认行已带 `--shadow-records`；apply 行不需要 shadow（只有 dry-run 写 shadow 文件）。

## 2. 冒烟（每个改动模块：模块 + 确切命令 + 原文结果）

> 以下全部在 `/tmp/disk-retention-d403666f` 隔离夹具执行；未在生产目录跑 `--apply`。

### 2.1 `deploy/disk-retention.py` + policy（含 lane-inbox / bridge.db / WAL / shadow）

夹具：`/tmp/disk-retention-d403666f/smoke`，真实 schema 表 + 打开 WAL writer（`bridge.db-wal` 78,312 bytes）保持不 checkpoint；旧 settled transcript、10 份 session-backups（7 旧+3 新）、旧 done lane、活跃 lane、未结算 lane、新 done lane、告警 lane；`lane_events` 旧 3/活跃 1/近期 51，`lane_inbox` 旧 1/告警 1。

```text
$ python3 deploy/disk-retention.py --root /tmp/disk-retention-d403666f/smoke/tree \
    --index /tmp/disk-retention-d403666f/smoke/index.jsonl \
    --lock /tmp/disk-retention-d403666f/smoke/lock \
    --state /tmp/disk-retention-d403666f/smoke/state.json \
    --heartbeat /tmp/disk-retention-d403666f/smoke/heartbeat.json \
    --disk-free-gib 8.0 --lane-inbox-root /tmp/disk-retention-d403666f/smoke/alert-inbox \
    --shadow-records /tmp/disk-retention-d403666f/smoke/shadow.json
DRY_RC=0
DRY_TREE_DIGEST_BEFORE=fdc21840d74f73cb6824fa2ffac0adaca0d22287fb1bfc3e99999bfe661855ea
DRY_TREE_DIGEST_AFTER=fdc21840d74f73cb6824fa2ffac0adaca0d22287fb1bfc3e99999bfe661855ea
SHADOW_SCHEMA bridge-disk-retention-shadow/v1 mode dry-run tier critical
  would_delete_count 12 would_reclaim_bytes 113306 exit_date 2026-12-29
  owner keeper/main-session (hcss-ecs-47d5 control-plane owner)
DRY_SUMMARY {'mode': 'dry-run', 'tier': 'critical', 'actions': 12,
  'reclaimed_bytes': 113306, 'alert_written': False,
  'shadow_would_delete_count': 12, 'shadow_would_reclaim_bytes': 113306,
  'shadow_exit_date': '2026-12-29'}
$ python3 deploy/disk-retention.py ... --apply --apply-ack keeper-reviewed-dryrun
APPLY_PRE_WAL {'bridge.db': 4096, 'bridge.db-wal': 78312, 'bridge.db-shm': 32768}
APPLY_RC=0
APPLY_SUMMARY {'mode': 'apply', 'apply_gate': 'passed', 'tier': 'critical',
  'actions': 12, 'reclaimed_bytes': 113306, 'errors': 0}
LANE_DIRS ['active-old-lane', 'disk-watermark-alerts', 'recent-settled-lane', 'unsettled-old-lane']
BACKUPS ['20261217-000000', '20261218-000000', '20261219-000000']
TRANSCRIPT_GZ True ORIG False
POST_WAL_SIZE 0
DB_LANE_EVENTS 52 LANE_INBOX 1 ACTIVE_OLD_ROWS 1 ALERT_ROWS 1
APPLY2_RC=0
APPLY2_SUMMARY {'mode': 'apply', 'actions': 0, 'reclaimed_bytes': 0, 'errors': 0}
```

来源前后量：transcript 明文归档为 `.gz` 并删原；backups 10→3；`lane-inbox` 旧 settled 目录删除、活跃/未结算/近期/告警目录全保留；`bridge.db` `lane_events` 55→52、`lane_inbox` 2→1（活跃/告警行保留）；WAL 78,312→0；第二轮 apply 幂等 0。

### 2.2 `deploy/disk-retention.py` 隔离大夹具的 df 净回收

夹具：`/tmp/disk-retention-d403666f/smoke-df`（~188MB：旧 settled transcript ~125MB + 5×8MiB 过期 backups + lane-inbox + DB rows），同一 dry-run/apply ack 命令（路径为 `smoke-df`）：

```text
DRY_RC=0
APPLY_RC=0
DRY_SUMMARY {'mode': 'dry-run', 'tier': 'critical', 'actions': 9,
  'reclaimed_bytes': 162318501, 'errors': 0}
APPLY_SUMMARY {'mode': 'apply', 'tier': 'critical', 'actions': 9,
  'reclaimed_bytes': 162318501, 'errors': 0}
DF_AVAIL_BYTES_BEFORE 107787673600 AFTER 107927609344 DELTA 139935744
TREE_BYTES_BEFORE 188107982 AFTER 25801191 DELTA 162306791
LANE_DIRS ['active-old-lane', 'recent-settled-lane', 'unsettled-old-lane']
BACKUPS ['20261215-000000', '20261216-000000', '20261217-000000']
TRANSCRIPT_ORIG False GZ_SIZE 596846
```

`df` 净回收 **139,935,744 bytes（约 133.5 MiB）**；summary 预测/实际均 162,318,501 bytes（tree `du` 实测减少 162,306,791 bytes，差额为目录/索引/状态开销）。未在生产跑 apply。

### 2.3 `deploy/session-backups-retention.py`（count=3，delete-one-add-one）

```text
$ python3 deploy/session-backups-retention.py --root /tmp/disk-retention-d403666f/smoke-sb/backups --apply
APPLY1_RC=0
session-backups-retention mode=apply ... backups=6 kept=3 deleted=3 would_delete=3
  deleted_by_age=0 deleted_by_count=3 ... max_count=3 max_age_hours=24
  deleted_paths=.../20261210-000000,.../20261211-000000,.../20261212-000000
$ python3 deploy/session-backups-retention.py --root /tmp/disk-retention-d403666f/smoke-sb/backups --apply
APPLY2_RC=0
session-backups-retention mode=apply ... backups=4 kept=3 deleted=1 would_delete=1
  deleted_by_age=0 deleted_by_count=1 ... max_count=3
  deleted_paths=.../20261213-000000
```

新增 1 份 snapshot 后下一次运行精确删除最旧 1 份，remain=3，delete-one-add-one 真跑。

### 2.4 `deploy/deploy-cleanup.py`（PASS 清理 / FAILED 零删除，fake docker）

```text
$ python3 deploy/deploy-cleanup.py --status PASS --state-dir /tmp/disk-retention-d403666f/smoke-dc/state \
    --current-run-id run3 --docker-bin /tmp/disk-retention-d403666f/smoke-dc/bin --apply
PASS_RC=0
{"actions":4,"apply_requested":true,"bak_containers":{"candidates":1,"deleted":1,...},
 "db_snapshots":{"candidates":2,"deleted":2,"kept":1,"reclaimed_bytes":12,...},
 "images":{"candidates":1,"deleted":1,"kept_rollbacks":2,...},
 "mode":"apply","reclaimed_bytes":12,"schema":"bridge-deploy-cleanup/v1","status":"PASS",...}
PASS_DOCKER_LOG:
image-rm sha256:old1
container-rm bridge-relay-bak-dead1
PASS_DB_SNAPSHOTS:
bridge-run3.db
$ python3 deploy/deploy-cleanup.py --status FAILED --state-dir /tmp/disk-retention-d403666f/smoke-dc/state \
    --current-run-id run3 --docker-bin /tmp/disk-retention-d403666f/smoke-dc/bin --apply
FAILED_RC=0
{"actions":0,"apply_requested":true,"bak_containers":{"deleted":0,"error":"status-not-pass",...},
 "db_snapshots":{"deleted":0,"error":"status-not-pass","kept":3,...},
 "images":{"deleted":0,"error":"status-not-pass",...},"mode":"dry-run",
 "reclaimed_bytes":0,"schema":"bridge-deploy-cleanup/v1","status":"FAILED",...}
FAILED_DOCKER_LOG_EXISTS=no
FAILED_DB_SNAPSHOTS:
bridge-run1.db
bridge-run2.db
bridge-run3.db
```

FAILED 下镜像/快照/容器零删除；`test_deploy_agent.py::DeploymentCleanupTest` 另覆盖 `ROLLED_BACK`/`UNKNOWN` 与逃生开关/无 `--apply` 零写入。

### 2.5 `deploy/deploy_agent.py`（PASS 链调用 cleanup；失败/回滚不删）

```text
$ python3 deploy/test_deploy_agent.py
Ran 22 tests in 8.425s
OK
```

其中 `Layer1AndRollbackTest.test_execute_deploy_cold_start_pass_writes_receipt` 断言 `report["deploy_cleanup"]["rc"]==0` 且删除旧 snapshot、保留当前 run snapshot；`test_canary_fail_triggers_single_auto_rollback_and_bars_sha` 断言回滚路径 `"deploy_cleanup" not in report` 且 rollback snapshot 保留；`DeploymentCleanupTest` 全部 PASS。

### 2.6 cron / systemd / policy 消费端加载（`deploy/disk-retention-cron/install.sh`）

```text
$ bash deploy/disk-retention-cron/install.sh --enable --apply --apply-ack keeper-reviewed-dryrun \
    --cron-file /tmp/disk-retention-d403666f/smoke-install/cron --log /tmp/disk-retention-d403666f/smoke-install/disk-retention.log
ENABLE_RC=0
已安装（幂等覆盖，不会重复）：/tmp/.../cron（模式 apply）
*/15 * * * * collin /usr/bin/python3 /home/collin/bridge/deploy/disk-retention.py --heartbeat /home/collin/.local/state/bridge/disk-retention-heartbeat.json --apply --apply-ack keeper-reviewed-dryrun >> /home/collin/.local/state/bridge/disk-retention.log 2>&1

$ bash deploy/disk-retention-cron/install.sh --check --apply --apply-ack keeper-reviewed-dryrun \
    --cron-file /tmp/disk-retention-d403666f/smoke-install/cron --log /tmp/disk-retention-d403666f/smoke-install/disk-retention.log
installed: /tmp/.../cron（apply 模式；ack 已核对）
== dry-run smoke ==
dry-run smoke: ok (mode=dry-run tier=critical missing-root rc=0 zero-write alert=written)
CHECK_RC=0

$ bash deploy/disk-retention-cron/install.sh --enable --apply --apply-ack wrong --cron-file /tmp/.../cron2 --log ...
apply ack 不匹配 policy apply_gate.ack
WRONG_ACK_RC=2

$ bash deploy/disk-retention-cron/install.sh --enable --systemd-dir /tmp/.../systemd --log /tmp/.../log
SYSTEMD_ENABLE_RC=0
$ bash deploy/disk-retention-cron/install.sh --check --systemd-dir /tmp/.../systemd --log /tmp/.../log
installed: .../bridge-disk-retention.{service,timer}（模式 dry-run）
dry-run smoke: ok (mode=dry-run tier=critical missing-root rc=0 zero-write alert=written)
SYSTEMD_CHECK_RC=0
```

### 2.7 部署脚本 shell 语法与接线单测

```text
$ bash -n deploy/docker/run-control-compose.sh && bash -n deploy/docker/run-control-docker.sh && \
  bash -n deploy/disk-retention-cron/install.sh && \
  python3 -m py_compile deploy/disk-retention.py deploy/deploy-cleanup.py deploy/deploy_agent.py \
  deploy/session-backups-retention.py deploy/test_deploy_agent.py deploy/test_disk_retention.py
syntax-ok
```

### 2.8 全树构建/vet 与回归测试（模块级真跑）

```text
$ go build ./...
GO_BUILD_OK
$ go vet ./...
GO_VET_OK

$ python3 deploy/test_disk_retention.py            # 合并后 Ran 16 tests in 66.033s OK
$ python3 deploy/test_disk_retention_cron_install.py # 合并后 Ran 12 tests in 14.388s OK
$ python3 deploy/test_disk_retention_wiring.py     # 合并后 Ran 3 tests in 4.264s OK
$ python3 deploy/test_session_backups_retention.py # 合并后 Ran 12 tests in 1.240s OK
$ python3 deploy/test_image_retention.py           # 合并后 Ran 5 tests in 2.251s OK
$ python3 deploy/test_deploy_agent.py              # 合并后 Ran 22 tests in 9.774s OK
$ go test ./internal/bridgedb -count=1             # ok github.com/stickland1101/bridge/internal/bridgedb 7.448s
$ go test ./internal/bridgedb -run 'TestPruneLane(Inbox|Events)|TestCheckpointWAL' -count=1
ok github.com/stickland1101/bridge/internal/bridgedb 0.800s
```

`deploy/test_disk_retention.py` 吸收 7779 红夹具 `DiskRetentionUncoveredSourcesTest`（真实 `go build ./cmd/bridge`、真实 schema v13 + WAL）并全绿；`deploy/test_disk_retention_wiring.py` 由真实 systemd `ExecStart=` / cron 活跃行各跑一轮；`deploy/test_disk_retention_cron_install.py` 校验安装器接线与 smoke。

### 2.10 合并 `origin/beta@63610e48` 后的冲突解决回归（7779 重复实现去重）

冲突文件：`deploy/disk-retention-policy.json`、`deploy/disk-retention.py`、`deploy/test_disk_retention.py`、`docs/disk-retention.md`。以 beta 7779 的 Go CLI 架构为基准，新增 `bridge db prune-lane-inbox`/`Store.PruneLaneInbox`，把 `lane_inbox` 表纳入 `disk-retention.py` 的 low/critical 维护与 round-cap；保留本支 shadow records、PASS-only deploy cleanup、count=3 与 installer 真实加载断言。真实命令与原文结果：

```text
$ cd /work/bridge-disk-retention-d403666f-r2
$ gofmt -w internal/bridgedb/retention.go internal/bridgedb/retention_test.go cmd/bridge/db.go
$ go build ./cmd/bridge
build-ok
$ go test ./internal/bridgedb -count=1
ok github.com/stickland1101/bridge/internal/bridgedb 7.448s
$ go build ./...
GO_BUILD_OK
$ go vet ./...
GO_VET_OK
$ python3 deploy/test_disk_retention.py
Ran 16 tests in 66.033s
OK
$ python3 deploy/test_disk_retention_wiring.py
Ran 3 tests in 4.264s
OK
$ python3 deploy/test_disk_retention_cron_install.py
Ran 12 tests in 14.388s
OK
$ python3 deploy/test_deploy_agent.py
Ran 22 tests in 9.774s
OK
$ python3 deploy/test_session_backups_retention.py
Ran 12 tests in 1.240s
OK
$ python3 deploy/test_image_retention.py
Ran 5 tests in 2.251s
OK
```

`DiskRetentionUncoveredSourcesTest` 夹具已在本支补入真实 `lane_inbox` 旧/近期行：dry-run 列出 `prune-lane-inbox` 且零改树（digest 不变），apply 后旧 `old-inbox-*` 行消失、`recent-inbox-*` 保留，二次 apply 幂等 0 回收。此前 §2.1 隔离夹具的 `lane_inbox` 2→1 语义与合并后 `prune-lane-inbox` 行为一致。

### 2.9 文档/lifecycle registry 更新

- `docs/disk-retention.md`：三类 actions、`session-backups max_count=3`、lane-inbox/bridge.db/WAL 行、shadow 出口日期 `2026-12-29`、`deploy-cleanup.py` 与部署 PASS 链接线。
- `docs/session-backups-retention.md`：count 3 与 30 分钟 delete-one-add-one 说明。
- `docs/lifecycle-registry.md`：`disk-retention-dryrun-owner` 登记 shadow exit date/cutover condition/owner。
- `reports/disk-retention-20261222.md`（本文件）：结算 marker 与冒烟证据。

## 3. 验收对照

| 任务 | 交付/证据 |
|---|---|
| 1 三源过期 retention | `deploy/disk-retention.py` 复用现有 governor；transcript/session-git/session-backups 规则保留并真跑；policy 驱动、3 天默认 lane-inbox、在飞/不确定保留 |
| 2 session-backups 指标修正 | count 6→3 + cron/default/docs；§2.3 delete-one-add-one 真跑 |
| 3 7720 wiring | 根因 env ack 未设 + 默认 dry-run；install smoke 证明消费端真实加载 policy；部署脚本显式 dry-run NOTE；安装/check 真跑 §2.6 |
| 4 部署链清理 | `deploy-cleanup.py` + `deploy_agent.py` PASS 路径；PASS 真删 fake 镜像/旧快照/bak 容器，FAILED/ROLLED_BACK/UNKNOWN 零删除 §2.4/2.5 |
| 5 shadow 出口 | `--shadow-records` 写清单+金额+exit date/owner/condition；`exit_date=2026-12-29` 写入 policy/docs/registry；§2.1 真写 shadow JSON |
| 6 lane-inbox + bridge.db | 可判定 settled lane 删除、活跃/未结算/告警保留；dry-run Go passive read 零写（源树 digest 不变）；`lane_events`/`lane_inbox` 过期行经 Go CLI 单事务 prune；WAL `TRUNCATE` 回收 §2.1/2.10 |

## 4. 新问题 / 未闭合项

1. **生产尚未实际切 `--apply`**：本环境是隔离执行器，不能伪造生产 cron/systemd 已装或已删；需在 `hcss-ecs-47d5` 控制面按 docs 执行 `install.sh --enable --apply --apply-ack keeper-reviewed-dryrun` 与 `--check --require-fresh`，并观察 shadow 7 天到 `2026-12-29` 退出日期。
2. **7720 容器仍须显式提供 ack env**：仓库脚本已能正确接线并对缺失 env 显式警告，但不会替 keeper 自动启用破坏性删档；部署配置需按文档设置 `BRIDGE_DISK_RETENTION_APPLY_ACK=keeper-reviewed-dryrun`（或采用 systemd drop-in）后才会安装 apply 行。
3. **旧手动部署脚本仍保留非致命 `image-retention.py` 调用**：与 PASS 路径 `deploy-cleanup.py` 复用同一库、同一 live+2 规则，重复跑幂等；在本次范围内未删除该调用以免改变旧脚本失败语义，记录为现状。
4. **session-backups apparent-size 高估未重写为 physical usage**：本支按任务允许的指标修正路径改为 count=3 缓解，硬链接 apparent-size 仍会高估总量；后续若要按真实磁盘占用限额，可另开小改动在 `session-backups-retention.py` 去重 dev/ino。

## 5. 全流程节

- **碰的资源**：隔离 worktree `/work/bridge-disk-retention-d403666f` / 续推 `/work/bridge-disk-retention-d403666f-r2` 内 18 个文件（含新 `deploy/deploy-cleanup.py`、报告/测试/文档；合并 beta 后新增修改 `internal/bridgedb/retention.go`、`internal/bridgedb/retention_test.go`、`cmd/bridge/db.go`）；临时目录 `/tmp/disk-retention-d403666f`；远端只推 `fix/disk-retention-20261222`，随后合入 `beta`，未推 main。未碰生产目录、`/etc/cron.d`、生产 DB/镜像/容器。
- **不存在怎么办**：缺 root 计 `missing_roots` 并 rc=0；缺策略输出 config 错误不崩溃；缺 gate 则备份整类 `gate-blocked`；缺 ack rc=2 零写入；缺 control host 不冒充生产；清理脚本缺失/执行失败只记录 `deploy_cleanup.error`，不回滚成功部署。
- **欠账入 PLAN**：① 控制面带 ack 安装/核对 apply + `--require-fresh`；② shadow 观察至 `2026-12-29` 后正式退出 dry-run；③ 生产首次 apply 后记录真实 `df` 净回收；④ 评估 session-backups 物理占用去重。

`DISK-RETENTION-20261222`
