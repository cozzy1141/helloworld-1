# dash applied/diff/timer re-check 0848 (2026-12-23)

- Branch: `fix/dash-applied-check-0848-20261223`
- Repo: `bridge`; isolated checkout `/work/bridge-dash-applied-check-0848-0848`; session tmp `/tmp/dash-applied-check-0848-0848`
- Base: `origin/main` @ `02af4fc3` (Merge PR #69 from beta); merge target is `beta`, this lane only pushes its own fix branch
- Commits: `64bdd07` (deploy-form DB-read switch passthrough + diff refresh wait + guard test), `055a4c3` (timer freshness on cold-start true rows), this report commit
- Marker: `DASH-APPLIED-CHECK-0848-DONE`
- Settlement: settled pending merge（只推本分支；未直推 main/beta、未删分支、未部署/重启生产）

## 0. Gate0

| 检查 | 证据 | 结论 |
| --- | --- | --- |
| 租约宿主 | 会话迁移前后观察到 `hostname=d3ab7aa25196`、`6e4bc90348a5`（只记录，不单独当沙箱证明）；`/work` 存在且 `df -h /work` → `overlay 108G 1.9G 106G 2%`（≥20G） | PASS |
| 隔离目录 | 独立 clone `/work/bridge-dash-applied-check-0848-0848`（broker remote，`--single-branch --branch main --depth 50`，rc=0）；未复用共享 checkout | PASS |
| Remote 形态 | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`；`git config --get-regexp insteadOf` 含 `https://github.com/`、`git@github.com:`、`https://cnb.cool/`、`git@cnb.cool:` 四类 broker rewrite | PASS |
| 凭据 | 只经 broker rewrite/credential helper；未匿名直连 github.com 私仓；日志/报告/提交无凭据值 | PASS |
| 禁用 git 形态 | 未使用 `--no-filter` / `--unshallow` / `--find-object` | PASS |
| 生产 dash/applied/diff/timer | 租约内无生产 `bridge.db`、无宿主 systemd/cron 视图、`8090` 不可达 | UNKNOWN（不记 PASS） |

## 1. 8202 dash-cutover-solidify-r2 载荷核对

取回并核对 `fix/dash-cutover-solidify-r2-0803-20261223` @ `1bb93a4`（其报告 base 为 applied-r2 `1847281a`）。载荷拆分：

| 载荷 | main 现状 | 本次处理 |
| --- | --- | --- |
| DB-read `ENABLE/DISABLED` 在 compose 以外的部署形态透传 | **缺口仍在**：main 只有 compose 注入；`run-control-docker.sh`、`bridge-dash.service`、`dash-keepalive.sh`、`control.env.example` 均无 | 已移植并加 fail-first guard test |
| diff 收敛脚本有界等待异步 Refresh | **缺口仍在**：main 立即读 `/api/state`，实测得到 UNKNOWN → `DIFF_VERIFY_RC=1` | 已移植有界等待；持续 UNKNOWN 仍 FAIL |
| applied marker/ledger 验证脚本 | main 已有 `scripts/verify-dash-cutover-applied.sh` | 实跑 PASS，未重做 |
| timer/collect 验证脚本 | main 已有 `scripts/verify-collect-dash-timer-solidify.sh` | 实跑 PASS，并补冷启真行 freshness |
| `dash_snapshots` writer 冷启 smoke | main 已有 `scripts/dash-snapshots-realrows-coldstart-smoke.sh` | 实跑 PASS |

结论：main 已吸收该载荷的大部分，剩余真实缺口是部署形态开关透传与 diff 异步等待；本次只补这两处，并把 timer 验证从 `no-such.db` 提升为冷启真行。

## 2. 改动

| 文件 | 改动 |
| --- | --- |
| `cmd/bridge/dash_deploy_db_read_test.go`（新） | guard：compose/spec 已有两键；`run-control-docker.sh`、systemd（必须在 `EnvironmentFile` 前，允许 dash.env 覆盖）、keepalive、`control.env.example` 必须一致透传，默认 0 |
| `deploy/docker/run-control-docker.sh:118-119` | dash 容器增加 `-e BRIDGE_DASH_DB_READ_ENABLE/DISABLED`，默认 0 |
| `deploy/systemd/bridge-dash.service:20-21` | 增加 `Environment=...ENABLE=0`、`...DISABLED=0`，位于 dash.env 之前 |
| `deploy/dash-keepalive.sh:12-13` | export 两键默认 0，保留环境覆盖 |
| `deploy/docker/control.env.example:19-20` | 文档化默认 OFF、2026-12-28 后复核开启、DISABLED 回滚优先 |
| `scripts/verify-dash-shadow-diff-convergence.sh` | 有界等待首个非 UNKNOWN 快照（最多 50×0.2s）；把已接线的 ledger 成功文案从 `unexpected` 改为 `ledger flag accepted` |
| `scripts/verify-collect-dash-timer-solidify.sh` | 有 `BRIDGE_BIN` 时用真实 `db collect-dash -once` 冷启 fixture，再跑 postdeploy acceptance 与 freshness；要求 freshness PASS，打印 `dash_snapshots`/`source_observations` 真行数 |
| `docs/lifecycle-registry.md` | 两条 env 行、`dash-db-read-shadow`、`dash-db-read-disabled` 补新部署消费者 file:line |

未改 `BRIDGE_DASH_SNAPSHOTS_WRITE`、collect 调度、生产 compose 值或 schema。

## 3. 冒烟（模块 / 确切命令 / rc 与结果原文）

二进制：`GOMAXPROCS=4 TMPDIR=/tmp/dash-applied-check-0848-0848 go build -o /tmp/dash-applied-check-0848-0848/bridge ./cmd/bridge` → `BUILD_RC=0`。

### 3.1 applied cutover（真实 dash 启动 + /api/state + marker + rollback）

```text
$ BRIDGE_BIN=/tmp/dash-applied-check-0848-0848/bridge bash scripts/verify-dash-cutover-applied.sh
shadow_integrity=OK applied=True read_only=True status=match pools=3
state=enabled date=2026-12-28 enable=1 disabled=0
marker_integrity=OK applied=True reason=enabled
PASS applied=true and marker present
PASS rollback applied=false reason=rollback_disabled
APPLIED_VERIFY_RC=0
```

### 3.2 diff 收敛（先 RED，后有界等待）

修复前 main：

```text
shadow_integrity=OK applied=False read_only=True status=UNKNOWN pools=3
snapshot_status=UNKNOWN pools={"colab": "UNKNOWN", "kaggle": "UNKNOWN", "local": "UNKNOWN"}
GAP snapshot not converged: status=UNKNOWN non_match={"colab": "UNKNOWN", "kaggle": "UNKNOWN", "local": "UNKNOWN"}
DIFF_VERIFY_RC=1
```

修复后：

```text
snapshot_wait_status=match
shadow_integrity=OK applied=False read_only=True status=match pools=3
snapshot_status=match pools={"colab": "match", "kaggle": "match", "local": "match"}
ledger flag accepted
ledger_integrity=OK rows=1
window_stats rows=1 ts_first=1797989799469 ts_last=1797989799469 statuses=['match'] all_match=True
PASS shadow converged to match
DIFF_VERIFY_RC=0
```

说明：ledger 行按设计永远 `applied=false/read_only=true`；`applied=true` 由 3.1 marker 证明。

### 3.2 timer / collect 固化（仓库 unit 形态 + 隔离安装 + 冷启真行）

```text
$ BRIDGE_BIN=/tmp/dash-applied-check-0848-0848/bridge bash scripts/verify-collect-dash-timer-solidify.sh
Ran 21 tests in 1.777s
OK
installer_test_rc=0
systemd_install_rc=0
unit_integrity=OK timer_keys=6 service_ExecStart_single=1
PASS    systemd.bridge-collect-dash.service bridge-collect-dash.service matches repo source
PASS    systemd.bridge-collect-dash.timer bridge-collect-dash.timer matches repo source
fixture_collect_rc=0
cold_rows source_observations=4
cold_rows dash_snapshots=1
PASS    db.present                     .../collect-timer-verify-I9OqzK/fixture/bridge.db
PASS    obs.components                 age_s=1
PASS    obs.leases                     age_s=1
PASS    obs.sessions                   age_s=1
PASS    obs.events                     age_s=1
SUMMARY pass=7 fail=0 unknown=6
postdeploy_cold_rc=2
RESULT: PASS
freshness_cold_rc=0
production_scheduler_state=UNKNOWN (lease cannot read the host timer/cron)
TIMER_VERIFY_RC=0
```

判读：unit 形态、隔离安装、冷启真行 freshness PASS；`postdeploy_cold_rc=2` 是因为 relay/pool 观测缺失而记 UNKNOWN（`fail=0`），不是 PASS；生产 timer active 状态保持 UNKNOWN。

### 3.3 `dash_snapshots` 冷启真行

```text
$ BRIDGE_BIN=/tmp/dash-applied-check-0848-0848/bridge bash scripts/dash-snapshots-realrows-coldstart-smoke.sh
collect_round_1_rc=0
count dash_snapshots=1
reader dash_snapshots={"age_s": 0, ..., "status": "ok", "total": 1}
collect_round_2_rc=0
count_after_round2 dash_snapshots=2
collect_round_off_rc=0
kill_switch backends=2 dash_snapshots=0
kill_switch_reader={"status": "no_data"}
stale_reader={"age_s": 1800, ..., "status": "stale"}
missing_db_reader={"status": "no_data"}
RESULT=PASS dash_snapshots_realrows_coldstart
SNAP_RC=0
```

## 4. 整树门 / 测试

```text
$ GOMAXPROCS=2 go test ./cmd/bridge -run 'TestDashDeployWiresDBReadCutoverSwitch|TestDashDeployWiresSnapshotWriterEscapeSwitch|TestDashDeployUsesSingleExternalCollectScheduler' -count=1
ok  github.com/stickland1101/bridge/cmd/bridge
TEST_RC=0

$ GOMAXPROCS=2 go build ./...
BUILD_ALL_RC=0

$ GOMAXPROCS=2 go vet ./...
VET_ALL_RC=0

$ GOMAXPROCS=2 go test -count=1 ./...
TEST_ALL_RC=1
--- FAIL: TestMigrationExhaustedSuspendsAndResumesInsteadOfTerminalCancelled (1.90s)
FAIL github.com/stickland1101/bridge/cmd/acp-remote

$ GOMAXPROCS=2 go test ./cmd/acp-remote -run TestMigrationExhaustedSuspendsAndResumesInsteadOfTerminalCancelled -count=1
--- PASS: TestMigrationExhaustedSuspendsAndResumesInsteadOfTerminalCancelled (2.05s)
ok  github.com/stickland1101/bridge/cmd/acp-remote
ACP_RETRY_RC=0

$ python3 deploy/test_deploy_agent.py
Ran 22 tests in 6.200s
OK
$ python3 deploy/test_collect_dash_cron_install.py
Ran 21 tests in 3.293s
OK
$ python3 deploy/generate_container_spec.py --check
container spec up to date: 13 services
$ python3 scripts/validate-lifecycle-registry.py
GREEN registry=docs/lifecycle-registry.md rows=111 cap=42 dead-code=7 dual-write=15 kill-switch=24 shadow=15 workaround=8
$ git diff --check
DIFF_CHECK_RC=0
```

全树 `go test ./...` 唯一失败是 `cmd/acp-remote` 的既有并发抖动测试；单独重跑 PASS。未改该包，也未用它掩盖其他失败。

## 5. 登记面清单

| 面 | 结论 | 理由/证据 |
| --- | --- | --- |
| registry | 已更新 | 4 行补部署消费者 file:line；validator GREEN rows=111 cap=42 dead-code=7 dual-write=15 kill-switch=24 shadow=15 workaround=8 |
| env | 无新增变量 | 沿用 `BRIDGE_DASH_DB_READ_ENABLE/DISABLED`；只让 run-control/systemd/keepalive/env example 与 compose 一致透传，默认仍 0，DISABLED 仍优先 |
| 双写面 | 无 | 未改 `bridge.db` writer、marker/ledger 写路径或 collect 双写；marker 是 0600 sidecar，ledger 是 append-only JSONL 且 `applied=false/read_only=true` |
| 冲突面 | 有潜在文档冲突 | 与未合支 `dash-cutover-solidify-r2-0803` 同文件区（本次即移植其剩余缺口）；与其它在飞 dash 支的 registry 文本冲突未逐一证明，记 UNKNOWN |
| schema/表 | 无 | 无 migration、无表变更，`CurrentSchemaVersion` 不变；`dash_snapshots` 复用既有 schema |

## 6. 全流程 / READINESS 轻表

| 资源 | 存在/缺失/空/旧版时行为 |
| --- | --- |
| 生产 `bridge.db` | 租约不可达 → applied/diff/timer 生产实况 UNKNOWN；不合成 PASS |
| 宿主 systemd/cron | 无 bus → timer active/installed 生产状态 UNKNOWN；隔离安装与 unit 完整性 PASS |
| `8090` dash API | 不可达 → 生产 `/api/state` UNKNOWN；隔离 dash 真启动验证 PASS |
| `dash_snapshots` | 缺 DB/表/0 行 → reader `no_data`；stale → `stale` 且不回 latest；冷启 0→1→2 行 PASS |
| relay/pool 观测 | 冷启 fixture 无 relay 行 → acceptance 标 UNKNOWN（`fail=0`），不冒充 live 测量 |
| 生产 timer 调度 | 不可读 → UNKNOWN；`BRIDGE_COLLECT_DASH_CRON_DISABLED` 与单外部调度器形态由仓库测试覆盖 |

欠账：生产 applied/diff/timer 与 404 行增长只能在控制面宿主只读复核（`systemctl --user list-timers bridge-collect-dash.timer`、`scripts/dash-db-read-cutover-status.sh`、真实 DB `bridge snapshot`）；本租约不伪造。

## 7. 新问题

1. **生产 applied/diff/timer 仍不可证（既有）**：无生产 DB、宿主调度视图与 8090 可达性；隔离证据 PASS，生产保持 UNKNOWN。建议控制面宿主只读复核并登记 rc/原文。
2. **全树测试既有并发抖动（既有）**：`cmd/acp-remote` 的 `TestMigrationExhaustedSuspendsAndResumesInsteadOfTerminalCancelled` 在全量并行时失败，单测重跑 PASS；与本支改动无关。
3. **`dash_snapshots` 无 retention/prune（既有）**：每轮 collect 追加一行，长期增长 `bridge.db`；需另开 lane 加 age+rows 双限 prune。
4. **冷启 fixture 的 `components` 表名探测返回 `no such table`（低）**：验证脚本只作行数展示，不参与判定；域表实际名不同，后续可改为正确表名以免误导。

## 8. 自核

- 只推 `fix/dash-applied-check-0848-20261223`；未推 main/beta，未删分支。
- 推送后 `git ls-remote --heads origin refs/heads/fix/dash-applied-check-0848-20261223 refs/heads/main refs/heads/beta`（报告提交前）：本支 `055a4c3`、main `02af4fc`、beta `9008646`。最终分支头以报告提交后再次 `ls-remote` 与 `lane_notify(kind=done)` 为准（报告无法自包含自身提交后的 SHA）。
- 未改生产配置、未部署/重启服务；所有冒烟在隔离 fixture/临时目录。

DASH-APPLIED-CHECK-0848-DONE
