# Unicom MCP tunnel fatal-no-failover 20261224：核因、修复与验收

- 结论标记：`UNICOM-MCP-FAILOVER-DONE`
- 交付分支：`fix/unicom-mcp-tunnel-failover-20261224`（基于 `origin/beta=9c1b8307`）
- 隔离 worktree：`/work/bridge-wt-unicom-failover-20261224`；会话临时目录 `/tmp/unicom-failover-20261224`
- 本次未部署、未直推 `main`、未改共享 `/work/bridge` 工作区；分支已推送，等待 merge lane 合入 `beta`。

## 1. 结论（假定与证据）

**最可能核因：MCP 隧道准备失败被当成“适配器步骤终局”，没有进入确定性子路失败分类。** 旧的 MCP 分支只调用 `handleStepError(..., "mcp_tunnel_failed", ...)`：最后一个候选会直接 `outcome=fatal error_code=mcp_tunnel_failed`，既不打开短熔断，也不把坏 wrapper 的 resident 从后续选台里排除。于是同一个已知坏 wrapper 的 backend 会被反复选中，lane 以 cancelled/no-external 收尾。

证据形态（已去敏）：2026-12-24 01:00 日志窗口 51% 新建任务 cancelled、无 external；同窗口 decision log 中 checkout_not_ready / mcp_tunnel / capability_unavailable 三类通路失败占多数；两次 trace 均先选中 resident unicom backend（ready slots 0/256），随后 spawn `outcome=fatal error_code=mcp_tunnel_failed`；primary 与 fallback `codeg-mcp` 安装均 `exit=1`，两条 lane 均 NOEXT cancelled。该归因指向租约/通路与选台，不是任务本身或网关，但沙箱内没有生产 tasks.jsonl/trace 的完整原文，现网部署绑定仍为 **UNKNOWN**。

| 假设 | 证据 | 判定 |
|---|---|---|
| H1：`mcp_tunnel_failed` 不在确定性失败分类，fatal 不换候选 | 代码路径：MCP 分支只走 `handleStepError`；`deterministicSpawnBreakerCode` 原先只含 `checkout_not_ready`/`agent_probe_failed`；overlay fixture 在 `beta` 上两项均 FAIL，在本分支 PASS。 | **高置信支持** |
| H2：wrapper 本身已坏，但选台没有健康判据 | primary+fallback install 均 exit=1；旧路径没有写 breaker，后续 dispatch 仍能选中同一 backend；修复后 `SPAWN-BREAKER-OPEN code=mcp_tunnel_failed` 且选台会跳过。 | **支持** |
| H3：全局网关/凭据故障是主因 | 同一窗口仍有 external 任务；fixture 中第二个候选在同一环境下可正常安装 wrapper 并起 session；`capability_unavailable` 未被本修复改变。 | **不是本次 MCP 主因；capability 残余 UNKNOWN** |
| H4：生产已部署本修复或可立刻解除 | 未部署；解除需 keeper 按连续 20 路零无 external 且 unicom 被隔离不选或真 lane canary PASS 判定。 | **UNKNOWN / 未解除** |

## 2. 修复设计

单处分类：`cmd/acp-remote/spawn_breaker.go` 的 `deterministicSpawnBreakerCode` 增加 `mcp_tunnel_failed`。该函数同时被选台过滤、failover 扩展和决策日志复用，避免多处各写一份错误码表。

统一失败路径：`cmd/acp-remote/main.go` 的 MCP 隧道失败块改为 `handleMCPTunnelFailure`：

- spawn 预算耗尽 → 原有 budget/queue 分类，不伪装成 MCP 缺陷；
- 瞬态传输错误 → 保留原 transient 重试与 backoff；
- 确定性通路失败 → 打开短熔断（默认 TTL 2 分钟，过期即半开重试），有下一候选则切换，没有则 backoff 后重试；预算耗尽时以 `dispatch_queue_exhausted` 收尾，而不是裸 `mcp_tunnel_failed` 终局；
- 决策日志保留 `trace/backend/error_code/next/reason`，`SPAWN-BREAKER-SKIP` 增加 `code=` 便于串起换候选链；
- 不静默降级：MCP 失败仍显式记录，绝不无 lane_notify 继续。

未改 `capability_unavailable` 的终局语义：它可能是全局 broker/凭据面故障，按 backend 短熔断可能掩盖全局问题，本 P0 不动；见新问题节。

## 3. FAIL-first 验收

- 脚本：`scripts/acceptance-unicom-mcp-tunnel-failover-20261224.sh`
- Fixture：`scripts/acceptance/unicom-mcp-tunnel-failover-20261224/mcp_tunnel_failover_fixture_test.go.fixture`
- 注入：`go test -overlay` 映射为 `cmd/acp-remote/zz_acceptance_mcp_failover_test.go`，同一 fixture 可跑旧树与新树。
- 形态：真实 `runTargets` 决策路径 + 本地 fake lease HTTP server；仅 wrapper install/verify 的 exec 由代理合成 `exit=1`，测试机不写 `/usr/local/bin`。
- F2P：单候选必须 backoff/排队而非 fatal；双候选必须切换、首个 backend 留在熔断、后续选台跳过。
- P2P：`TestMCPTunnelFailureTerminalExplicitNoLocalFallback`、`TestMCPTunnelFailureStepsToNextLease`、artifact/spawn breaker 既有单测。

### 3.1 基线旧树 `e8e4c644`（origin/beta 祖先；涉及文件在 e8e4c644..9c1b8307 无 diff）：FAIL-first

```text
repo=/tmp/unicom-failover-first-20261224 head=e8e4c644 branch=detached
=== CASE f2p_mcp_single_nonfatal rc=1 ===
=== RESULT f2p_mcp_single_nonfatal FAIL rc=1 ===
=== CASE f2p_mcp_dual_failover rc=1 ===
=== RESULT f2p_mcp_dual_failover FAIL rc=1 ===
=== CASE p2p_mcp_terminal_explicit rc=0 ===
=== RESULT p2p_mcp_terminal_explicit PASS ===
=== CASE p2p_mcp_next_lease rc=0 ===
=== RESULT p2p_mcp_next_lease PASS ===
=== CASE p2p_spawn_breaker_unit rc=0 ===
=== RESULT p2p_spawn_breaker_unit PASS ===
=== SUMMARY pass=3 fail=2 ===
SCRIPT_RC=1
```

旧树关键原文：单候选 `outcome=fatal error_code=mcp_tunnel_failed`；双候选首个失败行只有 `outcome=next ... err=...`，没有 `reason=mcp_tunnel_failover`，也没有写入 breaker（P2P 三项均通过，说明失败来自目标缺陷而非 fixture 环境）。

### 3.2 修复分支 `cf9b1338`：全绿

```text
repo=/work/bridge-wt-unicom-failover-20261224 head=cf9b1338 branch=fix/unicom-mcp-tunnel-failover-20261224
=== CASE f2p_mcp_single_nonfatal rc=0 ===
=== RESULT f2p_mcp_single_nonfatal PASS ===
=== CASE f2p_mcp_dual_failover rc=0 ===
=== RESULT f2p_mcp_dual_failover PASS ===
=== CASE p2p_mcp_terminal_explicit rc=0 ===
=== RESULT p2p_mcp_terminal_explicit PASS ===
=== CASE p2p_mcp_next_lease rc=0 ===
=== RESULT p2p_mcp_next_lease PASS ===
=== CASE p2p_spawn_breaker_unit rc=0 ===
=== RESULT p2p_spawn_breaker_unit PASS ===
=== SUMMARY pass=5 fail=0 ===
SCRIPT_RC=0
```

## 4. 模块冒烟（真实调用，不只 build/unit）

| 模块 | 确切命令 | 结果原文 / rc |
|---|---|---|
| acp-remote 构建 | `go build ./cmd/acp-remote` | `BUILD_ACP_RC=0` |
| MCP 隧道 F2P 单候选（真实 runTargets + fake lease HTTP + 合成 wrapper exit=1） | `go test -overlay $OVERLAY ./cmd/acp-remote -run '^TestAcceptanceMCPTunnelSingleCandidateNonFatalBackoff$' -count=1 -v` | `--- PASS: TestAcceptanceMCPTunnelSingleCandidateNonFatalBackoff (0.52s)`，`ok ... 0.536s` |
| MCP 隧道 F2P 双候选（真实切换与 session 建立） | `go test -overlay $OVERLAY ./cmd/acp-remote -run '^TestAcceptanceMCPTunnelDualCandidateFailsOverAndBreakersFirst$' -count=1 -v` | `--- PASS: TestAcceptanceMCPTunnelDualCandidateFailsOverAndBreakersFirst (0.56s)`，`ok ... 0.574s` |
| 常驻回归（分类/半开/单候选 backoff） | `go test ./cmd/acp-remote -run '^(TestMCPTunnelFailedIsPathFailoverClass\|TestHandleMCPTunnelFailureSingleCandidateBacksOffNotFatal)$' -count=1` | `ok github.com/stickland1101/bridge/cmd/acp-remote 0.046s`，`REG_RC=0` |
| acp-remote 全量回归 | `go test ./cmd/acp-remote -count=1` | `ok github.com/stickland1101/bridge/cmd/acp-remote 101.350s`，`PKG_RC=0` |

关键断言原文：单候选 `outcome=queue error_code=mcp_tunnel_failed ... reason=mcp_tunnel_backoff failures=5 wait=125ms`、最终 `dispatch_queue_exhausted`、`SPAWN-BREAKER-OPEN ... code=mcp_tunnel_failed failures=5`；双候选 `outcome=next error_code=mcp_tunnel_failed backend=mcp-first reason=mcp_tunnel_failover next=mcp-second`，随后 `backend=mcp-second` 起 session 且 exit=0。

## 5. 新问题

1. **capability_unavailable 仍是终局语义**：最后一候选仍可能 fatal。它可能是全局 broker/凭据面故障，按 backend 熔断会掩盖全局问题；需要单独的正交分类（lease-local vs broker-global）和证据，本 P0 未动。
2. **wrapper 健康是被动判据**：只有失败一次后才写 breaker；没有主动探测。多 lane 并发首次撞同一坏 backend 时仍可能同时失败（无 half-open 单飞占用）。
3. **熔断 TTL 固定 2 分钟且过期后 failures 从 1 重新计数**：没有指数升级；对长期坏 wrapper 只是降低频率，不是永久隔离。
4. **`MCP-TUNNEL-FAIL` 诊断直写 `os.Stderr`**：不走 `r.logf`，测试/采集不一定能收进结构化日志；本次靠 decision log 与 breaker 日志补齐链路。
5. **lane_notify 上报未执行**：本会话没有 lane_notify 工具/通道，无法即时上报 blocked/milestone；需 owner 或下一有通道会话补发。

## 6. 解除口径（keeper 判定）

合入部署后连续 20 路零无 external，且 unicom 或被隔离不选或真 lane canary PASS，才可解除；本报告不宣称已解除。
