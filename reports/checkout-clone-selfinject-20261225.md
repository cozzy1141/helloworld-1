CHECKOUT-SELF-INJECT-DONE

# C9 checkout clone 自带 insteadOf/helper 注入 + 注入缺失结构化分型

基线：`~/workspace/tmp-spawn11-merged/bridge`（其 tasks.go 为本地 overlay，未作 diff 依据、未触碰）。
独立副本：`~/workspace/tmp-spawn11-c9/bridge`，GOCACHE/GOPATH/GOTMPDIR 全在 `~/workspace/tmp-spawn11-c9/` 内；
go 命令全部经 flock 双锁（go-gate-1/2.lock），无裸跑。未 SSH 控制面、未派 session、未 push/merge、未打包。

## 改动面（仅 checkout 相关 3 文件）

- `cmd/acp-remote/checkout_clone.go`（实现）
- `cmd/acp-remote/checkout_clone_selfinject_test.go`（新增测试）
- `cmd/acp-remote/checkout_clone_repair_test.go`（既有 smoke 改走自注入夹具：去掉 GIT_CONFIG_GLOBAL 改写，改用
  `checkoutCloneEnvFn` 测试 seam 把 broker 前缀翻译为 file:// 本地 bare repo 前缀 + HOME scrub/GIT_CONFIG_NOSYSTEM=1）

## 实现

1. `checkoutCloneEnv(repo) (env, mode)` / `checkoutCloneEnvFor(repo, prefix, brokerURL, direct)`：
   Exec Env 自带 `GIT_CONFIG_COUNT/KEY_n/VALUE_n` + `BRIDGE_CRED_URL=EffectiveBrokerURL` 现值 +
   `GIT_TERMINAL_PROMPT=0`，不依赖租约全局 gitconfig。token 值永不进 argv/script/Env（测试以 sentinel 断言），
   helper 读租约侧既有 `BRIDGE_CRED_TOKEN`。
   - broker 模式（默认）：**repo 精确更长前缀** `url.<broker prefix><owner>/<repo>.git.insteadOf`
     = `https://github.com/<owner>/<repo>.git` 与 `git@github.com:<owner>/<repo>.git`（同前缀通用条目压不过
     陈旧全局，精确条目可以；shell 实测陈旧 global insteadOf 下精确 env 条目生效）。
   - direct 模式（`BRIDGE_CRED_DIRECT_FETCH=on`，`credtools.DirectFetchEnabled`；`BRIDGE_CRED_DIRECT`
     旧 mint 路径不选此模式，测试断言）：**绝不注入 insteadOf**（直连不增 broker 流量），注入 host-scoped
     `credential.https://github.com.helper=!cred-git-helper --direct` + `useHttpPath=true`（对齐
     `InstallDirectFetchRewrite`）。
   - `credential.helper` 是追加语义：通用与 host-scoped 均先空值条目 reset 再写目标 helper，
     否则全局 staged store 先答。通用 helper 始终注入（broker pushurl 形态）。
2. script 预检只显形不终局：网络操作前 echo 一行
   `injection_state=helper=<present|bridge|missing> token=<present|empty> askpass=<present|empty> legacy_helper=<present|absent>`
   （legacy 从 `--global` scope 读，reset 后 effective config 里已被隐藏）。checkout 在签发前、租约侧
   token 基本不存在，token 空/helper 缺失不单独判死：公开仓/既有通道 clone 成功照常落点（夹具 after 态
   即无 helper 无 token 成功）。helper 缺失但 `bridge cred-git-helper get` 探针可用时（排除 iproute2 同名
   二进制），script 把 env helper 条目改指 `!bridge cred-git-helper`（含 direct host-scoped，reset 在先）。
   已就绪 checkout（.git+HEAD 有效）不跑预检。existing-.git fetch 失败 stderr 现捕获为 clone_err= 行供分型
   （此前只有 clone_error=fetch_head）。
3. Go 侧失败分型 `classifyCheckoutCloneFailure`：`cred_injection_missing`（helper 无法运行；或 auth 形/
   通用失败且 injection_state 显示 helper=missing/token=empty 且无 askpass 形态）/ `cred_auth_failed`
   （401/403/Authentication failed/could not read Username 且注入齐全或 askpass 在场）/ `repo_not_found`
   （Repository not found/404）/ `network_unreachable`（DNS/connect 类，优先于注入缺失）/
   `checkout_clone_failed`（兜底）。decisionf error_code 用分型值，detail 带 `class= mode=broker|direct
   injection=env`；log 带 `class=/mode=/injection=env`。clone_ok 同样带 mode/injection evidence。
4. `credDispatch=nil` 单独显形：log+decisionf `reason=cred-dispatch-disabled`、
   decisionf `error_code=cred_dispatch_disabled`，与 `repo-unresolved` 分开（后者保持原样）。

## fail-first 与验证

- 红：先写测试跑红，`~/workspace/tmp-spawn11-c9/red.log`，rc=1
  （undefined: checkoutCloneEnv/checkoutCloneEnvFor/classifyCheckoutCloneFailure/checkoutCloneEnvFn）。
  命令：`go test ./cmd/acp-remote/ -run 'TestCheckoutCloneEnv|TestCheckoutCloneSelfInject|TestCheckoutCloneInjectionState|TestClassifyCheckoutClone|TestRepairCheckout' -count=1 -v`（flock gate-2）。
- 绿：`go vet ./cmd/acp-remote/` rc=0（vet.log）；
  `go test ./cmd/acp-remote/ -run 'Checkout|TestRepairCheckout|TestClassifyCheckout' -count=1 -v`（flock gate-1，green.log）：
  新增与既有 checkout 测试全 PASS（顶层 35 PASS），含四仓 partial clone、invalid-HEAD fetch、no-origin 修复、
  非空非 git 拒绝、env 形态（broker/direct/开关/token 不泄漏）、injection_state 七形态、分型表 13 例、
  credDispatch=nil 分型、repair 失败分型+evidence。
- 唯一 FAIL：`TestCheckoutOriginProbeStillRunsWithCredential`，基线副本同命令同 FAIL
  （baseline-probe.log rc=1 / c9-probe.log rc=1，probe_rc=128 could not read Username），
  本 VM 环境既有问题、与 C9 无关（origin probe 在 main.go 未触碰）。未修（超出 C9 面），登记为既有红。

## 指标差值（夹具）

无全局注入夹具（临时空 HOME、`GIT_CONFIG_NOSYSTEM=1`、scrub 宿主 `GIT_CONFIG_*`/`BRIDGE_CRED_*`、
受限 PATH、死代理防真网络、不靠 GIT_CONFIG_GLOBAL 改写；broker 前缀翻译为 file:// 本地 bare repo 前缀，
即内部函数传 prefix 的等价夹具）：

- 改前（旧 Exec Env 仅 GIT_TERMINAL_PROMPT=0）：落点 **0/4**（bridge/colab-lab/one-agent/newapi 全失败、无 .git 残留）
- 改后（自注入 env）：落点 **4/4**，HEAD 有效、origin=github、pushurl=broker、injection_state 行在场
- 差值：0% → 100%（n=4，本地夹具）
- frames/eth 流量指标：**UNKNOWN**（本地实现未部署，未测；direct 模式不注入 insteadOf 为保直连的设计断言，
  非流量实测）

## 紧急纠正纳入情况（6 条全纳入）

1. direct 开关用 BRIDGE_CRED_DIRECT_FETCH/DirectFetchEnabled，BRIDGE_CRED_DIRECT 不用 ✓（含反向断言测试）
2. helper env 注入先空值 reset（通用+host-scoped）✓
3. repo 精确更长 insteadOf 前缀；evidence 带 mode=/injection=env ✓
4. 预检只 echo injection_state 不终局，失败后 Go 分型 cred_injection_missing ✓（原任务书的专用 exit code 方案已弃）
5. evidence 以 decisionf 为准；reason 连字符 cred-dispatch-disabled，error_code 下划线 ✓
6. 夹具 scrub + 临时 HOME + NOSYSTEM + 不靠 GIT_CONFIG_GLOBAL；broker 前缀翻译 file:// 已在本报告写明 ✓

## 登记面 / 未闭环

- 合并 ≠ 部署 ≠ 启用：本交付仅本地副本实现+测试，未 push/merge/部署/真 session 验收；
  空仓租约真行（无全局注入时 clone 落点、injection_state 真行、cred-dispatch-disabled evidence 真行）待合并部署后验。
- token 时序未变：checkout 在签发前，broker 模式 clone 仍依赖租约侧既有 token（gate Enabled+LaneEnvFile 等形态）
  或公开仓/既有通道；自注入解决的是 insteadOf/helper 路由缺失，不解决 token 本身缺失——失败时以
  cred_injection_missing 显形，不再装成通用 checkout_clone_failed。
- legacy 全局 helper 被 reset 条目禁用（纠正 2 的既定口径，防 staged store 先答）；injection_state 的
  legacy_helper 仅作证据，分型不以其为放行形态（askpass 才是）。
- 既有红 TestCheckoutOriginProbeStillRunsWithCredential 待另路查（基线同红）。
- checkoutCloneEnvFn 为测试 seam（生产恒为 checkoutCloneEnv），与包内 mcpExecOverride 同类惯例。
