# Lane interrupt root-fix S2-R2 结算（已结算待合）

- 任务：`fix/lane-interrupt-s2-r2-20261222`（7970 spawn cancelled 重派；只做这一条机制）
- 隔离工作区：`/work/bridge-interrupt-s2r2-3ed232`
- 基线：`89125c30`（S1 已结算，7946 登记面不重做）
- 代码提交：`c629ded` + `8229854`（只推自有分支 `fix/lane-interrupt-s2-r2-20261222`，等待合并批次；尚未合并）
- 结论：真开（real open）+ 逃生开关；原 7331 形态的 terminal cancelled / no external / no transcript 现在由 reconciler 自动生成一次幂等 re-dispatch ticket。

## 登记面清单

### 代码面

| 模块/文件 | 登记面变更 |
| --- | --- |
| `internal/lanelledger/reconcile.go` | `syncTasks` 将 tasklog 的 `error_code/error` 作为 `task_error_code/task_error` 写入 lane evidence；终态 `abandoned` 且无 `external_id`、无 transcript、size=0，并带 spawn 取消/仓库探测失败证据时分类为 `spawn_no_ext`；新增 `requeueSpawnCancelled`：以确定性 `dispatch_id=spawn-cancelled-requeue:<lane_id>` 写入一条 `lane_queue`（`agent_type=lane`、`working_dir=lane.folder`、`max_attempts=5`），写 `spawn_cancelled_requeue` 证据并追加 `lane_events(kind=requeue)`，二次 reconcile 不重复入队；新增逃生开关 `BRIDGE_SPAWN_CANCELLED_REQUEUE=off\|0\|false\|no` |
| `internal/lanelledger/interrupt_s2_test.go` | 新增 S2 fail-first 回归：取消态分类、证据分类、一次 requeue + 幂等二次 reconcile、逃生开关关闭入队 |

### 数据与接口面

- 无 DB schema/migration：复用现有 `lanes.evidence_json`、`lane_queue`、`lane_events`。
- 无新 API、无新 CLI flag；`lane-ledger reconcile-lanes` / reconciler owner 原有入口生效。
- 调度默认关闭语义不变（`BRIDGE_OWNER_SCHEDULE=off` / kill switch 未改动）；不直接写 `main/beta`。

### 测试面

- `internal/lanelledger/interrupt_s2_test.go`：覆盖 7970 取消重派主路径、非取消终态不误派、带 transcript/external id 不重派、幂等与逃生开关。

## 相关测试

```text
$ cd /work/bridge-interrupt-s2r2-3ed232
$ go test ./internal/lanelledger -run 'TestInterruptS2' -count=1 -v
=== RUN   TestInterruptS2ClassifySpawnCancelled
--- PASS: TestInterruptS2ClassifySpawnCancelled (0.00s)
=== RUN   TestInterruptS2ReconcileRequeueSpawnCancelledOnce
--- PASS: TestInterruptS2ReconcileRequeueSpawnCancelledOnce (0.25s)
=== RUN   TestInterruptS2SpawnCancelledRequeueKillSwitch
--- PASS: TestInterruptS2SpawnCancelledRequeueKillSwitch (0.21s)
PASS
ok  	github.com/stickland1101/bridge/internal/lanelledger	0.485s

$ go test ./internal/lanelledger ./internal/lanequeue ./internal/bridgedb -count=1
ok  	github.com/stickland1101/bridge/internal/lanelledger
ok  	github.com/stickland1101/bridge/internal/lanequeue
ok  	github.com/stickland1101/bridge/internal/bridgedb

$ go test ./internal/lanelledger -count=1
ok  	github.com/stickland1101/bridge/internal/lanelledger	10.364s

$ go build ./... && go vet ./...
FULL_BUILD_VET_OK

$ python3 scripts/acceptance/lane-interrupt-rootfix-20261222/acceptance.py \
    --bin /tmp/lane-interrupt-s2r2-session/bridge
...
SUMMARY pass=19 fail=0 overall=PASS rc=0
```

## 快速验证（真实启动/真实 key path smoke）

- 模块：`internal/lanelledger` + `cmd/bridge` 真实二进制
- 场景：种子 `tasks.jsonl` 为 7331 同类 transient repo-probe 失败（`trace=smoke7970`, `error_code=dispatch_repo_probe_failed`），先以真实 CLI 注册 terminal `abandoned` 无 external lane，再真实调用 `lane-ledger reconcile-lanes` 两轮（第二轮前将 ticket 置为 `dispatched`）。
- 精确命令：

```bash
cd /work/bridge-interrupt-s2r2-3ed232
go build -o /tmp/lane-interrupt-s2r2-session/bridge ./cmd/bridge
# tasks.jsonl: trace smoke7970, lane_id lane-s2-spawn-cancelled,
# error_code dispatch_repo_probe_failed,
# error "派发 capability 仓库探测失败（repo probe failed；dispatch blocked）: class=transient attempts=4 detail=probe transport error: Get \"https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/newapi.git/info/refs?service=git-upload-pack\": context deadline exceeded"
HOME="$TMP/home" /tmp/lane-interrupt-s2r2-session/bridge lane-ledger register \
  -db "$TMP/bridge.db" -lane-id lane-s2-spawn-cancelled -state abandoned \
  -folder /work/project -last-error "cancelled before spawn: no external id" -json
HOME="$TMP/home" /tmp/lane-interrupt-s2r2-session/bridge lane-ledger reconcile-lanes \
  -db "$TMP/bridge.db" -json -transcript-root "$TMP/transcripts" -inbox-root "$TMP/inbox" \
  -legacy-db "$TMP/missing.db" -spawn-after 10m -no-settle -no-eval
# 置 ticket 为 dispatched 后再执行同一 reconcile-lanes
```

- 结果（原始脱敏 rc 文本）：

```text
== register cancelled lane ==
{
  "lane_id": "lane-s2-spawn-cancelled",
  "state": "abandoned",
  "state_label": "废弃",
  "source": "bridge",
  "folder": "/work/project",
  ...
  "last_error": "cancelled before spawn: no external id"
}
== reconcile pass 1 ==
{"errors": [], "row": {"lane_id": "lane-s2-spawn-cancelled", "state": "abandoned", "class": "spawn_no_ext", "requeued": true, "reason": "spawn cancelled before external id/transcript: dispatch_repo_probe_failed"}}
lane_queue_total= 1 [('lq-63d8f32e-73f6-4946-be2f-efd786bf5a2a', 'spawn-cancelled-requeue:lane-s2-spawn-cancelled', 'queued', '/work/project', 0)]
requeue_events= [('requeue',)]
{"evidence_subset": {"task_error_code": "dispatch_repo_probe_failed", "spawn_cancelled_requeue": "spawn-cancelled-requeue:lane-s2-spawn-cancelled"}}
== reconcile pass 2 (after ticket dispatched) ==
{"errors": [], "row": {"lane_id": "lane-s2-spawn-cancelled", "state": "abandoned", "class": "spawn_no_ext", "requeued": false, "reason": "spawn cancelled before external id/transcript: dispatch_repo_probe_failed"}}
lane_queue_total_after_pass2= 1
requeue_events_after_pass2= 1
SMOKE_RC=0
```

## 灰度与退出（real open + escape hatch）

- 本次不新增 shadow 模式，按 **real open** 生效：显式运行 `lane-ledger reconcile-lanes` / reconciler owner 即走新分类与重派。
- 观察窗口：上线后 ≤24h。
- 退出条件（任一命中即在 ≤24h 内用逃生开关关闭新重派）：
  - 同一 `lane_id` 出现 >1 条 `spawn-cancelled-requeue:` 队列行或 >1 条 `kind=requeue` 事件；
  - `spawn_no_ext` 重派 ticket 持续堆积且无下游消费（队列只增不减）；
  - 误把非取消终态（operator abandon / 已有 external id / 有 transcript）重派；
  - `/api/lane-ledger` 的 `interrupt_reconciliation` 或既有 S1 acceptance 出现回归。
- 逃生开关：`BRIDGE_SPAWN_CANCELLED_REQUEUE=off`（或 `0|false|no`）；关闭后保留分类/证据，只停止新建重派 ticket，无需回滚代码；必要时可再 revert `c629ded`/`8229854`。

## 新问题

- 既有 S1 基线问题（非 S2 引入，已 `lane_notify milestone`）：在干净的 `89125c30` worktree 复跑 `cmd/bridge` 同样失败：
  - `TestReconcilerOwnerMaterializesQueueBindingsDefaultOnAndIdempotent`: `round 2 ... lanes=1 events=2 queue=1 bindings=1`（期望 events=1）
  - `TestReconcilerOwnerSingleWriterAndRestartIdempotent`: `restart ... lane_events:2`（期望 1）
- 影响：不阻塞 S2 单机制验收；属于 S1 owner/materialize 的 `lane_events` 去重缺口，建议另开修复批次处理。
