# 分支管理 C（重派）结算：命名封闭集 + 事件时间 SLA

- 任务：`fix/branch-naming-sla-r2-20261222`，marker `BRANCH-SLA-R2-DONE`
- repo：`bridge`；baseline：`main@7b63ea2e`
- 工作分支：`fix/branch-naming-sla-r2-20261222`
- checkpoint：
  - `f92371a8` checkpoint(branch-naming-sla-r2): naming closed-set classifier（段1）
  - `2e63469a` checkpoint(branch-naming-sla-r2): event-time SLA, shadow tables, CLI（段2）
- 性质：shadow-only；零删除；不改 broker/keeper/dash 生产行为；功能全部在 bridge 内，无外部脚本。

## Gate0

- hostname `976713a28241`，不是控制面 `hcss-ecs-47d5`：通过。
- `/work` 存在；`/work/bridge` 是 git checkout；`origin` 经 `url.*.insteadOf` 指向 `code.stickland.top` 的 bridge 仓库；overlay 盘 108G、可用 106G：通过。
- 凭据只经 capability broker；本结算不记录任何凭据。

## 段1：命名封闭集

实现：`internal/branchpolicy/name.go`（纯判定）+ `internal/branchpolicy/name_test.go`。

- 输入 branch 名，输出 `{type,slug,date,valid,legacy,reason}`。
- 格式 `type/slug-YYYYMMDD[-rN]`。
- 闭集：`fix/feat/cleanup/docs`；`data` 仅 okx；`train-candidate` 仅 system。
- `investigate/report/audit/probe` 废止；`merge/integrate` 为 legacy，标 deprecated。
- `main/beta/crawl*/backup*` 单独识别为 protected。
- 复用 `branchcleanup.ValidBranchName` 作为唯一字符规则，不复制规则。

## 段2：事件时间 SLA

实现：

- `internal/branchsla/sla.go`：纯判定模块。时钟取 `branch_events` 事件时刻（create/merged/docs-filed/delete/recreate），不是入库时刻。
- `internal/branchlifecycle/events.go`：事件类型闭集的单一定义，SLA 与 DB 共用。
- `internal/bridgedb/migration_20261222071242_branch_events_sla.go`：shadow、append-only 表 `branch_events`、`branch_sla_metrics` 及索引。
- `internal/bridgedb/branch_events.go`：追加/查询 API；事件与判定均不可更新，重复写入幂等，同 key 不同内容返回 `ErrConflict`。
- `cmd/bridge/branch_policy.go`：`bridge branch classify`、`bridge branch sla`；`-record` 只写 shadow 表。

判定语义：

- 待合入队：`>2h` warn，`>6h` P0；恰好 2h/6h 不越界。
- 已合未删：`>2h` overdue；恰好 2h 仍为 `ok/merged-awaiting-delete`。
- docs 入账未删：`>2h` overdue；恰好 2h 仍为 `ok/docs-filed-awaiting-delete`。
- 在飞：`>24h` zombie-candidate；恰好 24h 仍为 P0。
- 同名 `recreate`（或 delete 后 create）重新起算，不继承旧支龄。
- 事件缺失、时间戳缺失、锚点在未来：UNKNOWN，不判 0，不误报 PASS。

## 冒烟：真实启动判定 CLI

构建：

```text
$ go build -o /tmp/bsla-r2/bridge ./cmd/bridge
# 成功（共享主机并发编译下约 78s）
```

SLA 每组命令等价于：

```text
$ /tmp/bsla-r2/bridge branch sla -branch fix/topic-20261222 <ARGS>
$ echo rc=$?
```

其中 fixture 文件：

```text
create.jsonl      create@2026-12-22T00:00:00Z
merged.jsonl      create@00:00, merged@01:00
docs.jsonl        create@00:00, docs-filed@00:00
rebuild.jsonl     create@00:00, merged@01:00, delete@02:00, recreate@10:00
empty.jsonl       （空）
missing_at.jsonl  create（无 at 字段）
future.jsonl      create@01:00
```

完整输出原文：

```text
### classify canonical
fix/topic-20261222: type=fix slug=topic date=20261222 valid=true legacy=false reason=ok
feat/x-20261222-r2: type=feat slug=x date=20261222 valid=true legacy=false reason=ok
cleanup/x-20261222: type=cleanup slug=x date=20261222 valid=true legacy=false reason=ok
docs/x-20261222: type=docs slug=x date=20261222 valid=true legacy=false reason=ok
rc=0
### classify abolished
investigate/x-20261222: type=investigate slug=x date=20261222 valid=false legacy=true reason=legacy-deprecated
report/x-20261222: type=report slug=x date=20261222 valid=false legacy=true reason=legacy-deprecated
audit/x-20261222: type=audit slug=x date=20261222 valid=false legacy=true reason=legacy-deprecated
probe/x-20261222: type=probe slug=x date=20261222 valid=false legacy=true reason=legacy-deprecated
rc=3
### classify legacy
merge/x-20261222: type=merge slug=x date=20261222 valid=false legacy=true reason=legacy-deprecated
integrate/x-20261222: type=integrate slug=x date=20261222 valid=false legacy=true reason=legacy-deprecated
rc=3
### classify protected
main: type=protected slug=main date= valid=true legacy=false reason=protected-main
beta: type=protected slug=beta date= valid=true legacy=false reason=protected-beta
crawl/foo: type=protected slug=crawl/foo date= valid=true legacy=false reason=protected-crawl
backup/foo: type=protected slug=backup/foo date= valid=true legacy=false reason=protected-backup
rc=0
### classify format errors
fix/topic: type=fix slug= date= valid=false legacy=false reason=invalid-missing-date
Fix/topic-20261222: type= slug= date= valid=false legacy=false reason=invalid-uppercase
fix/a/b-20261222: type= slug= date= valid=false legacy=false reason=invalid-multi-slash
rc=3
### classify repo scope (bridge)
data/x-20261222: type=data slug=x date=20261222 valid=false legacy=false reason=invalid-repo-scope
train-candidate/x-20261222: type=train-candidate slug=x date=20261222 valid=false legacy=false reason=invalid-repo-scope
rc=3
### classify repo scope (okx data)
data/x-20261222: type=data slug=x date=20261222 valid=true legacy=false reason=ok
rc=0
### classify repo scope (system train-candidate)
train-candidate/x-20261222: type=train-candidate slug=x date=20261222 valid=true legacy=false reason=ok
rc=0
### -events create.jsonl -now 2026-12-22T02:00:00Z
branch: fix/topic-20261222
state: pending
reason: pending-under-2h
anchor: create at 2026-12-22T00:00:00Z (source fixture)
age: 2h0m0s
events: 1
rc=0
### -events create.jsonl -now 2026-12-22T02:00:01Z
branch: fix/topic-20261222
state: warn
reason: pending-over-2h
anchor: create at 2026-12-22T00:00:00Z (source fixture)
age: 2h0m1s
events: 1
rc=10
### -events create.jsonl -now 2026-12-22T06:00:00Z
branch: fix/topic-20261222
state: warn
reason: pending-over-2h
anchor: create at 2026-12-22T00:00:00Z (source fixture)
age: 6h0m0s
events: 1
rc=10
### -events create.jsonl -now 2026-12-22T06:00:01Z
branch: fix/topic-20261222
state: p0
reason: pending-over-6h
anchor: create at 2026-12-22T00:00:00Z (source fixture)
age: 6h0m1s
events: 1
rc=11
### -events create.jsonl -now 2026-12-23T00:00:00Z
branch: fix/topic-20261222
state: p0
reason: pending-over-6h
anchor: create at 2026-12-22T00:00:00Z (source fixture)
age: 24h0m0s
events: 1
rc=11
### -events create.jsonl -now 2026-12-23T00:00:01Z
branch: fix/topic-20261222
state: zombie-candidate
reason: inflight-over-24h
anchor: create at 2026-12-22T00:00:00Z (source fixture)
age: 24h0m1s
events: 1
rc=13
### -events merged.jsonl -now 2026-12-22T03:00:00Z
branch: fix/topic-20261222
state: ok
reason: merged-awaiting-delete
anchor: merged at 2026-12-22T01:00:00Z (source fixture)
age: 2h0m0s
events: 2
rc=0
### -events merged.jsonl -now 2026-12-22T03:00:01Z
branch: fix/topic-20261222
state: overdue
reason: merged-not-deleted-over-2h
anchor: merged at 2026-12-22T01:00:00Z (source fixture)
age: 2h0m1s
events: 2
rc=12
### -events docs.jsonl -now 2026-12-22T02:00:00Z
branch: fix/topic-20261222
state: ok
reason: docs-filed-awaiting-delete
anchor: docs-filed at 2026-12-22T00:00:00Z (source fixture)
age: 2h0m0s
events: 2
rc=0
### -events docs.jsonl -now 2026-12-22T02:00:01Z
branch: fix/topic-20261222
state: overdue
reason: docs-filed-not-deleted-over-2h
anchor: docs-filed at 2026-12-22T00:00:00Z (source fixture)
age: 2h0m1s
events: 2
rc=12
### -events rebuild.jsonl -now 2026-12-22T12:00:00Z
branch: fix/topic-20261222
state: pending
reason: pending-under-2h
anchor: recreate at 2026-12-22T10:00:00Z (source fixture)
age: 2h0m0s
events: 4
rc=0
### -events empty.jsonl -now 2026-12-22T12:00:00Z
branch: fix/topic-20261222
state: unknown
reason: no-events
age: unknown
events: 0
rc=14
### -events missing_at.jsonl -now 2026-12-22T12:00:00Z
branch: fix/topic-20261222
state: unknown
reason: missing-event-time
age: unknown
events: 0
rc=14
### -events future.jsonl -now 2026-12-22T00:00:00Z
branch: fix/topic-20261222
state: unknown
reason: future-anchor-event
anchor: create at 2026-12-22T01:00:00Z (source fixture)
age: unknown
events: 1
rc=14
```

Shadow DB 真写入（临时库，两次调用验证 append-only 幂等）：

```text
$ /tmp/bsla-r2/bridge branch sla -branch fix/topic-20261222 -events merged.jsonl -now 2026-12-22T03:00:01Z -record -db /tmp/bsla-r2/shadow.db
recorded: db=/tmp/bsla-r2/shadow.db events=2 inserted=2 metric_inserted=true
branch: fix/topic-20261222
state: overdue
reason: merged-not-deleted-over-2h
anchor: merged at 2026-12-22T01:00:00Z (source fixture)
age: 2h0m1s
events: 2
rc=12

$ /tmp/bsla-r2/bridge branch sla -branch fix/topic-20261222 -events merged.jsonl -now 2026-12-22T03:00:01Z -record -db /tmp/bsla-r2/shadow.db
recorded: db=/tmp/bsla-r2/shadow.db events=2 inserted=0 metric_inserted=false
branch: fix/topic-20261222
state: overdue
reason: merged-not-deleted-over-2h
anchor: merged at 2026-12-22T01:00:00Z (source fixture)
age: 2h0m1s
events: 2
rc=12
```

## 测试

```text
$ go test ./internal/branchlifecycle ./internal/branchsla ./internal/branchpolicy
?   github.com/stickland1101/bridge/internal/branchlifecycle  [no test files]
ok  github.com/stickland1101/bridge/internal/branchsla       0.056s
ok  github.com/stickland1101/bridge/internal/branchpolicy    0.052s

$ go test ./internal/bridgedb
ok  github.com/stickland1101/bridge/internal/bridgedb        75.415s

$ go test ./cmd/bridge -run 'TestBranch(Classify|SLA)CLI' -count=1 -v
--- PASS: TestBranchClassifyCLI
--- PASS: TestBranchSLACLIExitCodes（含 exactly_2h / 2h+1s / 6h+1s / exactly_24h / 24h+1s / merged_overdue / rebuild_resets / missing_events_unknown）
PASS
ok  github.com/stickland1101/bridge/cmd/bridge 0.294s
```

未完成：`go test ./cmd/bridge` 全量套件在共享主机高并发编译下多次超时；本次改动相关的定向测试、`go build ./cmd/bridge` 与 `internal/bridgedb` 全量测试均通过。

## 登记面清单

| 面 | 本支状态 | 说明 |
|---|---|---|
| registry | 已登记 | `internal/bridgedb` 通过 migration 文件 `init()` 注册 timestamp migration `20261222071242_branch_events_sla`；无外部 registry。 |
| env | 无新增 | 不新增/不读取环境变量；现有 `BRIDGE_*` 行为不变。 |
| schema | 已新增 | `branch_events`、`branch_sla_metrics` + 6 个索引；`branchEventsSchemaVersion=15`；`CurrentSchemaVersion=15`；`requiredSchemaTables`/`requiredSchemaIndexes` 已登记；`schema_v13_test`、`schema_v9_test` 回滚顺序已同步。 |
| 双写面 | 无生产双写 | 生产 broker/keeper/dash 不写不读；只有显式 `bridge branch sla -record` 追加 shadow 行。事件表目前没有生产 producer。 |
| 与 7856 冲突面 | 需合并前对账 | 7856 也叫 `branch_events`。本支列：`event_id,event_key,repo,branch,head_sha,kind,event_at_ms,event_source,payload_json,recorded_at_ms`。若 7856 用 `id/head/ts` 等不同列名，`CREATE TABLE IF NOT EXISTS` 不会合并两种形状，必须出对账 migration 后再双写。`kind` 的 CHECK 闭集若 7856 扩展新类型，也需 migration。 |
| 与 7857 冲突面 | 表名不撞、语义重叠 | 并行 7857 lane 的 migration `20261222072330_branch_metrics` 建 `branch_metrics`；本支是 `branch_sla_metrics`。两者都存 state/reason/anchor/age，合入时需决定唯一指标表或显式视图。两个分支都可能把 `CurrentSchemaVersion` 设为 15；ledger 会动态分配 15/16，但常量与 `schema_*_test` 必须在合并后统一 bump，不能各自假定 15。 |
| 命名规则冲突面 | 已复用 | 字符规则复用 `branchcleanup.ValidBranchName`；未复制第二份。 |

## keeper-instructions patch 文本（不修改本地文件）

仓内/本机未找到 `keeper-instructions` 文件（`docs/keeper-integration-internal-20261216.md` 说明 keeper 在 Muse 侧、仓内无实现）。因此给出可直接 `git apply` 的新增条文 patch，供控制面同步；本支不写该文件。

```diff
diff --git a/docs/keeper-instructions-branch-naming-sla.md b/docs/keeper-instructions-branch-naming-sla.md
new file mode 100644
--- /dev/null
+++ b/docs/keeper-instructions-branch-naming-sla.md
@@ -0,0 +1,23 @@
+# Branch naming and SLA (keeper rules)
+
+Lane branch names are a closed set:
+
+- Canonical: `fix/<slug>-YYYYMMDD`, `feat/<slug>-YYYYMMDD`, `cleanup/<slug>-YYYYMMDD`, `docs/<slug>-YYYYMMDD`, optional `-rN` revision suffix.
+- Repo-scoped: `data/*` only in `okx`; `train-candidate/*` only in the `system` repo.
+- Protected: `main`, `beta`, `crawl/*`, `backup/*` (never lane names, never deleted by lane cleanup).
+- Legacy: `merge/*`, `integrate/*` are recognized but deprecated; do not create new ones.
+- Abolished: `investigate/*`, `report/*`, `audit/*`, `probe/*`; do not create or dispatch them.
+
+SLA clock is the branch event time in `branch_events`, never ingestion time:
+
+- Pending merge: warn after 2h, P0 after 6h.
+- Merged but not deleted: overdue after 2h.
+- Docs filed but not deleted: overdue after 2h.
+- In flight: zombie-candidate after 24h.
+- A same-name `recreate` (or `create` after `delete`) restarts the SLA; never inherit the old life's age.
+- Missing events or missing event timestamps are UNKNOWN, not zero and not PASS.
+
+Determination is shadow-only in this phase: `bridge branch classify` and
+`bridge branch sla` report; `-record` appends to `branch_events` /
+`branch_sla_metrics`. No keeper rule may delete a branch from these verdicts
+until a separate deletion authority is granted.
```

## 全流程段：触达资源与缺失行为

| 资源 | 本次触达 | 缺失时会怎样 |
|---|---|---|
| 隔离 worktree `/work/branch-sla-r2-1f14712d` | 会话迁移后丢失，已从远端 `f92371a8` 重建 | 若再次缺失：`git worktree add` 从已推分支恢复；未提交内容只能从会话记录/快照恢复。 |
| 远端分支 `fix/branch-naming-sla-r2-20261222` | 推了 2 个 checkpoint | 若远端不存在，本任务无法结算；必须重新推送。 |
| shadow DB 表 | 仅临时 smoke DB | 表缺失：migration 自动建；DB 不可写：`-record` rc=1，判定本身仍可无 DB 运行；事件缺失：UNKNOWN rc=14。 |
| `branch_events` 生产 producer | 未接 | 没有事件就没有 SLA 结论（UNKNOWN），不会误报 PASS；后续需 broker/keeper 接入。 |
| keeper-instructions | 本机不存在 | 只给 patch 文本，不改本地文件；同步由控制面完成。 |
| 生产 broker/keeper/dash | 未改 | 行为不变；本支无删除路径。 |
| 凭据 | 仅 capability broker 的 push 能力 | 本结算不记录、不复制任何凭据。 |

## PLAN 债务

仓内未找到 `PLAN` 文件，因此债务记录在此结算，供控制面 PLAN 收纳：

1. **7856/7857 表对账**：合并前确认 `branch_events` 的列名/类型/事件类型闭集；确认 `branch_metrics` 与 `branch_sla_metrics` 是否合并为唯一指标表或建视图；之后才允许双写。
2. **schema 常量合并**：本支与 7857 都可能声明 `CurrentSchemaVersion=15`；合并后按 ledger 实际 high-water 统一 bump，并同步 `schema_v13_test` 等版本断言。
3. **生产事件接入**：`branch_events` 目前只有 CLI 写入；需要 broker/keeper/dash 的 create/merged/docs-filed/delete/recreate 事件 producer，且 timestamp source 必须可审计。
4. **keeper 条文同步**：应用上方 patch，或在 Muse 侧 keeper-instructions 中合入同义条文；本支没有该文件。
5. **删除权威**：SLA 只判定，不删除；若将来接自动清理，需独立 capability/审计/保护支校验，不复用本 shadow 路径直接删。
6. **会话迁移韧性**：本次 gateway 错误导致隔离 worktree 丢失；checkpoint 节奏避免了更大损失。建议控制面快照覆盖非主 worktree，或要求每段完成即推送。
7. **repo 作用域收紧**：`bridge branch classify` 在 `-repo` 为空时不强制 `data`/`train-candidate` 的仓库作用域（库函数文档已说明）；若 CLI 要严格模式，后续加 `-repo` 必填或 `-strict-repo`。

## 新问题

1. **会话迁移丢失隔离 worktree**：旧租约传输中断后，`/work/branch-sla-r2-1f14712d` 不在恢复清单；段2 未提交文件丢失。已按本会话记录重建并重新推送 `2e63469a`。未再次发生。
2. **并行 lane 的 schema 版本碰撞**：同机 `/work/bridge-metrics-r2` 正在加入 `20261222072330_branch_metrics`，其版本常量很可能也是 15。见 PLAN 债务 1/2。
3. **无 keeper-instructions 文件**：只能交付 patch 文本，无法本地同步。

## 最终核验

- 分支：`fix/branch-naming-sla-r2-20261222`
- baseline：`7b63ea2e`
- 远端 head（结算提交前）：`2e63469a`
- 唯一提交数：`git rev-list --count 7b63ea2e..2e63469a` = 2
- marker：`BRANCH-SLA-R2-DONE`
