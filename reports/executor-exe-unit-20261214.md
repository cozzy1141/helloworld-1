# Windows exe 执行端一等单元（lane 20261214）

- 仓库：`github.com/stickland1101/bridge`
- 基线：`beta` = `4a01bff`（`git ls-remote` 现场确认，同时是当时 `main` 头）
- 分支：`fix/executor-exe-unit-20261214`（只推本分支；未合入 beta/main，未部署生产）
- 主机：`a377c08ac09f`（Gate0 通过：有 `/work`、staged 凭据、79G 可用、非控制面）
- 隔离目录：`/work/bridge-executor-exe-executor-exe-unit-20261214/repo`

## 1. 交付

### 构建链（exe 一等产物）

| 文件 | 改动 |
| --- | --- |
| `scripts/build-windows.sh` | `ARCHES`（默认 `amd64 arm64`）；每个 exe 的 `.exe.sha256` sidecar + 聚合 `SHA256SUMS`；版本口径写进注释 |
| `Makefile` | `windows-dist` 新增 `WINDOWS_ARCHES ?= amd64 arm64`，透传 `ARCHES` |
| `.github/workflows/windows-build.yml` | `main` push：**只出 amd64，`VERSION=7 位短 SHA`**（与镜像 `sha-<SHORT7>` 同口径，paths 过滤）；`workflow_dispatch`/`windows-v*`：amd64+arm64、`VERSION=`tag 去前缀；`sha256sum -c SHA256SUMS` 后上传 artifact；不建 release、不推镜像 |
| `.cnb.yml` | `main.push` 新增 `windows-exe-main-push`（amd64 + vet + 校验 + `oras push` 到仓库内网 CNB OCI 制品 `bridge-windows-exe:<VERSION>`）；`$` 新增手动触发 `web_trigger_windows_exe_build` / `api_trigger_windows_exe_build` |

不实际对外发布：GitHub 侧只有 workflow artifact；CNB 侧只进仓库内网 OCI 制品库；release 仍是人工步骤。安装器支持 `-DownloadUrl` / `-ReleaseBase`，非交互时可用 `BRIDGE_DOWNLOAD_URL` / `BRIDGE_RELEASE_BASE` 指向内网镜像（真机验收无需 external release）。

### 执行端单元 / manifest / dash

| 文件 | 改动 |
| --- | --- |
| `deploy/executor/manifests/artifacts/bridge-windows-amd64.json` | 新单元：`kind=artifact`、`platform=windows/amd64`、安装/卸载器、`asset` + `asset_sha256_sidecar` + `VERSION`；无任何凭据字段 |
| `internal/dash/executor_install.go` | catalog 新增 `artifacts/bridge-windows-amd64.json`（`bridge-exe`，artifacts 区、可选、默认可用）；内置快照新增 `windows` profile（`agents/pi` 必需 + `pi-acp-pkg` 必需 + `bridge-exe` 默认勾选） |
| `internal/dash/executor_exe_unit_test.go` | 单元目录/形状、manifest 凭据校验、保存回写不丢既有 profile、安装器 env+ASCII 契约 |

配置仍写运行时 `executor.yaml`（version/profiles/agents/artifacts/mcp/skills），**不新增契约字段、禁凭据**（`assertNoCredentials` 递归把关，单测覆盖）。

### 接入（与在飞 4907 对齐）

`fix/dash-enroll-windows-command-20261214` 在我开工后已推送到 `e9fe2c5`，其实现已包含：`ProfileWindows` + roots 盘符/UNC + `provider=windows` 回落、profile 下拉 `windows`、Windows (PowerShell) tab、安装器 `BRIDGE_ENROLL_CODE/BRIDGE_ENROLL_SERVER` env。为避免同文件冲突与重复实现，本分支**原样采用其这 6 个文件/改动**（内容逐字相同），再叠加本 lane 的 exe 单元与构建链：

- `internal/enroll/store.go`、`internal/enroll/store_test.go`
- `internal/dash/device_enroll.go`、`internal/dash/device_enroll_test.go`、`internal/dash/page.go`
- `deploy/windows/install-bridge.ps1`（其 env 契约）+ 本 lane 追加 `BRIDGE_ENROLL_NAME`、`BRIDGE_RELEASE_BASE`、`BRIDGE_DOWNLOAD_URL` 三个 env 扩展
- `docs/windows-serve.md`：采用其 §4/§10 更新，§9 追加 exe 单元与 `SHA256SUMS`/CI 口径

命令契约（两分支一致）：下载 `install-bridge.ps1` → 安装器下载 `bridge-windows-amd64.exe` 并**校验 SHA-256（不匹配即中止）** → 兑换 `POST /api/device/enroll` → 写 `C:\ProgramData\bridge\bridge.token`（SYSTEM/Administrators）→ 注册计划任务 `bridge-serve`（AtStartup/SYSTEM）并启动 serve；卸载脚本停任务、删 token、默认保留用户数据。

### 文档

- 新增 `docs/executor-exe-windows.md`：exe 单元是什么、构建产物、dash 添加（含内网镜像）、卸载、**真机验收清单**、与 4841/4907 边界。
- `docs/windows-serve.md`：§9 补 exe 单元/SHA256SUMS/CNB 口径，交叉链接新文档。

## 2. 验证（本机 Linux，交叉编译）

工具链：`/work/.cache/go/bin/go`（go1.27.5），`GOMODCACHE=/work/.cache/gomodcache`、`GOCACHE=/work/.cache/gobuild`。

| 项 | 命令 | 结果 |
| --- | --- | --- |
| Windows amd64 编译 | `CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build ./...` | exit 0 |
| Windows amd64 vet | `CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go vet ./...` | exit 0 |
| Windows arm64 编译 | `CGO_ENABLED=0 GOOS=windows GOARCH=arm64 go build ./...` | exit 0 |
| 产物构建（amd64） | `ARCHES=amd64 VERSION=f6ba379 bash scripts/build-windows.sh` | exit 0，13M exe + sidecar + SHA256SUMS |
| 校验和自检 | `cd dist/windows && sha256sum -c SHA256SUMS` | `bridge-windows-amd64.exe: OK` |
| Linux 全量单测 | `go test ./...` | **56 ok / 0 FAIL**（基线为 55 ok + 1 flaky；本次全绿） |

产物数字（`VERSION=f6ba379`，即本分支首个提交）：

```
dist/windows/VERSION = f6ba379
sha256(bridge-windows-amd64.exe) = 94400fad17ba684556dbe76b9fcada9e74faa3d6d553e7a347052f795c989aed
dist/windows/bridge-windows-amd64.exe.sha256 = 同值（首字段）
install-bridge.ps1 sha256 = 2474b9af1f0ad52e168ca9e776f8155231d8e357b7a2de3b60b0300409cbd7c5
```

`gofmt -l` 对本次改动的 Go 文件为空；`python3 -c yaml.safe_load` 通过（`.cnb.yml`、workflow）；`bash -n scripts/build-windows.sh` 通过；`install-bridge.ps1` 纯 ASCII（单测断言，PowerShell 5.1 兼容）。

基线已知失败说明：开工时 `go test ./...` 有 1 个既有 flaky
`TestPumpSurvivesRepeatedDisconnects`（`internal/sessionclient`，15.3s 超时；
单独 `-count=1` 通过）。本次最终全量运行未复现，**新增失败 = 0**。

单测覆盖点：

- 单元目录：catalog 有 `bridge-exe`，windows profile 默认勾选、pi 仍必需；default profile 不默认启用。
- manifest：字段形状 + `assertNoCredentials` 通过（模板 `sha256` 留空，构建后可用 sidecar 回填）。
- 保存：windows profile（含 exe 单元）落盘，未提交的既有 profile 不丢，`validateExecutorDoc` 通过。
- profile 校验（采用 4907 测试）：windows roots 接受 `C:\...`/UNC、拒绝 POSIX/相对/`..`，默认 roots 与 `planOnboard` 一致，`provider` 缺省 windows。
- 命令渲染（4907 测试）：profile=windows 时 Windows tab 排第一、`-Roots` 注入、引号双写防注入、其余三 tab 不回归。
- 安装器：env 契约（CODE/SERVER/NAME/RELEASE_BASE/DOWNLOAD_URL）、`/api/device/enroll`、token ACL、AtStartup 计划任务、ASCII。

## 3. 冲突点与集成方式

1. `deploy/windows/install-bridge.ps1`：两分支都在 `$ErrorActionPreference` 后插 env 读取。本分支已基于 4907 内容，只多 3 行（NAME/RELEASE_BASE/DOWNLOAD_URL），**合并 4907 时无冲突**；若 4907 后续改同一段，保留其 `PSBoundParameters.ContainsKey("Server")` 写法，把本分支 3 行 env 回落追加其后即可。
2. `docs/windows-serve.md` §9：本分支在 4907 版本上追加 exe 单元/SHA256SUMS/CNB 段落；合并时取并集（其 §4/§10 不动）。
3. `internal/enroll/store.go`、`internal/dash/device_enroll.go`、`internal/dash/page.go` 及其测试：与 4907 **逐字相同**，合并无冲突；本分支不再有自己的 windows profile 实现（早期重复实现已删）。
4. 构建链（`.cnb.yml`、`.github/workflows/windows-build.yml`、`Makefile`、`scripts/build-windows.sh`）与 4907 无交集。
5. `docs/executor-exe-windows.md`、`deploy/executor/manifests/artifacts/*`、`internal/dash/executor_install*.go` 为新增/独立文件，无冲突。

集成顺序建议：先合 4907（dash/注册码），再合本分支（exe 单元/构建链），最后人工发布 `windows-v*` release（或把 CNB OCI 制品同步到内网镜像）后跑真机清单。

## 4. 回滚

- 分支级：不合入即无影响；合入后 `git revert <merge>` 即可，本分支不改数据库/线上配置。
- 构建链：删除 `.cnb.yml` 的 `windows-exe-main-push` 与 workflow 的 `main` push 触发即停；产物只在 CI artifact/内网 OCI。
- 执行端：dash 取消勾选 `bridge-exe` 或删 `windows` profile；设备侧 `uninstall-bridge.ps1`。
