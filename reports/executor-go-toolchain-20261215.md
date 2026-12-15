# executor 镜像预装 Go 工具链（2026-12-15 EXECUTOR-GO-TOOLCHAIN-1808）

## 背景与审计

5213/5214/5215 三路租约无 Go（`which go` 空、bridge `go.mod` 需 go 1.27），
每路各自拉 go1.27.5 到 tmp 才能跑 bridge 测试（口径见
`reports/kaggle-register-name-fix-20261210.md`、
`reports/executor-prod-verify-20261215.md`「本租约无 Go 工具链」）。

审计本仓装载链（无一处装 Go）：

| 路径 | 文件 | 现状 |
|---|---|---|
| 根镜像（GHCR/CNB admin+租约认领） | `Dockerfile` | `python:3.11-slim`，只有 curl/rclone/ssh |
| vm-systemd bootstrap | `harness/provider_bootstrap.py:render_vm_systemd_install` | 装 Node22/pi/codex/bridge，无 Go |
| kernel-blocking bootstrap | 同上 `render_kernel_blocking` | 同上，无 Go |
| docker profile bootstrap | 同上 `render_docker` | `node:22-slim`+pi，无 Go |
| Colab 租约主路径（5213-5215 来源） | `harness/colab_templates.py:_BOOTSTRAP_TEMPLATE` + `harness/executor_lease.py:build_bootstrap` | expose_node/pi/codex units，无 Go |
| units 配置 | `executor.yaml` + `harness/executor/manifests/**` | pi/pi-acp-pkg 等 agent/artifact 单元，与工具链无关，未改 |

Node 22 的装法（`install_node`/`ensure_node`：官方 tarball + 版本命中跳过）
即现成先例，本 lane 对 Go 复刻同构（官方 `go.dev/dl` tarball + sha256 +
版本命中跳过 + 软链 `/usr/local/bin/go`）。

## 取舍：镜像层 vs bootstrap 缓存（二选一按环境）

* **有镜像的路径选镜像层**（根 `Dockerfile`、`render_docker`）：
  tarball 68MB、解压后约 283MB 烘进镜像层。代价是每个镜像体积 +283MB
  （本仓镜像体积可接受）；换来启动零下载时延、`which go` 立即可用、
  版本随镜像 digest 不可漂移，构建期 `go version` 自证、失败即红。
* **无镜像可烘的路径选 bootstrap 缓存安装**（vm-systemd、kernel-blocking、
  Colab lease——宿主是别人给的 kernel/VM，没有我方可烘的镜像层）：
  首次 bootstrap 下载 68MB 并 sha 校验，装到 `/usr/local/lib/go1.27.5`
  （版本目录，与 Node 的 `/usr/local/lib/node-v…` 同构），同 VM 内重跑
  bootstrap 版本命中直接跳过（实测 second run = cached）。代价是首租约
  多一次下载时延（约数秒~数十秒，视网络）；且失败**降级不硬失败**——
  Go 不是 bridge serve 本身的依赖，拉取失败只回 `__BRIDGE_GO__
  unavailable:<原因>` 继续装载既有 units，绝不拖垮租约（硬失败是给
  Node/pi 这种 serve 本体依赖的口径）。

镜像层与 bootstrap 两条口径的版本/sha/装法同源，避免「镜像里一个版本、
bootstrap 拉另一个版本」的漂移。

## 版本单点（防漂移）

单点 = `harness/provider_bootstrap.py:DEFAULT_GO_VERSION = "1.27.5"`
（bridge go.mod 要求 go 1.27 线，pin 该线已验证补丁；双 arch 官方 sha256：
amd64 `174b28ea…ff91` 已按本 lane 下载文件复核、arm64 `6646f0fc…ebbdb`
取自 go.dev dl JSON）。四处必须一致，`tests/test_executor_go_toolchain_20261215.py`
钉死，改一处其余即红：

1. `provider_bootstrap.DEFAULT_GO_VERSION`（+ `DEFAULT_GO_SHA256_*`）
2. `executor_lease.DEFAULT_GO_VERSION`（+ sha）
3. 根 `Dockerfile` 的 `ARG GO_VERSION`（+ sha）
4. `scripts/verify_go_toolchain.sh` 默认期望版本

运行期防漂移：三条 bootstrap 路径与镜像都设 `GOTOOLCHAIN=local`——
租约里 `go test` 不再静默下拉别的工具链版本，go.mod 高于 pin 时明确报错。
改版流程：四处同改版本 + 更新双 arch sha，跑新单测 + verify 脚本。

## 改动面

* `harness/provider_bootstrap.py`：`DEFAULT_GO_*` 单点 + `BootstrapSpec`
  的 `go_version/go_enabled/go_sha256_*` 字段与校验 + `public()` 暴露；
  vm 渲染 `install_go()`（降级）、kernel 渲染 `ensure_go()`（降级、回
  `__BRIDGE_GO__`）、docker 渲染镜像层 Go 段（`go_enabled=False` 整层不出）；
  env 模板加 `GOTOOLCHAIN=local`。
* `harness/executor_lease.py`：`DEFAULT_GO_*` 镜像常量、`LeaseConfig` 四字段
  与校验、渲染值注入、租约记录落 `go_version`（解析 `__BRIDGE_GO__` 行，
  与 `node_version` 同口径）。
* `harness/colab_templates.py`：`_BOOTSTRAP_TEMPLATE` 加
  `GO_VERSION/GO_ENABLED/GO_SHA256_*` 占位 + `ensure_go()`（units 装载前调用、
  降级回 `__BRIDGE_GO__`）+ serve env 钉 `GOTOOLCHAIN=local`。
* `Dockerfile`：镜像层预装 Go（双 arch、sha 校验、`go version` 自证、
  `ENV GOTOOLCHAIN=local`）。
* `scripts/verify_go_toolchain.sh`：自证脚本（见下）。
* `tests/test_executor_go_toolchain_20261215.py`：9 例契约/渲染/实跑测试；
  `tests/test_executor_lease.py` baseline 渲染字典补 GO 四值（占位符新增的
  既有口径，同 `GIT_CRED_CAPABILITY` 先例）。

`executor.yaml` 与 manifests 未改：Go 是 lane 环境工具链而非 agent/artifact
单元，塞进 units 会让每个 profile 的装载语义跟着变；且 units 失败口径
（fatal）与「工具链降级」口径冲突。预装点选 bootstrap/镜像层，与 Node 同层。

## 验收证据（本 lane 实测）

Gate0：hostname `0e88df98be1c`（非 `hcss-ecs-47d5`；会话迁移后新租约机，
旧机隔离目录未带过来且改动未推送，故在新机隔离目录
`/work/executor-go-toolchain-1808-4f2b1aba03b4/` 重放同版改动后复验）、
`/work` 可写、df 108G 可用、broker 代理 `ls-remote` 可达且 `beta=21f5519`、
`main=a336453`，`fix/executor-go-toolchain-20261215` 不存在故自 beta 新建。

* 官方 tarball：amd64 下载后 sha256sum = `174b28ea…ff91`，与 pin 一致；
  `go version go1.27.5 linux/amd64`。
* `scripts/verify_go_toolchain.sh`（go1.27.5 在 PATH）：`which go` →
  版本匹配 → 临时模块 `go test ./... -count=1` PASS（`TestAdd` ok），退出 0；
  传错版本期望非零退出（单测负例覆盖）。
* 三条 bootstrap 安装逻辑在 tmp 前缀实跑（函数段自渲染产物提取，路径换
  tmp 前缀）：vm `install_go` 首跑 `installed go1.27.5`、次跑 cached；
  kernel `ensure_go()` 首跑 `installed:1.27.5`、次跑 `cached:1.27.5`；
  Colab 模板 `ensure_go()` 同样 installed→cached，`go`/`gofmt` 软链正确。
* 单测：新文件 9/9 通过（含 go 在 PATH 的实跑例）；既有回归
  plug_provider_bootstrap / codex_bootstrap_install / executor_yaml_packaging /
  executor_units_line / bootstrap_sha_hardfail / bootstrap_credstage /
  gitcred_capability / colab_cred_helper_install / lease_staging_bundle /
  executor_lease / executor_loader_phase1 / units_phase5 / runtime_config
  共 336 例通过（+23 subtests）。units 装载行为不变。
* 未在本 lane 实测：根 Dockerfile 与 render_docker 的真实 `docker build`
  （本租约无 docker）——镜像层逻辑已用同款 tarball/sha/解压/软链/版本自证
  在 vm 仿真中实跑通过；部署侧合并后由 GHCR/CNB 流水线构建验证
  （不在本 lane 范围内：不合 beta/main、不部署）。另 verify 脚本目前不进
  镜像，镜像内复验需挂载该脚本（部署侧跟进项）。

## 新问题

* 环境/验收外发现（不阻塞本 lane）：全量测试中
  `tests/test_admin_app.py::test_check_optional_deps_reports_status` 在本
  沙箱失败，原因是沙箱未装可选模块 `mcp_server_colab_exec`（`import` 直接
  失败，该测试断言「本机三者都装了」）——与本改动无关（diff 不含
  `admin_app`），属沙箱依赖缺失的既有环境失败。建议 executor 段在装齐可选
  依赖的租约上复跑该例确认，或给该测试加 skipIf 缺模块（对象：
  `tests/test_admin_app.py`；验收草案：无模块时 skip 而非 FAIL）。
* 会话迁移（网关错误）导致旧租约机隔离目录与未推送改动丢失，已在新机
  Gate0 复核后重放并全量复验（diff 量与迁移前一致：366 insertions）；
  无其它新问题。
