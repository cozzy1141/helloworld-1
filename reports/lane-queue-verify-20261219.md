# lane-queue 只读核查报告（2026-12-19）

状态：**CHECKPOINT（非最终）**。只读核查，未修改生产代码，未部署，未连接生产 codeg，未做真实 lane 派发。
标记：`LANE-QUEUE-VERIFY-CHECKPOINT`（最终完成标记将在最终提交写入 `LANE-QUEUE-VERIFY-DONE`）。

## 0. 门禁与基线

- 工作副本：隔离临时 clone（`/tmp/lane-qverify-*`，未触碰原 `/work/bridge` 的未跟踪 `.pi/mcp.json`）。
- 门禁偏差（记录而非静默通过）：
  - 预期 hostname `hcss-ecs-47d5`；实际容器 hostname 为 `1bf6412c9aef`。该门禁记为 **UNKNOWN/偏差**，未据此声称生产同构。
  - `/work` 存在；`/` 可用空间约 102G。
- 真值基线：`origin/main` = `9e5fba8`（`9e5fba8638b73503afca37e5c48ae944168c5c5c`，2026-12-19 00:18:13 +0800，Merge PR #37）。
  - 原 `/work/bridge` 检出的 `main` 为 `b4ce142`，落后 `origin/main` 8 个提交；报告以 `origin/main` 为准，并记录该漂移。
  - `origin/beta` = `3e87197`；与 `origin/main` 分叉约 8 / 253。
- 环境限制：容器内无 `codeg` 可执行文件、无 `~/.codeg` / `settings.json` 生产配置、无 `scripts/codeg_sessions.py`；真实 codeg/agent spawn、真实会话文件和在线状态端点无法在本机验证，相关项必须标 UNKNOWN。

## 1. 实际代码与分支血缘

### 1.1 分支血缘与合并冲突模拟

| 分支 | HEAD | merge-base | 相对 `origin/main` | 与 `origin/main` merge-tree 模拟 | 内容摘要 |
| --- | --- | --- | --- | --- | --- |
| `origin/feat/lane-queue-live-20261217` | `6bd50c2` | `4376919a7c4c` | +2 / -38 | rc=0，无冲突，tree `c6d5556…` | 仅 `cmd/bridge/laneq_live_test.go` (+87) 与 `docs/lane-queue-mvp-20261216.md` (+79)，本身不是实现分支 |
| `origin/fix/lane-queue-db-missing-20261218` | `c67b2d2` | `4c29f4071923` | +2 / -25 | rc=0，无冲突，tree `bad3b0e9…` | 修缺库只读/统一视图：`internal/dash/*`、`internal/lanequeue/{store,unified}*`、报告，共 297+/10-；未进入 `main` |
| `origin/fix/bridge-lane-queue-mvp-20261216` | `2e8a0af` | — | 已含于 main/beta（0 ahead） | — | MVP 初版 |
| `origin/fix/bridge-lane-queue-mvp-v2-20261216` | `96f93fc` | — | 已含于 main/beta（0 ahead） | — | v2 验收护栏 |
| `origin/fix/lane-queue-pause-rollback-20261216` | `0ad122b` | — | 已含于 main/beta（0 ahead） | — | pause/resume 回滚 |
| `origin/fix/bridge-lane-queue-internal-20261216` | `0cbf0ab` | — | +1 / -371 | — | 仅报告分支 |
| `64ef9ae` | — | — | 仅在 beta，不在 main | — | 未合入 main |

结论：两个尚未进入 `main` 的候选分支都可文本无冲突模拟合并；剩余风险是语义/接口和运行时行为，不是冲突。

### 1.2 `origin/main` 上的实现范围

- 核心：`internal/lanequeue/{store.go 2286, dispatcher.go 993, control.go 485, unified.go 182, export.go 119}` 及测试。
- CLI：`cmd/bridge/laneq.go`（607 行），在 `cmd/bridge/main.go:74` 接入 `bridge laneq`；`cmd/bridge/main.go:168` 声明 `BRIDGE_TASKS`；`dash.go` 的 `-lane-queue`（默认 `lanequeue.DefaultPath()`）、`db.go` 的 `import-laneq`、`backtest.go` 的 `-requests`、`tasks.go` 的 `dispatch show`、`snapshot.go`。
- 只读面板/快照：`internal/dash` 的 keeper/snapshot、`internal/keepersnap`、`internal/laneinbox`。
- 文档与报告：`docs/lane-queue-mvp-20261216.md`、多份 `docs/lane-queue-*` / `docs/keeper-integration-*` 与 `reports/lane-queue-*`。

### 1.3 Schema、状态机、护栏与失败语义

- SQLite 队列（`modernc.org/sqlite`，纯 Go，`CGO_ENABLED=0` 可构建）：WAL、`busy_timeout`、`_txlock=immediate`；默认 `~/.local/state/bridge/lane-queue.db`（0600，父目录 0700）；自动建库/建表；`schema_version=2` 增加 `ticket_deps` 规范化依赖表，旧库兼容。
- 状态机：`queued -> granted -> dispatched -> completed`；重试回 `queued`；拒绝/耗尽 → `failed`；超时/可能已送达/5xx/408/账本已有 started 的过期 → `unknown`；操作取消 → `cancelled`；TTL → `expired`。`unknown` 不自动重试。
- 默认值：`DefaultMaxDepth=26`（硬顶 512）、`DefaultTTL=45m`、`DefaultGrantLease=2m`、`DefaultDispatchedTTL=45m`、`DefaultMaxAttempts=5`、`DefaultRetryBackoff=5s`、批量默认 64。
- 槽位护栏（`control.go`）：`DefaultTargetSlots=13`、`DefaultHardMaxSlots=18`、`DefaultMinSlots=8`、`DefaultRefillRate=30s`；`SlotPolicy.Normalize/Effective` 将 target/hardmax/min/desired 钳制在 `[8,18]`。meta 键：`slot_target, slot_hard_max, slot_min, slot_desired, queue_paused, pause_reason, pause_at_ms, refill_pending, refill_requested_at_ms, last_refill_at_ms, refill_deferred_req`。
- 事件：`dispatched`, `done`/回执相关事件、`slot_policy_changed`, `queue_paused`, `queue_resumed`, `refill_triggered`, `refill_deferred`, `inbox_wake_refill_requested` 等；`Complete` 写入 done 触发补位。
- 失败分类（`dispatcher.go`）：2xx 接受并容忍非 JSON 正文；429 `RateLimitError` 读 `Retry-After`；408/5xx/超时/连接重置/EOF → `ErrDispatchUnknown`；其余 4xx → `ErrDispatchRejected`；DNS/拒绝连接/证书等确定未送达错误可回队；`serve` 启动前 `Dispatcher.Check()` fail-closed。
- 依赖 join：入队时 DFS 环检测；只有全部 `depends_on` 进入 `completed` 才 ready；失败/取消不级联；运行期不可改依赖。
- 已知边界（仓库文档自述）：账本 `dispatch.Claim` 写失败为 fail-open（只记 warning 后继续派发）；`dispatched` 无回执默认 45m 转 unknown；`Complete` 只更新队列票据，不写 receipt；队列深度只统计 `queued`；仓库内没有控制面 HTTP dispatch 接收端。

### 1.4 Owner 进程、启动接线与 live flags/env

- 代码中的 owner 是 `bridge laneq serve`：单实例锁 `<queue>.serve.lock`（第二个进程退出 2）；先读 `-db`/`-ledger`/`-config`/`-dispatch-url`，在 claim 任何票据之前调用 `HTTPDispatcher.Check()`；缺 URL 或缺 token 时失败并以退出码 2 拒绝启动（不静默本地回退）。
- `main.go` 已接线子命令与 dash 只读接线；`deploy/{docker,cron,systemd}` 中未发现 `laneq` wiring（运维侧是否另有外部启动未在仓库内体现，记 UNKNOWN）。
- 主要 flags/env：
  - 通用：`-db`（`BRIDGE_LANE_QUEUE`/`BRIDGE_STATE_DIR` 默认路径）、`-unified-db`、`-ledger`（默认 `~/.local/state/bridge/dispatches.jsonl`）、`-max-depth`、`-max-backtest-depth`、`-max-attempts`、`-json`、`-quiet`。
  - enqueue：`-dispatch-id`、`-agent`、`-dir`、`-prompt`/`-prompt-file`/`-prompt-ref`、`-model`、`-priority`、`-est-mb`、`-backend`、`-ttl`/`-deadline`、`-task-class`、`-env-tier`（env `BRIDGE_ENV_TIER`）、`-lane-id`（env `BRIDGE_LANE_ID`）、`-depends-on`（可重复/逗号分隔）。
  - serve：`-once`、`-interval 3s`、`-dispatch-url`（env `BRIDGE_LANE_DISPATCH_URL`）、`-dispatch-token-env`（默认 `BRIDGE_LANE_DISPATCH_TOKEN`）、`-dispatch-timeout 15s`、`-grant-lease`、`-retry-backoff`、`-max-batch`、`-dispatched-ttl`、`-config`、`-inbox-root`（默认 lane inbox）`-inbox-watermark`、`-inbox-debounce 60s`。
  - 其它：`bridge laneq inbox-wake [-poll] [-json] [-inbox-root] [-inbox-watermark] [-inbox-debounce]`，默认只读 `Peek`；`-poll` 才推进水位。`dash` 只读 `-lane-queue`；`snapshot` 只读。
- 初步核查：仓库内未见 `deploy` 中实际常驻启动 `laneq serve`；owner 是否已在生产运行只能标 UNKNOWN（不能从仓库证明）。

## 2. 实际派发路径（待最终核查）

- 待补充：真实 `HTTPDispatcher` 调用链、模型选择（当前据既有事实依赖临时改写 `settings.json`，需最终对照）、repo/folder/workdir 绑定、dispatch 锁、幂等、30s 间隔与 spawn 验证、`/tmp/dispatch-lock-<project>`。
- 初步已确认：`laneq enqueue -model` 把 `Model` 存在票据（`store.EnqueueRequest.Model`），`Engine.Tick` 将 `t.Model` 传入 `lanequeue.Request.Model`，`HTTPDispatcher` payload 透传 `model`；但 `cmd/acp-remote` 当前派发入口不接受 `--model`，模型选择仍靠共享 `~/.claude/settings.json` 改写（需最终引用证据）。

## 3. 结算检测与存活/取消/僵尸处理（待最终核查）

- 待补充：inbox 轮询/事件、transcript 双快照、codeg 状态不可靠、静默长度/僵尸/取消处理、inflight 与实际 live-session 账本差异。
- 初步已确认：`internal/laneinbox` 是唯一仓库内 wake 信号，只 done/blocked 唤醒，首轮只建基线，水位原子推进，`Peek` 只读；`keepersnap` 只 stat/目录扫描，不读转录内容；`session_reconcile.go` 明确独立观测、不相加、缺失不按 0；`transcriptFreshAfter=15m` 且 `.jsonl.gz` 归档不计数。

## 4. 与当前 `main` 的距离与依赖接口（待最终核查）

- `origin/main` 已前移到 `9e5fba8`，原工作副本 `b4ce142` 过时。
- 待补充：两个候选分支的具体依赖接口差异、是否可无修改合入，以及 `cmd/acp-remote`/`internal/dispatch`/`internal/dash` 的耦合点。

## 5. 实测验证（进行中，最终替换为完整结果）

已执行（在隔离 clone，不接触生产）：

- `CGO_ENABLED=0 go build ./cmd/bridge` → **rc=0**。
- `go test -count=1 ./internal/lanequeue ./cmd/bridge ./internal/dash ./internal/laneinbox ./internal/keepersnap ./internal/dispatch ./internal/sessionclient` → **rc=1**（仅 `cmd/bridge` 的 `TestRelayEntrypointFailsLoudWhenPolicyDirUnreadable` 3 个子测试失败：容器权限/`sh: cannot open ... Permission denied`，与 lane queue 无关；`internal/lanequeue` 等其余包、`internal/dash`、`internal/laneinbox`、`internal/keepersnap`、`internal/dispatch`、`internal/sessionclient` 均 ok）。
- 临时 fake HTTP 端点 CLI smoke（`/tmp/laneq-smoke-*`，无生产连接）已跑第一轮：`enqueue` A/B 后第 3 张满队 `rc=3`；`serve -once` 派发 A，ledger 写 started+accepted；`serve` 无端点/无 token 时 `rc=2` fail-closed；`complete A` 后立刻 `serve -once` 出现 **`free_slots=0`、未补位 B**，并观察到 `colab-inflight.json` 仍有 A 的在途预留（TTL 60s），`Complete` 未释放该预留。该现象已作为新问题候选记录，最终会补充完整重跑与结论。
- 另观察到 `serve -once` 的 30s rate-limit/pause/resume 链路待用足够等待时间重跑确认（初轮因 TTL 未过，B 尚未派发，后续 `complete B` 因而报 queued 不可 complete）。

### 5.1 初步 PASS/FAIL/UNKNOWN 表（最终会补齐）

| 项 | 状态 | 证据摘要 |
| --- | --- | --- |
| 1 代码/分支/schema/启动接线 | PASS（有限定） | 分支与 main 关系已核，合并模拟无冲突；构建 rc=0；owner 仅仓库内 `laneq serve`，部署 wiring 未见且生产是否运行 UNKNOWN |
| 2 实际派发路径 | UNKNOWN（部分静态已核） | HTTP 2xx/429/4xx/5xx 分类与幂等头代码已核；真实 codeg/agent spawn 无法在本容器验证；`--model` 链路存在缺口待最终确认 |
| 3 结算检测 | UNKNOWN | inbox/keepersnap/session_reconcile 静态可核；真实 codeg 状态、转录双快照/僵尸/取消处理无运行环境验证 |
| 4 与 main 距离/依赖 | PASS（合并模拟）/ 待补接口影响 | 无文本冲突；淘汰分支与 main 的语义依赖待最终写清 |
| 5 实测 smoke | FAIL（发现候选缺陷） | 构建成功；定向测试除环境权限测试外通过；CLI smoke 暴露 Complete 不释放在途预留，补位被 60s TTL 卡住 |

## 新问题（滚动记录，最终整合）

1. **[高] `Complete` 不释放 `RouterCapacity` 的持久化 inflight 预留，短于 60s 的 done→refill 实际无法补位**：`Engine.Tick` 在派发前 `ReserveInflight`，成功派发后未在 `Complete` 路径调用 `ReleaseInflight`；预留 TTL 为 `DefaultInflightTTL=60s`，而队列宣称的 done 补位窗口/30s 限速均短于该 TTL。CLI fake-endpoint smoke 中 `complete smoke-A` 后立即 `serve -once` 得到 `free_slots=0`、`attempted=0`、`refill_triggered=true`，`colab-inflight.json` 仍有未过期预留。影响：真实单槽位后端在任务完成后至少约 60s 才能接受下一位，违反“60s 内补位”验收语义，并可能消耗一次 refill trigger 而不派发。待最终复核并给出最小修复方向。
2. **[环境] 定向测试中 `TestRelayEntrypointFailsLoudWhenPolicyDirUnreadable` 失败**：容器以 root 运行但无法打开 chmod 后的脚本（`Permission denied`），与本队列无关；最终报告注明不作为 lane queue 失败。

## 最终待完成

- 补全第 2/3/4 项证据与 PASS/FAIL/UNKNOWN 表。
- 重跑完整 smoke（处理 60s TTL，记录确切退出码/输出）并保留原始输出位置。
- 给出 A/B/C 裁决、三个最硬理由、下一步清单、新问题定级、`LANE-QUEUE-VERIFY-DONE` 标记与分支头。
