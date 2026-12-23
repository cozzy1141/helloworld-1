# DEPLOY-RACE-R7-DONE 结算：部署认领单 ack/截止/超时升 P0 机器核

- marker: `DEPLOY-RACE-R7-DONE`
- 分支: `fix/deploy-race-readiness-r7-20261224`
- 仓库/workdir: `bridge` / `/work/bridge`
- 目标 beta: `c53a8e5b`（ls-remote 实核）
- 基线: `c53a8e5bcecd827f7a7a5b15457a39701b16987f`
- 实现提交: `b8589cf580422ba919efcaba1f1abee22b6bfc01`
- 支头: 本结算提交为支头；推送后以 `git ls-remote origin refs/heads/fix/deploy-race-readiness-r7-20261224` 为准

## Gate0 与绑定

- `hostname` = `62588b9c1c8d`：12 位 hex，按规则是正常租约主机名，不是 BLOCKED。
- `/work` 存在，`/work/bridge` 存在并可进入。
- `git remote get-url origin`（fetch）= `https://github.com/stickland1101/bridge.git`
- pushurl = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`
- `git ls-remote origin refs/heads/beta` = `c53a8e5bcecd827f7a7a5b15457a39701b16987f`，与目标 beta 一致：绑仓正确，未绑错。
- `insteadOf` 仅配置了 `git@github.com:` / cnb 前缀；本路未使用绕行，origin fetch 仍是 github 直连。

## 8393/8481 原支头核对

- ls-remote 匹配 `*8393*` / `*8481*`：无输出，任务号到分支的映射不可核（UNKNOWN）。
- 仓库内唯一同族在飞分支：`fix/deploy-race-readiness-20261223` = `7d334b3a0`，相对 beta 独有提交 1 个（`fix(deploy): wait for broker admin socket readiness`），未合入 beta。
- 该独有提交是 cred lease/admin socket 启动等待切片，与本路 claim ack/P0 机器核不是同一文件或同一判定，无文件重叠；本路不重做、不合并它、不双合。若 owner 要收口该支，需单独走合并。

## 取数与工作区

- 未做全量 clone/fetch；未使用 `--no-filter`、`--unshallow`、`--find-object`。
- 复用本机已有 r21 工作区对象：`git worktree add --detach /tmp/bridge-deployrace-r7-20261224 138f2124b`，再 `git checkout -b fix/deploy-race-readiness-r7-20261224 c53a8e5b`。
- head：`c53a8e5bcecd827f7a7a5b15457a39701b16987f`；checkout 未观察到 promisor fetch 输出，未新增远端 blob 取数。实际字节量级：UNKNOWN（共享对象库无法归因；可观察远端取数 = 0）。
- 推送使用显式 refspec：`refs/heads/fix/deploy-race-readiness-r7-20261224:refs/heads/fix/deploy-race-readiness-r7-20261224`；不使用全量 refspec。

## 改动清单

- `internal/bridgedb/task_claim_core.go`：新增纯函数 `DecideTaskClaimAck`、`TaskClaimAckState/Policy/Decision/Action`，以及终态判断。
- `internal/bridgedb/task_claim_core_ack_test.go`：fail-first 表驱动夹具（20 个断言场景，含幂等复算）。
- `internal/bridgedb/testdata/claim_ack_smoke/main.go`：包外冒烟程序，真调用导出接口。
- 本结算文件。

## fail-first 先红后绿

RED（实现前，`undefined` 即失败）：

```
$ go test ./internal/bridgedb -run TestDecideTaskClaimAck -count=1
# github.com/stickland1101/bridge/internal/bridgedb [github.com/stickland1101/bridge/internal/bridgedb.test]
internal/bridgedb/task_claim_core_ack_test.go:18:10: undefined: TaskClaimAckState
internal/bridgedb/task_claim_core_ack_test.go:25:12: undefined: TaskClaimAckPolicy
internal/bridgedb/task_claim_core_ack_test.go:30:23: undefined: TaskClaimAckState
internal/bridgedb/task_claim_core_ack_test.go:31:18: undefined: TaskClaimAckPolicy
internal/bridgedb/task_claim_core_ack_test.go:32:17: undefined: TaskClaimAckAction
internal/bridgedb/task_claim_core_ack_test.go:39:52: undefined: TaskClaimAckWait
internal/bridgedb/task_claim_core_ack_test.go:44:17: undefined: TaskClaimAckState
internal/bridgedb/task_claim_core_ack_test.go:47:16: undefined: TaskClaimAckWait
internal/bridgedb/task_claim_core_ack_test.go:51:17: undefined: TaskClaimAckState
internal/bridgedb/task_claim_core_ack_test.go:54:16: undefined: TaskClaimAckEscalateP0
internal/bridgedb/task_claim_core_ack_test.go:54:16: too many errors
FAIL	github.com/stickland1101/bridge/internal/bridgedb [build failed]
FAIL
rc=1
```

GREEN（同一夹具，实现后；断言未削弱）：

```
$ go test ./internal/bridgedb -run TestDecideTaskClaimAck -count=1 -v
--- PASS: TestDecideTaskClaimAck (0.00s)
    --- PASS: TestDecideTaskClaimAck/ack_pending_within_timeout (0.00s)
    --- PASS: TestDecideTaskClaimAck/ack_exactly_at_deadline_is_on_time (0.00s)
    --- PASS: TestDecideTaskClaimAck/ack_deadline_reached_without_ack (0.00s)
    --- PASS: TestDecideTaskClaimAck/late_ack_escalates (0.00s)
    --- PASS: TestDecideTaskClaimAck/claim_expiry_without_ack_releases (0.00s)
    --- PASS: TestDecideTaskClaimAck/claim_expiry_after_ack_releases (0.00s)
    --- PASS: TestDecideTaskClaimAck/sla_deadline_after_ack_escalates (0.00s)
    --- PASS: TestDecideTaskClaimAck/already_p0_holds (0.00s)
    --- PASS: TestDecideTaskClaimAck/higher_priority_is_never_lowered (0.00s)
    --- PASS: TestDecideTaskClaimAck/terminal_state_waits (0.00s)
    --- PASS: TestDecideTaskClaimAck/queued_without_claim_waits (0.00s)
    --- PASS: TestDecideTaskClaimAck/explicit_ack_deadline_override (0.00s)
    --- PASS: TestDecideTaskClaimAck/ack_before_now_waits (0.00s)
    --- PASS: TestDecideTaskClaimAck/invalid_ack_before_claim (0.00s)
    --- PASS: TestDecideTaskClaimAck/invalid_claim_in_future (0.00s)
    --- PASS: TestDecideTaskClaimAck/invalid_negative_ack_timeout (0.00s)
    --- PASS: TestDecideTaskClaimAck/invalid_negative_p0_priority (0.00s)
    --- PASS: TestDecideTaskClaimAck/invalid_ack_deadline_before_claim (0.00s)
    --- PASS: TestDecideTaskClaimAck/invalid_claim_expiry_before_claim (0.00s)
    --- PASS: TestDecideTaskClaimAck/invalid_ack_without_claim (0.00s)
PASS
ok  	github.com/stickland1101/bridge/internal/bridgedb	0.008s
rc=0
```

## PASS_TO_PASS：现有 deploy/claim 路径

```
$ go test ./internal/bridgedb -count=1
ok  	github.com/stickland1101/bridge/internal/bridgedb	13.145s
rc=0
$ go test ./internal/lanequeue -count=1
ok  	github.com/stickland1101/bridge/internal/lanequeue	21.324s
rc=0
$ python3 deploy/test_deploy_agent.py
Ran 22 tests in 5.737s
OK
rc=0
$ python3 deploy/test_deploy_agent_wiring.py
Ran 3 tests in 0.358s
OK
rc=0
```

## 整树 build/vet

```
$ go build ./...
rc=0
$ go vet ./...
rc=0
```

## 修改模块冒烟

- 模块：`internal/bridgedb`
- 确切命令：`go run ./internal/bridgedb/testdata/claim_ack_smoke`
- rc：`0`
- 结果原文（全部断言行）：

```
PASS ack pending                want=wait/awaiting_ack release=false got={"action":"wait","reason":"awaiting_ack","priority":10,"escalated":false,"release_claim":false,"ack_deadline_ms":1700000240000,"age_ms":60000}
PASS ack deadline exceeded      want=escalate_p0/ack_deadline_exceeded release=false got={"action":"escalate_p0","reason":"ack_deadline_exceeded","priority":100,"escalated":true,"release_claim":false,"ack_deadline_ms":1700000240000,"age_ms":300000}
PASS already p0                 want=hold_p0/ack_deadline_exceeded release=false got={"action":"hold_p0","reason":"ack_deadline_exceeded","priority":100,"escalated":false,"release_claim":false,"ack_deadline_ms":1700000240000,"age_ms":300000}
PASS lease expired              want=escalate_p0/claim_expired_without_ack release=true got={"action":"escalate_p0","reason":"claim_expired_without_ack","priority":100,"escalated":true,"release_claim":true,"ack_deadline_ms":1700000240000,"age_ms":1860000}
PASS acked within deadline      want=wait/acked release=false got={"action":"wait","reason":"acked","priority":10,"escalated":false,"release_claim":false,"ack_deadline_ms":1700000240000,"age_ms":60000}
PASS ack before claim is refused want=invalid/invalid_acked_at release=false got={"action":"invalid","reason":"invalid_acked_at","priority":10,"escalated":false,"release_claim":false}
claim ack smoke: 6/6 cases passed
```

## 登记面清单

- registry/env：无。理由：未新增 env、flag、lifecycle-registry 条目或运行期开关；只是 `internal/bridgedb` 的导出纯函数。
- 双写面：无。理由：函数不写 DB、不写文件、不发事件；只返回 `TaskClaimAckDecision`。
- 与在飞/已结算未合支重叠：无文件重叠。对本地全部未合入 beta 的分支按 `internal/bridgedb/task_claim_core.go` 检查，`overlap_branches=0`；同族 `fix/deploy-race-readiness-20261223`（7d334b3a）有 1 个独有提交但无 claim-core 重叠，不合并。远端独有、未取回的分支不在此枚举内：UNKNOWN。
- schema/表登记：无。理由：无迁移、无新表/列/索引，不改 `tasks`/`task_events` schema；纯函数输入是调用方观测值。

## 全流程节

- 资源清单：无长期资源。纯函数无 goroutine、socket、文件句柄、DB 连接；冒烟与测试是短生命周期进程；`/tmp/bridge-deployrace-r7-20261224` 是临时 git worktree。
- 生命周期：worktree 创建 → 读取/编辑/测试 → 推送分支 → 可 `git worktree remove` 回收；无 daemon、无守护进程、无网络监听。
- 不适用项及理由：真启动、服务健康检查、凭据窗口、DB 事务、容器/deploy 执行均不适用，因为本切片不做生产接线，只做纯判定核。

## shadow 出口与生产接线

- shadow 出口：唯一出口是 `DecideTaskClaimAck` 返回的 `TaskClaimAckDecision`（可 JSON 序列化）。未来 shadow 调用方只能把该决策追加到 shadow ledger/日志，不应据此改写 task 行；本路未新增 shadow flag、未改 `AdmitTaskClaims` 的 off/shadow/claim 三态。
- 生产接线：UNKNOWN，不在本路。没有生产调用方，没有 cutover 条件；需要 owner 另行决定并积累 shadow 证据后接线。

## 新问题节

无新增 blocker。仅记录：任务号 8393/8481 到分支的映射不可核（UNKNOWN），不阻塞本路；同族在飞分支 `fix/deploy-race-readiness-20261223` 仍未合入，需单独收口。

## 完成判据

- 分支已建立并推送本分支（不推 beta、不直推 main）。
- 相对 beta 独有提交 > 0（实现提交 `b8589cf58` + 结算提交）。
- marker、冒烟、登记面、全流程、新问题节齐全。
- fail-first 红/绿、PASS_TO_PASS、整树 build/vet 均有确切命令与 rc。
