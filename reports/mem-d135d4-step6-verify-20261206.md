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
