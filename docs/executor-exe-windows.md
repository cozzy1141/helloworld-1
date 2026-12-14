# Windows exe 执行端（一等执行端单元）

这份文档只讲「把 Windows exe 执行端接进 dash 执行端目录 + 注册码」的添加/卸载/
真机验收。原理、拓扑与 PowerShell 安装器细节见 [windows-serve.md](windows-serve.md)。

基线：`beta`。分支：`fix/executor-exe-unit-20261214`。不合入、不发布。

## 1. 它是什么

| 层 | 落地 |
| --- | --- |
| 构建链 | `make windows-dist` / CI 只出 `bridge-windows-<arch>.exe` + `.sha256` + `SHA256SUMS` + `VERSION`；**不发布**到 GitHub Release |
| 版本 | main 推送构建时 `VERSION=7 位短 SHA`（与镜像 tag `sha-<SHORT7>` 同口径）；`windows-v*` tag 用去掉前缀的版本号 |
| 执行端目录 | `artifacts/bridge-windows-amd64.json`（`bridge-exe` 单元），在 dash「执行端安装」页的工件区可勾选/查看 |
| profile | 内置 `windows` profile：pi（必需）+ pi-acp-pkg（必需）+ bridge-exe（默认勾选，可取消） |
| 配置契约 | 仍写 `<config-dir>/executor.yaml`（version 1 / profiles / agents / artifacts / mcp / skills），**不新增字段、不放凭据** |
| 注册 | `profile=windows` 的一次性注册码；provider 缺省 `windows` → 注册路径 `/v1/tunnel/register-windows`；roots 是盘符/UNC 绝对路径 |

## 2. 添加（推荐：dash 一次性注册码）

1. 构建产物（Linux 侧，无需 Windows）：
   ```bash
   make windows-dist                # VERSION=<版本>；默认 amd64+arm64
   make windows-dist WINDOWS_ARCHES=amd64 VERSION=$(git rev-parse --short HEAD)
   sha256sum -c dist/windows/SHA256SUMS
   ```
   CI：CNB `main` push 的 `windows-exe-main-push` 与手动触发
   `web_trigger_windows_exe_build` / `api_trigger_windows_exe_build`，产物上传
   CNB OCI 制品库（仓库内网制品，不是对外发布）；GitHub Actions
   `windows-build.yml` 只在工作流运行里保留 artifact。
2. 把 exe 放到设备可下载的位置（内网镜像/对象存储均可），或者发布一个
   `windows-v*` release（人工步骤）。安装器支持
   `-DownloadUrl` / `-ReleaseBase`，非交互运行时可用
   `BRIDGE_DOWNLOAD_URL` / `BRIDGE_RELEASE_BASE`。
3. dash → 设备 → 添加设备：`profile=windows`，agents 至少 `pi`，生成注册码。
   命令面板的 **Windows (PowerShell)** tab（profile=windows 时排第一）给出
   一条管理员 PowerShell 命令（契约来自 `4907`，本分支原样采用）：
   ```powershell
   $ErrorActionPreference='Stop'; $env:BRIDGE_ENROLL_CODE='brg1_...'; $env:BRIDGE_ENROLL_SERVER='https://code.stickland.top'; $p=Join-Path $env:TEMP 'install-bridge.ps1'; Invoke-WebRequest '.../install-bridge.ps1' -OutFile $p -UseBasicParsing; & $p -Roots 'C:\work,C:\Windows\Temp'
   ```
   在**管理员** PowerShell 里执行。安装器会：兑换 `POST /api/device/enroll`
   → 下载 `bridge-windows-amd64.exe` 并校验 SHA-256（失败即中止）→ 写
   `C:\ProgramData\bridge\bridge.token`（仅 SYSTEM/Administrators）→ 注册计划任务
   `bridge-serve`（AtStartup，SYSTEM，失败重启）并启动 serve。
4. 执行端目录（可选）：把 `deploy/executor/manifests/artifacts/bridge-windows-amd64.json`
   拷进运行时配置目录的 `manifests/artifacts/`，或在 dash「执行端安装」页勾选
   `bridge-exe` 单元并保存；保存只改 `enabled`，不改变契约字段。
   构建后可用 `dist/windows/bridge-windows-amd64.exe.sha256` 填 manifest 的 `sha256`。

## 3. 卸载

```powershell
irm 'https://github.com/stickland1101/bridge/releases/latest/download/uninstall-bridge.ps1' | iex
```

卸载脚本：停计划任务 → 只杀安装目录里的 `bridge.exe` → 取消自启 → 删
`bridge.token`。用户数据（`C:\work`、child home）默认保留；`-Purge` 才删。
最后到 dash 设备页删除设备（吊销控制面 token/策略/后端）。

## 4. 真机验收清单（必须在目标 Windows 上执行）

- [ ] `bridge.exe --version` 与 `dist/windows/VERSION`/release 版本一致
- [ ] `sha256sum`/`Get-FileHash` 与 `.exe.sha256`、`SHA256SUMS` 三处一致；故意改错 `-Sha256` 时安装失败（fail closed）
- [ ] 注册码只兑换一次；重跑安装器复用 `bridge.token`，不重复兑换
- [ ] `Get-ScheduledTask bridge-serve` 为 AtStartup / SYSTEM；重启后自动在线
- [ ] dash 设备卡片变在线，`/v1/tunnel/register-windows` 注册成功
- [ ] 从 UI 跑一条无害命令（如 `cmd /c echo ok`），输出回传
- [ ] `C:\work\.home` 在 roots 内，`/v1/fs` 与 exec 不出现 403
- [ ] 卸载后任务消失、进程退出、`bridge.token` 删除、UI 删除设备后无法重连
- [ ] 卸载重装（新注册码）能恢复在线

## 5. 与其他在飞分支的边界

- `4841`（Windows serve）已结算：本分支复用其 `install-bridge.ps1` 契约，不重写 serve/计划任务逻辑。
- `4907`（dash Windows PowerShell 注册命令，`e9fe2c5`）：windows profile /
  roots / provider 回落 / profile 下拉 / Windows tab 命令渲染**直接采用其
  已推送实现**（同文件同内容），本分支只在其上追加 exe 单元与构建链；
  两边合并时这些文件无差异可冲突。本分支额外加的是安装器的
  `BRIDGE_ENROLL_NAME` / `BRIDGE_RELEASE_BASE` / `BRIDGE_DOWNLOAD_URL` env
  扩展（内网镜像跑真机验收用），冲突点与集成方式见
  `reports/executor-exe-unit-20261214.md`。
