# Lane interrupt S0-R2 结算

- lane / 分支：`feat/lane-interrupt-s0-r2-20261223`
- marker：`LANE-INTERRUPT-S0-R2-DONE`
- 仓库：`bridge`
- 基线：`origin/beta` @ `fff788b0`
- 代码头（本文档提交前）：`4d0fe012c`
- 隔离工作区：会话专属 `/tmp` 子目录（双 URL origin 直连 fetch；pushurl 走 broker）
- 状态：已结算待合（只推本分支，合入 beta 后才算完成）
- 设计冻结：S0 契约冻结至 2026-12-24 01:00；本 lane 不扩设计、不改验收脚本。

## 1. 结论

S0 冻结契约（心跳 + 双快照判活、七分类、停长 SLA、claim/requeue 最小闭环）在
beta 上已由 S1/S2 落地，冻结验收脚本 `pass=19 fail=0 rc=0`。本 lane 重新做
fail-first 复核，并在真实跑第二遍 reconcile 时发现并修复一个 requeue 闭环缺陷：

- queue mirror 每轮把已 `dispatching` 的 requeued lane 重新登记为 `queued`；
- `dispatching -> queued` 是非法迁移，每轮追加一条
  `lane_events(kind='illegal_transition')`，无界增长；
- ticket 一直 `queued`，lane 却无法回到可 claim 的 `queued`，闭环未闭合。

修复：`queued` 是初始态，状态机没有任何回到 `queued` 的迁移，因此
`register()` 把非 queued lane 的 queued 镜像当作良性滞后忽略，不再报
`ErrTransition`、不再写非法迁移事件。不新增状态、不改状态机。

## 2. 改动与登记面清单

### registry / env / schema

- **无**。理由：未新增或修改 registry 项、环境变量、DB schema/migration、
  CLI flag 或 API 字段；复用既有 `lanes.evidence_json`、`lane_queue`、
  `lane_events`。

### 代码面

| 文件 | 变更 |
| --- | --- |
| `internal/lanelledger/store.go` | `register()`：`target==queued` 且 lane 已非 queued 时视为镜像滞后，不执行迁移、不记录 `illegal_transition`。 |
| `internal/lanelledger/interrupt_s0_r2_test.go` | 新增 fail-first 回归 `TestInterruptS0R2QueueMirrorDoesNotDemoteRequeuedLane`；新增双快照判活回归 `TestInterruptS0R2DualSnapshotLiveness`（等快照=stall_zombie、增长=live、窗口内心跳不中断）。 |

### 与在飞支冲突面

检查以下在飞支对 `internal/lanelledger/{store,reconcile,claim}.go` 的改动，均为
0 个提交，**无重叠**：

- `fix/lane-queue-enable-r2-20261223`
- `fix/lane-queue-true-scheduling-20261222`
- `feat/lane-queue-live-20261217`
- `fix/task-tracking-s0-rates-r2-20261223`

验收脚本 `scripts/acceptance/lane-interrupt-rootfix-20261222/` 未修改。

## 3. fail-first 证据（先红后绿）

### 3.1 停长夹具（冻结验收脚本，未改）

红：基线 `5cdc51b0` 构建的二进制 + 本分支验收脚本（脚本未改）：

```bash
go build -o "$SESS/bridge-prefix-final" ./cmd/bridge   # worktree @ 5cdc51b0
python3 scripts/acceptance/lane-interrupt-rootfix-20261222/acceptance.py \
  --bin "$SESS/bridge-prefix-final"
# RED_RC=1
FAIL  class.stall_zombie    expected=stall_zombie got='zombie' reason=no transcript/heartbeat for 2h0m1.67s (zombie>=30m0s)
FAIL  disposition.stall_zombie row.action=None row.at=None events=0 payload_action=None
FAIL  class.repetition / gateway_504_429 / oversize / lease_migration_terminal / spawn_no_ext
FAIL  requeue.spawn_no_ext  no queued lane_queue row
FAIL  claim.first / claim.second_409  flag provided but not defined: -owner
FAIL  dash.interrupt_reconciliation  missing interrupt_reconciliation
SUMMARY pass=1 fail=13 overall=FAIL rc=1
```

绿：本分支头二进制：

```bash
python3 scripts/acceptance/lane-interrupt-rootfix-20261222/acceptance.py \
  --bin "$SESS/bridge-r2-final"
# GREEN_RC=0
PASS  class.stall_zombie    lane=lane-stall-zombie class=stall_zombie
PASS  disposition.stall_zombie action=abandon events=1 at=1798036345623
PASS  requeue.spawn_no_ext  lane_queue queued rows=1
PASS  claim.first http_status=200 token_present=True
PASS  claim.second_409 http_status=409 error=lane_already_claimed
PASS  dash.reconciled expected=true got=True
SUMMARY pass=19 fail=0 overall=PASS rc=0
```

### 3.2 新增单测 fail-first（本分支修复前/后）

```text
# 修复前
go test ./internal/lanelledger -run TestInterruptS0R2QueueMirrorDoesNotDemoteRequeuedLane -count=1 -v
    interrupt_s0_r2_test.go:65: pass 2: queue mirror produced 1 illegal_transition events
--- FAIL
# 修复后
--- PASS: TestInterruptS0R2QueueMirrorDoesNotDemoteRequeuedLane (0.29s)
```

## 4. 冒烟（真实二进制 / 真实 CLI / 真实 DB / HTTP）

- 模块：`cmd/bridge` + `internal/lanelledger` + `internal/dash`。
- 关键路径：真实调用 `bridge lane-ledger register`、`scan`、
  `reconcile-lanes -json`，真实启动 `bridge dash` 并请求
  `GET /api/lane-ledger`；真实 SQLite 行（`lane_queue`、`lane_events`、
  `lanes.evidence_json`）与真实 claim 200/409。
- 确切命令与 rc：见 3.1（`GREEN_RC=0`，`RED_RC=1`）。
- 冷启 canary：验收在 `mkdtemp` 空目录冷启真实二进制 + dash（空 DB 建表、
  空 inbox/transcript），即空目录真起，非仅 unit/build。
- 整树：

```text
go build ./... && go vet ./...
FULL_BUILD_VET_OK

go test ./internal/lanelledger ./internal/lanequeue ./internal/bridgedb -count=1
ok  github.com/stickland1101/bridge/internal/lanelledger  61.709s
ok  github.com/stickland1101/bridge/internal/lanequeue    69.209s
ok  github.com/stickland1101/bridge/internal/bridgedb    158.414s

go test ./internal/dash -run TestLaneLedger -count=1
ok  github.com/stickland1101/bridge/internal/dash  5.567s
```

## 5. 全流程资源清单与生命周期

| 资源 | 生命周期 | 异常形态覆盖 / 不适用理由 |
| --- | --- | --- |
| `bridge` 二进制 | build → run → exit | 不存在：验收 rc=2 setup fail；旧版：基线二进制对照（3.1 红）；坏/半完成：build 失败即 rc=2；权限错：不可执行 rc=127 由脚本 run() 覆盖；并发启动：每进程独立临时目录 |
| `bridge.db`（SQLite） | create → schema → write → read → close | 不存在：冷启新建（canary）；空：空账本接口 200 空态有既有测试；旧版：既有 schema 迁移；半完成：reconcile 幂等（本 lane 二次运行验证）；坏：SQL error 计入 `res.Errors`；权限错：Open 报错；盘满：隔离临时目录；并发：`WithTx` + writer lock |
| transcript 文件 | 写入 → stat/tail → 分类 | 不存在：`spawn_no_ext`；空/旧：停长夹具；超长：`oversize` >10MiB；重复：`repetition`；截断/坏行：tail 解析容错；双快照：等快照=停长、增长=live |
| lane-inbox | mkdir → 写入 blocked 事件 → 消费 | 不存在/空：路径缺失按空处理；半完成：事件幂等；权限错：错误计入 `res.Errors` |
| dash HTTP | 启动 → GET → 终止 | 并发启动：`free_port()` 每次唯一；坏配置：`backends.json` 最小化；超时：12s 截止后 terminate/kill |
| claim 行 | 不存在 → queued → claimed | 不存在：ErrNotFound；已 claim：异 owner 409；终态：409 `lane_terminal`；同 owner：幂等 200 |

## 6. 新问题

- `internal/dash` 全包并发跑时 `TestTwoPassiveDashboardsLeaveStateUntouched`
  一次在 30.81s 失败；单独复跑 PASS（27.0s），`TestLaneLedger` PASS。
  本 lane 改动仅 `internal/lanelledger`，暂判为时序 flake，非阻塞，待观察。
  本会话未提供 `lane_notify` 工具，故无法即时发 milestone，已在此结算记录。

## 7. 分支头自核

```bash
git ls-remote origin refs/heads/feat/lane-interrupt-s0-r2-20261223
# 代码头推送后：4d0fe012cfaa9ca2ba1526591bdac5926011b662
# 本结算提交推送后再执行一次，远程头应与本地 HEAD 一致。
```
