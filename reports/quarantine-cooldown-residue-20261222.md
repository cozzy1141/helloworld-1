# quarantine/cooldown residue cleanup

- lane: `fix/quarantine-cooldown-residue-20261222`
- marker: `QUARANTINE-COOLDOWN-RESIDUE-DONE`
- repo: bridge
- base: `0de6d2b` (main)
- code head: `2c88284`
- gate0: satisfied (`/work` present; control host `hcss-ecs-47d5`)

## 背景

任务文件 `executor-executor.md` 在本机不存在（`/work`、`/home/collin`、`/root`、`/tmp`、
`/usr/local` 全盘 find/grep 均无），因此按 lane 名和现有实现调查：隔离/冷却过期后
是否留下残留并锁死后端。

## 结论

- 过期隔离/冷却在**运行中的 Reload** 里不会被删，这是有意的：放置门要靠这条
  记录做只读复探，然后清除或续期（`cmd/acp-remote/main.go` 的
  `CheckoutQuarantineExpiredFor` + `RenewCheckoutQuarantineFor`）。
- 但如果后端从此不再被选中，记录会永久留在 `colab-health.json`，健康账本只增
  不减；没有时间锚点（`since`/`expires_at` 都为 0）的隔离更是永远不会过期，
  会把这个后端永久锁死。溢出冷却残留同样不会被清。
- 修复：只在**初始加载（冷启）**时清理，保留 Reload 的复探语义。

## 改动

`internal/sched/colab.go`

- `colabHealthEmpty` 抽出空记录判定，供 sanitize 与清理复用。
- `healthResidueGrace = CheckoutQuarantineTTL`：过期后仍保留一个 TTL 的复探窗口。
- `pruneExpiredColabHealth`：清理超过宽限的隔离/冷却/溢出残留；无时间锚点的
  隔离直接丢弃；保留 `OverflowHealthKills` 累计 OOM kill 水位；有效记录仍镜像
  到顶层字段，避免 reload→clear→mirror 写循环。
- `checkoutQuarantineResidue`：`expires_at` 优先，否则 `since+默认TTL`；两者都没
  有视为永远不过期。
- `persistColabHealthCleanup`：在 `updateJSON` flock 内重读、sanitize、清理，
  避免把其他进程刚续期的记录覆盖掉。
- `pruneExpiredHealthOnStart`：仅由 `LoadColabRuntimeStateFromSources` 调用。

`internal/sched/checkout_quarantine_residue_test.go`（新增）

- `TestColdStartPrunesExpiredQuarantineAndCooldownResidue`
- `TestColdStartPrunesExpiredOverflowResidueKeepsKillWatermark`
- `TestReloadKeepsExpiredQuarantineForReprobe`（守住“运行中 Reload 不清理”的语义）

FAIL-before/PASS-after 已实测：把 `colab.go` 还原到 base 后两条冷启测试失败
（`expired quarantine/cooldown residue must be pruned, still present: {...}`、
`expired overflow residue must be pruned: {...}`），打了补丁后通过。

## 注册面清单

- registry/env registration：none。没有新增环境变量或注册项；沿用
  `BRIDGE_COLAB_HEALTH`、`BRIDGE_COLAB_LEASE`、`BRIDGE_SCHED`。
- dual-write surfaces：none 新增。`colab-health.json` 仍只有 `updateJSON` 一条写路径；
  顶层 checkout 字段仍是 scoped 列表的镜像，未新增第二份存储。
- conflict surfaces：`internal/sched/colab.go` 与未合并分支
  `fix/cooldown-reprobe-deadlock-20261218`（d92ede1，同一文件）、
  `fix/quarantine-pr-preflight-20261218`（e2739d）、以及
  `fix/quarantine-cooldown-autoclear-20261218` 的 6090 hunk 重叠。本改动新增函数并
  触碰 `sanitizeColabHealthBackends`、`LoadColabRuntimeStateFromSources`，rebase 时
  可能文本冲突，但语义上是叠加的。
- schema/table registration：none。JSON 结构体没有新增字段，没有 schema/version bump；
  清理是冷启惰性执行，不需要迁移或回填。
- CLI/help/docs：none。没有新增命令或参数；`bridge sched status|colab|gc` 等冷启时
  自动生效。

## 测试

```
$ cd /work/bridge-fix-quarantine-cooldown-residue-20261222
$ go test ./internal/sched -count=1
ok  	github.com/stickland1101/bridge/internal/sched	3.561s

$ go vet ./internal/sched
vet_rc=0

$ go test ./cmd/acp-remote -run 'Checkout|Quarantine|Cooldown|Migration' -count=1
rc=0
```

全量 `go test ./...` 只有一条与环境有关的既有失败：
`TestEnvPairsForSessionTmpFallback` 在 harness 设置了
`TMPDIR=/tmp/.pi/agent/sessions/tmp`、`BRIDGE_SESSION_TMP=...` 时期望回退到 `/tmp` 而失败；
用 `env -u BRIDGE_SESSION_TMP TMPDIR=/tmp` 重跑该测试通过（rc=0）。与本改动无关。

## 冒烟

模块：`internal/sched` 冷启加载路径（真实 `bridge` 二进制 + 真实健康文件）。
构造：`colab-old`（隔离/冷却已过期 2h，应清）、`colab-lock`（无时间锚点，应清）、
`colab-recent`（过期 5m，仍在宽限内，应保留供复探）、`colab-active`（有效，应保留）。

命令：

```
HOME=$lane/home \
BRIDGE_COLAB_HEALTH=$lane/home/.config/bridge/colab-health.json \
BRIDGE_COLAB_LEASE=$lane/home/.config/bridge/colab-lease.json \
$lane/bridge sched status
```

原始输出（含 rc）：

```
build_rc=0
before=['colab-active', 'colab-lock', 'colab-old', 'colab-recent']
status_rc=0
colab state: lease=.../colab-lease.json control=.../colab-control.json health=.../colab-health.json
  health colab-active failures=1 cooldown=2026-12-22T06:43:24（剩 1h0m0s） err=-
  health colab-recent failures=2 cooldown=2026-12-22T05:38:24（已过期） err=-
after=['colab-active', 'colab-recent']
health_assertions_rc=0
assert_rc=0
```

## 新问题

1. `cmd/acp-remote` 全量测试的 `TestEnvPairsForSessionTmpFallback` 依赖进程环境；
   harness 设置 `TMPDIR`/`BRIDGE_SESSION_TMP` 时会失败，干净环境下通过。与本 lane 无关。
2. 本仓库是 shallow clone（1 个 commit），无法本地查看仅存在于远端的未合并分支内容；
   上面的冲突面只能按 `git ls-remote` 的分支名/尖端登记，合并前仍需实际 rebase 验证。
3. 运行中的进程里，无时间锚点的隔离仍按保守策略阻止该后端；本次只在冷启清理。
   如果要在进程内自愈，需要另开一个改动，把“无锚点视为已过期”与现有
   `TestCheckoutQuarantineLegacyRecordExpiresBySince` 的保守断言一起调整。
