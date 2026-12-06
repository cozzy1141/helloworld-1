# bridge MEM D135+D4 联合第6步独立复验报告

- 性质：独立复验（只测不修，分支-only `verify/mem-d135-d4-step6-20261206`，禁写 main、禁部署）
- 显式远端：https://github.com/stickland1101/bridge.git（不从租约文件推断）
- 被验实施：
  - 3680 MEM-D135-FIX-DONE：`feat/mem-d135-fix-20261206` @ `2adf6cc9bed1b6b51f63a801feea7867f9a51a05`（报告 `reports/mem-d135-fix-20261206.md`）
  - 3632 MEM-D4-DONE：`feat/mem-d4-executor-dist-20261206` @ `e89bbfab4ad11f9d7b752f981b723735264d58aa`（执行端二进制已切 `f0f697a`，sha `4cfc0f3b…`）
- 基线：main `7b4adb2c96f30f56a307c8b1153a6b79f3e8e33b`（目标定向取；候选 merge-base 为 `f0f697a16d4da83d03f7e14d63e65c1c700774bb`，双侧对账口径块4定）
- 落点：hostname `fb4f7d79cbca`，后端 `PI_PROVIDER=gptload`，`PI_MODEL=stealth/tinsel-alpha`（pi harness）
- Go 工具链：`/tmp/gosdk/bin/go`（实测 `go version go1.27.4 linux/amd64`）；不在控制面编译

## Gate0 凭据与连通性
- 首个工具调用为真实 bash：复制 `/work/credstage/.git-credentials` -> `~/.config/git/credentials`（chmod 600）+ `credential.helper store`（凭据不打印）
- `timeout 60 git ls-remote https://github.com/stickland1101/bridge.git HEAD` -> `7b4adb2c96f30f56a307c8b1153a6b79f3e8e33b`, rc=0
- 定向复核：candidate=`2adf6cc…`、main=`7b4adb2…`、mem-d4=`e89bbfa…` 均与背景一致，rc=0
- 取仓：独占目录 `/work/bridge-memverify-20261206`，`--filter=tree:0 --sparse --no-checkout --single-branch` 定向取 candidate 后定向 fetch main 与 mem-d4 refs；未用 raw clone / blob:none / fetch --all
Gate0 结论: PASS

## 复验面（待逐块回填实测原文）
- 块1 D1：`poolDecidePinMem` 直调、整池过滤保留 pin 码、生产预过滤路径不变（定向复跑）
- 块2 D3：PIN+MEM 6 用例常驻复跑（strict/prefer x 放行/拒绝/代次/预留含记账断言）
- 块3 D5：`defaultConfigPath` 三档 + `BRIDGE_CONFIG` 最高优、二进制 fakehome e2e 复跑
- 块4 双侧对账：候选 vs 基线 main 同步重跑全量 51 包，失败集逐名对称差=0 才 PASS（flake 须双侧隔离+重复定性）
- 块5 D4 面：`/dl/bridge/4cfc0f3b…` 回读 200+X-Bridge-Sha256、新租约 mem_* 上报抽查（health 只读）、`stage_bridge_bin.sh --check` dry-run（不真回滚、不重启）

## 块1 D1 定向复跑（hostname fb4f7d79cbca）
工具链：`/tmp/gosdk/bin/go`（go1.27.4 linux/amd64，`GOTOOLCHAIN=local CGO_ENABLED=0`）；对象 = candidate `2adf6cc…` 工作树。
- 直调透出 MEM 码：`go test -count=1 -run 'TestPoolDecidePinMem|TestColabAdmissionReservedPinMem' -v ./internal/sched` → 3 项 PASS，`ok ... 0.026s`，rc=0。
  - `TestPoolDecidePinMemUnfilteredMemNotMaskedByPin`：未预过滤 [colab-a 非pin, colab-d pin 且 6000+900=6900>6800] → `rejectCode=resource_pressure_mem`（断言内），`mem_admit admitted=false used=6000 reserved=0 est=900 projected=6900 limit=6800`。
  - `TestColabAdmissionReservedPinMemUnfilteredCodeIsMem`：准入入口同场景码=`resource_pressure_mem`、不记账（断言内）。
- 整池过滤保留 pin 码：`TestPoolDecidePinMemAllFilteredKeepsPinCode` PASS——整池未命中=`pin_mismatch`、整池代次不符=`pin_generation_mismatch`（断言内），未回归成“pin 码永不出现”。
- 生产预过滤路径不变：candidate vs 同步基线 `f0f697a` 的 diff 仅 `cmd/bridge/{exec,shim}.go`、`internal/sched/colab_pool.go`、2 测试文件与实施报告，`internal/preflight` 零改动；`preflight.go:560` 仍先 `FilterLeasesForPinStrict` 缩租约再进决策。复跑 `go test -count=1 -run 'Mem|Pin|Strict|PoolDecide' ./internal/sched/ ./internal/preflight/` → 双 `ok`（0.218s/0.657s），rc=0。
块1 结论: PASS

## 块2 D3 PIN+MEM 6 用例常驻复跑
- `go test -count=1 -run 'TestPinMem' -v ./internal/sched` → 6 项 PASS，`ok ... 0.025s`，rc=0。逐项（断言均在用例内）：
  - `TestPinMemStrictHitAndMemAdmit`：strict 命中+放行（5000+200=5200≤6800），只准入 colab-d，`MemProjectedMB=5200/MemEstMB=200`，预留记账 `InflightReservedMB[colab-d]==200`。
  - `TestPinMemStrictHitAndMemReject`：strict 命中+拒绝（6000+900=6900>6800），码 `resource_pressure_mem`，不记账（预留==0）。
  - `TestPinMemStrictGenerationMismatchWithMemPressure`：代次不符+MEM 压力，码 `pin_generation_mismatch`。
  - `TestPinMemPreferHitAndMemAdmit`：prefer 命中+放行，两台保留、pin 目标 `PinAffinity=5.0` 排第一、两台投影均 5200（日志双 `mem_admit admitted=true`）。
  - `TestPinMemPreferMissAndMemReject`：prefer 代次失效降级+MEM 拒绝，码 `resource_pressure_mem`，`pinNote` 含失效/降级。
  - `TestPinMemStrictReservedMBBoundary`：仅预留顶限——reserved 1500→投影 6700 放行且 `MemReservedMB=1500`；reserved 1700→6900 拒绝（日志两行 `mem_admit` 对应）。
块2 结论: PASS

## 块3 D5：defaultConfigPath 三档 + BRIDGE_CONFIG 最高优（单元 + 二进制 e2e）
- 单元：`go test -count=1 -run 'TestDefaultConfigPath|TestSchedWhyRunsUnderFakeHome' -v ./cmd/bridge` → 3 项 PASS，`ok ... 0.142s`，rc=0。
  - `TestDefaultConfigPathFollowsFakeHome`：$HOME 下有配置 → 默认路径即 fakehome 配置，`loadRouterConfig("")` 同路径。
  - `TestDefaultConfigPathEnvWinsOverFakeHome`：`BRIDGE_CONFIG` 压过 $HOME 解析。
  - `TestSchedWhyRunsUnderFakeHome`：fakehome 不带 `-config` 跑完 why（key/agent/would be/wait_reason/local 全在）且不写租约文件。
- 二进制 e2e（本 lane 自编 `/tmp/memstep6-evidence/bridge-verify`，`go build ./cmd/bridge`，源码=candidate；状态 env 全指 temp 目录）：
  - 档A $HOME 命中：`HOME=<fakeA>`（配置在 fakeA）→ rc=0，`would be: local / local`、`wait_reason: ok`，`LEASE_WRITTEN=no`。
  - 档B 生产回退：`HOME=/root`（`/root/.config/bridge/backends.json` 不存在）、配置临时放 `/home/collin/.config/bridge/backends.json` → rc=0，同上输出；测后已删该临时配置并回读 `/home/collin/.config` 不存在（未污染 `/work/bridge`）。
  - 档C 缺配置报错：`HOME=<emptyC>`、collin/root 两处均无配置 → rc=1，报错路径=`$HOME/.config/bridge/backends.json`（`加载配置 /tmp/memstep6-evidence/emptyC/.config/bridge/backends.json 失败: ... no such file or directory`），不再是 `/root` 固定路径。
  - 档D `BRIDGE_CONFIG` 最高优（二进制）：`HOME=<emptyC>` 且 `BRIDGE_CONFIG=<fakeA 配置>` → rc=0，`would be: local / local`，不写租约。
块3 结论: PASS

## 块4 双侧对账：候选 vs 基线 main 同步重跑全量（51 包）
- 口径：候选侧 = 本 verify 分支 HEAD（代码与 `2adf6cc…` 一致，仅本报告 .md 增量）；基线侧 = main `7b4adb2c96f30f56a307c8b1153a6b79f3e8e33b`（同仓 detached 定向 checkout 同步重跑，工具链/环境同块1：go1.27.4，`GOTOOLCHAIN=local CGO_ENABLED=0`，`-count=1 ./...`）。
- 包名单对账：双侧 `go list ./...` 各 51 包且逐名一致（`diff` rc=0），其中 47 个有测试包 + 4 个 `[no test files]`（`test/a2a/{cmd/golden,harness,stub,stubserver}`）。
- 正式首轮作废说明（如实登记，不入对账）：首次候选全量在稀疏 cone 未含 `deploy/` 时跑出 `cmd/a2a-server`/`cmd/bridge` 13 项读 `deploy/docker/*` 文件失败，定位为取仓稀疏面不全而非代码行为；扩稀疏含 `deploy/docs/.github/.claude/.pi` 后双侧正式重跑，以下为正式结果。
| 侧 | HEAD | rc | ok 包 | FAIL 包 | FAIL 用例 |
|----|------|----|-------|---------|-----------|
| 候选 | verify `8729eb4…`（代码=`2adf6cc…`） | 0 | 47 | 无 | 无 |
| 基线 main | `7b4adb2…` | 0 | 47 | 无 | 无 |
- 失败集逐名对称差：包级 cand=∅、main=∅，对称差=∅；用例级 `--- FAIL` cand=∅、main=∅，对称差=∅。两轮正式跑均在宿主高负载下完成（loadavg ~17–19），无 flake 触发，故本块无需隔离/重复定性，不以 flake 口径冒充通过。
- 触碰包在正式全量中双侧均为 ok：候选 `cmd/bridge 30.789s`、`internal/sched 7.620s`、`internal/preflight 11.674s`；基线 `cmd/bridge 29.085s`、`internal/sched 5.442s`、`internal/preflight 12.406s`。
块4 结论: PASS（正式双侧全量 rc 均为 0，失败集对称差=0）
