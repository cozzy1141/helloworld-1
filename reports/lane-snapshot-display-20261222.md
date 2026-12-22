# lane-snapshot 显示过滤与刷新结算 (LANE-SNAPSHOT-DISPLAY-20261222)

- 分支：`fix/lane-snapshot-display-20261222`
- Marker：`LANE-SNAPSHOT-DISPLAY-DONE`
- 任务：audit observation `7793`，follow-up `7788` lane-queue-rows。
- 基线：`9b9a9b96`（开工时 `origin/beta`）。执行期间 `origin/beta` 前进到 `5b00853f`；本分支是 `9b9a9b96` 之上的 1 个提交，与 beta 新增文件无重叠（见 §6）。
- 结论：已用失败 fixture 复现，修复“显示把合成行当 ticket”和“合成行写一次后不刷新”，整树 build/vet 通过，真实 `laneq list`/`db health` 冒烟通过。**只推分支，未合 beta、未部署；由 keeper 合并。**

## 1. 根因

`lane_queue` 里的 `lane-snapshot:<laneID>` 是 `reconciler-owner` 从 `lanes` 派生出来的投影行，不是可入队/可认领的 ticket。7788 只在 `lanelledger.QueueEntriesFromUnified`（回灌/plan 路径）过滤了它，但显示路径仍按 ticket 读：

1. `internal/lanequeue/unified.go` 的 `ReadUnifiedView`/`ReadPreferredView` 走 `bridgedb.QueryLaneQueue` 和 `bridgedb.LaneQueueStats`，两者都不过滤 `lane-snapshot:`，所以 `laneq list` 把合成行列成 ticket，`depth` 也被计入。
2. `cmd/bridge/db.go` 的 `db health` 用同一 `LaneQueueStats`，同样把合成行计入 `lane_queue.total/dispatched/depth`。
3. `internal/lanelledger/materialize.go` 对已存在的合成行直接 `continue`，状态/时间永远停在第一次写入的 tick；lane 结算后仍显示旧状态。
4. `laneHasQueueRow` 按 `lane_id` 防重复：lane 后来拿到真实 `dispatch_id` 时，旧合成行还在，真实 ticket 反而被挡住。

## 2. 修复点

1. `internal/bridgedb/lane_import.go`
   - 新增单一前缀来源 `LaneSnapshotDispatchPrefix = "lane-snapshot:"`、`IsLaneSnapshotDispatchID` 和 SQL 形式 `instr(dispatch_id, 'lane-snapshot:') <> 1`（与 Go 判断同为精确、大小写敏感的前缀匹配）。
   - `QueryLaneQueue` 默认排除合成行；新增 `LaneQueueQuery.IncludeSnapshots` 仅给诊断/测试读原始行。
   - `LaneQueueStats` 排除合成行，显示 depth 不再被投影行放大。
   - 新增 `DeleteLaneSnapshots(ctx, laneID)`，SQL 限定 `authority='legacy_mirror'` 且 dispatch 前缀匹配，不会删 native ticket。
2. `internal/lanelledger/materialize.go`
   - 抽出 `queueTicketForLane`，创建与刷新共用同一映射。
   - 已存在的合成行每 tick 用 lane 当前状态刷新（state/working_dir/payload/enqueued/dispatched/finished）；若 lane 时间未前进但状态需要纠正，`updated_at` 取 `existing+1`，保证 upsert 的单调 guard 不会吞掉修正。
   - lane 有真实 `dispatch_id` 且该 dispatch 还没有队列行时，先删除该 lane 的合成投影，再物化真实 ticket。
3. `internal/lanelledger/queue.go`
   - 复用 `bridgedb.IsLaneSnapshotDispatchID`，删除本地重复前缀判断（单一事实来源）。
4. 回归测试
   - `internal/lanequeue/unified_test.go`：混合合成行+真实行时 stats/tickets 只含真实行；只有合成行时 explicit view 为空、preferred view 为 missing。
   - `internal/lanelledger/materialize_test.go`：settle 后合成行刷新为 `completed` 且 `finished_at>0`；lane 拿到真实 dispatch 后合成行消失、真实行存在；既有物化测试改读 `IncludeSnapshots:true` 保留原始行断言。

## 3. 失败先行 fixture（修复前）

```bash
go test ./internal/lanequeue -run TestUnifiedViewHidesLaneSnapshotProjections -count=1
```

```text
--- FAIL: TestUnifiedViewHidesLaneSnapshotProjections (0.08s)
    unified_test.go:271: lane snapshot counted in display stats: {Total:2 Queued:2 Granted:0 Dispatched:0 Completed:0 Cancelled:0 Expired:0 Failed:0 Unknown:0 Depth:2 MaxDepth:4 BacktestQueued:0 BacktestDepth:0 MaxBacktestDepth:0 OldestQueuedMS:1699999999000}
FAIL
FAIL	github.com/stickland1101/bridge/internal/lanequeue	0.089s
```

```bash
go test ./internal/lanelledger -run 'TestMaterializeRefreshesLaneSnapshotProjection|TestMaterializeSupersedesLaneSnapshotWhenDispatchAppears' -count=1
```

```text
--- FAIL: TestMaterializeRefreshesLaneSnapshotProjection (0.19s)
    materialize_test.go:136: stale snapshot after settle: {TicketID:lane-snapshot:lane-refresh-1 DispatchID:lane-snapshot:lane-refresh-1 Authority:legacy_mirror LaneID:lane-refresh-1 ... State:queued ... FinishedAt:0 ...} want state=completed finished_at>0
--- FAIL: TestMaterializeSupersedesLaneSnapshotWhenDispatchAppears (0.15s)
    materialize_test.go:174: stale synthetic snapshot survived a real dispatch identity
FAIL
FAIL	github.com/stickland1101/bridge/internal/lanelledger	0.352s
```

修复后：

```bash
go test ./internal/bridgedb ./internal/lanequeue ./internal/lanelledger -count=1
```

```text
ok  	github.com/stickland1101/bridge/internal/bridgedb	7.544s
ok  	github.com/stickland1101/bridge/internal/lanequeue	21.940s
ok  	github.com/stickland1101/bridge/internal/lanelledger	2.400s
rc=0
```

## 4. 冒烟证据（真实二进制、真实进程/真实 DB 读写）

重建修复后二进制：

```bash
go build -o /tmp/lane-snapshot-bridge-after ./cmd/bridge
# rc=0 (BUILD_OK)
```

fixture：inbox 注册一个无 dispatch_id 的 lane `lane-smoke-a`；owner `serve -once` 物化合成行；随后向 `lane_queue` 插入一条真实 legacy-mirror ticket `disp-real-1`。原始表同时有两行：

```text
raw_queue_rows=[('lane-real-1', 'disp-real-1', 'queued', 'legacy_mirror'), ('lane-smoke-a', 'lane-snapshot:lane-smoke-a', 'dispatched', 'legacy_mirror')]
```

owner 命令（修复后，rc=0）：

```bash
/tmp/lane-snapshot-bridge-after reconciler-owner serve -once \
  -db /tmp/lane-snapshot-smoke-after/state/bridge.db \
  -transcript-root /tmp/lane-snapshot-smoke-after/transcripts \
  -inbox-root /tmp/lane-snapshot-smoke-after/inbox \
  -dispatch-ledger /tmp/lane-snapshot-smoke-after/missing-dispatches.jsonl \
  -tasks /tmp/lane-snapshot-smoke-after/missing-tasks.jsonl \
  -codeg-db /tmp/lane-snapshot-smoke-after/missing-codeg.db \
  -legacy-db "" -plan ""
# owner_rc=0
```

显示路径（修复前 / 修复后，同一条命令形状）：

```bash
BRIDGE_DB_READ=lane_queue /tmp/lane-snapshot-bridge-before laneq list -unified-db /tmp/lane-snapshot-smoke-before/state/bridge.db -db /tmp/lane-snapshot-smoke-before/state/legacy-missing.db -json
# laneq_list_rc=0
# stats: total=2 queued=1 dispatched=1 depth=1
# tickets: ["disp-real-1", "lane-snapshot:lane-smoke-a"]   <-- BUG

BRIDGE_DB_READ=lane_queue /tmp/lane-snapshot-bridge-after laneq list -unified-db /tmp/lane-snapshot-smoke-after/state/bridge.db -db /tmp/lane-snapshot-smoke-after/state/legacy-missing.db -json
# laneq_list_rc=0
# stats: total=1 queued=1 dispatched=0 depth=1
# tickets: ["real-ticket-1"]
```

`db health` 统计（修复前 / 修复后）：

```bash
/tmp/lane-snapshot-bridge-before db health -db /tmp/lane-snapshot-smoke-before/state/bridge.db -json
# db_health_rc=0; lane_queue.total=2 dispatched=1 queued=1 depth=1

/tmp/lane-snapshot-bridge-after db health -db /tmp/lane-snapshot-smoke-after/state/bridge.db -json
# db_health_rc=0; lane_queue.total=1 dispatched=0 queued=1 depth=1
```

冒烟验证点：合成行仍留在原始表里（可诊断），但 `laneq list` 和 `db health` 不再把它当 ticket，也不再计入 depth。

## 5. 整树门

```bash
go build ./...
# build_rc=0
go vet ./...
# vet_rc=0
```

`go test ./...` 的补充说明：本容器环境预设 `BRIDGE_SESSION_TMP`/`TMPDIR`，直接跑会出现 `cmd/acp-remote` 的 `TestEnvPairsForSessionTmpFallback` 环境相关失败；清掉这两个变量后整树仍有两个并发/时序敏感测试失败（`TestMigrationExhaustedSuspendsAndResumesInsteadOfTerminalCancelled`、`TestRunReverseOnlineThenOffboardDisabledGroupCleansUp`），两者单独重跑均 `ok`。它们不在本分支改动包内，也不依赖本改动；本分支涉及的 `bridgedb`/`lanequeue`/`lanelledger` 全绿。整树 build/vet 是 PASS，整树 test 在该共享环境不是全绿，不报 PASS。

## 6. 登记面清单

| 项目 | 结果 | 证据 / 说明 |
|---|---|---|
| registry | 无新增、未修改 | 本分支 diff 不含 `docs/lifecycle-registry.md` 或任何 registry 文件。基线 `9b9a9b96` 上 validator 为 RED：`RED disk-retention-dryrun-owner: Expires 2026-12-29 is 8d after 2026-12-21, max for shadow is 7d`；当前 `origin/beta`（`5b00853f`）已 GREEN：`GREEN registry=docs/lifecycle-registry.md rows=105 cap=42 dead-code=7 dual-write=13 kill-switch=21 shadow=14 workaround=8`。该 RED 是基线已有问题，且 beta 已另行修复，与本 lane 无文件重叠。 |
| env switches | 无新增、无默认值变化 | 未新增或读取环境变量；`IncludeSnapshots` 是代码参数，不是 env/kill-switch。 |
| dual-write | 无新增双写 | 合成行是 `lanes` 的 `legacy_mirror` 投影，位于既有 `lane_queue`；native ticket 仍是 `authority='native'`，`EnqueueLane`/`ClaimLane` 只认 native，`DeleteLaneSnapshots` 也限定 `legacy_mirror`，不会删/改 native。显示层以“ticket 视图排除投影行”为单一读口径；原始表保留投影供诊断。 |
| schema / migrations | 无新表、无 DDL | 复用 schema v14 的 `lane_queue`；没有 migration 文件变化。 |
| conflict surface | 与在飞 7801 `sched-dynamic-null` 无重叠 | 先 `git fetch origin fix/sched-dynamic-null-20261222`：head `7e22db70`（基于 `9b9a9b96`），改动仅 `internal/sched/dynamic_json_test.go`、`internal/sched/policy.go`；本分支改动 5 个文件（`internal/bridgedb/lane_import.go`、`internal/lanelledger/{materialize.go,materialize_test.go,queue.go}`、`internal/lanequeue/unified_test.go`），交集为空。 |

## 7. 全流程节（碰的资源 / 不存在怎么办 / 欠账）

碰到的资源与落点：

1. 源码：`internal/bridgedb/lane_import.go`、`internal/lanelledger/materialize.go`、`internal/lanelledger/queue.go`，测试 `internal/lanelledger/materialize_test.go`、`internal/lanequeue/unified_test.go`。
2. 数据：统一库 `bridge.db` 的 `lane_queue` 行（合成投影的刷新/删除，以及显示过滤）；不写 legacy `lane-queue.db`，不改 schema。
3. 远端：broker 上的 `refs/heads/fix/lane-snapshot-display-20261222`（只推这一条）。
4. 冒烟产物：`/tmp/lane-snapshot-bridge-after`、`/tmp/lane-snapshot-smoke-after`（临时 fixture，不入库）。
5. 文档：本报告 `reports/lane-snapshot-display-20261222.md`。

不存在时怎么办：

- `bridge.db` 不存在：`reconciler-owner serve` 会创建；冒烟里 legacy `-db` 故意指向不存在路径，显示走 unified 源。
- 7801 分支对象拿不到：冲突检查应为 BLOCKED，本次已 fetch 成功。
- registry 文件缺失：`validate-lifecycle-registry.py` 会报错；本次未改 registry。
- 生产库不在执行器：不碰、不猜行数；本 lane 只做本地真实 DB 读写冒烟。

欠账入 PLAN（本仓没有 PLAN 文件正文，keeper 在 Muse 侧；以下供 keeper 登记）：

1. 只对“仍在 `lanes` 里被 reconcile 的 lane”刷新合成行；若 lane 行被删除，对应合成行目前不会被清理（显示已隐藏，但原始表可能留孤儿）。后续可加“删除不在当前 lanes 集合中的 `legacy_mirror` snapshot”清理。
2. `LaneQueueQuery.IncludeSnapshots` 是导出的诊断逃生口；未来若有显示调用方误传 `true` 会重新泄漏。可考虑收窄为包内测试辅助。
3. `internal/dynconc/demand.go` 的 `readDBQueue` 仍直接读 `lane_queue` 并把 `state='queued'` 的合成行计入 ready demand；这是 7793 显示范围之外的既有行为，是否应排除需单独确认。

## 8. 自检（checkpoint `2586bfcb`，报告提交前）

```text
git rev-parse HEAD
2586bfcb86221233b34472d2647083c5532bb2db
git ls-remote origin refs/heads/fix/lane-snapshot-display-20261222
2586bfcb86221233b34472d2647083c5532bb2db	refs/heads/fix/lane-snapshot-display-20261222
git ls-remote origin refs/heads/beta
5b00853fdad984a7f59050650d58a02a8170c3cb	refs/heads/beta
git rev-list --count 9b9a9b96..HEAD
1
```

head（`2586bfcb`）≠ 基线（`9b9a9b96`），unique commits = 1 > 0。报告提交后最终 head 以 `lane_notify` 的 done 事件和 `ls-remote` 为准。

## 9. 边界

- 未合并 beta/main，未部署，未改生产库。
- 合成行不是被删光，而是“显示不可见 + 按 lane 刷新 + 真实身份出现时删除”；原始行仍可供诊断。
