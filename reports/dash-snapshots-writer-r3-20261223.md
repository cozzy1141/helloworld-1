# dash_snapshots writer R3（真实行冷启）— 2026-12-23

- Branch: `fix/dash-snapshots-writer-r3-20261223`
- Base: `main` frozen at `b861e525fe6112988d32958a519ff24c5a6a44f3`（Merge PR #64 from beta；未合 main/beta、未部署、未重启、未删分支）
- Code commits: `d472cca6`（failing cold-start fixture first）, `9c18d8eb`（writer + passive reader + keeper/dash/snapshot wiring + smoke）, `0b49e9c3`（deploy-form escape switch wiring + containers.spec 重生成 + guard test + env/kill-switch registry）, `8d433d50`（dual-write registry row `dash-snapshots-collect-ledger`）
- Report commit: 本文件提交；最终分支头以推送后 `git ls-remote origin refs/heads/fix/dash-snapshots-writer-r3-20261223` 自核与 `lane_notify(kind=done)` 为准（报告无法自包含自身提交后的 SHA）
- Marker: `DASH-SNAPSHOTS-WRITER-R3-DONE`
- Settlement: settled pending merge（本支只推自己的 fix 分支）
- Source lineage: r2 分支 `fix/dash-snapshots-writer-20261222` 的 `a11101b2`、`e9c175a9` 基于同一 `b861e525`，已按序 cherry-pick 到 r3 为 `d472cca6`、`9c18d8eb`；未把 r2 原分支当已落地，也未重派 r2。任务背景称 r2 远端 missing head UNKNOWN；实际核对时远端 r2 head 为 `7700316a`（见「新问题 3」）。

## 0. Gate0 正面落点

核验时间：`2026-12-22T17:05Z`（UTC；本地任务日期 2026-12-23）。未匿名直连 github.com；凭据只由 capability broker / credential helper 提供，未读取/复制/写入日志、报告或提交；未使用 `--no-filter` / `--unshallow` / `--find-object`。

| 检查 | 证据 | 结论 |
| --- | --- | --- |
| 执行端主机 | `hostname=44cbbd9f5d53`；`workspace_info` 显示 control host `hcss-ecs-47d5`、remote_root `/work/bridge`、remote_home `/tmp`；hostname 非控制面且不是唯一沙箱证明 | PASS |
| `/work` 与目标仓 | `test -d /work` OK；`git -C /work/bridge rev-parse --show-toplevel` = `/work/bridge`；`/work/bridge/.git` 存在 | PASS |
| 远端 insteadOf broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`；`git config --get-regexp '^url\..*\.insteadof$'` 含 `https://github.com/`、`git@github.com:`、`https://cnb.cool/`、`git@cnb.cool:` → `https://code.stickland.top/v1/cred/v1/git/git/github/`（cnb 对应 `/cnb/`） | PASS |
| 磁盘可用 | `df -h /work` → `overlay 108G 3.9G 104G 4% /`（≥20G） | PASS |
| 隔离目录 | 独立 clone `/work/bridge-dashsnap3-02f552fd`（`git clone --single-branch --branch main`，经 broker 改写，rc=0）；会话临时目录 `/tmp/dashsnap3-02f552fd`；未复用共享 checkout | PASS |
| Git 版本 | `git version 2.43.0` | PASS |
| 控制面 live crontab / 生产实时视图 | 执行端无控制面 crontab 视图，未在沙箱内读取生产 crontab | UNKNOWN（不记为 PASS；部署形态依据仓内 `deploy/` 定义与既有报告） |

## 1. Problem and pre-fix location of truth

- 现网 `bridge.db` 有真实行持续增长（任务背景：真实行 2703），但 `dash_snapshots` 表保持 0 行；P0 canary 最终 verdict 被此阻塞。
- 改动前（main `b861e525`）`dash_snapshots` 仅有 schema 与表清单断言：
  - `internal/bridgedb/schema.go:483-493` 定义 `dash_snapshots(snapshot_id PK, collected_at, source default 'bridge', instance_id, rev, payload_json ≤65536, created_at)` 及 `idx_dash_snapshots_collected`；
  - `internal/bridgedb/store_test.go:100` 把 `dash_snapshots` 列为期望表。
  - 全仓 `rg dash_snapshots` 在 main 上只命中这两处，**没有任何 writer / reader / prune 生产代码**；`SyncDashSnapshot` 只写 domain 表（components/leases/sessions/events/telemetry/supply），不写 snapshot 行。
- 真实采集部署形态（改动前已核对仓内定义）：
  - `deploy/docker/compose.control.yml:198-199` dash 服务 `bridge-dash` 命令含 `dash ... -collect-interval ${BRIDGE_DASH_COLLECT_INTERVAL:-60s} -collect-timeout ${BRIDGE_DASH_COLLECT_TIMEOUT:-50s}`；
  - `deploy/cron/bridge-collect-dash.cron:42` 与 `deploy/systemd/bridge-collect-dash.service:12` 每分钟通过 `flock` + `docker exec bridge-dash /usr/local/bin/bridge db collect-dash -once` 调用同一入口；
  - 入口 `cmd/bridge/db_dash_collect.go:57` → `dashcollect.CollectOnce`（`internal/dashcollect/collect.go:123`）→ `publishDashSnapshot`（`:240`，owner socket `/v1/dash-collect` 或直接 `store.SyncDashSnapshot`，`:279`）→ `internal/bridgedb/dash_sources.go:752` `SyncDashSnapshot`。
- 因此修复点必须在上述真实 `SyncDashSnapshot` 写事务里，而不是只加 shadow/旁路写；cron/timer 的 `docker exec` 继承 `bridge-dash` 容器环境，所以 escape switch 必须注入 dash 容器/服务进程。

## 2. Failing-first fixture (before implementation)

先提交 `d472cca6`（fixture commit），后提交 `9c18d8eb`（实现 commit）：

- `internal/dashcollect/dash_snapshots_test.go`：`TestCollectOncePersistsDashSnapshotRow` 断言一次观测 collect round 写入 1 行 `dash_snapshots`（identity columns `source=bridge`、非空 instance/64-hex rev、时间戳、payload 无 secret 泄漏）；`TestCollectOnceDashSnapshotsKillSwitch` 断言 `BRIDGE_DASH_SNAPSHOTS_WRITE=0` 只跳过 snapshot 行，domain 采集仍写 `backends=2`。
- `scripts/dash-snapshots-realrows-coldstart-smoke.sh`：冷启空库 + 真实 `bridge db collect-dash -once` 入口 + `bridge snapshot` 真实 reader，覆盖首次写 1 行、同观测重试幂等、第二轮历史追加、kill switch、stale→UNKNOWN、missing DB→`no_data` 且不建 DB/sidecar。

Baseline 命令（用 base `b861e525` 构建的未修复二进制）：

```text
$ GOMAXPROCS=2 TMPDIR=/tmp/dashsnap3-02f552fd go build -o /tmp/dashsnap3-02f552fd/bridge-base ./cmd/bridge   # rc=0
$ BRIDGE_BIN=/tmp/dashsnap3-02f552fd/bridge-base TMPDIR=/tmp/dashsnap3-02f552fd \
    bash scripts/dash-snapshots-realrows-coldstart-smoke.sh
BASELINE_SMOKE_RC=1
fixture_work=/tmp/dashsnap3-02f552fd/dash-snapshots-realrows.WCvHhs
db_before=ABSENT
collect_round_1_rc=0
target=/tmp/dashsnap3-02f552fd/dash-snapshots-realrows.WCvHhs/state/bridge.db components=2 leases=2 sessions=1 events=3 telemetry=2 skipped=relay:/tmp/.local/state/bridge/relay-status.json
count backends=2
count leases=2
count sessions=1
count events=3
count source_observations=4
count dash_snapshots=0
FAIL: dash_snapshots has 0 rows after one collect round on empty DB (want 1)
```

Baseline 证明：真实采集入口 rc=0、domain 真实行已写入，但 `dash_snapshots` 仍为 0；不是 fixture 环境问题。

## 3. Minimal fix and deployment-form wiring

### 3.1 Writer（同一写事务，默认开启）

- 新增 `internal/bridgedb/dash_snapshots.go`：
  - `DashSnapshotsWriteEnv = "BRIDGE_DASH_SNAPSHOTS_WRITE"`（`:18`）；`dashSnapshotsWriteEnabled()`（`:47-54`）仅在 `0/false/no/off/disabled` 时关闭，未设置/1/truthy 默认开启；
  - `writeDashSnapshotTx`（`:68`）在同一 `SyncDashSnapshot` 事务里写入一行 `dash_snapshots`：`snapshot_id = StableID("dash_snapshot", "bridge:<observedAtMS>")`，`source='bridge'`，`instance_id` 非空（无则 `"bridge"`），payload 是 version=1 的有界、无凭据摘要（components/leases/sessions/events 的 present/rows/revision/fingerprint + telemetry rows + supply rows），`rev=SHA-256(payload_json)`，payload 上限 65536 bytes；
  - `ON CONFLICT(snapshot_id) DO UPDATE`：同一观测时间戳重试幂等 upsert；不同观测时间戳（下一 collect round）追加历史行（smoke 第二轮 `count=2`）。
- 接入 `internal/bridgedb/dash_sources.go:801-802,838-843`：`SyncDashSnapshot` 计算 `writeSnapshot := dashSnapshotsWriteEnabled()`；即使所有 domain 都未 present，只要开关开启仍进入事务写 snapshot 行；事务内 domain 行与 snapshot 行原子提交；开关关闭时保持原 early-return 行为并跳过 snapshot 行，domain 采集不受影响。
- 该路径同时覆盖 owner socket `POST /v1/dash-collect`（`internal/stateowner/owner.go:128,274,277-279`）和直接 `store.SyncDashSnapshot`，不是 shadow-only、不是旁路第二 writer。

### 3.2 被动 reader + keeper/dash/snapshot 显示

- 新增 `internal/supplyread/dash_snapshots.go`：`ReadDashSnapshots`（`:44`）只读 `mode=ro&immutable=1` 被动读取；fresh → `status=ok` + `total` + `latest`（校验 payload 边界/JSON）；stale → `status=stale` 且不返回 `latest`/`total`（UNKNOWN，不冒充当前值）；missing DB/table/0 行 → `status=no_data`；`DefaultDashSnapshotMaxAgeMS=5*60*1000`。
- 接入 `internal/dash/dash.go:307,696`（top-level `dash_snapshots`）、`internal/keepersnap/keepersnap.go:119,288-291`（keeper snapshot 同字段，错误时 `status=error`）、`cmd/bridge/snapshot.go:144-146`（CLI 打印 `dash_snapshots_status` / `dash_snapshots_latest`）。

### 3.3 Deploy-form escape switch（默认 ON，真正到达写进程）

- `deploy/docker/compose.control.yml:191`：dash 服务环境 `BRIDGE_DASH_SNAPSHOTS_WRITE: "${BRIDGE_DASH_SNAPSHOTS_WRITE:-1}"`；cron/timer 的 `docker exec bridge-dash` 继承该容器 env。
- `deploy/docker/run-control-docker.sh:117`：`docker run` dash 容器加 `-e BRIDGE_DASH_SNAPSHOTS_WRITE="${BRIDGE_DASH_SNAPSHOTS_WRITE:-1}"`。
- `deploy/systemd/bridge-dash.service:17`：`Environment=BRIDGE_DASH_SNAPSHOTS_WRITE=1` 放在 `EnvironmentFile=-%h/.config/bridge/dash.env` 之前，dash.env 可覆盖为 `=0`。
- `deploy/dash-keepalive.sh:11`：`export BRIDGE_DASH_SNAPSHOTS_WRITE="${BRIDGE_DASH_SNAPSHOTS_WRITE:-1}"`。
- `deploy/docker/control.env.example:15`：注释文档 `# BRIDGE_DASH_SNAPSHOTS_WRITE=1`。
- `deploy/docker/containers.spec.json`：按生成器重生成（`python3 deploy/generate_container_spec.py`），同步新增 env key 与 container hash；`--check` 通过。注意 base `b861e525` 的 spec 本来就漏了 compose 已有的 `BRIDGE_DASH_DB_READ_ENABLE/DISABLED`，本次重生成一并纠正（见「新问题 1」）。
- `cmd/bridge/dash_deploy_test.go:220-257`：`TestDashDeployWiresSnapshotWriterEscapeSwitch` 钉住 compose/run-control-docker/systemd 顺序/keepalive 默认值，并断言 cron/unit 均用 `docker exec bridge-dash ... db collect-dash -once`（确保 escape 到达容器进程）。

## 4. 登记面清单：registry / env / 双写 / 冲突 / schema 版本

| 面 | 结论 | 证据 |
| --- | --- | --- |
| registry | 新增 env 行 + kill-switch 行 + dual-write 行，validator GREEN；`--self-test` 预期 RED fixture + GREEN positive fixture 均符合 | `docs/lifecycle-registry.md:66`（env）、`:161`（dual-write `dash-snapshots-collect-ledger`）、`:205`（kill-switch `dash-snapshots-write-off`，Found 2026-12-23，Expires 2026-12-28，含“每月演练”）；`python3 scripts/validate-lifecycle-registry.py` → `GREEN ... rows=109 cap=42 dead-code=7 dual-write=15 kill-switch=23 shadow=14 workaround=8`，rc=0；`--self-test` rc=0 |
| env | 新开关 `BRIDGE_DASH_SNAPSHOTS_WRITE`：默认 unset/1（ON）；消费者 `internal/bridgedb/dash_snapshots.go:18,47-54`；部署注入 `deploy/docker/compose.control.yml:191`、`deploy/docker/run-control-docker.sh:117`、`deploy/systemd/bridge-dash.service:17`、`deploy/dash-keepalive.sh:11`；示例 `deploy/docker/control.env.example:15` | registry env 行含默认值与 file:line；guard test 真跑通过 |
| 双写面 | 同一 `SyncDashSnapshot` 事务内写 domain 表 + 一行有界 `dash_snapshots` 审计摘要，原子提交；没有第二个并行 writer，没有 shadow-only 投影；owner socket 与直接路径共用同一 writer；开关只停 snapshot 行、domain 继续 | `internal/bridgedb/dash_sources.go:801-802,838-843`；`internal/bridgedb/dash_snapshots.go:68-115`；smoke 计数 `backends=2 leases=2 sessions=1 events=3 telemetry=2` 与 `dash_snapshots=1`；kill switch 下 `backends=2 dash_snapshots=0` |
| 冲突面：r2 分支 | r2 远端 head 从 `e9c175a9` 前进到 `7700316a`，新增 `docs/lifecycle-registry.md` 3 行（env/dual-write/kill-switch）；本支已补 equivalent dual-write 行 `8d433d50`，env/kill-switch 行与 r2-new 同位置、措辞不同，合并时预期仅 registry 文本冲突，代码无重叠 | `git ls-remote origin refs/heads/fix/dash-snapshots-writer-20261222` = `7700316aba93ce81e12a6876f85166c13c7b622b`；`git diff e9c175a9..7700316a -- docs/lifecycle-registry.md` 仅 1 文件 3 行；已在 lane_notify milestone seq 2 上报 |
| 冲突面：其他在飞分支 | **UNKNOWN**：未对远端所有在飞分支逐支 diff；仅确认本支改动文件与 r2-new 的 registry 文本重叠，未声称无其他冲突 | 不冒充 PASS；merge lane 合批时需按常规核对 |
| schema 版本 | 无新增 migration/表；复用既有 `dash_snapshots` schema；`CurrentSchemaVersion` 不变；未改 schema_verify | `internal/bridgedb/schema.go:483-493`；`internal/bridgedb/store_test.go:100`；`git diff b861e525..HEAD --stat` 无 schema/migration 文件 |

## 5. 冒烟

- 模块：`dash_snapshots` writer + reader + keeper/dash snapshot + 真实部署入口 `bridge db collect-dash -once`（冷启空库）。
- 确切命令（先构建当前分支二进制；`BUILD_RC=0`）：

```text
$ cd /work/bridge-dashsnap3-02f552fd
$ GOMAXPROCS=2 TMPDIR=/tmp/dashsnap3-02f552fd go build -o /tmp/dashsnap3-02f552fd/bridge ./cmd/bridge
BUILD_RC=0
$ BRIDGE_BIN=/tmp/dashsnap3-02f552fd/bridge TMPDIR=/tmp/dashsnap3-02f552fd \
    bash scripts/dash-snapshots-realrows-coldstart-smoke.sh
SMOKE_RC=0
fixture_work=/tmp/dashsnap3-02f552fd/dash-snapshots-realrows.7zKRAj
db_before=ABSENT
collect_round_1_rc=0
target=/tmp/dashsnap3-02f552fd/dash-snapshots-realrows.7zKRAj/state/bridge.db components=2 leases=2 sessions=1 events=3 telemetry=2 skipped=relay:/tmp/.local/state/bridge/relay-status.json
count backends=2
count leases=2
count sessions=1
count events=3
count source_observations=4
count dash_snapshots=1
row dash_snapshots=('fb875f8d-7441-4c89-8c55-05bea87e8f57', 1797959348532, 'bridge', '5a97c826-30df-4f7b-ba7e-0e07ec30c0b0', 'e982378faf2e0c8ef02d9dbc3fbf5449764a005f1fb50e5592e37ad55566bc4e', '{"version":1,"observed_at_ms":1797959348532,"components":{"present":true,"rows":2,"revision":1,"fingerprint":"7450e0a65f472ac226cbe60e73b673e446b07eb286fc631cad56814dcdf66283"},"leases":{"present":true,"rows":2,"revision":1,"fingerprint":"3bbd4eeff21989d4420e6d4acd3b2937297091b7fe38396c8d822c8cfd169064"},"sessions":{"present":true,"rows":1,"revision":1,"fingerprint":"6a279a884d1c0f8e49f95b5bc0843c53ae07a484216a4a962d77880f47b59baf"},"events":{"present":true,"rows":3,"revision":1,"fingerprint":"dadb2b0fa0290ce4c6618d46b9c8ca9704f25ac17a212600f15d43c63e49b7af"},"telemetry":{"present":true,"rows":2},"supply":{"present":true,"rows":0}}', 1797959348631)
reader dash_snapshots={"age_s": 0, "latest": {"collected_at": 1797959348532, "created_at": 1797959348631, "instance_id": "5a97c826-30df-4f7b-ba7e-0e07ec30c0b0", "payload": {"components": {"fingerprint": "7450e0a65f472ac226cbe60e73b673e446b07eb286fc631cad56814dcdf66283", "present": true, "revision": 1, "rows": 2}, "events": {"fingerprint": "dadb2b0fa0290ce4c6618d46b9c8ca9704f25ac17a212600f15d43c63e49b7af", "present": true, "revision": 1, "rows": 3}, "leases": {"fingerprint": "3bbd4eeff21989d4420e6d4acd3b2937297091b7fe38396c8d822c8cfd169064", "present": true, "revision": 1, "rows": 2}, "observed_at_ms": 1797959348532, "sessions": {"fingerprint": "6a279a884d1c0f8e49f95b5bc0843c53ae07a484216a4a962d77880f47b59baf", "present": true, "revision": 1, "rows": 1}, "supply": {"present": true, "rows": 0}, "telemetry": {"present": true, "rows": 2}, "version": 1}, "rev": "e982378faf2e0c8ef02d9dbc3fbf5449764a005f1fb50e5592e37ad55566bc4e", "snapshot_id": "fb875f8d-7441-4c89-8c55-05bea87e8f57", "source": "bridge"}, "observed_at_ms": 1797959348532, "status": "ok", "total": 1}
collect_round_2_rc=0
count_after_round2 dash_snapshots=2
collect_round_off_rc=0
kill_switch backends=2 dash_snapshots=0
kill_switch_reader={"status": "no_data"}
stale_reader={"age_s": 1800, "observed_at_ms": 1797957549376, "status": "stale"}
missing_db_reader={"status": "no_data"}
RESULT=PASS dash_snapshots_realrows_coldstart
```

- 结果原文（脱敏：无凭据/令牌；路径与 UUID/fingerprint 为隔离 fixture 产物）：`SMOKE_RC=0`，`RESULT=PASS dash_snapshots_realrows_coldstart`。
- 覆盖点：空库冷启首轮 `dash_snapshots=1`（domain 行同时存在）；真实 `bridge snapshot` reader `status=ok, total=1` 且 latest 与 DB 行一致；第二轮追加历史 `=2`；`BRIDGE_DASH_SNAPSHOTS_WRITE=0` 下 domain 仍写 `backends=2` 而 `dash_snapshots=0`、reader `no_data`；stale→`stale` 无 latest；missing DB→`no_data` 且不创建 DB。

## 6. 验收测试与门（raw rc）

定向回归（fixture + kill switch + reader + deploy wiring）：

```text
$ GOMAXPROCS=2 TMPDIR=/tmp/dashsnap3-02f552fd go test -count=1 \
    -run 'TestCollectOncePersistsDashSnapshotRow|TestCollectOnceDashSnapshotsKillSwitch|TestSnapshotReadsDashSnapshotsStaleUnknown|TestReadDashSnapshots|TestDashDeployWiresSnapshotWriterEscapeSwitch' \
    ./internal/dashcollect ./internal/supplyread ./internal/dash ./cmd/bridge
ok  	github.com/stickland1101/bridge/internal/dashcollect	0.308s
ok  	github.com/stickland1101/bridge/internal/supplyread	0.055s
ok  	github.com/stickland1101/bridge/internal/dash	0.199s
ok  	github.com/stickland1101/bridge/cmd/bridge	0.029s
TARGETED_RC=0
```

相关包测试（本会话早前，`GOMAXPROCS=2 TMPDIR=/tmp/dashsnap3-02f552fd go test -p 2`）：

- `internal/bridgedb` ok 42.5s；`internal/dashcollect` ok 17.2s；`internal/supplyread` ok 0.55s；`internal/keepersnap` ok 0.36s；`cmd/bridge` ok 196.6s。
- `internal/dash` 首次全包跑出现 `TestTwoPassiveDashboardsLeaveStateUntouched` 30.09s 失败（当时另一 lane `/work/bridge-audit0033` 正在并发编译 modernc sqlite，CPU 争用）；单测重跑 ok 10.78s，随后 `./internal/dash` 全包重跑 ok 24.22s。记录为环境抖动，不掩盖首次失败原文。

部署/spec/registry/构建门：

```text
$ python3 deploy/generate_container_spec.py --check
container spec up to date: 13 services
SPEC_CHECK_RC=0

$ python3 deploy/test_deploy_agent.py
Ran 22 tests in 7.680s
OK
DEPLOY_AGENT_TEST_RC=0

$ python3 deploy/test_dockerfile_control_cred_image.py
10 tests OK
PYTEST_RC=0

$ python3 scripts/validate-lifecycle-registry.py
GREEN registry=docs/lifecycle-registry.md rows=109 cap=42 dead-code=7 dual-write=15 kill-switch=23 shadow=14 workaround=8
REGISTRY_RC=0

$ python3 scripts/validate-lifecycle-registry.py --self-test
RED  missing-field: line 4: expected 9 fields, got 8
RED  expired-over-14d: mini-cap: Expires 2027-01-05 is 15d after 2026-12-21, max for cap is 14d
RED  no-owner: mini-cap: missing Owner (use keeper when unowned)
RED  cap-no-source: mini-cap: cap Evidence missing source=<estimate|external|measured|none|taskbook|user>
GREEN positive fixture: 3 rows valid
SELF_TEST_RC=0

$ GOMAXPROCS=2 TMPDIR=/tmp/dashsnap3-02f552fd go build -o /tmp/dashsnap3-02f552fd/bridge ./cmd/bridge
BUILD_RC=0

$ git diff --check b861e525..HEAD
DIFF_CHECK_BASE_RC=0
```

## 7. 全流程

### 碰的资源

- 源码：`internal/bridgedb/dash_snapshots.go`（新）、`internal/bridgedb/dash_sources.go`、`internal/supplyread/dash_snapshots.go`（新）、`internal/dash/dash.go`、`internal/keepersnap/keepersnap.go`、`cmd/bridge/snapshot.go`。
- 测试/fixture：`internal/dashcollect/dash_snapshots_test.go`、`internal/supplyread/dash_snapshots_test.go`、`internal/dash/dash_snapshots_test.go`、`cmd/bridge/dash_deploy_test.go`、`scripts/dash-snapshots-realrows-coldstart-smoke.sh`。
- 部署/登记：`deploy/docker/compose.control.yml`、`deploy/docker/containers.spec.json`、`deploy/docker/run-control-docker.sh`、`deploy/docker/control.env.example`、`deploy/systemd/bridge-dash.service`、`deploy/dash-keepalive.sh`、`docs/lifecycle-registry.md`。
- 隔离工作区：`/work/bridge-dashsnap3-02f552fd`；临时目录 `/tmp/dashsnap3-02f552fd`（含 `bridge`、`bridge-base`、`smoke*.out`、测试输出、`base-src` detached worktree）。
- 远端：只推 `fix/dash-snapshots-writer-r3-20261223`；未合 main/beta、未部署、未重启生产容器、未删任何分支。
- 未触碰 `/work/bridge` 的 untracked `.bridge-preserve/` 与 `.pi/mcp.json`。

### 资源不存在怎么办

- 缺 DB / 缺表 / 0 行 → reader `no_data`，不合成 0/最新值；不创建缺失 DB（smoke 已验证）。
- 缺控制面 live crontab 视图 → 记 UNKNOWN，依据仓内 `deploy/` 定义与既有报告，不假装实测。
- 缺远端 r2 新提交 → 已按单分支显式 refspec 拉取核对，发现 `7700316a` 并记录冲突面；不覆盖远端分支、不删分支。
- 缺凭据/私仓访问 → 只经 broker/insteadOf；不匿名直连 github.com，不读/写凭据值。

### PLAN / 欠账

- 池子：无新表/新 migration/新连接池；`dash_snapshots` 沿用既有 schema；每轮 collect 一行审计摘要。
- 显示：dash / keeper snapshot / CLI snapshot 已接 typed reader；stale/missing 显式 UNKNOWN。
- 欠账 1（非阻塞）：`dash_snapshots` 暂无 retention/prune，每轮 collect 新增一行；本轮按最小修复范围不加清理，已在 dual-write registry 行写明“add prune/retention only after a separate review”，并作为新问题 2 上报，建议另开 lane 加 age+rows 双限 prune。
- 欠账 2（既有、非阻塞）：passive immutable reader 在 writer 进程长期不关闭且 WAL 未 checkpoint 时可能读到旧视图（relay-agents 报告已记录）。本支要求的部署冷启路径 `collect-dash -once` 每轮关闭 DB，smoke 已验证；长驻 owner writer 的读新鲜度需后续单独评估。
- 欠账 3（既有）：`deploy/docker/containers.spec.json` 在 base 已漂移（缺 `BRIDGE_DASH_DB_READ_ENABLE/DISABLED`），本支重生成时一并修正；见新问题 1。

## 8. 新问题

1. **base `containers.spec.json` 与 compose 漂移（已修）**
   - 现象：base `b861e525` 的 `deploy/docker/containers.spec.json` dash 服务 environment_keys 只有 `BRIDGE_CONFIG`/`BRIDGE_OS_RELEASE`/`HOME`，但 `deploy/docker/compose.control.yml:186-187` 已声明 `BRIDGE_DASH_DB_READ_ENABLE/DISABLED`；`generate_container_spec.py --check` 对 base 会报 stale。
   - 证据：`git show b861e525:deploy/docker/containers.spec.json` 与 base compose 对比；`deploy/test_deploy_agent.py:301-306` 强制 spec 等于生成器输出；本支重生成后 `SPEC_CHECK_RC=0`、`DEPLOY_AGENT_TEST_RC=0`。
   - 影响：部署 spec 校验/容器环境漂移；本次已在 `0b49e9c3` 重生成修正，并补 guard test 钉住新开关。
   - 建议 executor：任何 compose env/command 改动必须随提交运行 `python3 deploy/generate_container_spec.py` 并提交 spec。

2. **`dash_snapshots` 无 retention/prune（未修，非阻塞）**
   - 现象：每轮 collect 新增一行 `dash_snapshots`；dash 内置 `-collect-interval 60s` 与 cron/timer 每分钟 `collect-dash -once` 可能同时运行，按观测时间戳不同会各自追加，长期无清理会增长 `bridge.db`。
   - 证据：`internal/bridgedb/dash_snapshots.go:101-115` 只有 INSERT/upsert，无 DELETE；`internal/bridgedb/schema.go:483-493` 仅表/索引；全仓无 `dash_snapshots` prune 入口；`docs/bridge-unified-db-design.md:153-169` 说明 pilot 不含 retention/rollups/quota。
   - 影响：`bridge.db` 体积与备份/磁盘压力缓慢上升；不影响本次真实行/正确性验收。
   - 建议 executor：另开 lane 增加显式 retention/prune（双限 age + rows，带 `--dry-run`/JSON，缺 DB 不建库），登记 dual-write/retention 退出条件并补冷启 smoke。

3. **r2 分支远端并发前进，registry 文本冲突（已缓解/已上报）**
   - 现象：r2 `fix/dash-snapshots-writer-20261222` 远端 head 从已 cherry-pick 的 `e9c175a9` 前进到 `7700316a`（提交 `docs(lifecycle): register dash_snapshots writer surface and rollback switch`，16:59Z），在 `docs/lifecycle-registry.md` 新增 env/dual-write/kill-switch 3 行；本支此前已基于 `e9c175a9` 添加自己的 env/kill-switch 行，若两支都合入会在同位置文本冲突。
   - 证据：`git ls-remote origin refs/heads/fix/dash-snapshots-writer-20261222` = `7700316aba93ce81e12a6876f85166c13c7b622b`；`git diff e9c175a9..7700316a --stat` 仅 `docs/lifecycle-registry.md | 3 +++`；本支已加等价 `dash-snapshots-collect-ledger` 行（`8d433d50`），`validate-lifecycle-registry.py` GREEN rows=109；已发 lane_notify milestone seq 2。
   - 影响：仅 registry 文档合并冲突，无代码/行为冲突；若合批时误取 r2 的短 env 行会丢掉 deploy-form 消费者证据。
   - 建议 executor：merge lane 合并时保留本支更完整的 env/kill-switch 行（含 compose/run-control-docker/systemd/keepalive file:line）并保留 dual-write 行；不要重派 r2 原分支。

## 9. 自核

- 本地分支头（本报告提交前）：`8d433d50`（code/registry commits `d472cca6` → `9c18d8eb` → `0b49e9c3` → `8d433d50`），基于 `b861e525`。
- 推送后执行 `git ls-remote origin refs/heads/fix/dash-snapshots-writer-r3-20261223 refs/heads/main refs/heads/beta` 自核原文：

```text
56b735614eb3ab27e960e032761b24c682528693	refs/heads/beta
bb6d7d7bc98e18489010e3d551da54e9e07f4700	refs/heads/fix/dash-snapshots-writer-r3-20261223
b861e525fe6112988d32958a519ff24c5a6a44f3	refs/heads/main
LS_REMOTE_RC=0
```

- 本支远端头 `bb6d7d7b...` 与本地 HEAD 一致；只推 `fix/dash-snapshots-writer-r3-20261223`；未直推 main/beta（推送后 main=`b861e525`、beta=`56b7356`，本支未改动二者）；未删分支；未部署/未重启。
- 本报告提交后追加一次纯文档修正以记录上述自核原文；最终分支头以最后一次推送后 `git ls-remote` 与 lane_notify(kind=done) 摘要为准（报告无法自包含自身提交后的 SHA）。
- Marker：`DASH-SNAPSHOTS-WRITER-R3-DONE`

DASH-SNAPSHOTS-WRITER-R3-DONE
