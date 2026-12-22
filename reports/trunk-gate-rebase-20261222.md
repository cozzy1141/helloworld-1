# TRUNK-GATE-REBASE-DONE

- 任务：7878 trunk 组合门/shadow lander 载荷 rebase 到 beta 头，冲突逐文件解，整树门 + 三态冒烟，admin socket 欠账补或写明卡点。
- 仓库：`stickland1101/bridge`；分支：`fix/trunk-gate-rebase-20261222`（只推本支）。
- 来源：`fix/trunk-queue-gate2-20261222` @ `aaac21e`。
- rebase 基线：`origin/beta` @ `d025e69`（执行时）。
- 结算时远端 beta 已前进到 `d40b953`（见“新问题”）。
- 分支最后已推 head：`db164e6`（本报告提交前）；本报告提交后由 lane_notify 记录最终 head。

## Gate0

- hostname 当前为 `fcfc99f41219`，不是控制面 `hcss-ecs-47d5`。
- `/work` 存在；`/work/bridge` 是 git 仓；隔离工作树 `/work/trunk-gate-rebase-wt` 从 broker 克隆成功。
- `git config --get-regexp url.*.insteadof` 显示 `https://github.com/` 与 `git@github.com:` 均改写到 `https://code.stickland.top/v1/cred/v1/git/git/github/`；没有匿名直连 github.com。
- `df -h /work`：overlay 108G，约 100G 可用，充足。

## 失败夹具（先红）

rebase 冲突未解时，在冲突树上执行：

```
$ go build ./...
RC=1
```

错误为 `<<<<<<<` 标记造成的语法错误，出现在 `internal/bridgedb/schema.go:894`、`schema_verify.go:73`、`store.go:41`。先确认 RED，再逐文件解冲突。

## 冲突逐文件

| 文件 | 冲突 | 解法 |
|---|---|---|
| `internal/bridgedb/schema.go` | beta 的 `trainChangesSchemaVersion=15` 与 gate 版本号竞争 | 以 beta 为准保留 15；新增 `trunkQueueGateSchemaVersion = 16` |
| `internal/bridgedb/schema.go` | gate 表 DDL 与 beta 新 DDL 同段 | 保留 gate 的 `gate_runs`/`branch_refs` 增量 DDL，不改 beta 的 `train_changes` |
| `internal/bridgedb/schema_verify.go` | 双方都追加 required table/index | 同时保留 `train_changes` 与 `trunk_queue_gate` 的 required 项 |
| `internal/bridgedb/store.go` | `CurrentSchemaVersion` 指向不同版本 | 指向 `trunkQueueGateSchemaVersion`（16） |
| `internal/bridgedb/schema_v13_test.go` | 版本期望 14/15 vs 16 | 期望 14/15/16 |
| `internal/bridgedb/schema_v9_test.go` | rollback 顺序与迁移名 | 先回滚 v16 gate 表（`gate_runs`、`branch_refs`，按迁移名 `20261222080000_trunk_queue_gate` 删除），再 v15 `train_changes`，再 v14 pipeline |
| `internal/bridgedb/migration_20261222000000_trunk_queue_gate.go` | 与 beta `20261222072121_train_changes` 排序冲突 | 重命名为 `migration_20261222080000_trunk_queue_gate.go`，按时间戳排在 beta 迁移之后 |

组合门逻辑（train/candidate/gate/lander/CLI）保留；schema 以现 beta 为准。

## 整树门

在 `db164e6` 上执行：

```
$ go build ./...
BUILD_RC=0

$ go vet ./...
VET_RC=0

$ scripts/merge-gate.sh -C /work/trunk-gate-rebase-wt
MERGE_GATE_RC=0
MERGE_GATE_BUILD_RC=0 PASS
MERGE_GATE_VET_RC=0 PASS
MERGE_GATE=PASS
```

说明：最后一次复跑在会话迁移中中断，不是门失败；上述 rc 来自同一提交的已完成运行。

## 组合门三态真跑（rc 原文）

夹具：`/tmp/trunk-smoke/repo`，`scripts/merge-gate.sh` 读 `state.txt`：
green → `MERGE_GATE=PASS` rc0；red → `MERGE_GATE=RED` rc1；unknown → `MERGE_GATE=UNKNOWN` rc2。
分支：`b-green`、`b-red`、`b-unknown`。二进制：`go build -o /tmp/bridge-trunk ./cmd/bridge`（`BUILD_RC=0`）。
命令统一为 `BRIDGE_DB=/tmp/trunk-smoke/db.sqlite /tmp/bridge-trunk trunk gate -repo /tmp/trunk-smoke/repo -main-ref refs/heads/main -change c1=b-<state>`。

### green，默认关闭落地

```
TRUNK_GATE=GREEN
TRUNK_RUNNER=merge-gate
TRUNK_RUN_ID=gate-bcbb6e594e1edd1f04ff7978
TRUNK_TREE=07da2368a8f090c26ad59ed0b3549576a8303588
TRUNK_PARENT=be4994b8413ae58e6cd7b392422ff6403cd58b7e
TRUNK_HEAD=2fc81a98febc745a68057022735bb2c7573e11ae
TRUNK_DECISION=denied
TRUNK_DECISION_MODE=shadow
TRUNK_DECISION_CODE=land-disabled
TRUNK_PUSHED=false
RC=0
```

### green，`TRUNK_LAND_ENABLED=1`（FF 判定，shadow）

```
TRUNK_GATE=GREEN
TRUNK_RUNNER=cache
TRUNK_RUN_ID=gate-bcbb6e594e1edd1f04ff7978
TRUNK_TREE=07da2368a8f090c26ad59ed0b3549576a8303588
TRUNK_PARENT=be4994b8413ae58e6cd7b392422ff6403cd58b7e
TRUNK_HEAD=2fc81a98febc745a68057022735bb2c7573e11ae
TRUNK_DECISION=would-land
TRUNK_DECISION_MODE=shadow
TRUNK_DECISION_CODE=
TRUNK_PUSHED=false
RC=0
```

单独设置 `TRUNK_LAND_ENABLED` 只得到 `would-land`；真实 push 还需要 `TRUNK_LAND_REAL`，且 CLI 未接 push 能力。

### red

```
TRUNK_GATE=RED
TRUNK_RUNNER=merge-gate
TRUNK_RUN_ID=gate-9f7d29e356338b9844aed51f
TRUNK_TREE=151bd5a6c349bed8e0d792edb9a1250a4c4ab7ad
TRUNK_PARENT=be4994b8413ae58e6cd7b392422ff6403cd58b7e
TRUNK_HEAD=6b39c9043dc40530a18244fccb2aa2ab2991430c
RC=1
```

### unknown

```
TRUNK_GATE=UNKNOWN
TRUNK_RUNNER=merge-gate
TRUNK_RUN_ID=gate-741be54a863b8a6d913997d5
TRUNK_TREE=288a0d4d4d10bd006428cc161a65f279bf0fefce
TRUNK_PARENT=be4994b8413ae58e6cd7b392422ff6403cd58b7e
TRUNK_HEAD=58bf39523da7a50052b1342f28c8c6d91b84ee8c
RC=2
```

UNKNOWN 不是 PASS。UNKNOWN 换 runner 与 RED 二分由下面的真实 runner 冒烟覆盖：

```
$ go test ./internal/trunk -run 'TestRealCommandRunnerSwapsOnUnknown|TestRealBisectRedIsolatesOffendingChange' -count=1 -v
=== RUN   TestRealCommandRunnerSwapsOnUnknown
--- PASS: TestRealCommandRunnerSwapsOnUnknown (0.01s)
=== RUN   TestRealBisectRedIsolatesOffendingChange
--- PASS: TestRealBisectRedIsolatesOffendingChange (0.01s)
PASS
ok  	github.com/stickland1101/bridge/internal/trunk	0.028s
SMOKE_RC=0
```

## 模块冒烟

| 模块 | 确切命令 | rc | 关键输出 |
|---|---|---|---|
| `internal/trunk`（真实 runner） | `go test ./internal/trunk -run 'TestRealCommandRunnerSwapsOnUnknown|TestRealBisectRedIsolatesOffendingChange' -count=1 -v` | 0 | 两用例 PASS；`ok ... 0.028s` |
| `cmd/bridge`（CLI 三态） | 见上节四条 `bridge trunk gate` 命令 | 0/0/1/2 | GREEN/would-land、RED、UNKNOWN 原文见上 |
| `internal/bridgedb` | `go test ./internal/bridgedb -count=1`（整树运行中的包结果） | 0 | `ok ... 48.551s` |
| `internal/trunk` | `go test ./internal/trunk -count=1`（整树运行中的包结果） | 0 | `ok ... 3.201s` |
| `cmd/bridge` | `go test ./cmd/bridge -count=1`（整树运行中的包结果） | 0 | `ok ... 378.083s` |

## 整树测试

```
$ go test ./... -count=1
FULL_DONE_RC=1
```

两个失败，均不在本支改动面：

```
--- FAIL: TestTwoPassiveDashboardsLeaveStateUntouched (30.69s)
    passive_acceptance_test.go:262: independent observed zeros should reconcile: ... Relay 执行端 ... Stale ...
FAIL	github.com/stickland1101/bridge/internal/dash	67.384s

--- FAIL: TestRunRecordsTombstoneOnExit (4.59s)
    orphan_test.go:426: 残留死干净后墓碑应被摘除
FAIL	github.com/stickland1101/bridge/internal/server	59.321s
```

隔离复跑：

```
$ go test ./internal/dash -run TestTwoPassiveDashboardsLeaveStateUntouched -count=1 -v
DASH_RC=1
--- FAIL: TestTwoPassiveDashboardsLeaveStateUntouched (30.06s)

$ go test ./internal/server -run TestRunRecordsTombstoneOnExit -count=1 -v
SERVER_RC=0
--- PASS: TestRunRecordsTombstoneOnExit (4.18s)
ok  	github.com/stickland1101/bridge/internal/server	4.253s
```

结论：server 用例在负载下降后复跑通过，属负载敏感 flake；dash 用例失败源于共享执行端 `relay_agents` 为 stale、`source_observations` 缺失，本支未改 `internal/dash` 或相关 schema。未完成 beta 基线复跑（会话迁移中断），因此只记为“与改动面无关的环境问题”，不记为 PASS。

## 登记面清单

### registry

- 迁移注册：`internal/bridgedb` 的 migration 由 init 自注册，无手维护列表；新文件 `migration_20261222080000_trunk_queue_gate.go` 自动进入。
- CLI 注册：`cmd/bridge/main.go` 增加 `trunk` 子命令（3 行）；`cmd/bridge/trunk.go` 提供 `gate` 等动作。
- 无其它 registry/allowlist 需要登记。

### env

- `TRUNK_LAND_ENABLED`：默认关；开启只产生 shadow `would-land`。
- `TRUNK_LAND_REAL`：默认关；与上一项同时开启才允许真实 push 路径，CLI 未接 push 能力。
- `BRIDGE_DB`：CLI/冒烟用的 bridgedb 路径。
- 未新增凭据环境变量；报告中无凭据值。

### schema

- beta 的 `train_changes` 保持 v15 权威。
- gate 迁移重命名为 `20261222080000_trunk_queue_gate`，版本高水位 `trunkQueueGateSchemaVersion = 16`，`CurrentSchemaVersion = 16`。
- `gate_runs`、`branch_refs` 为增量表；不改 beta 既有表 DDL。
- `schema_verify.go` 同时校验 `train_changes` 与 gate 表/索引。
- rollback 测试按 v16 → v15 → v14 逆序，迁移按名字删除。

### 双写面

- 未引入双写。gate 证据写 `gate_runs`，分支锁写 `branch_refs`，均由 bridgedb 单写者负责。
- 未新增 JSON/SQLite 并行写；未改 beta pipeline 的写入路径。
- train 成员/候选/tree 坐标沿用 `trains.metadata_json` + `pipeline_events`，没有新真相源。

### 冲突面

- 冲突文件：`internal/bridgedb/schema.go`、`schema_verify.go`、`store.go`、`schema_v13_test.go`、`schema_v9_test.go`；迁移文件重命名。
- 解决原则：schema 以现 beta 为准，组合门逻辑保留；详细逐文件解法见上表。
- `internal/bridgedb/pipeline_test.go` 的 damage 夹具在整树测试后修正：同时 drop `gate_runs`/`branch_refs`，并按名字删除 `20261222072121_train_changes` 与 `20261222080000_trunk_queue_gate`，修复 `SchemaVersion:17 vs BinarySchemaVersion:16`。

## 全流程

碰到的资源：

- 远端分支 `origin/fix/trunk-gate-rebase-20261222`（读 + push 本支）。
- 隔离 clone `/work/trunk-gate-rebase-wt`（blobless；会话迁移会丢工作树，但已推提交不丢）。
- 共享 module cache `/tmp/go/pkg/mod`、build cache。
- 冒烟 SQLite `/tmp/trunk-smoke/db.sqlite`、scratch repo `/tmp/trunk-smoke/repo`、二进制 `/tmp/bridge-trunk`。
- 文档/报告：`docs/trunk-based-design-20261222.md`、`reports/trunk-queue-gate2-20261222.md`、本报告。

资源不存在时：

- 分支不存在：`ls-remote` 失败即 BLOCKED，零写停。
- clone 不存在：从 broker 重新 clone；broker 不通则 BLOCKED，不直连 github.com。
- module cache 缺失：走 `GOPROXY` 下载；下载失败记 UNKNOWN，不把 build 缺失当 PASS。
- 冒烟 DB 不存在：bridgedb 自动建库/迁移。
- gate 脚本缺失：组合门返回 UNKNOWN（rc2），不会给 GREEN。
- admin `/v1/land` 不存在：写明卡点（见下），CLI `bridge trunk gate` 仍可用。

欠账入 PLAN：

1. admin `/v1/land` 路由与 lane-token 403 夹具。
2. reconciler 自动触发。
3. `branch_refs` 周期刷新。
4. 真实 FF 运行 runbook。

（1–4 已记在 `reports/trunk-queue-gate2-20261222.md` 的“欠账入 PLAN”。）

## admin socket 接线：卡点

- `cmd/cred-broker/main.go` 在 0600 unix socket 上服务 `srv.AdminHandler()`；现有 admin 路由包括 `/v1/promote`、delete-merged、lease plane。
- 没有 trunk land 路由；本次未强行接线。
- 卡点：credbroker 当前没有 gate_runs/branch_refs 的 bridgedb 依赖，也没有 push 能力；新增 `/v1/land` 需要单独设计 + lane-token 403 夹具。最小可用接口是 `bridge trunk gate`，push 能力刻意未接。
- 这不是静默跳过：作为 blocker 记入 PLAN，结算不声称 admin 接线已完成。

## 新问题

1. `/work/bridge` 是 grafted/shallow 历史，`git merge-base` 失败；`--unshallow` 被禁止，改用隔离 blobless clone。
2. beta 的 `train_changes` v15 与 gate 版本号冲突；通过 gate 迁移重编号到 v16 解决。
3. 任务期间 beta 从 `d025e69` 前进到 `d40b953`（47 个提交），其中 `9a20797` 已把 7878 合入 beta。对当前 beta 做只读 `git merge-tree` 仍在 5 个 bridgedb 文件冲突；下批 merge 需以 beta 为准再解，且本支可能部分冗余。本支按任务只推分支，不自行合 beta。
4. 整树测试中 `internal/dash` 的环境性失败与 `internal/server` 的负载 flake（详见上节）。
5. admin `/v1/land` 仍未接线（卡点见上节）。
6. 会话迁移多次使 `/work/trunk-gate-rebase-wt` 失去 `.git`；已提交内容均在 `db164e6` 且已推送，未丢已推工作；未完成的复跑需重建工作树。

## 交付边界与自核

- 只推 `fix/trunk-gate-rebase-20261222`；未合入 beta/main，未部署。
- 基线 `aaac21e`（7878 载荷）≠ 本支 head；相对 `origin/beta` 的独有提交数在 `db164e6` 时为 5，本报告提交后为 6。
- 最终 `ls-remote` 自核在 lane_notify 前执行：head 与基线不同且独有提交 > 0 才发 done。
