# U3 Windows命令守卫绿包（2026-12-25）

依据：PLAN §3.2「Windows命令/release CI/灵活挂载/cucloud」；executor-bridge-ui.md
无细节，归档同行（fix/dash-windows-command-20261216 状态 UNKNOWN）；
brief-dash-windows-command-mirror-20261215（镜像+ExecutionPolicy 诉求）；
现行生成器 tmp-winfix 树 internal/dash/device_enroll.go enrollWindowsCommand
（psQuote '' 转义/公开仓 v0.1.0/Join-Path TEMP 已有，测试 Generation/Escaping 已覆盖）。
release CI 已另包 u3-win-release；灵活挂载/cucloud 残余未动；unicom 停用只点名。

## 现行命令三残余（守卫对现行形态实测 FAIL）
1. tls12：PS5.1 默认 TLS 可能连不上 GitHub，命令未设 SecurityProtocol=Tls12。
2. sha256-format：sidecar 首 token 未校验 64-hex 即传 -Sha256（错误页 HTML 会被当 sha）。
3. exit-code：`& $p` 失败无 $LASTEXITCODE 映射，用户看不到明确失败码；
   且禁裸 `exit`（会关管理员 PowerShell），须 throw。
另：输入含 CR/LF/控制符会破单行（psQuote 不拦）；root 含逗号与逗号拼接歧义；
相对 root 未拦。build_command 参考实现全部拒绝/修复。

## 内容
- win_cmd_guard.py：validate_command（单行/ExecutionPolicy/EAP/TLS12/https+
  host 白名单/私有仓/arm64/env 单引号字面量/TEMP 路径/DownloadUrl+Sha256/
  sha 格式/退出码映射/裸 exit/roots 绝对路径）+ build_command 参考生成器。
  CLI：python3 win_cmd_guard.py <cmd-file>，FAIL 逐行、rc 0/1。
- test_win_cmd_guard.py：10 tests，fail-first（无实现红→现行形态三残余红→全绿）。

## Go 侧对齐（push 时改 enrollWindowsCommand，勿双实现守卫）
- psQuote 前拒绝 \r\n/控制符（生成阶段 400）；roots 校验绝对 Windows 路径且无逗号。
- 命令串加：Tls12 设置（首个 Invoke-WebRequest 前）、sha 64-hex 校验 throw、
  结尾 `if ($LASTEXITCODE -ne 0) { throw ... }`。
- 既有 Generation/Escaping 测试 PASS_TO_PASS；新增三残余断言。

## 未覆盖/UNKNOWN
- install-bridge.ps1 本身无完整性校验（仅 exe sha 且与 exe 同源 sidecar）。
- GitHub 不可达时无镜像 fallback（现行测试明确禁 /dl/，属既定决策不重开，
  cupc 实证过连不上 GitHub——若再现须用户裁决）。
- 真机（unicom 停用）未验：命令真粘贴执行=UNKNOWN，启用门 G1-G6 不变。
