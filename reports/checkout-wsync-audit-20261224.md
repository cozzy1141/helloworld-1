CHECKOUT-WSYNC-DONE
# checkout_not_ready / wsync 四仓审计+小洞修复（2026-12-24，B路本地，未push/merge）

副本：`~/workspace/tmp-spawn11-b/bridge`（cp -a tmp-capsfix/bridge；gocache/gopath/gotmp 均在本目录，GOMODCACHE 复用 tmp-capsfix 只读模块缓存，GOPROXY=off；go=tmp-capsfix/go/bin/go 1.27.5，PATH 无 go）。未 SSH、未派 session、未 push/merge，主协调统一合 beta。

## 结论表

| 项 | 状态 | 证据 file:line |
|---|---|---|
| 缺仓 partial clone repair（四仓各可修） | 已修未勾（8382 报告 WSYNCFour-20261223-DONE） | cmd/acp-remote/checkout_clone.go:33-84 脚本 tree:0/depth1/single-branch、双URL origin=github+pushurl=broker(:112-124)；main.go:4588-4597 repairCheckout 先 clone repair 后 wsync 回退；测试 checkout_clone_repair_test.go:122 四仓、:195 就绪不clone、:238 无效HEAD就地修、:296 非空非git拒绝 |
| checkout_not_ready 换候选不终局 cancel | 已修未勾 | main.go:3655 handleDeterministicSpawnFailure("checkout_not_ready")；artifact_failure.go:177-181 起 deterministic 路（短熔断+换候选/退避入队）；spawn_breaker.go:197 deterministic 分支含 checkout_not_ready/agent_probe_failed/mcp_tunnel_failed |
| precheck 缺仓可修不误杀候选 | 已修未勾 | spawn_candidate_precheck.go:131-155（!Exists 且 checkoutRepairPossible 则不记 defect）；:190-199 checkoutRepairPossible |
| **已有 .git 但无 origin remote（seed/init 残留）** | **真残余→本路已修** | 旧 checkout_clone.go 脚本无条件 `remote set-url origin`，无 remote 时 git rc=2 `error: No such remote 'origin'`（本机直验）→ clone_error=set_origin rc=5 → wsync skip → quarantine。probe 侧 internal/sched/checkout.go:64-65 缺 remote.origin 为确证损坏，本应可修却必死 |
| wsync 四仓主动同步（spawn 前四仓齐全） | 真残余（未做，属 colab-lab provisioning） | bridge 仓内无 workspace_provision 实现（grep workspace_provision 零命中）；repair 只修被绑定单仓（main.go:4538 checkoutGateTargets 单 src、4588 repairCheckout 单 src）；8382 报告 §9.1/9.2 同结论：provisioning broker-origin 403 + 只修绑定仓 |
| 空目录 EmptyWorkspace 降级放行不 clone | 真残余（有意设计，待裁决） | main.go:4702-4708 allow_empty 在 repair 之前；internal/sched/checkout.go:87-90 EmptyWorkspace。空 /work/<repo> 目录存在时 session 落空仓而非 clone——与「缺目录才修」不一致；改它会动健康租约语义，未在本路小洞内改 |
| 隔离 TTL 到期只读复探、永不 repair | 真残余 | main.go:4684-4700 expiredReprobe 分支只 renew 隔离不调 repairCheckout；缺仓租约即使 clone 通路已恢复也只能靠外部修好后复探清隔离 |
| clone 依赖租约侧 insteadOf/helper 注入 | 真残余（注入缺失时 repair 同样失败） | checkout_clone.go:146-155 Exec Env 仅 GIT_TERMINAL_PROMPT=0，无 insteadOf/helper 注入；origin=github 私仓 clone 靠租约全局改写（脚本注释 :30-32 明示 detour）。insteadOf 未注入正是原始根因之一，repair 不自带注入 |
| credDispatch=nil 时 repair 跳过 | 真残余（低） | checkout_clone.go:87 checkoutRepoForPath credDispatch nil 直接 repo-unresolved skip；无 folder map/声明仓时缺仓必隔离换端 |

## 本路修复（fail-first）

- 生产：`cmd/acp-remote/checkout_clone.go` checkoutCloneScript 已有 .git 分支：`remote get-url origin` 存在才 set-url，否则 `remote add origin`（+5/-1 行脚本）。其余不变：pushurl 规范化、HEAD 无效才 fetch tree:0+detach、非空非 git 拒绝、工作区文件保留。
- 测试：`cmd/acp-remote/checkout_clone_repair_test.go` 新增 `TestCheckoutGateExistingGitNoOriginRemoteRepair`（git init 无 remote+未跟踪文件，经真 ensureCheckoutReadyFor+真 git+insteadOf→file:// 上游，断言 HEAD 有效/origin=github/pushurl=broker/文件保留）。
- 红（修复前，RC=1）原文节选：
```
exec stderr: error: No such remote 'origin'
DISPATCH-CHECKOUT-CLONE-FAIL ... rc=5 out=clone_error=set_origin
DISPATCH-CHECKOUT-QUARANTINE ... reason=HEAD 无效（空仓库或损坏）
--- FAIL: TestCheckoutGateExistingGitNoOriginRemoteRepair (12.43s)
```
- 绿+冒烟（真 checkout 门+真 git，-v 原文，TEST_RC=0）：
```
=== RUN   TestCheckoutGatePartialCloneRepairsMissingFourRepos
--- PASS: TestCheckoutGatePartialCloneRepairsMissingFourRepos (82.80s)
=== RUN   TestCheckoutGateReadyLeaseSkipsCloneRepair
--- PASS: TestCheckoutGateReadyLeaseSkipsCloneRepair (13.22s)
=== RUN   TestCheckoutGateExistingGitInvalidHeadFetchAndKeepWorktree
--- PASS: TestCheckoutGateExistingGitInvalidHeadFetchAndKeepWorktree (21.82s)
=== RUN   TestCheckoutCloneRepairRefusesNonEmptyNonGitDir
--- PASS: TestCheckoutCloneRepairRefusesNonEmptyNonGitDir (1.21s)
=== RUN   TestCheckoutGateExistingGitNoOriginRemoteRepair
--- PASS: TestCheckoutGateExistingGitNoOriginRemoteRepair (23.74s)
PASS
ok  github.com/stickland1101/bridge/cmd/acp-remote  143.883s
```
（时长含本机多路并行编译负载；首轮红因 /tmp tmpfs 512M 满盘 build failed，改 GOTMPDIR/TMPDIR 到本目录后真红，-vet=off 跑 test、vet 单跑。）
- vet：`go vet ./cmd/acp-remote` VET_RC=0（无输出）。

## 登记面
无新文件/清单/配置登记：改既有脚本常量+既有测试文件，随 go build 自动编译。报告本文件 reports/checkout-wsync-audit-20261224.md。

## 未闭环 successor（负责人+截止）
1. wsync 四仓主动同步/provisioning 双URL（colab-lab workspace_provision broker-origin 403）：负责人=主协调派 colab-lab session（folder91），截止 2026-12-26；验收=新租约 /work 四仓 .git+HEAD+双URL 真行。
2. EmptyWorkspace 空目录改 clone repair 或明示裁决保留：负责人=主会话裁决后派 bridge session，截止 2026-12-26。
3. expiredReprobe 到期允许一次 clone repair 再 renew：负责人=bridge session，截止 2026-12-27；fail-first 隔离到期+缺仓 fixture。
4. repair Exec 自带 insteadOf/helper 注入（不依赖租约全局）：负责人=cred/checkout session，截止 2026-12-27；与 cred 直连推广同批验。
5. 本修复合 beta 后部署回测：真 session 落无 origin 残留租约或 canary 任务书，负责人=主协调，合并后 24h 内；PLAN §1.1 勾选须部署+20路零cancelled，不因本报告勾。
