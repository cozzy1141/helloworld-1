# MS starting 租约注册修复报告（S5 overflow 阻塞项）

- 分支：`fix/ms-lease-starting-register-20261209`
- premise main：`30bf976ad5fa5878caed8dd46c0ebbf64e5d83e8`
- 远程仓库（显式给定）：`https://github.com/stickland1101/bridge.git`
- 派发后端：pi-remote；实际落点：`/work/bridge/ms-lease-starting`（executor workspace，pi 会话）。控制面存在 Go 1.27.4（`/home/collin/.local/go/bin/go`），但 workspace sync 经 SSH 超时；本机安装同版本 Go 1.27.4 完成验证。
- 状态：分支修复进行中；不合 main、不部署。

## 1. Gate0（先于一切代码）

1. `mkdir -p ~/.config/git` → `cp /work/credstage/.git-credentials ~/.config/git/credentials` → `chmod 600`。
2. 首次 `git ls-remote https://github.com/stickland1101/bridge.git` **rc=128**：`fatal: could not read Username for 'https://github.com'`（环境未配置 credential.helper，凭据文件未被 git 读取）。未猎取其他凭据；改用任务允许的另一落点 `~/.git-credentials`（同源复制 + `chmod 600`）并配置 `git config --global credential.helper store`。
3. 再次 `git ls-remote ...` **rc=0**；远端 `refs/heads/main` = `30bf976ad5fa5878caed8dd46c0ebbf64e5d83e8`，与 premise 一致。
4. clone → `git checkout -b fix/ms-lease-starting-register-20261209 30bf976...` → skeleton commit `273b05f` → `git push -u origin ...` 成功。远端无同名分支冲突。

## 2. 机制（已实证前提，未重查）

`internal/relay/relay.go:525` 的 `leaseActive` 只接受 `status` 归一化后为 `"" / "active" / "running"` 且 `expires_at` 未过期的租约。魔搭 serve 在平台 deploying 窗口即启动并注册隧道，此时控制器已签发租约但 status 仍为 `starting`（控制器仅在 tick 观测到 `platform=running` 时翻 `active`；wake 循环令 active 窗口与 serve 注册重试错位）。2026-12-09 14:07:42 relay 日志：

```
REGISTER lease reject name=modelscope-cn-stickland lease="stickland/bridge-ms-stickland#g12": lease 标识与活跃租约不符
```

租约文件条目 id 匹配、expires_at 未过期，唯一不满足的是 `status=starting`。后果：19019 恒 503，魔搭代际进入 `wake_exhausted` 循环（g9/g10/g11/g12）。12-03 魔搭注册曾靠 tick 翻 active 后重试偶然通过，属同一竞态。修复仅把 `starting` 纳入可注册活跃态：HMAC token（`auth.Verify`）、精确 lease id、未过期三项绑定语义不变；不放行 `draining/lost/stopped` 或过期条目。

## 3. 复现红证据（premise 代码 + 新增测试）

新增用例（commit `2665dcc`，已 push）：

- `cmd/bridge/relay_lease_4to1_test.go`：`TestRelayGroupLeaseValidationMatrix/MS-starting-正例` 加入矩阵；租约 id `stickland/bridge-ms-stickland#g12`、`status=starting`、`expires_at=now+1h`，以 `modelscope-cn-stickland` 注册，应放行。
- `internal/relay/relay_lease_test.go`：`TestLeaseActiveStatusMatrix` 覆盖 `"" / active / running / starting / "  STARTING "`（归一化）为正，`starting`+过期、`draining / lost / stopped` 为负。

premise 代码执行 `go test ./internal/relay/... ./cmd/bridge/...`：**rc=1**。关键失败原文：

```
--- FAIL: TestLeaseActiveStatusMatrix (0.00s)
    --- FAIL: TestLeaseActiveStatusMatrix/starting (0.00s)
        relay_lease_test.go:88: status="starting" expires=1796800623: leaseActive()=false, want true
    --- FAIL: TestLeaseActiveStatusMatrix/__STARTING_ (0.00s)
        relay_lease_test.go:88: status="  STARTING " expires=1796800623: leaseActive()=false, want true

--- FAIL: TestRelayGroupLeaseValidationMatrix (0.02s)
    --- FAIL: TestRelayGroupLeaseValidationMatrix/MS-starting-正例 (0.00s)
        relay_lease_4to1_test.go:158: 应放行，实际拒绝 reason="lease 标识与活跃租约不符": wait register ack: websocket: close 1006 (abnormal closure): unexpected EOF
```

同次运行日志复现了生产拒绝形态（与 2026-12-09 14:07:42 日志同因）：

```
REGISTER lease reject name=modelscope-cn-stickland lease="stickland/bridge-ms-stickland#g12": lease 标识与活跃租约不符
```
