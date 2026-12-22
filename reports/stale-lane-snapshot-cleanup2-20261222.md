# stale lane-snapshot 清理续跑结算 (STALE-LANE-SNAPSHOT2-DONE)

- Marker：`STALE-LANE-SNAPSHOT2-DONE`
- 分支：`fix/stale-lane-snapshot-cleanup2-20261222`
- repo：`bridge`
- 任务：7835 审计欠账续跑（7848 同题 cancelled / provider rejected，禁原样重派）。先核对 7848 支 `fix/stale-lane-snapshot-cleanup-20261222` 已推 checkpoint `545e249c`，从中断处续；只做 `materialize` stale `lane-snapshot` 清理单机制。
- 结论：复用 7848 已推修复提交 `545e249c`，在基线 `f0bf229d`（beta 合批结果 `da744932` + 结算报告）上完成失败夹具复现、修复后测试全绿、整树 build/vet 通过、真实 `bridge` 二进制冷启清理冒烟通过。**只推本支，不合 beta/main，不部署。**

## 1. 根因与续跑点

`internal/lanelledger/materialize.go` 的 `materializeQueueBindings` 在 lane 循环中先用 `lane.DispatchID` 或合成 id `lane-snapshot:<laneID>` 查 `lane_queue`：

- lane 尚无 `dispatch_id` 时，`d=lane-snapshot:<laneID>` 命中已有合成行，旧逻辑只 `refreshLaneSnapshot` 后 `continue`；即使本轮 legacy/dispatch-ledger 已写入同一 lane 的真实队列行，也不会清理旧合成投影。
- 旧逻辑的 `laneHasQueueRow` 在更后面才检查，且统计的是该 lane 任意 `lane_queue` 行（包含合成行自身），无法作为“已有真实行”的判定。
- 结果：`lane_queue` 同时残留 `lane-snapshot:<laneID>` 与真实 ticket 行。

7848 已推 checkpoint `545e249c` 的修复即落在该单机制：

1. 把 `laneHasQueueRow` 提前到 lane 循环任何 early continue 之前，并改为只统计非 `lane-snapshot:` 的真实行（`instr(dispatch_id, bridgedb.LaneSnapshotDispatchPrefix) <> 1`）。
2. 有真实行时调用 `l.store.DeleteLaneSnapshots(ctx, laneID)` 清理该 lane 的合成投影后 `continue`。
3. 即使按真实 dispatch id 命中已有非合成行，也兜底删除旧合成投影。
4. `DeleteLaneSnapshots` 限定 `authority='legacy_mirror'` 且 `dispatch_id` 前缀为 `lane-snapshot:`，不会删除/覆盖 native ticket 或真实 mirror 行。
5. 新增夹具 `TestMaterializeCleansStaleLaneSnapshotWhenRealQueueRowExists`，覆盖“lane 已登记真实 dispatch_id”和“lane 尚无 dispatch_id 但真实队列行已存在”两个分支。

本次续跑未扩大范围：未改 schema、未新增 env/registry、未新增双写、未碰 legacy `lane-queue.db`。

## 2. 失败先行夹具复现（基线 `f0bf229d` + 新夹具）

在隔离 worktree `/tmp/bridge-stale-repro`（`git worktree add --detach /tmp/bridge-stale-repro 0f29f6b`，其中 `0f29f6b` 与 `f0bf229d` 的 `materialize.go` 同基线内容）只复制新的 `materialize_test.go`，运行：

```bash
go test ./internal/lanelledger -run TestMaterializeCleansStaleLaneSnapshotWhenRealQueueRowExists -count=1 -v
```

原文：

```text
=== RUN   TestMaterializeCleansStaleLaneSnapshotWhenRealQueueRowExists
=== RUN   TestMaterializeCleansStaleLaneSnapshotWhenRealQueueRowExists/with_dispatch_id
    materialize_test.go:321: stale lane snapshot survived existing real queue row
=== RUN   TestMaterializeCleansStaleLaneSnapshotWhenRealQueueRowExists/without_dispatch_id
    materialize_test.go:321: stale lane snapshot survived existing real queue row
--- FAIL: TestMaterializeCleansStaleLaneSnapshotWhenRealQueueRowExists (0.53s)
    --- FAIL: TestMaterializeCleansStaleLaneSnapshotWhenRealQueueRowExists/with_dispatch_id (0.19s)
    --- FAIL: TestMaterializeCleansStaleLaneSnapshotWhenRealQueueRowExists/without_dispatch_id (0.35s)
FAIL
FAIL	github.com/stickland1101/bridge/internal/lanelledger	0.562s
FAIL
REPRO_RC=1
```

修复后（当前分支 `545e249c`）：

```bash
go test ./internal/lanelledger -run 'TestMaterialize' -count=1 -v
```

原文：

```text
=== RUN   TestMaterializeLegacyQueueMirrorsTicketAndBindingIdempotently
--- PASS: TestMaterializeLegacyQueueMirrorsTicketAndBindingIdempotently (0.20s)
=== RUN   TestMaterializeRefreshesLaneSnapshotProjection
--- PASS: TestMaterializeRefreshesLaneSnapshotProjection (0.08s)
=== RUN   TestMaterializeSupersedesLaneSnapshotWhenDispatchAppears
--- PASS: TestMaterializeSupersedesLaneSnapshotWhenDispatchAppears (0.08s)
=== RUN   TestMaterializeLaneWithoutDispatchIDCreatesStableQueueRowsAndGrows
--- PASS: TestMaterializeLaneWithoutDispatchIDCreatesStableQueueRowsAndGrows (0.08s)
=== RUN   TestMaterializeCleansStaleLaneSnapshotWhenRealQueueRowExists
=== RUN   TestMaterializeCleansStaleLaneSnapshotWhenRealQueueRowExists/with_dispatch_id
=== RUN   TestMaterializeCleansStaleLaneSnapshotWhenRealQueueRowExists/without_dispatch_id
--- PASS: TestMaterializeCleansStaleLaneSnapshotWhenRealQueueRowExists (0.15s)
    --- PASS: TestMaterializeCleansStaleLaneSnapshotWhenRealQueueRowExists/with_dispatch_id (0.08s)
    --- PASS: TestMaterializeCleansStaleLaneSnapshotWhenRealQueueRowExists/without_dispatch_id (0.07s)
PASS
ok  	github.com/stickland1101/bridge/internal/lanelledger	0.602s
RC=0
```

补充相关包/真实二进制测试：

```bash
go test ./internal/lanelledger -count=1
# ok  	github.com/stickland1101/bridge/internal/lanelledger	1.657s
# LANELLEDGER_TEST_RC=0

go test ./cmd/bridge -run 'TestReconcilerOwnerMaterialize' -count=1 -v
# PASS ... (4 tests)
# ok  	github.com/stickland1101/bridge/cmd/bridge	11.619s
# CMD_MATERIALIZE_TEST_RC=0
```

## 3. 冒烟证据（真实 bridge 二进制冷启 + 临时 DB 含 stale snapshot）

重建当前分支真实二进制：

```bash
cd /work/bridge && go build -o /tmp/stale-lane-snapshot2-bridge ./cmd/bridge
# BUILD_BIN_RC=0
```

fixture：`/tmp/stale-lane-snapshot2-smoke`，临时 DB `/tmp/stale-lane-snapshot2-smoke/state/bridge.db`，inbox 注册无 `dispatch_id` 的 `lane-stale-smoke2`。

### 3.1 先由真实二进制生成含 stale snapshot 的 DB

```bash
/tmp/stale-lane-snapshot2-bridge reconciler-owner serve -once \
  -db /tmp/stale-lane-snapshot2-smoke/state/bridge.db \
  -transcript-root /tmp/stale-lane-snapshot2-smoke/transcripts \
  -inbox-root /tmp/stale-lane-snapshot2-smoke/inbox \
  -dispatch-ledger /tmp/stale-lane-snapshot2-smoke/missing-dispatches.jsonl \
  -tasks /tmp/stale-lane-snapshot2-smoke/missing-tasks.jsonl \
  -codeg-db /tmp/stale-lane-snapshot2-smoke/missing-codeg.db \
  -legacy-db "" -plan ""
# STEP1_OWNER_RC=0
```

原始输出：

```text
reconciler-owner shadow tick: db=/tmp/stale-lane-snapshot2-smoke/state/bridge.db lanes=1 lane_events=1 changes=1 trains=1 pipeline_events=2 tick=dyn-1797921796589-eb6112337e2a desired=13 clamped=13 errors=0 mode=shadow
```

脚本用 Python sqlite3 只读核 DB 原文：

```text
rows_before [('lane-stale-smoke2', 'lane-snapshot:lane-stale-smoke2', 'lane-snapshot:lane-stale-smoke2', 'legacy_mirror', 'dispatched')]
lanes_before [('lane-stale-smoke2', '', '', 'running')]
```

### 3.2 冷启加载含 stale snapshot + 真实 dispatch ledger 的临时 DB 并核清理

新增 `/tmp/stale-lane-snapshot2-smoke/dispatches.jsonl`（`dispatch_id=disp-stale-smoke2-real`、`lane_id=lane-stale-smoke2`），以新进程冷启真实二进制：

```bash
/tmp/stale-lane-snapshot2-bridge reconciler-owner serve -once \
  -db /tmp/stale-lane-snapshot2-smoke/state/bridge.db \
  -transcript-root /tmp/stale-lane-snapshot2-smoke/transcripts \
  -inbox-root /tmp/stale-lane-snapshot2-smoke/inbox \
  -dispatch-ledger /tmp/stale-lane-snapshot2-smoke/dispatches.jsonl \
  -tasks /tmp/stale-lane-snapshot2-smoke/missing-tasks.jsonl \
  -codeg-db /tmp/stale-lane-snapshot2-smoke/missing-codeg.db \
  -legacy-db "" -plan ""
# STEP2_OWNER_RC=0
```

原始输出：

```text
reconciler-owner shadow tick: db=/tmp/stale-lane-snapshot2-smoke/state/bridge.db lanes=1 lane_events=1 changes=1 trains=1 pipeline_events=4 tick=dyn-1797921838968-fda7673f43d4 desired=13 clamped=13 errors=0 mode=shadow
```

冷启后 DB 原文（Python sqlite3 只读查询）：

```text
rows_after [('lane-stale-smoke2', 'disp-stale-smoke2-real', 'disp-stale-smoke2-real', 'legacy_mirror', 'dispatched')]
stale_snapshot_count_after 0
real_row_count_after 1
```

验证点：真实 `bridge` 进程冷启加载已存在的临时 DB（内含 stale `lane-snapshot:lane-stale-smoke2`），结合真实 dispatch ledger 行后，stale snapshot 被删除，真实行 `disp-stale-smoke2-real` 保留，tick `errors=0`，进程 rc=0。非单测/build 冒烟。

## 4. 整树门

```bash
cd /work/bridge
go build ./...
# BUILD_RC=0

go vet ./...
# VET_RC=0

python3 scripts/validate-lifecycle-registry.py
# GREEN registry=docs/lifecycle-registry.md rows=105 cap=42 dead-code=7 dual-write=13 kill-switch=21 shadow=14 workaround=8
# VALIDATOR_RC=0
```

## 5. 登记面清单（逐项）

| 项目 | 结果 | 证据 / 说明 |
|---|---|---|
| schema / migrations | **none** | 无 DDL、无 migration、无 schema 版本变化；复用现有 schema v14 的 `lane_queue` 表与既有列/唯一键。 |
| registry | **无新增/未修改** | 不新增进程、开关或存储面；既有 `reconciler-owner-shadow-tick` 与 `owner-materialize-queue-bindings-off` 已登记。`validate-lifecycle-registry.py` 为 GREEN（rows=105）。 |
| env | **none** | 未新增/读取/改变环境变量；沿用既有 `BRIDGE_OWNER_MATERIALIZE` 默认 ON、`=0` 逃生开关，不新增 kill-switch。 |
| dual-write（`lane_queue` / snapshot） | **无新增双写** | snapshot 与真实行都在同一 `bridge.db.lane_queue` 表，由同一 owner 单写者物化；不是跨库/跨写者双写。snapshot 是 `authority='legacy_mirror'` + `lane-snapshot:` 前缀的派生投影；修复只在真实非 snapshot 行存在时删除该投影，不碰 `authority='native'` 或真实 mirror 行。 |
| shadow | **none** | 未新增 shadow 写面或第二写者；owner 仍为 shadow tick 单写者，无新增 shadow 退出需求。 |
| 冲突面：7841 已合 beta `da744932` | **无产品冲突** | `git diff --name-only origin/beta HEAD` 仅 `internal/lanelledger/materialize.go`、`internal/lanelledger/materialize_test.go`、`reports/merge-bridge-batch-1348-20261222.md`（后者是 7848 checkpoint 基线 `f0bf229d` 随带的既有合批结算报告，本 lane 只新增本报告）。`origin/beta:internal/lanelledger/materialize.go` 与分支基线 `f0bf229d` 同 sha256 `69cd13bf8e2d4e69c94d0a2bac498088080b98e2a1d2d0de3f3ee6d9ba927a4b`，本 lane 改动只落在其后。 |
| 冲突面：7856-7858 分支管理批核 | **无已知文件重叠** | 本 lane 产品改动仅 `internal/lanelledger/materialize.go` 与其测试；分支管理批核面（分支删除/清单/交接报告类）不触及 `internal/lanelledger/materialize*`。远端无名为 `7856-7858` 的单一分支对象；若其未推送本地改动修改同文件，则合并前由 keeper 复核（当前记 UNKNOWN，不冒报 PASS）。 |

## 6. 全流程节（碰的资源 / 不存在怎么办 / 欠账入 PLAN）

碰到的资源与落点：

1. 源码/测试：`internal/lanelledger/materialize.go`、`internal/lanelledger/materialize_test.go`（内容来自 7848 已推 checkpoint `545e249c`，本次核验未再改）。
2. 数据：临时 DB `/tmp/stale-lane-snapshot2-smoke/state/bridge.db` 的 `lanes`/`lane_queue`，仅本地真实读写冒烟；不碰生产库，不写 legacy `lane-queue.db`。
3. 远端：broker 上的 `refs/heads/fix/stale-lane-snapshot-cleanup2-20261222`（只推本支；不推 beta/main）。
4. 临时产物：`/tmp/stale-lane-snapshot2-bridge`、`/tmp/stale-lane-snapshot2-smoke/`、隔离复现 worktree 已移除。
5. 文档：本报告 `reports/stale-lane-snapshot-cleanup2-20261222.md`。

不存在时怎么办：

- `bridge.db` / 临时 fixture 不存在：`reconciler-owner serve` 会创建/迁移 schema，首次 tick 生成 snapshot；本冒烟按需要显式创建临时目录。
- legacy `lane-queue.db`、tasks、codeg 文件不存在：物化路径按既有逻辑视为空源，不报错（本次冒烟明确指向缺失路径并验证 `errors=0`）。
- 7848 分支对象不存在：本 lane 先 `git fetch origin refs/heads/fix/stale-lane-snapshot-cleanup-20261222` 成功拿到 `545e249c`；若拉取失败则按 BLOCKED 零写停，本次未触发。
- registry 文件缺失：validator 会失败；本次未改 registry，实跑 GREEN。
- 生产 DB 不在执行器：不碰、不猜生产行数；生产清理效果部署后另核，当前不报生产 PASS。

欠账入 PLAN（本仓无独立 PLAN 正文文件，以下交 keeper 登记）：

1. **孤儿 snapshot 清理欠账**：当前清理只遍历本轮 reconcile 到的 `lanes`；若 lane 行被删除/长期不再出现，对应 `lane-snapshot:<laneID>` 投影仍可能留在 `lane_queue`。后续可加“删除不在当前 lanes 集合中的 legacy_mirror snapshot”独立小刀，不在本次单机制范围。
2. **分支管理批核 7856-7858 最终冲突复核**：如该批有未推送本地改动或后续新增文件涉及 `internal/lanelledger/materialize*`，合并前需复核；当前仅能按已见分支/文件面判定无重叠。
3. **生产验证 UNKNOWN**：本 lane 只做本地真实二进制冷启冒烟；生产库是否仍有历史 stale snapshot、部署后下一 tick 是否清零，需部署/重启 owner 后按真实 DB 计数核验，未核前不报 PASS。

## 7. 新问题

1. 无新增代码/机制性新问题；修复、夹具、整树门与真实冒烟均通过。
2. 残留/待办沿用 §6 欠账：孤儿 snapshot（已不在 lanes 的投影）未在本次处理；7856-7858 未推送改动及生产部署后清零结果为 UNKNOWN，需 keeper/部署后复核。

## 8. 自检与边界

- 起点基线：7848 已推 checkpoint `545e249c`（父 `f0bf229d`）；本 lane 在 `fix/stale-lane-snapshot-cleanup2-20261222` 续跑，保留其修复提交并追加本报告提交。
- 推送边界：只推 `refs/heads/fix/stale-lane-snapshot-cleanup2-20261222`，不推 `beta`/`main`，不部署，不合并历史。
- 约束遵守：Gate0 主机名 `15d0d82bfbf7`（非控制面 `hcss-ecs-47d5`，12 hex 未单独作沙箱证明）、`/work` 存在且为 git 仓、`insteadOf` 指向 broker、`df` 可用 106G；未匿名直连 github.com，未打印/写入凭据值；未使用 `--no-filter`/`--unshallow`/`--find-object`/批量 blob 比对。
- 最终 head / `ls-remote` 自核结果以推送后的结算与 `lane_notify done` 为准。
