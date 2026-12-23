DYN-ROUTING-CUTOVER-20261223

# 动态执行端 routing 切流切片（来源权重 / canary 准入 / 评分回放）

- 仓库：bridge（`/work/bridge`，隔离 worktree `/tmp/wt-dyncut-01a2a2d1-121645`）
- 分支：`feat/dynamic-routing-cutover-20261223`（基于 main `880dd982`，未合 beta、未推 main）
- 远端头：`c1c15e76c08fabe7e7c5e1b3a7ee8bea615e65f5`（`git ls-remote --heads origin` 实测）
- 提交：`0dd47cac`（权重+canary+回放解析+用例）、`c1c15e76`（replay CLI+preflight 验收+文档）
- 干跑 / 真跑：真跑（本机编译 + 真实 HTTP 健康端点夹具 + 真实 CLI 回放）

## 做了什么

1. **候选 = 实际连接执行端**（既有动态路径）：`routing.dynamic` 打开后 `order`/`priority`
   只作权重，不再当白名单；`backends.json` 里在线即可入候选。
2. **来源权重**（`internal/sched/dynamic.go`）：resident/cloud 云服务器·云电脑 `3`、
   Kaggle `2`、Colab `1`、local `-1`。负数来源不进入真实远端派发
   （`DynamicDispatchable`），唯一候选时保留兜底，绝不把最后一台删掉。
   决策行新增 `source_weight=` / `dispatch=`；未登记来源权重 0 并标 UNKNOWN。
3. **canary 准入**（不是降权）：`client.Backend.Canary`（`backends.json` 的
   `"canary"` 字段）。`pending` / `fail` / 未知值一律不入候选，原因码
   `canary_pending`；`pass` 或未登记（空串）保持旧行为。router 候选/排队与
   preflight 装配都过这道门。
4. **live 评分**：沿用实测/自报字段（cores、memory、load、来源、稳定性、租约余命、
   会话、uptime、失败/冷却、spawn 成功率、OS/路径能力）；缺字段 UNKNOWN 小幅降权
   不排除；常驻权重不再靠隐式稳定性“自然胜出”，而是显式来源先验。
5. **shadow decision log**：`DYN-SHADOW order= old= new= changed=` 保留，
   `old` 复现旧固定序/白名单；`new` 用过滤后的实际派发序。
6. **评分回放**：`DYN-ROUTE` 行记录 `now` 与全部原始输入；
   `bridge sched replay [-file PATH]`（或 stdin）逐行重算并对账，任一台对不上即
   非零退出。
7. **flag 默认关**：`routing.dynamic` 默认 false；`BRIDGE_ROUTING_DYNAMIC=0` 是逃生开关。

## 验收（fail-first，先红后绿；测试未事后放松）

红（实现前，原文摘要）：

```
# sched：新 API 尚不存在
internal/sched/dynamic_cutover_test.go:53:13: undefined: DynamicSourceWeight
internal/sched/dynamic_cutover_test.go:70:40: undefined: DynamicDispatchable
internal/sched/dynamic_cutover_test.go:108:19: undefined: ReplayDynamicLines
FAIL github.com/stickland1101/bridge/internal/sched [build failed]

# router：行为红
--- FAIL: TestUnicomCanaryGateBeforeCandidate
    canary_gate_test.go:37: canary="pending" 时 unicom 不得入候选，实际 [unicom colab]
```

绿（实现后）：

```
$ go test ./internal/sched -run 'TestDynamic' -count=1
ok  github.com/stickland1101/bridge/internal/sched  0.013s

$ go test ./internal/router -run 'TestUnicomCanaryGateBeforeCandidate' -count=1 -v
    canary_gate_test.go:39: RED/ON canary="pending" candidates=[colab]（unicom 已排除）
    canary_gate_test.go:39: RED/ON canary="fail" candidates=[colab]（unicom 已排除）
    canary_gate_test.go:47: GREEN/ON canary="pass" candidates=[unicom colab]
    canary_gate_test.go:47: GREEN/ON canary="" candidates=[unicom colab]
--- PASS: TestUnicomCanaryGateBeforeCandidate
```

覆盖：来源权重顺序 `cloud,kaggle,colab,local`；local 负数不派发且唯一兜底保留；
DYN-ROUTE 行解析后逐台分数对账；unicom `pending/fail` 排除、`pass/未登记` 放行。

## 冒烟（确切命令 + rc/状态原文）

1. `go test ./internal/preflight -run TestDynamicRoutingAcceptanceFixture -count=1 -v` → PASS
   - `CANARY pending-excluded=[colab kaggle] pass-included=[unicom colab kaggle] rejected=unicom: canary="pending" not passed`
   - `DYN-SHADOW order=[colab kaggle] old=[colab kaggle] new=[unicom colab kaggle] changed=true`
   - `SMOKE-OFF(escape) candidates=[colab kaggle]（旧 order=[colab,kaggle] 白名单）`
2. 真实日志回放（6 行来自上面的真实夹具决策）：
   `go run ./cmd/bridge sched replay -file /tmp/dyncut-01a2a2d1-121645/dyn-route.log`
   → `REPLAY ok decisions=6`（unicom 11.715 / colab 7.803 / kaggle 6.169 …），rc=0
3. `go test ./internal/sched ./internal/router ./internal/preflight ./internal/client ./cmd/bridge -count=1` → 全 ok（sched 2.9s、router 7.6s、preflight 22.2s、client 3.3s、cmd/bridge 57.1s）
4. `go vet ./internal/sched ./internal/router ./internal/preflight ./internal/client ./cmd/bridge` → rc=0
5. `go build ./...` → rc=0；`gofmt -l` 无输出

## shadow / 双写登记

无新增 shadow。既有登记仍有效：`docs/lifecycle-registry.md` 的
`routing-dynamic-order-shadow-compare`（type=shadow, owner=router, expires=2026-12-28,
exit=parity 后删 DYN-SHADOW 与 oldShadowOrder）。`DYN-SHADOW` 仍是唯一双写出口；
canary 是常设准入安全门（状态驱动，不是 shadow），不存在到期删除问题。

## 新问题

- **unicom canary PASS 证据尚未落到配置**：`reports/unicom-canary-*` 的真机结果为
  UNKNOWN，`backends.json` 也没有 `canary` 字段时等同 pass。机制已就位，但要让
  “未 PASS 不入候选”在生产真正生效，必须在 unicom 条目显式写
  `"canary":"pending"`，PASS 回填后再改 `"pass"`。本切片没有擅自改生产配置。
- **modelscope 不在来源权重表**：动态模式下权重 0 并按 UNKNOWN 小幅降权（不排除）。
  如需给它固定权重，需要任务书明确数字，不猜。
- **历史日志不能回放**：本次之前的老 `DYN-ROUTE` 行没有 `now`/原始输入字段；
  回放只对本次之后的决策行成立。
- **beta 未合入**：本分支基于 main；beta 远端为 `8fb8562f`。合 beta 需要 merge lane
  的 `refs/heads/beta` 分支锁与整树 merge-gate，本 lane 未执行，保留给 keeper/merge lane。
