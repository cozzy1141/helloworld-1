# Trunk T1 gate2：组合检查门最小机制结算

- Lane: `fix/trunk-queue-gate2-20261222`
- Branch: `fix/trunk-queue-gate2-20261222`（从 7859 checkpoint `e40d3733` 续，未合 main、未部署）
- Marker: `TRUNK-QUEUE-GATE2-DONE`
- Date: 2026-12-22 UTC

## 结论

交付了可执行的最小组合门：确定性 train 形成、短支组合候选树、整树门判定、
按 tree hash 缓存、`gate_runs`/`branch_refs` 持久化、单 owner 分支锁，以及
shadow land 判定（只记录 would-land，不推 main）。真实 `bridge` 二进制调用
真实 `scripts/merge-gate.sh` 的冒烟为 `rc=0 MERGE_GATE=PASS`。

## Gate0 正面核落点

| 检查 | 实测 | 结论 |
| --- | --- | --- |
| hostname | `f0e9b598a51b` | 不是控制面 `hcss-ecs-47d5` |
| `/work` | 存在，目标仓 `/work/bridge` 是 git 仓 | PASS |
| remote | `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git` | 走 capability broker |
| insteadOf | `https://github.com/`、`git@github.com:` -> broker（另有 cnb rewrite） | PASS |
| df | overlay 108G，107G avail（2%） | 充足 |

没有匿名直连 `github.com`；没有读取/打印/复制任何凭据。

## 先失败夹具

先写夹具再实现，初始结果为真实失败（节选）：

```
# github.com/stickland1101/bridge/internal/trunk [github.com/stickland1101/bridge/internal/trunk.test]
internal/trunk/trunk_test.go:17:15: undefined: Change
internal/trunk/trunk_test.go:18:26: undefined: ChangeQueued
...
# github.com/stickland1101/bridge/internal/bridgedb [github.com/stickland1101/bridge/internal/bridgedb.test]
internal/bridgedb/trunk_gate_test.go:12:8: undefined: TrunkGateRun
internal/bridgedb/trunk_gate_test.go:21:19: st.RecordTrunkGateRun undefined ...
FAIL
rc=1
```

实现后：

```
$ go test ./internal/trunk ./internal/bridgedb -count=1
ok   github.com/stickland1101/bridge/internal/trunk
ok   github.com/stickland1101/bridge/internal/bridgedb
rc=0
```

夹具覆盖：依赖未就绪/已落地、P0 单变更、oldest-age、batch floor、cap=0；
候选树组合/冲突/缺失 ref；ESCAPED 永不为 PASS、UNKNOWN 换 runner、RED 立即停止、
GREEN tree 缓存；bisect 只定位一个红变更；shadow 零 push、开关默认关闭、
双开关才允许 real push；tree mismatch/main advanced/非白名单/零 OID 拒绝；
`gate_runs` 不可变、`branch_refs` 单 owner 锁与 CAS。

## 实现

| 文件 | 内容 |
| --- | --- |
| `internal/trunk/trunk.go` | 状态、判定、错误、OID/环境校验 |
| `internal/trunk/train.go` | `FormTrain`：依赖就绪、稳定拓扑序、P0、batch/oldest-age、cap=0 不限 |
| `internal/trunk/candidate.go` | 隔离 index 上逐变更 `git apply --cached`，`commit-tree`，`checkout-index` 出候选树；零写源 worktree |
| `internal/trunk/gate.go` | `ClassifyGate`、`Evaluate`、tree-hash 缓存、runner 换序、`BisectRed` |
| `internal/trunk/exec_runner.go` | 真实 gate 进程执行，保留 rc/output 原文 |
| `internal/trunk/land.go` | `DecideLand`：白名单、GREEN、tree 相等、CAS、开关默认关闭、shadow 零 push |
| `internal/bridgedb/trunk_gate.go` | `gate_runs` 不可变记录/查询、`branch_refs` 观察/加锁/解锁 |
| `cmd/bridge/trunk.go` | `bridge trunk gate` / `bridge trunk form`，接入单二进制 |

`TRUNK_LAND_ENABLED` 默认关闭；即使打开，`TRUNK_LAND_REAL` 未打开时也只记录
shadow `would-land`，`TRUNK_PUSHED=false`。

## 整树门

```
$ cd /tmp/wt-trunk-gate2-20261222-a1
$ scripts/merge-gate.sh -C .
MERGE_GATE_TREE=/tmp/wt-trunk-gate2-20261222-a1
MERGE_GATE_BUILD_RC=0
MERGE_GATE_BUILD_CLASS=PASS
MERGE_GATE_VET_RC=0
MERGE_GATE_VET_CLASS=PASS
MERGE_GATE_RED_PACKETS:
(none)
MERGE_GATE=PASS
rc=0
```

`go build ./...` 与 `go vet ./...` 均为 rc=0。

## 冒烟（真 bridge 二进制 + 门判定接口真调用 + rc 原文）

构建：

```
$ go build -o /tmp/bridge-gate2-smoke/bin/bridge ./cmd/bridge
build_rc=0
$ /tmp/bridge-gate2-smoke/bin/bridge --version
bridge dev
version_rc=0
```

夹具仓：main 含可执行 `gate.sh`；`fix/a`、`fix/b` 各加一个文件；`fix/bad`
加 `bad.txt`；`fix/unknown` 加 `unknown.txt`。

GREEN（两短支组合）：

```
$ bridge trunk gate -repo .../repo -main-ref refs/heads/main -name smoke/repo \
    -change a=fix/a -change b=fix/b -gate ./gate.sh -db .../gate.db
TRUNK_GATE=GREEN
TRUNK_RUNNER=merge-gate
TRUNK_RUN_ID=gate-13844e7cc5a7b49eacc7fe00
TRUNK_TREE=31770a50d1277bca9fd82766be47b661ac673052
TRUNK_PARENT=06ceae6a4cee6391f23fc8cff887d3ca1d9caebb
TRUNK_HEAD=68e6d961c1e6c14fc075c894175ada05a8b91af5
TRUNK_DECISION=denied
TRUNK_DECISION_MODE=shadow
TRUNK_DECISION_CODE=land-disabled
TRUNK_PUSHED=false
rc=0
```

RED / UNKNOWN（真实进程退出码原样保留）：

```
$ bridge trunk gate ... -change bad=fix/bad ...
TRUNK_GATE=RED
rc=1
$ bridge trunk gate ... -change unk=fix/unknown ...
TRUNK_GATE=UNKNOWN
rc=2
```

Shadow 开关打开后同一 GREEN tree 命中缓存，并记录 would-land；main 完全未动：

```
$ TRUNK_LAND_ENABLED=1 bridge trunk gate ... -change a=fix/a -change b=fix/b ...
TRUNK_GATE=GREEN
TRUNK_RUNNER=cache
TRUNK_DECISION=would-land
TRUNK_DECISION_MODE=shadow
TRUNK_PUSHED=false
rc=0
main_before=06ceae6a4cee6391f23fc8cff887d3ca1d9caebb
main_after =06ceae6a4cee6391f23fc8cff887d3ca1d9caebb
main_unchanged=yes
```

真仓整树（真二进制直接跑 `scripts/merge-gate.sh`）：

```
$ TRUNK_LAND_ENABLED=1 bridge trunk gate -repo /tmp/wt-trunk-gate2-20261222-a1 \
    -main-ref 7b63ea2e804f7cd33510cf14e390472ca5de5f3f \
    -name stickland1101/bridge -change gate2=fix/trunk-queue-gate2-20261222 \
    -gate scripts/merge-gate.sh -db /tmp/bridge-gate2-smoke/real.db
TRUNK_GATE=GREEN
TRUNK_RUNNER=merge-gate
TRUNK_TREE=f84bdcf6504a93910765e0b555d3bdebd9926f43
TRUNK_PARENT=7b63ea2e804f7cd33510cf14e390472ca5de5f3f
TRUNK_DECISION=would-land
TRUNK_DECISION_MODE=shadow
TRUNK_PUSHED=false
rc=0
```

候选树与分支树完全一致：`git rev-parse 101fb1a5^{tree}` =
`f84bdcf6504a93910765e0b555d3bdebd9926f43`。DB 落盘证据：
`gate_runs` 有 GREEN/RED/UNKNOWN 三行（夹具）和真仓 GREEN 一行；
`branch_refs.locked_train_id` 命令结束后为空（锁已释放）。

## 登记面清单

| 面 | 写/无写 | 说明与理由 |
| --- | --- | --- |
| registry | 无写 | 本 lane 不新增注册表/发现面；`gate_runs`、`branch_refs` 是 checkpoint 已有的 additive schema，不另建 registry。 |
| env | 有写（读取） | 新增 `TRUNK_LAND_ENABLED`、`TRUNK_LAND_REAL`，默认均关闭；未改任何现有 env 默认值。 |
| schema | 无新写 | 复用 7859 checkpoint 的 v15 `20261222000000_trunk_queue_gate`（`gate_runs`/`branch_refs`）；本 lane 不改 DDL/checksum。 |
| 双写 | 无写 | 单一真相源：gate 证据只写 `gate_runs`，ref/lock 只写 `branch_refs`；不镜像到 JSON/JSONL，也不双写 legacy。 |
| 冲突面 | 无冲突 | 7860 只改 `docs/adr|investigations|rfcs`；7861 只加 `reports/trunk-flag-registry-20261222.md`；本 lane 改 `internal/trunk`、`internal/bridgedb`、`cmd/bridge`、`reports/trunk-queue-gate2-20261222.md`，路径不相交。 |
| 部署/开关 | 无写 | 不合 main、不部署、不切任何线上开关；本 lane 只推自己的分支。 |

## 全流程

资源：

- git 对象库（只读）、临时候选目录（创建后清理）、候选 index（临时）。
- SQLite 统一 DB：`gate_runs`、`branch_refs`、`schema_migrations`（bridgedb 自动建/迁移）。
- 分支锁：`branch_refs` 单 owner 行（命令内 acquire/release）。
- gate 子进程：`scripts/merge-gate.sh`（真调用）。
- 远端：只推 `fix/trunk-queue-gate2-20261222`；不推 main/beta。

资源不存在时的行为：

- 不是 git 仓 / main ref 不存在 -> `TRUNK_GATE=UNKNOWN`，退出 3（配置错误）。
- merge-base 不存在（浅历史）-> 同上，退出 3，不猜。
- gate 脚本不存在/不可执行 -> runner 返回 UNKNOWN，退出 2（不当作 PASS）。
- DB 文件不存在 -> bridgedb 创建并迁移；打不开 -> UNKNOWN，退出 2。
- 分支锁被别的 train 持有 -> UNKNOWN，退出 3，零写。
- gate RED -> 退出 1；UNKNOWN/超时 -> 退出 2。

欠账入 PLAN：

1. `credbroker` admin unix socket 的 `POST /v1/land` 路由与 lane-token 403 夹具尚未接线；本 lane 的最小接口是 `bridge trunk gate`，push 能力刻意未接入。
2. reconciler-owner 自动触发 train/门、RED 后自动 kick 分支、shadow 与 beta 合并状态的对账率统计仍是后续接线。
3. `branch_refs` 目前由 gate 命令观察 main，尚未由 reconciler 周期刷新。
4. 真实 fast-forward 切流需要双开关 + 运维 runbook + bad-image 回滚演练；本批不打开。

## 新问题

- 当前 `/work/bridge` 是 grafted/shallow 历史，`git merge-base` 对当前 main
  `29099487` 失败；任务禁止 `--unshallow`。因此真仓冒烟使用 lane 基线
  `7b63ea2e`（设计文档记录的建支时 origin/main），并用候选树 == 分支树证明
  组合结果精确。生产环境完整克隆不受此限。
- 7859 checkpoint 新增 v15 后，`schema_v9_test.go` 的回滚顺序未包含 v15，
  导致 `TestSchemaV9MigrationAndRollbackOrder` 失败（rolled-back ledger
  version=15 want 8）。本 lane 已补 `DROP gate_runs/branch_refs` 和删除 v15
  账本行，重跑 `rc=0`。这是测试收口，不改生产 schema。

TRUNK-QUEUE-GATE2-DONE
