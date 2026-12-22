# dash session_reconcile ByPool 恒空复核（NO-OP）— 2026-12-22

- Lane: `fix/dash-bypool-empty-20261222`
- Marker: `DASH-BYPOOL-EMPTY-DONE`
- Repo: `bridge`
- Base: `origin/beta` = `cec4f8de24b6230154a155206e754dbb1725b6db`
  （隔离 worktree。开工时共享 checkout 在 main `0de6d2b`；结算前把本 lane 分支重定到 beta。
  `internal/dash` 在 main/beta 树上完全相同：`git diff --quiet origin/main origin/beta -- internal/dash`
  rc=0，所以两边的冒烟结果等价。）
- Branch: `fix/dash-bypool-empty-20261222`
- Merge target: `beta` only。未合 beta/main，未部署，未动生产 DB。
- 结论: **NO-OP**。`session_reconcile` 的 ByPool 恒空根因早已修复并合入 beta；
  本 lane 没有需要再改的生产代码，只提交本报告。

## 0. Gate0

| 检查 | 证据 | 结果 |
| --- | --- | --- |
| 主机 | `hostname` = `680cc6b40cab`，不是控制面 `hcss-ecs-47d5` | observed |
| `/work` | 存在；`/work/bridge` 是 git checkout，另有本 lane 隔离 worktree `/work/bridge-dash-bypool-empty-20261222` | PASS |
| remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`（capability broker） | PASS |
| 磁盘 | `df -h /work /tmp`：overlay 108G，可用 103G | PASS |
| 凭据 | 只走 broker rewrite + `cred-git-helper`；本报告和提交不含任何凭据值 | PASS |

会话专属临时目录：`/tmp/dash-bypool-empty-20261222/`。

## 1. 文档缺口

任务要求读 `executor-bridge-ui.md` 的「dash ByPool恒空」节，但该文件在本仓、`/work`、
`/home`、`/tmp` 及全盘 `find` 均不存在（`git ls-tree -r origin/beta` 也没有）。
这不是本 lane 的新问题：`reports/relay-drop-recheck-20261221.md` 已记录同一缺口。
因此本次改用 beta 上的相关报告与代码锚点定位根因，并在下面列出可复核的提交证据。

## 2. 根因与现状（为什么 NO-OP）

ByPool 恒空的根因是 `cloneSessionReconciliation` 先赋值再遍历：

- 旧写法：`s.ByPool = make(...)`，随后 `for k, v := range s.ByPool` 遍历到的是新空 map；
  `count` 仍在，但概览与 `/api/state` 下发时 `by_pool` 恒空。
- 修复提交：`372bb45e fix(dash): 对账源深拷贝保留 by_pool`，改为先复制到局部
  `byPool`，最后 `s.ByPool = byPool`；并补了多池 fixture、no_data 不补 0 与 API 断言。
- 合入证据（本地对象，非重新拉全量历史）：

```text
$ git merge-base --is-ancestor 372bb45e origin/beta; echo $?
0
$ git merge-base --is-ancestor 1bea42c origin/beta; echo $?
0
$ git log --oneline -1 1bea42c
1bea42c merge(beta): batch BP fix/dash-reconcile-bypool-20261219 (MERGE-BRIDGE-BATCH-BP)
```

- 当前代码 `internal/dash/session_reconcile.go:172-178` 已是局部 map 拷贝写法；
  回归测试 `TestCloneSessionReconciliationKeepsByPool` 覆盖多池、0 值池、no_data 与
  克隆后不共享 map。
- relay 源的逐池字段由 `cfc3dbf dash: measure relay agents per pool and separate lease
  lifecycle from live` 补齐（`git merge-base --is-ancestor cfc3dbf origin/beta` rc=0）。
  跨池组仍按设计计入 `unattributed`，不猜拆。
- 前序 merge 批 `reports/merge-bridge-batch-ct-20261220.md` 已把 6494 ByPool 判为
  **NO-OP**（已合入），本 lane 复验结论相同。

## 3. 登记面清单

| 面 | 登记内容 | 理由 |
| --- | --- | --- |
| registry/env 登记 | **无** | 未新增命令、flag、env、配置项或注册表项；只新增报告文件。 |
| 双写面 | **无** | 未改任何写入路径，未新增第二写者，未改 DB/JSONL 发布。 |
| 冲突面 | **无代码文件** | 只新增 `reports/dash-bypool-empty-20261222.md`；不碰 `internal/dash/*`，与在飞 dash 支无文件重叠。 |
| schema/表登记 | **无** | 未改 `bridge.db` schema、表、迁移、保留期或 `docs/lifecycle-registry.md`。 |

## 4. 冒烟（模块 + 确切命令 + 结果原文含 rc）

模块：`internal/dash`（session_reconcile / overview / supply）、`internal/supplyread`；
真实编译 `cmd/bridge`，真实 `db import-relay` / `db collect-dash`，真实启动
`bridge dash` 并真实请求 `GET /api/state?full=1`。全部状态在临时 HOME/临时 DB，
无生产路径、无凭据。

```text
$ cd /work/bridge-dash-bypool-empty-20261222
$ TMPDIR=/tmp/dash-bypool-empty-20261222 bash scripts/acceptance-dash-bypool-verify-20261221.sh
...
session_registry={"age_s": 1, "by_pool": {"colab": 2, "device": 0, "kaggle": 1, "local": 1}, "count": 4, ...}
relay_agents={"age_s": 121, "by_pool": {"colab": 2, "kaggle": 2}, "count": 4, "stale": true, "status": "stale"}
PASS: per-pool supply values carry freshness; missing relay pool omitted; reconcile age=oldest source
PASS: missing relay source is no_data with count omitted; unobserved pool still has no 0
ALL PASS (per-pool relay agents + missing!=0 + freshness)
acceptance_rc=0
```

```text
$ TMPDIR=/tmp/dash-bypool-empty-20261222 bash scripts/acceptance-dash-bypool-verify2-20261221.sh
...
reconcile_relay={"age_s": 4, "by_pool": {"colab": 3, "local": 1}, "count": 6, "status": "ok"}
transcripts={"live": 4, "live_by_pool": {"colab": 2, "device": 0, "kaggle": 1, "local": 1}, "status": "ok", ...}
session_registry={"event_live": 4, "live": 4, "live_by_pool": {"colab": 2, "device": 0, "kaggle": 1, "local": 1}, ...}
PASS: three-pool relay numbers sum to relay count; session_registry matches transcripts
PASS: missing relay is no_data and every unobserved pool omits relay_agents
PASS: missing session/transcript source is no_data with count/by_pool omitted
ALL PASS (three-pool relay/transcript parity + missing!=0)
acceptance_rc=0
```

```text
$ TMPDIR=/tmp/dash-bypool-empty-20261222 bash scripts/acceptance-dash-bypool-verify3-20261221.sh
...
transcripts={"age_s": 4, "live": 4, "live_by_pool": {"colab": 2, "device": 0, "kaggle": 1, "local": 1}, "status": "ok", ...}
session_registry={"event_live": 4, "live": 4, "live_by_pool": {"colab": 2, "device": 0, "kaggle": 1, "local": 1}, ...}
reconcile_registry={"age_s": 4, "by_pool": {"colab": 2, "device": 0, "kaggle": 1, "local": 1}, "count": 4, "status": "ok"}
PASS: session_registry matches transcripts per pool (4 = 4; colab 2, kaggle 1, local 1)
PASS: missing transcript dir is no_data with live_by_pool omitted
ALL PASS (by_pool parity + missing!=0)
acceptance_rc=0
```

定点回归测试：

```text
$ go test ./internal/dash -run 'TestCloneSessionReconciliationKeepsByPool|TestSessionReconciliationRelayByPool' -count=1 -v
=== RUN   TestCloneSessionReconciliationKeepsByPool
--- PASS: TestCloneSessionReconciliationKeepsByPool (0.00s)
=== RUN   TestSessionReconciliationRelayByPool
--- PASS: TestSessionReconciliationRelayByPool (0.02s)
PASS
ok  	github.com/stickland1101/bridge/internal/dash	0.241s
targeted_test_rc=0
```

补充整包测试（非本 lane 引入的已知基线抖动，如实记录）：

```text
$ go test ./internal/dash ./internal/supplyread ./internal/keepersnap -count=1
--- FAIL: TestTwoPassiveDashboardsLeaveStateUntouched (30.01s)
    passive_acceptance_test.go:262: independent observed zeros should reconcile: ... Relay 执行端=Stale ...
FAIL	github.com/stickland1101/bridge/internal/dash	72.994s
ok  	github.com/stickland1101/bridge/internal/supplyread
ok  	github.com/stickland1101/bridge/internal/keepersnap
go_test_rc=1
```

该用例是 360 轮加速观测，30s 后 relay 观测过期导致 `Degraded`；beta 上已有多次同样记录
（如 `reports/merge-bridge-batch-bp-20261219.md`、`reports/lease-supply-watermark-verify-20261221.md`），
与本 lane 的 ByPool 改动无关，且本 lane 没有改代码。定点 ByPool 测试如上 rc=0。

## 5. 新问题

- **无生产新问题。** 本 lane 未改代码，冒烟 rc=0。
- `executor-bridge-ui.md` 仍不存在：沿用前序报告已登记的文档缺口，非本 lane 新发现。
- 整包测试的 `TestTwoPassiveDashboardsLeaveStateUntouched` 30s 超时是已记录的基线抖动，
  非本 lane 新问题。

DASH-BYPOOL-EMPTY-DONE
