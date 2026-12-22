# lane_queue 真调度（owner 单写者）20261222

分支：`fix/lane-queue-true-scheduling-20261222`
Marker：`LANE-QUEUE-SCHEDULING-DONE`
基线：`main@29099487`（开工时 `7b63ea2`，任务期间 main 前进；本支不 rebase 到 beta、不 merge beta）
仓库：`bridge`（仅推本支；不部署）

## 0. 结论

owner 现在有一套**默认关闭**的 `lane_queue` 状态机：

```
queued --claim(token+lease)--> granted --dispatch--> dispatched --completed/failed
   ^                              |                         |
   +---- lease 过期回收/退避 -----+-------------------------+
```

- 真 claim：`claim_token` 只回给调用方，DB 存 SHA-256；`attempts`、`epoch`、`granted_at`、`lease_expires_at`、`owner_instance_id` 真填。
- lease 过期：`attempts < max_attempts` 回 `queued` + 指数退避；否则 `failed`。回收递增 `epoch`，旧 token 不能 heartbeat/complete。
- dispatch/complete：由真实 dispatch ledger 的 `started`/`receipt` 事件驱动，`backend`/`external_id` 从事件填入。
- 三段：`off`（默认）-> `shadow`（只记 would-*，不写 `lane_queue`）-> `single`（单项目）-> `full`；`ready >= 6` 才允许 adopt/claim；kill switch 无条件回 off。
- 旧队列**没有原样启用**：`legacy_mirror` 永不被直接 claim，只做逐行、单向、可审计的 `legacy_mirror -> native` 迁移，且不删行、不改 identity。

## 1. Gate0

| 检查 | 结果 |
|---|---|
| hostname 非控制面 `hcss-ecs-47d5` | `6dfac419b1f4`，PASS |
| `/work` 存在且目标仓是 git 仓 | `/work/bridge`，`git rev-parse --is-inside-work-tree` = true |
| remote 经 `insteadOf` 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`；`github.com`/`git@github.com:` 均 rewrite 到 broker |
| df 充足 | `/work` overlay 108G，约 104G 可用（5% used） |

未匿名直连 `github.com`，未在日志/报告/提交中出现凭据值。

## 2. 6240 / 旧队列

仓内指针：`reports/laneq-inflight-ledger-20261219.md:6`

```
上游核查：6240 报告 `fix/lane-queue-verify-20261219@d314e62` 的 §5.2/§7.1/§7.2（只读单文件，未整树 checkout）
```

6240 的结论（任务给定并在本支执行）：**旧队列不能原样启用**。因此本支没有把 `laneq serve` 指向 `lane_queue`，也没有 claim `legacy_mirror`；只新增 authority 受限的迁移和 native claim。

## 3. 代码地图

| 文件 | 作用 |
|---|---|
| `internal/bridgedb/lane_schedule.go` | `ClaimLaneIn`、`ReclaimLaneLeasesIn`、`AdoptLaneMirror`、`MarkLaneDispatchedOwned`、`CompleteLaneOwned`、shadow 只读查询、退避公式 |
| `internal/bridgedb/store.go` | `ClaimLane`/`CompleteLaneFenced` 收敛到同一实现，新增 `ClaimLaneIn` 与 owner 侧 helper |
| `internal/lanelledger/scheduler.go` | 三段 gate、shadow would-*、项目过滤、ledger 驱动的 dispatch/complete |
| `internal/lanelledger/reconcile.go` | `Schedule` 选项/结果，物化后运行 |
| `cmd/bridge/reconciler_owner.go` | flags/env 接线、tick 摘要 |
| `internal/laneqsink/lock.go` | `WorkdirsForProject`（复用既有 project 映射，不猜前缀） |
| `scripts/lane-queue-true-scheduling-smoke.sh` | 真二进制临时 DB 冒烟 |

复用而非复制：claim/lease/epoch 仍在 `bridgedb` 同一模块；project 映射仍在 `laneqsink`；没有新建第二套队列。

## 4. authority 口径与 7788 mirror 行

- `legacy_mirror` = 旧 laneq SQLite / dispatch ledger / lanes 的只读投影，不是第二套 admission authority。
- 迁移只允许：`state='queued'`、`claim_token_hash=''`、`lease_expires_at=0`、未过期、非 `lane-snapshot:`。
- 迁移只改 `authority` 为 `native`，保留 `ticket_id`/`dispatch_id`/`priority`/`attempts`/时间戳；**不删行**。
- 已有 claim/lease/terminal 的 mirror 行不会被迁移；mirror upsert 的 `WHERE authority=excluded.authority` 继续防止 native 行被覆盖。
- 冒烟中 6 行迁移前后 `COUNT(*)=6`，identity 不变。

## 5. 三段、gate、kill switch

| 阶段 | 默认 | 行为 | 出口 |
|---|---|---|---|
| `off` | 是 | 不 adopt/claim/reclaim | 显式开启 |
| `shadow` | 否 | 只写 would-adopt/claim/reclaim/dispatch/complete JSONL | `ready>=6`、would-claim 与真实选择一致、连续 tick 零 native/claim/lease 增量 |
| `single` | 否 | 只处理 `BRIDGE_OWNER_SCHEDULE_PROJECT` | 24h 无 reclaim 风暴、completed>0、ready 池>=6 |
| `full` | 否 | 全部项目 | 全量；kill switch 常驻 |

- `ready` = native 非终态 + 可迁移 mirror queued；`>=6` 才 adopt/claim。
- `BRIDGE_OWNER_SCHEDULE_KILL=1` / `-schedule-kill` 无条件压回 off。
- 默认 `off`，`BRIDGE_OWNER_SCHEDULE` 不设时零行为变化。

## 6. 登记面清单

| 面 | 状态 |
|---|---|
| schema | **零 DDL**。复用 `lane_queue` 既有列与 queued 索引；shadow 账本是 0600 JSONL 文件，不是表。后续可选 `lease_expires_at` partial index，当前 2563 行规模不需要。 |
| registry | 切流时登记 `owner-schedule-shadow`、`owner-schedule-real`、`lane-mirror-adopt`；本支不抢改在飞的 `docs/lifecycle-registry.md`，详见 `docs/lane-queue-true-scheduling.md` §4。 |
| env | `BRIDGE_OWNER_SCHEDULE`（off）、`BRIDGE_OWNER_SCHEDULE_KILL`、`BRIDGE_OWNER_SCHEDULE_PROJECT`、`BRIDGE_OWNER_SCHEDULE_READY_MIN=6`、`BRIDGE_OWNER_SCHEDULE_LEASE=2m`、`BRIDGE_OWNER_SCHEDULE_BACKOFF=5s`、`BRIDGE_OWNER_SCHEDULE_BACKOFF_MAX=5m`、`BRIDGE_OWNER_SCHEDULE_BATCH=0`、`BRIDGE_OWNER_SCHEDULE_SHADOW_LEDGER`、`BRIDGE_OWNER_SCHEDULE_ADOPT`。 |
| 双写 | 旧 laneq SQLite 仍是权威写端；owner 只镜像/迁移。`lane-snapshot:` 是展示投影，不是可 claim 票。lanes 投影**计划退出日期 2026-12-31**；未达条件必须显式延期，不静默保留。 |
| 冲突面 | 7859 trunk merge queue（复用 claim/lease，禁复制；冲突高发 `internal/bridgedb/store.go`、`cmd/bridge/*`）；7856-7858/7849 同区；7788 mirror authority；6240 旧队列结论。 |

## 7. 先失败夹具 -> 实现后全绿

基线 `main@29099487` 上放入本支测试，先红：

```
$ go test ./internal/bridgedb -run TestReclaimExpiredLease -count=1
# github.com/stickland1101/bridge/internal/bridgedb [github.com/stickland1101/bridge/internal/bridgedb.test]
internal/bridgedb/lane_schedule_test.go:75:21: s.ReclaimLaneLeases undefined (type *Store has no field or method ReclaimLaneLeases)
internal/bridgedb/lane_schedule_test.go:140:20: s.AdoptLaneMirror undefined (type *Store has no field or method AdoptLaneMirror)
internal/bridgedb/lane_schedule_test.go:167:14: s.MarkLaneDispatchedOwned undefined (type *Store has no field or method MarkLaneDispatchedOwned)
FAIL	github.com/stickland1101/bridge/internal/bridgedb [build failed]
```

```
$ go test ./internal/lanelledger -run TestSchedule -count=1
internal/lanelledger/scheduler_test.go:42:53: undefined: shadowEntry
internal/lanelledger/scheduler_test.go:71:16: l.RunScheduler undefined (type *Ledger has no field or method RunScheduler)
internal/lanelledger/scheduler_test.go:71:34: undefined: ScheduleOptions
FAIL	github.com/stickland1101/bridge/internal/lanelledger [build failed]
```

实现后：

```
$ go test -count=1 ./internal/bridgedb ./internal/lanelledger ./internal/laneqsink ./cmd/bridge
ok  github.com/stickland1101/bridge/internal/bridgedb     59.195s
ok  github.com/stickland1101/bridge/internal/lanelledger   16.846s
ok  github.com/stickland1101/bridge/internal/laneqsink      2.220s
ok  github.com/stickland1101/bridge/cmd/bridge            340.883s
```

覆盖：双认领竞态（恰好一个 winner）、lease 过期回收 + 旧 token 失效、attempts 退避、attempts 耗尽 failed、mirror 迁移不丢行、shadow 零写入、ready<6 不切、单项目过滤、kill switch、dispatch ledger 全链。

## 8. 冒烟（真 bridge 二进制 + 临时 DB）

脚本：`scripts/lane-queue-true-scheduling-smoke.sh`
做法：6 票经真实 `bridge laneq enqueue` 双写 mirror；真实 `bridge reconciler-owner serve -once` 跑 shadow、再跑 real tick 1/2/3；每步查 SQLite。

```
CMD[enqueue-1..6]: BRIDGE_DB_ENABLE=lane_queue BRIDGE_DB_WRITE=lane_queue bridge laneq enqueue -dispatch-id dN ...
rc[enqueue-1..6]=0
rows_after_enqueue=(6, 6, 6)

CMD[shadow]: bridge reconciler-owner serve -once ... -schedule-mode shadow -schedule-shadow-ledger ...
rc[shadow]=0
before_shadow=(6, 0, 0, 0, 0)
after_shadow=(6, 0, 0, 0, 0)
shadow_actions={'would_adopt': 6, 'would_claim': 6}

CMD[real1]: ... -schedule-mode full -schedule-ready-min 6
rc[real1]=0
rows_after_claim=(6, 6, 6, 6, 6, 6, 6)   # rows,native,granted,attempts,token,lease,owner

CMD[real2]: ... (dispatch ledger started x6)
rc[real2]=0
rows_after_dispatch=(6, 6, 6, 6)         # rows,dispatched,backend,dispatched_at

CMD[real3]: ... (dispatch ledger receipt x6)
rc[real3]=0
rows_after_complete=(6, 6, 6, 6)         # rows,completed,finished_at,attempts

RESULT=PASS lane_queue_true_scheduling tickets=6 shadow_writes=0 chain=queued->granted->dispatched->completed
```

shadow 零派发证据：`before_shadow == after_shadow`，`native=0`、`claim_token_hash` 非空=0、`lease_expires_at>0`=0、`granted/dispatched/completed`=0；只有 would-* 文件增长。

## 9. 全树门槛

- `go build ./...`：PASS（干净 worktree）。
- `go vet ./internal/bridgedb ./internal/lanelledger ./internal/laneqsink ./cmd/bridge`：PASS。
- 目标包 `go test`：见 §7。
- 全量 `go test ./...`（bed38b33，完整跑完）：87 个 ok 包；3 个失败均为环境/时序，逐项复跑通过：
  - `cmd/acp-remote TestMigrationExhaustedSuspendsAndResumesInsteadOfTerminalCancelled`：并行负载下 503/busy 超时；单跑 PASS。
  - `cmd/acp-remote TestEnvPairsForSessionTmpFallback`：harness 注入了 `TMPDIR`/`BRIDGE_SESSION_TMP`；`env -u TMPDIR -u BRIDGE_SESSION_TMP` 单跑 PASS。
  - `internal/dash TestTwoPassiveDashboardsLeaveStateUntouched`：relay-status 过期；单跑 PASS。
  - 本支触及的 `internal/bridgedb`、`internal/lanelledger`、`internal/laneqsink`、`cmd/bridge` 全绿。

## 10. 全流程（资源/缺失/债务）

- 资源：`bridge.db` 的 `lane_queue` 行（本支只迁移 authority，不删行）；shadow JSONL；owner 进程的 SQLite 写锁。没有新表、没有新常驻进程、没有新的外部连接。
- 缺失时：DB 不存在 -> owner 按既有初始化创建；dispatch ledger 不存在 -> 票停在 granted，lease 到期后按退避回 queued（不会假装 completed）；shadow 文件不存在 -> shadow 模式启动即报错（要求显式路径），不会静默无证据。
- 债务进 PLAN：`lease_expires_at` 索引、dash 读侧退出 lanes 投影、把 legacy enqueue 切到 native（keeper 执行）。
- 回滚：kill switch 或 `BRIDGE_OWNER_SCHEDULE=off`；已 claim 的票保留 lease/epoch，到期自动回收，不手工删行。

## 11. 新问题

- 会话迁移多次把工作区恢复到别的分支/快照，本地分支和未提交文件丢失；已从远端分支重新 fetch/checkout，并在独立 worktree 继续。不是代码问题，但记录以免误判“从头重做”。
- 无生产 DB 可读：任务给的 2563 行是 14:31 实测；本机没有 `bridge.db`，本报告不伪称独立复测生产行数。
- 全量套件的 3 个失败不是本支代码：§9 已给出逐项复跑结果，没有把它们写成单次全绿。

## 12. 给 keeper 的切流

1. 部署本支，保持 `BRIDGE_OWNER_SCHEDULE=off`。
2. 开 shadow，确认 `ready>=6`、would-claim 顺序一致、`lane_queue` 零 native/claim/lease 增量。
3. 单项目：`single` + `BRIDGE_OWNER_SCHEDULE_PROJECT=bridge`，观察 24h。
4. 全量：`full`；保留 `BRIDGE_OWNER_SCHEDULE_KILL=1` 一键回 off。
5. 出现 reclaim 风暴/claim 饥饿/owner/backend 空 -> 立即回 off，保留行与 epoch 供审计。

LANE-QUEUE-SCHEDULING-DONE
