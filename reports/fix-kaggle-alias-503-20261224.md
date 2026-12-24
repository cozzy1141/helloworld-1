# Kaggle 本地 F 路：A+B 集成 + C 独立验收复跑（2026-12-24）

集成树 `~/workspace/tmp-kaggle-integrate/bridge`（cp -a 自基线 tmp-capsfix/bridge，
A/B 改动文件逐一合入、C 两份验收测试原样拷入）。未 SSH、未派 session、未 push/merge；
推合由主会话串行队列（combined22→retention→kaggle）。
C 测试 sha256 与 C 报告一致（router b1c644f9…、preflight ad304ad5…），未改一字。

## 结论

**C 验收 ①② 转绿、③ 保持绿，两条复跑命令 RC=0。** 但 A+B 直拼第一跑是红的
（acceptance1.log，ROUTER_RC=1/PREFLIGHT_RC=1）：A/B 实现落点与 C 冻结验收面
错位三处，F 路补胶水后转绿（acceptance2.log）。自测/独立验收封顶：本地绿，
未合并/未部署/真行 UNKNOWN，不勾 PLAN。

## 第一跑红因（定位到边）

1. **A 边**：只在选择层 `ordered()` 折叠，`Config().Backends` 仍 7 条目；
   C① 断言加载后按端点计 =5。All/排队段/告警行已绿，只差加载口径。
2. **B 边**：empty_backend 分类只落在 sched/acp-remote 层；router 层
   `healthy()` 仍把空载记失败计数（count 1→2）、无 `empty_backend+waited_ms`
   机器行。C② router 组红。
3. **B 边**：preflight 只改拒绝码，拒绝段文本无 `empty_backend/waited_ms`；
   `preflight.Wait` 全空载仍烧满 8s timeout、无 supply_exhausted
   （B 的快速终局只在 acp-remote waitForTargets）。C② preflight 组红。
   preflight ① 拒绝段按端点已绿（A 折叠生效）。

## F 路胶水（三处，均在集成树）

- `internal/router/router.go` `Load()`：Router 构造时 `foldAliases(cfg.Backends)`
  ——Config() 按端点计；`LoadConfig` 保持磁盘原样（设置页仍见别名条目，
  删别名走认领单）；Reload 经 Load 自动折叠；ordered() 再折为幂等兜底。
  `alias.go` foldGroup 补 Token/TokenEnv/TokenFile 补空（canonical 缺凭据时
  不丢别名条目的 token），文件头注释同步新落点。
- `internal/router/router.go` `healthy()`/`probeDebounced()`：空载
  （单点分类 `sched.IsEmptyBackendReason`，backend_busy 不误判）不进失败
  计数、不触发 cooldown、不标去抖 unhealthy、去抖不重探；机器行
  `empty_backend_skip endpoint=<名> failure_class=empty_backend error_code=empty_backend waited_ms=0`
  每空载期一行（emptyLogged 去重，成功/Reload/ResetFailures 清）。
- `internal/preflight/preflight.go`：空载拒绝段文本追加
  `failure_class=empty_backend error_code=empty_backend waited_ms=0`
  （含 resident 分支）；`Plan.SupplyExhausted`（无目标且每段拒绝码都是
  empty_backend 时置位），RejectedText/RejectedTextWithCodes 前置
  `supply_exhausted failure_class=empty_backend error_code=supply_exhausted`
  段；`Wait` 见 SupplyExhausted 立即终局、TimedOut=false。
  注意语义变化：显式 Want 单后端全空载时 Wait 也快速终局不再等注册——
  与规格「全候选空载快速显形」一致，混合拒绝（饱和/冷却/真失败）仍等待。

另：A 的 alias_dedup_test.go gofmt 不干净，F 路 `gofmt -w`（非 C 测试）。

## 冲突解决

A/B 同文件仅 `internal/preflight/preflight.go`，两 hunk 不重叠
（A:349 BackendMatchesName want 匹配；B:457 空载拒绝码），
以 A 版为底 patch B hunk 一次成功，无手工改行。其余文件面不重叠
（diff -rq 对基线核实：A 6 文件、B 8 文件、C 只新增 2 测试；
基线 deploy/__pycache__ 一项与本路无关）。

## 改动文件清单（相对基线，15 文件）

A（别名去重）：`internal/client/client.go`、`internal/router/alias.go`（新）、
`internal/router/alias_dedup_test.go`（新）、`internal/router/router.go`、
`internal/router/router_test.go`、`internal/preflight/preflight.go`（与 B/F 共）
B（503 空载）：`cmd/acp-remote/empty_backend.go`（新）、
`cmd/acp-remote/empty_backend_test.go`（新）、`cmd/acp-remote/main.go`、
`internal/sched/empty_backend.go`（新）、`internal/sched/empty_backend_test.go`（新）、
`internal/sched/colab.go`、`internal/sched/decide.go`、`internal/preflight/preflight.go`（共）
C（验收，原样）：`internal/router/kaggle_alias_503_acceptance_test.go`（新）、
`internal/preflight/kaggle_alias_503_acceptance_test.go`（新）
F 胶水：`internal/router/router.go`、`internal/router/alias.go`、
`internal/preflight/preflight.go`（三文件追加 hunk，无新文件）

## 测试 rc 原文

环境：Go tmp-capsfix/go/bin/go，GOCACHE/GOPATH/GOTMPDIR/TMPDIR 全指
tmp-kaggle-integrate，GOMODCACHE 复用 tmp-capsfix（只读），GOPROXY=off，
GOFLAGS=-p=2，CGO_ENABLED=0。VM load 峰值 ~36，冷缓存首跑约 8 分钟。

C 复跑（acceptance2.log）：
```
go test -vet=off ./internal/router/ -run 'TestKaggleAliasAcceptance|TestKaggle503Acceptance|TestKagglePassToPass' -count=1 -v
--- PASS: TestKaggleAliasAcceptance_FoldSevenEntriesToFiveEndpoints (0.19s)
--- PASS: TestKaggle503Acceptance_EmptySkippedToReadyNoFailureCount (0.09s)
--- PASS: TestKagglePassToPass_ReadyUnaffected (0.08s)
--- PASS: TestKagglePassToPass_BackendBusyStillCooldown (0.01s)
--- PASS: TestKagglePassToPass_NoAliasLoadUnchanged (0.09s)
ok  github.com/stickland1101/bridge/internal/router 0.719s
ROUTER_RC=0
go test -vet=off ./internal/preflight/ -run 'TestKaggleAliasAcceptance|TestKaggle503Acceptance' -count=1 -v
--- PASS: TestKaggleAliasAcceptance_RejectionSegmentsPerEndpoint (0.04s)
--- PASS: TestKaggle503Acceptance_ChooseEmptyThenReady (0.09s)
--- PASS: TestKaggle503Acceptance_AllEmptySupplyExhaustedFast (0.07s)
ok  github.com/stickland1101/bridge/internal/preflight 0.310s
PREFLIGHT_RC=0
```

回归（regression1.log）：
```
go test -vet=off ./internal/router/ -count=1        → ok 9.991s  ROUTER_FULL_RC=0
go test -vet=off ./internal/preflight/ -count=1     → ok 38.092s PREFLIGHT_FULL_RC=0
go test -vet=off ./internal/sched/ -run 'TestEmptyBackend|TestCooldown' → ok SCHED_TARGET_RC=0
go test -vet=off ./cmd/acp-remote/ -run 'TestEmptyBackend|TestAllEmpty|TestCooldownWaitOnce|TestHalfOpenCanary|TestFastFailWait|TestWaitForTargetsNoWait' → ok ACP_TARGET_RC=0
go vet ./internal/router/ ./internal/preflight/ ./internal/sched/ ./internal/client/ ./cmd/acp-remote/ → VET_RC=0
go build ./internal/router/ ./internal/preflight/ ./internal/sched/ ./internal/client/ ./cmd/acp-remote/ ./cmd/bridge/ → BUILD_RELATED_RC=0
go build ./... → BUILD_ALL_RC=1（仅 a2a-server/a2aserver 缺 a2a-go/grpc 模块缓存，GOPROXY=off 存量环境红，与本改动无关，B 路同报）
```
sched 全包未跑（只跑目标组），记 UNKNOWN 不冒充。

冒烟（真二进制）：`go build -o ../bridge-bin ./cmd/bridge` 后
`BRIDGE_CONFIG=tmp-kaggle-a/smoke-backends.json ../bridge-bin sched why pi`
→ SMOKE_RC=0，rejected 恰 5 段（kaggle/kaggle-balsercamps/-3/-4/-5），
无 kaggle-probe/kaggle-balsercamps-2 别名重复段（smoke.log）。

## canonical 口径统一（D 路）

以 A 实现为准：19018 留 `kaggle-balsercamps`、19020 留 `kaggle`，
**最终删名清单：删 `kaggle-probe`、`kaggle-balsercamps-2`**。
复核时 D 路 `backends-alias-cleanup.py` DEFAULT_PREFER 与 CLAIM.md
已对齐此口径（文件头注「F 路对齐 2026-12-24」，应为并行改动先行落地；
D 路 REPORT.md 仍是旧口径历史记录，以脚本+CLAIM 为准）。
F 路复跑自测（fixture 副本 /tmp）：dry-run rc=0（DROP kaggle-probe、
kaggle-balsercamps-2，8→6）、--apply rc=0（备份+APPLIED）、
二次 --apply rc=0（NOCHANGE 幂等）；清理后名单
[kaggle-balsercamps, kaggle, kaggle-balsercamps-3/4/5, unicom]。

## 给主会话的推分支清单

- 分支：`fix/kaggle-alias-503-20261224`；marker：`KAGGLE-ALIAS-503-DONE`
- 内容：集成树 15 文件（上清单）相对基线的 diff；C 两份验收测试随分支带入
  （独立验收面，合并后保留防回归）。基线为 tmp-capsfix 树（beta 前后），
  推前主会话须对 beta 现头做 ancestry/冲突核查（combined22/retention 先行
  可能改动 router/preflight 同文件，冲突时以本报告三处胶水语义为准重放）。
- 报告路径：`reports/fix-kaggle-alias-503-20261224.md`，草稿要点：
  病灶（7 条目/5 端点别名虚增、503 空载烧 600s 排队预算、2/2 自设帽）→
  A 折叠/B 空载分类/F 胶水三处 → C fail-first ①②红③绿→集成转绿 rc 原文 →
  canonical 删名清单 → 部署认领（D 路 CLAIM.md：配置清理+真行+单台≥6）→
  UNKNOWN 清单。合并判据：C 两条复跑命令 RC=0 + router/preflight 全包绿。
- 部署后验收（认领单，部署+30min）：backends 清理 dry-run 核清单→apply→
  回读条目=端点；decision log 新窗拒绝段每端点≤1、无 saturated 2/2；
  空载端点 empty_backend_skip/supply_exhausted 机器行；真 session 落 Kaggle
  双快照增长；单台 ≥6（前提执行端换新 binary，见 E 路）。

## UNKNOWN

- 真行：未合并/未部署/未真派，decision log 新窗、真 session 落点、
  单台 ≥6 全 UNKNOWN≠PASS。
- 半开 canary 真行（external+双快照）：本地只验放行门，待部署后验。
- 供给三数（条目/端点/可派）报表、relay_agents 对账差集行：未做（A 路 successor）。
- 执行端换 binary：清帽动态容量与本路代码都需 Kaggle kernel 换新版
  serve 才生效，只发控制面不闭环（E 路头号缺口）；bootstrap 参数未核。
- dash 展示层：Config() 已折叠，别名卡应随之消失，未实测页面，UNKNOWN。
- strict pin 按别名名：未单独 fixture（A 路遗留）。
- sched 全包、client 全包未跑（目标组+相关包已绿）；整树 build 环境红如上。

## 对齐附记（2026-12-24，beta 338ad04 / combined22 已合后重放）

本包为 F 全量包对 beta 338ad04 的三方重放版（基线 tmp-capsfix，三交集
router.go/preflight.go/decide.go；preflight/decide 零冲突自动合，router 3 冲突
手解：combined22 单池动态 Order 白名单结构保留、过滤改别名感知 orderIndexFor，
oldShadowOrder 取 combined22 legacyOrderCandidates 拆分+别名感知过滤）。
F 三处胶水（Load foldAliases、空载不计数+empty_backend_skip、preflight
拒绝段+SupplyExhausted 快速终局）与 combined22 channel-health gate 均保留。
C 两条验收命令 RC=0，router/preflight 全包 RC=0（日志 tmp-kaggle-align/logs/）。
若 B-only 分支先合 beta，推合者以本包文件面为准去重。
