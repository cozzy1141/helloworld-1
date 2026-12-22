# lane_queue 真调度（owner 单写者）

分支：`fix/lane-queue-true-scheduling-20261222`
Marker：`LANE-QUEUE-SCHEDULING-DONE`
状态：默认关闭（`BRIDGE_OWNER_SCHEDULE=off`），本分支不切流、不部署。

## 1. 状态机与权威

owner 在 `lane_queue` 上推进：

```
queued --claim(token+lease)--> granted --dispatch--> dispatched --terminal--> completed/failed
   ^                              |                         |
   +---- lease 过期回收/退避 -----+-------------------------+
```

- `claim_token` 只在 claim 的返回值里出现；DB 只存 SHA-256（`claim_token_hash`）。
- claim 递增 `epoch`；lease 回收再递增一次 `epoch`，旧 worker 的 heartbeat/complete 会被 `ErrStaleEpoch` 拒绝。
- lease 过期后：`attempts < max_attempts` -> `queued` + 指数退避（`not_before_at`）；否则 `failed`。
- `priority` 由既有索引 `(priority DESC, enqueued_at ASC, ticket_id ASC)` 决定。
- `owner_instance_id` 是稳定的单写者身份（`reconciler-owner:<hostname>`），不用 PID，避免每次 tick 换 owner 导致无法推进。
- `backend`/`payload_json.external_id` 由 dispatch ledger 的真实 started 事件填入，不猜。

## 2. authority 口径（7788 mirror 行迁移）

- `legacy_mirror` 是旧 laneq SQLite / dispatch ledger / lanes 的**只读投影**，不是第二套 admission authority；scheduler 绝不直接 claim 它。
- 迁移是单向、逐行、可审计的 `legacy_mirror -> native`（`AdoptLaneMirror`），只改 `authority`，不动 `ticket_id`/`dispatch_id`/`priority`/`attempts`/时间戳，不删行。
- 只有 `state='queued'`、无 `claim_token_hash`、无 `lease_expires_at`、未过期、非 `lane-snapshot:` 投影的行才可迁移。
- 已有 claim/lease/terminal 的行保持原 authority，绝不被 mirror upsert 覆盖（既有 `ON CONFLICT ... WHERE authority=excluded.authority` 继续生效）。
- 迁移前后 `COUNT(*)` 必须相等；smoke 以 6 行验证。

## 3. 三段切流与出口

| 阶段 | flag | 写入 | 退出/升级条件 |
|---|---|---|---|
| off | `BRIDGE_OWNER_SCHEDULE=off`（默认） | 无 | 保持默认；需要显式开启 |
| shadow | `shadow` | 只写 would-* JSONL，不写 `lane_queue` | `ready >= 6`，连续 tick 的 would-claim 与真实 claim 选择一致，且零 native/claim/lease 增量 |
| single | `single` + `BRIDGE_OWNER_SCHEDULE_PROJECT=bridge` | 只对单项目 | 24h 无 reclaim 风暴、`completed > 0`、ready 池不低于 6，再进 full |
| full | `full` | 所有项目 | 全量；保留 kill switch |

- `ready` = native 非终态票（queued/granted/dispatched）+ 可迁移 mirror queued 票；`>= 6` 才允许 adopt/claim。
- kill switch：`BRIDGE_OWNER_SCHEDULE_KILL=1`（或 `-schedule-kill`）无条件压回 off。
- shadow 的出口是显式的：不满足上面的证据条件就不升级；没有“一直 shadow 也算完成”。

## 4. 登记面清单

### schema
- 本分支**零 DDL**：复用 `lane_queue` 既有列（`priority/attempts/epoch/claim_token_hash/owner_instance_id/backend/lease_expires_at/not_before_at/...`）和既有 queued 索引。
- shadow 账本是文件（JSONL，0600），不是表。
- 后续可选：为 `lease_expires_at` 增加 partial index；当前按 2563 行规模不必要，若行数上量再走迁移。

### registry（切流时由 keeper 登记，本分支不抢改在飞的 registry 文件）
- `owner-schedule-shadow`：shadow，默认关，出口见 §3。
- `owner-schedule-real`：single/full，默认关，kill switch `BRIDGE_OWNER_SCHEDULE_KILL`。
- `lane-mirror-adopt`：单向迁移，退出条件为 native 队列成为唯一 admission。

### env / flags
| env | flag | 默认 |
|---|---|---|
| `BRIDGE_OWNER_SCHEDULE` | `-schedule-mode` | `off` |
| `BRIDGE_OWNER_SCHEDULE_KILL` | `-schedule-kill` | `false` |
| `BRIDGE_OWNER_SCHEDULE_PROJECT` | `-schedule-project` | 空；single 必填 |
| `BRIDGE_OWNER_SCHEDULE_READY_MIN` | `-schedule-ready-min` | `6` |
| `BRIDGE_OWNER_SCHEDULE_LEASE` | `-schedule-lease` | `2m` |
| `BRIDGE_OWNER_SCHEDULE_BACKOFF` | `-schedule-backoff` | `5s` |
| `BRIDGE_OWNER_SCHEDULE_BACKOFF_MAX` | `-schedule-backoff-max` | `5m` |
| `BRIDGE_OWNER_SCHEDULE_BATCH` | `-schedule-batch` | `0`（不限） |
| `BRIDGE_OWNER_SCHEDULE_SHADOW_LEDGER` | `-schedule-shadow-ledger` | `<db dir>/lane-schedule-shadow.jsonl`（shadow） |
| `BRIDGE_OWNER_SCHEDULE_ADOPT` | `-schedule-adopt-mirrors` | `true`（仅 real 阶段生效） |

### 双写与镜像退出
- 旧 laneq SQLite 仍是权威写入端；owner 只做 `lane_queue` mirror/迁移，不改旧队列。
- `lane-snapshot:` 行是 lanes 的展示投影，不是可 claim 票；dash 读侧继续读 `lanes` 表。
- lanes 投影退出日期：**2026-12-31**。若 dash 读侧尚未切换或 native 队列未连续 14 天稳定，显式延期并登记，不静默保留。
- 旧队列 -> native 的 dual-write 退出：完成后由 keeper 把 enqueue 指向 native；本分支不切。

### 冲突面
- 7859 trunk merge queue：本分支复用其 `ClaimLane/CompleteLane/epoch` 语义，不复制模块；冲突高发文件 `internal/bridgedb/store.go`、`cmd/bridge/*`。
- 7856-7858 / 7849：涉及 lane/queue/dispatch 的文件；本分支新增文件为主，合入时以 `git rebase` 单支解决，不 merge beta。
- 6240：旧队列不能原样启用；本分支只做 authority 受限的单向迁移。
- 7788：mirror authority 口径见 §2，不丢行。

## 5. 给 keeper 的切流步骤

1. 保持 `off` 部署本分支；先跑 shadow，收集 would-* 与零写入证据。
2. 确认 `ready >= 6` 且 shadow 的 would-claim 顺序与真实 claim 选择一致。
3. 单项目：`BRIDGE_OWNER_SCHEDULE=single BRIDGE_OWNER_SCHEDULE_PROJECT=bridge`，观察 24h。
4. 全量：`BRIDGE_OWNER_SCHEDULE=full`；保留 `BRIDGE_OWNER_SCHEDULE_KILL=1` 一键回 off。
5. 任一 reclaim 风暴、claim 饥饿、owner/backend 为空即回 off；不要删除行，靠 epoch/authority 审计。
