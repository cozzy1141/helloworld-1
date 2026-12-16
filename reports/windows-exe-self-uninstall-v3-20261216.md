# Windows exe 删卡后停止重连并自卸载 v3 交付报告（WINDOWS-EXE-UNINSTALL-V3-1103-DONE）

- 分支：`fix/windows-exe-self-uninstall-v3-20261216`
- 基线：`beta=2e4202e`（merge: fix/capability-branch-delete-20261216 into beta）
- lane_id：`lane-windowsv31103`
- 隔离工作区：`/work/bridge-lane-windowsv31103`
- 临时/日志目录：`/tmp/lane-lane-windowsv31103/`
- marker：`WINDOWS-EXE-UNINSTALL-V3-1103-DONE`

## 1. 结论与与 v2 的差异

本分支基于最新 `beta` 重新落地
`fix/windows-exe-self-uninstall-v2-20261216@d1979e0` 中
`befeee8`（`fix(windows): self-uninstall bridge.exe on permanent deregistration`）
的改动：Windows `bridge.exe serve` 收到控制面永久拒绝（删卡/吊销）后停止退避重连，
执行本地清理并退出；瞬时故障/HTTP 4xx/5xx 保持退避重连且绝不清理。

与 v2 的差异仅在与 `beta` 演进后冲突的 `internal/relay/relay.go`：

1. `Server` 字段冲突：保留 `beta` 新增/现存的 `cfg`、`started`、`enabled` 字段
   （v2 基线没有 `started`），并加入 v2 的 `backendsReady atomic.Bool` 及注释。
2. `syncBackends` 读到 `nil` 真相源分支：保留 `beta` 的
   `s.hotReload.sourceUnavailable.Add(1)` 与既有注释语义，并追加
   `s.backendsReady.Store(false)`，使读不到真相源时拒绝仍保持瞬时语义，
   不会误告诉执行端“设备已删除”。
3. 其余文件（`cmd/bridge/serve.go`、`internal/relay/dial.go`、
   `internal/selfuninstall/*`、测试与文档）与 v2 内容一致；分支基线从 v2 的
   `3b6d51c` 换到 `2e4202e`，提交为 `5497245`（单提交）。
4. `reports/windows-exe-self-uninstall-20261216.md` 为随 cherry-pick 带入的
   v2 历史报告；本文件是 v3 交付报告。

功能边界与 v2 一致：清理 token/env/enroll 元数据、Windows 计划任务及同名服务、
`serve.cmd`/`install.json`、删除 `bridge.exe`；保留 `serve.log` 与安装目录；
`MoveFileEx` 重启兜底；token 代际保护与幂等；清理失败仍退出 0 防止计划任务拉起。
未部署、未重启、未改控制面配置。

## 2. Gate0 与隔离

```text
hostname=b71743755008（非 hcss-ecs-47d5；12位hex不单独证明，按正面核查）
/work/bridge 存在，origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git
origin/beta=2e4202e1fd154d302cb239b836c54aece5efdc81
df /work 可用 107G（>=20G）
隔离 worktree=/work/bridge-lane-windowsv31103
会话临时目录/Go cache/log=/tmp/lane-lane-windowsv31103/
```

- 凭据走 capability/broker 配置的 git helper；分支拉取使用单分支显式 refspec +
  `--filter=tree:0`，未使用 `--no-filter`/`--unshallow`/`--find-object`/批量 blob 比对。
- cherry-pick `befeee8` 出现 `internal/relay/relay.go` 两处冲突，按 §1 解决；
  `gofmt` 后无冲突标记，`git diff --check` 通过。

## 3. 验证命令与结果

环境：Go 1.27.5（Linux amd64），`GOCACHE`/`GOMODCACHE`/`GOTMPDIR` 位于
`/tmp/lane-lane-windowsv31103/`，`GOMAXPROCS=2`。

### 3.1 相关包测试（PASS）

```bash
go test ./internal/selfuninstall ./internal/relay ./cmd/bridge -count=1
# ok github.com/stickland1101/bridge/internal/selfuninstall 0.020s
# ok github.com/stickland1101/bridge/internal/relay         2.386s
# ok github.com/stickland1101/bridge/cmd/bridge             27.381s
# FOCUSED_EXIT=0
```

日志：`/tmp/lane-lane-windowsv31103/test-focused.log`

定向执行本次新增的 cmd/bridge 自卸载/退避用例：

```bash
go test -vet=off -v ./cmd/bridge -run '^TestRunReverse' -count=1 -timeout 600s
# PASS（含 TestRunReversePermanentRejectCleansUp[device_removed/token_revoked]、
# TestRunReversePermanentRejectCleanupErrorStillStops、TestRunReverseTransientKeepsBackoff 等）
# CMDBRIDGE_EXIT=0
```

日志：`/tmp/lane-lane-windowsv31103/test-cmdbridge-focused.log`

### 3.2 Linux 构建（PASS）

```bash
go build ./...
# BUILD_LINUX_EXIT=0
```

日志：`/tmp/lane-lane-windowsv31103/build-linux.log`

### 3.3 定向 race 测试（PASS）

```bash
go test -race ./internal/selfuninstall ./internal/relay -count=1
# ok github.com/stickland1101/bridge/internal/selfuninstall 1.074s
# ok github.com/stickland1101/bridge/internal/relay         5.851s
# RACE_QUICK_EXIT=0
```

日志：`/tmp/lane-lane-windowsv31103/test-race-quick.log`
（不做整个 `cmd/bridge` 的 `-race`，避免重复编译大型 sqlite 依赖及既有非本分支
race 抖动；`cmd/bridge` 由 §3.1 全包非 race 测试与 §3.2 Linux 构建覆盖。）

### 3.4 Windows amd64 交叉构建/静态检查（生产包 PASS；既有测试文件阻塞）

```bash
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build ./cmd/bridge ./internal/selfuninstall
# WIN_BUILD_EXIT=0
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -o /tmp/lane-lane-windowsv31103/bridge-win-amd64.exe ./cmd/bridge
# WIN_BUILD_BIN_EXIT=0
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go vet ./internal/selfuninstall ./internal/relay
# WIN_VET_INTERNAL_EXIT=0
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go test -c -o /tmp/lane-lane-windowsv31103/selfuninstall.test.exe ./internal/selfuninstall
# WIN_TEST_SELF_EXIT=0
```

日志：`/tmp/lane-lane-windowsv31103/build-windows-pass.log`、
`build-windows.log`。

已知阻塞（既有 beta 测试，非本分支 diff）：

```bash
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go vet ./cmd/bridge
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go test -c -o /tmp/lane-lane-windowsv31103/cmd-bridge.test.exe ./cmd/bridge
# 均失败：cmd/bridge/relay_rebuild_deploy_test.go:208: undefined: syscall.Credential
# / unknown field Credential in struct literal of type syscall.SysProcAttr
```

该文件不在本分支 diff 中，基线 `origin/beta` 已存在，属于 Windows 平台测试
可移植性问题；已通过 `lane_notify` milestone 上报（见 §4）。边界：以上均为
Linux 上交叉编译/vet/测试编译，未在真实 Windows 上运行测试，上线前仍需按
v2 报告 §5 真机验收。

## 4. 新问题

1. **既有 Windows 测试编译问题（非本分支改动引入）**：
   `cmd/bridge/relay_rebuild_deploy_test.go:208` 使用 `syscall.Credential` /
   `SysProcAttr.Credential`，在 `GOOS=windows` 下 `go vet ./cmd/bridge` 与
   `go test -c ./cmd/bridge` 编译失败；基线 `origin/beta` 已存在该文件，本分支
   未修改它。影响仅限 Windows 目标下的 cmd/bridge 测试/vet 编译，不影响本分支
   Linux 测试与 Windows 生产二进制构建。建议后续任务用 build tag/平台 stub
   修复该测试（或仅在 Linux 跑该用例）。已通过 `lane_notify` milestone 上报
   （`/tmp/.local/state/bridge/lane-inbox/lane-windowsv31103/1-milestone-20261216T051348Z.json`）。
2. **既有测试竞态（非本分支改动引入）**：
   `internal/relay/relay_fencing_test.go:367` 的
   `TestFenceRejectLogConcurrentNoLostCount` 在 beta 基线上用
   `-race -count=10` 运行会偶发丢计数（一次复现 want 1599 got 1112，
   首条 drain 竞态）；此前会话已通过 `lane_notify` milestone 上报。本分支未改
   该测试与相关 fencing 逻辑；建议另开任务修复测试/首条 drain 竞态。验收改用
   定向 race + 非 race 相关包全量测试，避免把该既有抖动误判为本分支回归。
3. 本分支未发现其他新问题。

## 5. 部署后真机验收与回滚

真机验收步骤沿用 v2 报告 §5（先升级 relay 再升级 Windows exe；覆盖删卡自卸载、
瞬时故障不误删、重启兜底、重新注册幂等、保留 `serve.log`/安装目录）；本 lane
未部署、未重启、未改控制面配置，仅推送指定分支供审核合并到 beta，不直推 main。
如需回滚，回退对应提交/merge 即可。
