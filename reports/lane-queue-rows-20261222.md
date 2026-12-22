# lane_queue 生产 0 行修复结算 (LANE-QUEUE-ROWS-20261222)

- 分支：`fix/lane-queue-rows-20261222`
- Marker：`LANE-QUEUE-ROWS-20261222`
- 基线：`af26006a53dcc0b2cd74ab1ff2c472c0f399f224`（merge PR #55 / main）
- 范围：只修 `reconciler-owner` 的 `lane_queue` 物化缺口；不改 healthcheck、不手工插行、不动生产库。
- 结论：复现并修复；本地生产形状（`lanes>0`、`lane_bindings>0`、`lane_queue=0`、`errors=0`）已复现且修复后冒烟通过。**生产库实际行数在部署重启 owner 前为 UNKNOWN，不报 PASS。**

## 1. 根因（证据链）

生产事实（任务输入，执行器本地无生产 `bridge.db`，未伪造生产观测）：`lanes=2499`、`lane_bindings=2499`、`lane_queue=0`，owner 60s tick 正常 `errors=0`，`materialize=true pipeline=true`。

代码路径逐段核对：

1. 开关与调用链是通的，不是默认关闭：
   - `cmd/bridge/reconciler_owner.go:100`：`-materialize-queue-bindings` 默认 `envBool("BRIDGE_OWNER_MATERIALIZE", true)`。
   - `cmd/bridge/reconciler_owner.go:263-264`：把 `f.materialize` 传入 `MaterializeQueueBindings`。
   - `internal/lanelledger/reconcile.go:286-288`：物化 pass 被调用，错误只会进 `res.Errors`。
2. 两个外部队列来源在缺失时都是“正常空”，不会报错：
   - legacy `lane-queue.db`：`internal/lanelledger/materialize.go:40-51` 只读；文件缺失时 `lanequeue.ReadView` 返回 `Missing=true`，`materialize.go:44` 跳过且不追加 error。
   - dispatch ledger：`internal/lanelledger/materialize.go:53-69` 调 `scanDispatchQueue`；`materialize.go:349-358` 对 `os.IsNotExist` 返回 `(nil, nil)`，无行也无 error。
3. 绑定写入不限 `dispatch_id`，所以 `lane_bindings` 有 2499 行：
   - `internal/lanelledger/materialize.go:116-140`（基线行号；修复后 132-154）对每个 reconciled lane 调 `mb.BindLane`，不检查 `lane.DispatchID`。
4. 队列 snapshot 回退在基线显式跳过“无 dispatch_id 的 lane”：
   - `internal/lanelledger/materialize.go:73-77`（基线）：
     ```go
     d := strings.TrimSpace(lane.DispatchID)
     if d == "" {
         continue
     }
     ```
   - `internal/lanelledger/inbox.go:225-229` 从 lane-inbox 注册 lane 时 `RegisterInput` 不带 `DispatchID`/`TicketID`。
   - 因此生产由 inbox/tasks/codeg 注册且没有 dispatch_id 的 lane 全被跳过：`lane_queue=0`、`lane_bindings=2499`、`errors=0`。

本地生产形状复现（修复前基线二进制）：

```text
fixture: 2 个 lane-inbox start 事件；dispatch ledger / legacy lane-queue.db / tasks / codeg.db 均缺失
baseline_rc=0
reconciler-owner: starting mode=shadow ... materialize=true pipeline=true
reconciler-owner shadow tick: ... lanes=2 lane_events=2 changes=2 trains=2 pipeline_events=4 ... errors=0 mode=shadow
count lanes=2
count lane_events=2
count lane_queue=0
count lane_bindings=2
lanes_with_dispatch=0
rows lanes=[('lane-prodshape-1','running','','','ext-lane-prodshape-1'), ...]
rows lane_queue=[]
baseline_healthcheck_rc=1
healthcheck-reconciler-owner: lane_queue rows=0 (want >=1)
```

这与生产形状同构：`lanes>0`、`lane_bindings>0`、`lane_queue=0`、`errors=0`，且 7727 的 fail-closed healthcheck 正确报红。

## 2. 修复点

只改 `lanelledger` 物化与回读，不改 healthcheck 判定、不改 schema、不写 legacy `lane-queue.db`、不手工插行。

1. `internal/lanelledger/materialize.go:71-119`
   - 去掉 `dispatch_id == "" -> continue`；每个 reconciled lane 若还没有 queue 行，都物化一条真实 snapshot 行。
   - 无真实 `dispatch_id` 时使用稳定保留前缀 `lane-snapshot:<laneID>`（`laneSnapshotDispatchID`，超长退化为 sha256 截断，`materialize.go:171-187`）。
   - `laneHasQueueRow`（`materialize.go:159-169`）按 `lane_id` 防重复：同 lane 已有 legacy/dispatch/native 行时不新增第二行，后续拿到真实 `dispatch_id` 也不会重复。
   - 仍走现有 `UpsertLaneTicket` / `LaneAuthorityLegacyMirror`，不会覆盖 native 队列行（`upsertMirrorTicket` 保持原逻辑）。
2. `internal/lanelledger/queue.go:32-37`
   - `QueueEntriesFromUnified` 过滤 `lane-snapshot:` 合成行，避免下个 tick 把 snapshot 行回灌进 `lanes.dispatch_id/ticket_id` 或 dynconc plan，避免 pipeline metadata 变化导致重复 history 事件。
3. 回归测试
   - `internal/lanelledger/materialize_test.go`：新增无 dispatch_id lane 物化、幂等重放、第二 lane 增长、synthetic 不回灌 lane 字段测试。
   - `cmd/bridge/reconciler_owner_materialize_test.go`：新增真实二进制 fixture，验证 inbox-only lane 第 1 轮 `lane_queue=1`、第 2 轮新增 lane 后 `lane_queue=2`/`lane_bindings=2`。
4. 新增真实冒烟脚本：`scripts/lane-queue-no-dispatch-growth-smoke.sh`（见第 4 节）。

## 3. 登记面清单（逐项）

| 项目 | 结果 | 证据 / 说明 |
|---|---|---|
| registry registration | 已有，无新增需登记面；**未修改** | `docs/lifecycle-registry.md:33` 的 `reconciler-owner-shadow-tick` 已登记 resident owner 是 `lane_queue/lane_bindings` 单写者与 `BRIDGE_OWNER_MATERIALIZE` 默认开；`:153` 已登记 `owner-materialize-queue-bindings-off` kill-switch（永久，2026-12-28 / 每月演练）；`:154` 已登记 `owner-pipeline-off`。本次只修现有物化 pass 内部逻辑，未引入新进程/开关/存储面。`python3 scripts/validate-lifecycle-registry.py` => `GREEN registry=docs/lifecycle-registry.md rows=102 cap=42 dead-code=7 dual-write=13 kill-switch=18 shadow=14 workaround=8`。 |
| env switches | **none**（未改开关与默认值） | 仍为 `BRIDGE_OWNER_MATERIALIZE` 默认 ON、`=0` 逃生；`BRIDGE_OWNER_PIPELINE` 默认 ON、`=0` 逃生。`scripts/queue-bindings-prod-rows-deploy-smoke.sh` 验证 `=0` 时 `lane_queue=0/lane_bindings=0` 且 baseline 表仍 tick、healthcheck healthy-idle；`pipeline-tables-realrows-coldstart-smoke.sh` 验证 `BRIDGE_OWNER_PIPELINE=0` 独立生效。 |
| dual-write | **none** | 没有新增 shadow/双写。owner 只写统一 `bridge.db` 的 `lane_queue/lane_bindings`；旧 `lane-queue.db` 仍是 deprecated 只读兼容源（`materialize.go:40-51`），本次未写它、未新增 mirror。无新增双写退出日期/owner 需求（旧 legacy 退役沿用既有登记）。 |
| schema / migrations | **none** | 复用现有 schema v14 的 `lane_queue`/`lane_bindings` 表与唯一键，无 DDL、无 migration 文件变更；synthetic id 长度在 `ticket_id<=256`/`dispatch_id<=512` 限制内。 |
| conflict surface | 7783 disk-retention：**none**；7784 pipeline-wiring：**none**（按已知表面，见注） | 本分支只改：`internal/lanelledger/materialize.go`、`internal/lanelledger/queue.go`、`internal/lanelledger/materialize_test.go`、`cmd/bridge/reconciler_owner_materialize_test.go`、`scripts/lane-queue-no-dispatch-growth-smoke.sh`、`reports/lane-queue-rows-20261222.md`。7783 已知磁盘保留文件（`deploy/disk-retention*`、`deploy/systemd/bridge-disk-retention.service`、`deploy/cron/bridge-disk-retention.cron`、`docs/disk-retention.md`、`reports/disk-retention-*`、`reports/retention-*`）与本分支无文件重叠。7784 pipeline-wiring 已知接线面（`cmd/bridge/reconciler_owner.go`、`internal/lanelledger/pipeline.go`、`deploy/docker/compose.control.yml`、`deploy/docker/entrypoint-reconciler-owner.sh`、`deploy/docker/healthcheck-reconciler-owner.sh`、`deploy/systemd/bridge-reconciler-owner.service`、`deploy/docker/control.env.example`、`deploy/docker/containers.spec.json`、`scripts/pipeline-tables-realrows-coldstart-smoke.sh`）与本分支无文件重叠。注：执行时 `git ls-remote origin 'refs/heads/*'` 未列出名为 7783/7784 的远端分支；若它们在未推送本地改动中改了同一包文件（`materialize.go`/`queue.go`），该部分为 UNKNOWN，合并前由 keeper 再核对。 |

## 4. 冒烟证据（真实进程/真实 tick，非单测/build/vet）

### 4.1 主冒烟：生产形状（无 dispatch_id）+ 常驻 owner + 跨 tick 增长

命令：

```bash
scripts/lane-queue-no-dispatch-growth-smoke.sh
```

结果（关键输出）：

```text
fixture_work=/tmp/.pi/agent/sessions/tmp/lane-queue-no-dispatch.09Hifw
counts_after_lane1={'lanes': 1, 'lane_events': 1, 'lane_queue': 1, 'lane_bindings': 1, 'dynconc_ticks': 1, 'dynconc_state': 1, 'changes': 1, 'trains': 1, 'pipeline_events': 2}
rows_queue_after_lane1=[('lane-prodshape-1', 'lane-snapshot:lane-prodshape-1', 'lane-snapshot:lane-prodshape-1', 'legacy_mirror', 'dispatched')]
healthcheck[lane1]_rc=0
counts_after_lane2={'lanes': 2, 'lane_events': 2, 'lane_queue': 2, 'lane_bindings': 2, 'dynconc_ticks': 3, ...}
rows_queue_after_lane2=[..., ('lane-prodshape-2', 'lane-snapshot:lane-prodshape-2', ...)]
healthcheck[lane2]_rc=0
counts_after_idle_tick={'lanes': 2, 'lane_events': 2, 'lane_queue': 2, 'lane_bindings': 2, 'dynconc_ticks': 4, ...}
owner_sigterm_rc=0
reconciler-owner: starting mode=shadow ... interval=1s materialize=true pipeline=true
reconciler-owner shadow tick: ... lanes=1 ... errors=0 mode=shadow
reconciler-owner shadow tick: ... lanes=2 ... errors=0 mode=shadow
reconciler-owner shadow tick: ... lanes=2 ... errors=0 mode=shadow
RESULT=PASS lane_queue_no_dispatch_growth ticks=4
```

验证点：真实 `deploy/docker/entrypoint-reconciler-owner.sh` 常驻运行（interval=1s，未设 ONCE）；缺 dispatch ledger/legacy DB；`lane_queue` 1 → 2 跨 tick 增长；额外 idle tick 不重复；healthcheck 两次 rc=0；synthetic 未回灌 `lanes.dispatch_id/ticket_id`；SIGTERM 干净退出 rc=0；tick 日志 `errors=0`。

### 4.2 既有回归冒烟（均通过）

```bash
scripts/queue-bindings-realrows-coldstart-smoke.sh
# RESULT=PASS queue_bindings_realrows_coldstart
# owner_round_1/2 rc=0; lane_queue=1 lane_bindings=1; restart idempotent epoch=1

scripts/queue-bindings-prod-rows-deploy-smoke.sh
# RESULT=PASS queue_bindings_deploy_contract
# coldstart.on_rows PASS; escape zero_queue_bindings PASS; healthcheck fail_closed_zero_rows PASS;
# healthcheck escape_healthy_idle PASS

scripts/pipeline-tables-realrows-coldstart-smoke.sh
# RESULT=PASS pipeline_tables_realrows_coldstart
# changes/trains/pipeline_events real rows; healthcheck_rc=0; BRIDGE_OWNER_PIPELINE=0 escape=PASS

scripts/reconciler-owner-coldstart-smoke.sh
# healthcheck_rc=0; entrypoint_terminated_rc=0; lanes=1 lane_queue=1 lane_bindings=1 changes=1 trains=1 pipeline_events=2
```

补充非冒烟编译校验（只作辅助，不计入冒烟）：

```bash
go test ./internal/lanelledger ./cmd/bridge -count=1   # ok
go vet ./internal/lanelledger ./cmd/bridge             # pass
python3 scripts/validate-lifecycle-registry.py         # GREEN registry=... rows=102 ...
```

## 5. 新问题 / 残留

1. **生产验证 UNKNOWN**：执行器无生产 `bridge.db`/state 挂载，不能证明生产 `lane_queue` 已增长。需部署本分支并在生产重启 `reconciler-owner` 后观察：`bridge reconciler-owner status -db ... -json` 的 `counts.lane_queue>=1`、`fresh=true`、healthcheck rc=0；在此之前生产健康状态仍按 UNKNOWN 记，不报 PASS。
2. **合成行保留前缀**：`lane_queue` 中新增的 `lane-snapshot:<laneID>` 是 owner 从真实 `lanes` 派生的 snapshot 行（`authority=legacy_mirror`），已从 `QueueEntriesFromUnified` 排除，避免进入 lane 回灌/dispatch plan。若后续有外部 SQL 消费者直接把 `lane_queue` 全表当作可派发票据，应排除该保留前缀；目前仓库内 `lanelledger` 读取路径已过滤。
3. **共享工作区并发污染（环境）**：执行期间 `/work/bridge` 工作树在 03:00 被其他并发会话/恢复流程覆盖出 92 个无关修改（并一度覆盖本分支已编辑文件）；为避免把无关改动带入提交，本次在独立 git worktree `/tmp/bridge-lanequeue-wt` 从同一基线完成提交。推送内容仅包含本报告列出的文件。
