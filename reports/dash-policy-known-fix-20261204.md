# DASH policy known 修复报告

- 分支：`fix/dash-policy-known-20261204`
- 基线：`feat/dash-three-pool-20261203` @ `e0b1fd9`
- 远端：`https://github.com/stickland1101/bridge.git`
- 范围：仅本修复分支；未合入 `main`，未部署

## Gate0

- `~/.config/git` 已创建。
- 凭据源使用 `/work/credstage/.git-credentials`，复制到 `~/.config/git/credentials`；仅检查元数据：397 字节、权限 600；本报告不记录凭据内容。
- 对显式远端 `https://github.com/stickland1101/bridge.git` 执行 `git ls-remote`，返回 `rc=0`。
- 骨架检查点：`331a8a3`，已推送到 `fix/dash-policy-known-20261204`。

## 根因

`internal/sched/policy.go` 的既有 `LoadPolicy` 约定是：策略文件不存在时返回默认策略和 nil error。三池采集层 `internal/dash/three_pool.go` 只检查 error，因此把“文件不存在时的默认 `include_leased_pools=false`”误当成明确配置，置 `Gate.Known=true`，页面随后显示「S5 启用门未开启」。

`LoadPolicy` 由调度主路径、回收命令、ACP 策略加载、Dash 调度状态展示、Dash 设置读取/校验/保存等调用方共用；直接改变缺失文件的 error 或默认策略语义会扩大影响。因此本修复保留 `LoadPolicy` 既有行为，增加 `LoadPolicyWithStatus` 返回策略、字段是否明确配置和读取错误，只有三池采集层使用该状态。

## 改动文件与影响面

- `internal/sched/policy.go`：新增 `LoadPolicyWithStatus`；识别文件缺失、空文件、读取错误、损坏 JSON，以及 `floor.include_leased_pools` 是否为明确布尔字段。`LoadPolicy` 委托该函数但继续只返回原有策略和错误语义。
- `internal/sched/decide_test.go`：覆盖缺失、显式 false、显式 true、损坏、不可读和字段省略状态。
- `internal/dash/three_pool.go`：三池 Gate 仅在策略文件读取成功且 `include_leased_pools` 明确存在时置 `Known=true`；否则保持未知。
- `internal/dash/three_pool_test.go`：覆盖缺失→unknown、显式 false→known+未翻牌、显式 true→known+已翻牌、损坏/不可读→unknown。
- `reports/dash-policy-known-fix-20261204.md`：本报告。

`LoadPolicy` 的全部生产调用方已核对：`cmd/bridge/schedwire.go`、`cmd/bridge/exec.go`、`cmd/bridge/sched_reap.go`、`cmd/acp-remote/main.go`、`internal/dash/dash.go`、`internal/dash/settings.go`；它们继续使用兼容的 `LoadPolicy` 路径。新增状态接口仅由三池采集使用。

## 测试与基线对账

定向测试已通过：

- `go test ./internal/sched/... ./internal/dash/... -count=1`
- `internal/sched`：PASS
- `internal/dash`：PASS

全量测试、`go vet` 和与 `e0b1fd9` 基线的包/失败集对账待完成。

## 复验裁定对应关系

- missing-policy：已修复。策略文件不存在或读不到时三池 Gate 为 `Known=false`，页面走「启用门状态未知」。
- favicon 404：沿用复验裁定 PASS，本修复未触碰。
- 0.75%→0.8%：沿用复验裁定 PASS，本修复未触碰。
