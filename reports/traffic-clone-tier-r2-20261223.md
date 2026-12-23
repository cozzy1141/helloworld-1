TRAFFIC-CLONE-TIER-R2-DONE

# 流量根治 S1：clone 分档 r2 结算（20261223）

- 任务支：`feat/traffic-clone-tier-r2-20261223`，checkpoint `0286039` 已推；本报告为其后续提交。
- 基底：前路同主题支 `fix/cred-traffic-s1-clone-tier-20261223` @ `5bc42bd`。先 `git ls-remote --heads origin` 确认其存在，再基于其头续跑，未重做前路成果（19:36 的 P0 TERM 属通路环境失败，非模型失败）。
- beta 合入：`fff788b` 已推（父：beta `8fb8562` + 任务支 `0286039`）；只推 beta，未直推 main。
- 工作 clone：`origin.url=https://github.com/stickland1101/bridge.git`（fetch），`origin.pushurl=<broker .../stickland1101/bridge.git>`（push）；未把 broker 写成 origin fetch 源。
- 容量：不设估算帽。本路 fixture 为 10×256 KiB 历史 blob + 两个分支各 1 MiB 独有 blob。
- 只读大文件约束：全程用 `rg`/小段读取，未全量读大文件或整仓。

## 交付

1. `PromisorState` 三态（`available`/`revoked`/`unknown`）：只有已知可用才保留 `blob:none`；撤销与撤销未解都降级为单分支完整 clone。
2. 修复 `--branch`：git 只接受短分支/标签名，传 `refs/heads/x` 会报 `Remote branch ... not found`；`ClonePlan.Ref` 仍保留全 ref 供策略/审计。
3. 经真实 relay + 真实 git 跑三种配方，用 S0 的 `traffic.git` `bytes_out` 做下行字节对比。
4. merge 路径真实 clone 断言 `--is-shallow-repository=false`，并断言 partial 的 promisor/filter、safe-full 无 promisor 且 `git fsck` 完整。

## 验收：fail-first（先红后绿，未改松）

### 红 1：撤销未解仍默认 partial

```sh
SES=/tmp/trafficclone-r2-8f3c1a
GOCACHE=$SES/gocache TMPDIR=$SES/tmp go test ./internal/credbroker \
  -run TestCloneTierPromisorUnresolvedIsNotDefault -count=1
```

原文：

```
internal/credbroker/clonetier_test.go:147:60: undefined: PromisorUnknown
FAIL	github.com/stickland1101/bridge/internal/credbroker [build failed]
```

原因：旧签名只有 `promisorRevoked bool`，无法表达“撤销状态未解”，调用者只能默认 false（partial）。

### 红 2：真实 clone 不接受全 ref

```sh
GOCACHE=$SES/gocache TMPDIR=$SES/tmp go test ./internal/credbroker \
  -run TestCloneTierRealCloneBytesAndMergeNotShallow -count=1 -v
```

原文：

```
real clone lane-partial [--single-branch --no-tags --filter=blob:none --branch refs/heads/fix/clone-tier] failed: exit status 128
warning: Could not find remote branch refs/heads/fix/clone-tier to clone.
fatal: Remote branch refs/heads/fix/clone-tier not found in upstream origin
```

原因：旧 `cloneArgs` 把策略用的全 ref 直接交给 `git clone --branch`。

### 绿：定向用例

```sh
GOCACHE=$SES/gocache TMPDIR=$SES/tmp go test ./internal/credbroker \
  -run 'TestDecideCloneTier|TestCloneTierMergeNeverShallow|TestCloneTierPromisorUnresolvedIsNotDefault|TestCloneTierRealCloneBytesAndMergeNotShallow' \
  -count=1
```

原文：`ok  	github.com/stickland1101/bridge/internal/credbroker	0.050s`（纯决策用例）；
真实 clone 用例原文见下。

## 真冒烟：真实 relay + 真实 git 的字节对比

命令同上（`-v`）。关键原文：

```
real clone downlink bytes: lane-partial=3614 safe-full=2626512 merge-full=4725315
--- PASS: TestCloneTierRealCloneBytesAndMergeNotShallow (3.69s)
PASS
ok  	github.com/stickland1101/bridge/internal/credbroker	3.700s
```

断言与结论：

| 断言 | 结果 |
| --- | --- |
| `lane-partial < safe-full < merge-full` | 3614 < 2626512 < 4725315，成立 |
| merge clone 非 shallow | `git rev-parse --is-shallow-repository` = `false` |
| partial 是 promisor 且非 shallow | `remote.origin.promisor=true`、`partialclonefilter=blob:none`、shallow=false |
| safe-full 不再是 promisor | `git config --get remote.origin.promisor` 非零退出 |
| safe-full 对象完整 | `git fsck --no-dangling --no-progress` rc=0 |
| single-branch 不夹带其它分支 | `origin/main` 不存在 |
| merge 全分支可用 | `origin/main`、`origin/beta` 均存在 |

字节来自 relay 每次授权的 HTTP exchange 后写的 `traffic.git` 行（S0 埋点），不是磁盘估算。

## 整树门

```sh
MERGE_GATE_CACHE_DIR=$SES/gocache MERGE_GATE_TMPDIR=$SES/tmp \
MERGE_GATE_GOMODCACHE=/tmp/go/pkg/mod TMPDIR=$SES/tmp scripts/merge-gate.sh
```

原文：

```
MERGE_GATE_BUILD_RC=0
MERGE_GATE_BUILD_CLASS=PASS
MERGE_GATE_VET_RC=0
MERGE_GATE_VET_CLASS=PASS
MERGE_GATE=PASS
```

相关包全量：

```sh
GOCACHE=$SES/gocache TMPDIR=$SES/tmp go test ./internal/credbroker -count=1
# ok  	github.com/stickland1101/bridge/internal/credbroker	135.891s
```

## registry / env / schema 逐项结算

| 面 | 结论 | 理由 |
| --- | --- | --- |
| registry | 无 | 未新增/修改 capability entry、工具或 grant 注册；只改 credbroker 内部决策函数与测试。 |
| env | 无 | 未新增或读取环境变量；`PromisorState` 是代码内类型，状态由调用者传入。 |
| schema | 无 | 未改 API/JSON/存储 schema；审计只用既有 `traffic.git` 字段，未加字段。 |

## 全流程节：资源清单与不存在行为

资源清单（纯代码轻表）：

| 资源 | 生命周期 | 说明 |
| --- | --- | --- |
| `ClonePlan`/`Args` | 调用栈内存 | 纯函数生成；落盘只由调用者的 git 命令执行。 |
| `PromisorState` | 调用栈内存 | 三态；零值与 `unknown` 都按不可用处理。 |
| 网络/子进程 | 仅测试 | 生产决策函数不联网、不起协程；测试用 httptest relay 与真实 git。 |
| 持久化 | 无 | 无 DB、文件、环境变量写入。 |

明确不存在的行为：

- 不存在 merge 路径 shallow：merge 计划无 `--depth`、`--single-branch`、filter。
- 不存在撤销未解时默认 promisor：非 `available` 一律 safe-full。
- 不存在把 broker 写成 origin fetch 源：本地 `origin.url` 仍是 github.com。
- 不存在 `--no-filter`、`--unshallow`、`--find-object` 或批量 blob 比对。
- 不存在控制面写入：本路只在 executor 的 `/work` 与会话 `/tmp` 下操作。

## 合入 beta 后的复验（merged tree `fff788b`）

在独立 worktree 检出 beta 合入点后复跑，避免只验任务支、不验合入树：

```sh
cd /tmp/trafficclone-r2-8f3c1a/merged-beta   # fff788b
GOCACHE=$SES/gocache TMPDIR=$SES/tmp go test ./internal/credbroker \
  -run 'TestDecideCloneTier|TestCloneTierMergeNeverShallow|TestCloneTierPromisorUnresolvedIsNotDefault|TestCloneTierRealCloneBytesAndMergeNotShallow' -count=1
# ok  github.com/stickland1101/bridge/internal/credbroker  26.228s

GOCACHE=$SES/gocache TMPDIR=$SES/tmp go test ./internal/credbroker -count=1
# ok  github.com/stickland1101/bridge/internal/credbroker  306.017s

MERGE_GATE_CACHE_DIR=$SES/gocache MERGE_GATE_TMPDIR=$SES/tmp \
MERGE_GATE_GOMODCACHE=/tmp/go/pkg/mod TMPDIR=$SES/tmp scripts/merge-gate.sh
# MERGE_GATE_BUILD_RC=0 / CLASS=PASS
# MERGE_GATE_VET_RC=0 / CLASS=PASS
# MERGE_GATE=PASS
```

## 新问题

- 已发现并修复：`git clone --branch` 不接受 `refs/heads/x` 全 ref，旧 `plan.Args` 真实跑必失败。现改为短名，`Ref` 字段保留全名。
- 未留未解问题。
