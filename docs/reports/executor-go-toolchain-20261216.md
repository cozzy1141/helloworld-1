# executor Go 工具链预装补缺（EXECUTOR-GO-TOOLCHAIN-0118）

Marker: `EXECUTOR-GO-TOOLCHAIN-0118-DONE`
Branch: `fix/executor-go-toolchain-20261216`
Base: `1016ea9`（`fix/colab-integration4-20261215`，推送前以 `ls-remote` 复核）
单点版本：`1.27.5`

## 背景与基线复核

租约 5213/5214/5215 无 Go，bridge lane 只能临时自拉工具链或跳过 Go 测试。
先行版 `EXECUTOR-GO-TOOLCHAIN-1808`（`ab7e55a`，已随 integration-3/4 合入
基线 `1016ea9`）已把 Go 1.27.5 预装进根镜像层、vm-systemd、kernel-blocking、
Colab lease 与 docker profile 五个落点。开工审计（基线 `1016ea9`）确认该版
已在基线内，本 lane 不是从零重做，而是补齐审计发现的四个剩余缺口：

1. **`kaggle/bootstrap.py` 零 Go**：该单文件 bootstrap 是与 colab 同语义的
   主路径之一（chromium deps 先例即五落点含 kaggle），但无 `ensure_go`、
   无 `__BRIDGE_GO__` 证据行、无 pin。kaggle 租约仍需每路临时自拉。
2. **固定 `/tmp` 路径 + 直接解压进最终目录**（colab/kernel 两份 python
   `ensure_go`，及 docker/vm shell 的 `/tmp/${tarball}`）：同机并发
   bootstrap 互相覆写同一 tarball；解压中断留下的半成品树会被版本命中
   误判 `cached:`。
3. **vm-systemd `install_go` 在 `set -euo pipefail` 下未守卫**：tar 或
   版本读取失败整脚本退出，不降级。
4. **doctor 与镜像面缺口**：管理面 `check_optional_deps()` 不报 Go；
   根镜像层不烘 `scripts/verify_go_toolchain.sh`，镜像里无法自证。

版本单点不变：bridge `go.mod` 要求 `go 1.27` 线，pin `1.27.5` 与既有
两 arch sha 不变（amd64 `174b28ea…fff91`、arm64 `6646f0fc…ebbdb`，与
官方下载逐字节复核）。基线复核：推送前 `ls-remote` 确认
`fix/colab-integration4-20261215` 仍为 `1016ea9`、`beta=21f5519`；
本 lane 只推 `fix/executor-go-toolchain-20261216`，不合 beta、不推 main
（integration 合 beta 另有专线阻塞，与本 lane 无关）。

## 改动

### 1. Kaggle 主路径补 Go（`kaggle/bootstrap.py`，+118 行）

- 新增 pin 常量（env 可覆盖，默认值与 `provider_bootstrap.DEFAULT_GO_VERSION`
  同值镜像，单文件不能 import harness）：`BRIDGE_GO_VERSION`（默认 1.27.5）、
  `BRIDGE_GO_SHA256_AMD64/ARM64`、`BRIDGE_GO` 开关、`BRIDGE_GO_PREFIX`
  （默认 `/usr/local/lib`）、`BRIDGE_GO_LINK_DIR`（默认 `/usr/local/bin`，
  供测试/模拟隔离）。防漂移契约新增第五落点，由
  `tests/test_executor_go_toolchain_20261216.py` 钉死。
- 新增 `ensure_go()`，与 colab/kernel 同口径：版本命中 `cached:` 不重下；
  官方 `go.dev/dl` 下载 + sha 校验；软链 go/gofmt（临时链 + `os.replace`
  原子替换）；本进程 env 置 `GOTOOLCHAIN=local`，`start_bridge` 的 env
  拷贝随之继承。任何失败返回 `unavailable:*` 继续启动，绝不致命。
- `main()` 在 `__BRIDGE_NODE__` 之后、serve 拉起之前
  `emit("__BRIDGE_GO__", ensure_go())`；docstring 证据行清单同步。
  executor_lease 既有 `__BRIDGE_GO__` 解析对 kaggle 侧同样适用（未知行
  忽略，有行则记录），无需改 lease 侧。

### 2. 会话隔离下载 + staging 原子安装（colab / kernel / kaggle / vm / docker）

三份 python `ensure_go` 同构改造：

- 下载落 `tempfile.mkdtemp(prefix="bridge-go-<ver>-")` 会话隔离目录，
  不再写固定 `/tmp/<tarball>`；`finally` 无论成败自清。
- 解压到安装根同父目录的 `tempfile.mkdtemp(prefix=".go<ver>-staging-", dir=parent)`
  （同文件系统保证 rename 原子），tar 成员经 `normpath` 越界守卫
  （拒绝逃出 staging 的成员）。
- 校验 staging 内 `bin/go version` 与 pin 一致后才动作：并发 bootstrap
  已装同版本则丢弃 staging；否则移除残缺最终目录、`os.rename` 进位。
  中断不再留下能被版本命中误判的半成品树。
- kernel 版 sha 比较补 `.lower()`（download 返回小写 hex，与 pin 口径统一）。

vm-systemd `install_go`：下载目录改 `mktemp -d`（保持既有隔离），解压改
staging（`/usr/local/lib/.go<ver>.staging.XXXXXX`）+ 绝对路径版本校验 +
`mv` 进位；tar 与 mv 全程 `if !` 守卫、失败 `return 0` 降级，`set -e`
下不拖垮整脚本；证据行用最终目录绝对路径取版本（PATH 无
`/usr/local/bin` 时也如实输出，如已在非标准租约 PATH 上验证）。

docker 两面（根 Dockerfile 与 `render_docker`）：`/tmp/${tarball}` 改
`mktemp -d` 的 `$tmpdir/${tarball}`，用后 `rm -rf`。

### 3. doctor 证据行（`harness/admin_app.py`）

`check_optional_deps()` 新增 `go` 探测：`shutil.which` + `go version`，
缺失报 `missing (...)` 只降级不阻止后台启动（与 rclone 同口径）；有则报
`go version go1.27.5 linux/amd64` 全行。与租约侧 `__BRIDGE_GO__` 证据行
互为管理面/租约面镜像。`tests/test_admin_app.py` 的精确依赖集断言同步
纳入 `go`（真实缺失才许 missing，已装必须报版本）。

### 4. 根镜像烘 verify 脚本（`Dockerfile`）

`COPY scripts/verify_go_toolchain.sh /usr/local/bin/verify-go-toolchain`
并入 `chmod 0755`，镜像里直接 `verify-go-toolchain` 复验
which/版本/temp-module `go test`，不必挂载仓内 `scripts/`。

## 体积与启动耗时评估（本地实测）

官方 `go1.27.5.linux-amd64.tar.gz`：70,771,336 bytes（~68MB），sha256 与
pin 逐字节一致。解压后安装树 283MB。镜像层增量：根镜像 + Go 层约
70MB（tarball 下载后即删）+ 解压树 283MB 落层；笔记 kernel/docker 是
bootstrap 时下载安装，不进笔记镜像层。

| 路径 | 首次安装耗时 | 缓存命中 |
|---|---|---|
| kaggle `ensure_go()`（真实下载） | 8.64s（下载+sha+解压+rename） | 0.006s |
| colab `ensure_go()`（本地 tarball 副本实跑） | 6.76s | 0.005s |
| vm `install_go`（真实下载，gzip 解压） | 5.45s | 命中 `cached go version go1.27.5 linux/amd64` |
| bridge `go test ./cmd/cred-lease/` 冒烟 | 95s（含首次模块下载与编译） | 后续走 GOCACHE |

结论：预装在租约冷路径上多 ~6-9s、磁盘多 ~283MB（镜像落层）或 ~68MB
下载（bootstrap 路径），换取每路省下 68MB 临时下载与工具链漂移；
已有镜像层缓存的租约（vm/docker）首次启动零下载。注释与证据行均已
记录版本，成本对宿主可见。

## 验证证据

本地模拟（lane 隔离前缀 `/tmp/lane-gotool0118/`，真实官方 tarball）：

- kaggle `ensure_go()`：`run1: installed:1.27.5 elapsed=8.64s`，
  `go version -> go version go1.27.5 linux/amd64`，安装树 283M，
  无 staging 残留，下载 tmp 自清，`GOTOOLCHAIN=local`，
  `run2: cached:1.27.5 elapsed=0.006s`。
- colab `ensure_go()`（渲染代码抽取、隔离前缀重写、本地 tarball 副本）：
  `installed:1.27.5 elapsed=6.76s` → `cached:1.27.5 elapsed=0.005s`，
  无 staging 残留。
- vm `install_go`（渲染脚本抽取，`set -euo pipefail` 下）：
  错误 sha → `go toolchain: sha256 mismatch … (degraded)` 且 rc=0、
  无最终目录、无 staging 残留；正确 sha → 安装成功，`go version`
  可查；已有安装 → `cached go version go1.27.5 linux/amd64`。
- `scripts/verify_go_toolchain.sh`：正例 OK（temp-module `go test`
  通过），错版参数按预期 FAIL rc=1。
- bridge 冒烟：以预装工具链在 bridge beta 工作树（`d84b966`）跑
  `go test ./cmd/cred-lease/ -count=1` → `ok … 0.125s`（`GOTOOLCHAIN=local`）。

单元测试：

- 新增 `tests/test_executor_go_toolchain_20261216.py`（12 项：kaggle
  pin 契约、证据行位置、三份 python 隔离/staging 结构、vm/docker
  mktemp 与守卫、根镜像烘脚本、kaggle fake-tarball 安装→缓存→
  下载失败降级→sha 拒绝→disabled、doctor 有/无 go 两态）。
- 既有 `tests/test_executor_go_toolchain_20261215.py` 全过（含 verify
  脚本实跑 temp-module go test，有 go 时不再 skip）；两文件合计
  21 项通过。
- 相关回归：bootstrap/lease/packaging/chromium 集 346 项、kaggle 集
  241 项、admin lease routes/survival/refresh 集 59 项、
  `test_admin_app` optional-deps 断言（本机缺可选依赖时按既有语义
  skip 于断言之后）全过；最终复跑合计 534+59 项通过。渲染代码
  `py_compile` 与 vm 脚本 `bash -n` 通过。

## 新发现的问题（New issues）

1. **【测试隔离，已修】** kaggle fake-tarball 单测初版把隔离做漏：
   `ensure_go` 软链步骤对 `/usr/local/bin/go` 做 `os.replace`，fake
   9.9.9 桩覆盖了测试机系统 go，后续 verify 脚本测试连带失败。
   已给 kaggle 版加 `BRIDGE_GO_LINK_DIR`（默认不变），测试全量走
   tmp 前缀并复跑验证系统 go 未再被污染。该替换行为在生产路径是
   预期语义（pin 版本替换软链），仅测试需隔离。
2. **【证据行，已修】** vm `install_go` 初版证据行
   `installed $(go version …)` 在 PATH 不含 `/usr/local/bin` 的租约
   下误报 `installed unavailable`；已改绝对路径取版本并实跑复核。
3. **【环境波动，记录】** 开工时 broker promisor 懒取 blob 返回
   HTTP 400（`expected 'packfile'`），`tree:0` 单 refspec checkout
   失败；改用单 refspec 无过滤 fetch 完成可编辑 checkout（未在
   shallow 上加深）。不影响本 lane 交付，根因在 broker 的
   promisor 返回路径，建议 broker 侧单独跟进。
4. **【已知口径】** tarfile 在 Python 3.14 默认 filter 行为变化有
   DeprecationWarning（`tf.extract(m, staging)`），colab/kernel
   既有代码同此口径；本轮已加越界守卫，未切 `filter=` 以免影响
   go tarball 内合法软链的既有语义，后续可单独评估。

## 合并后待办（Follow-up backtesting，非本 lane 验收）

本 lane 验收以「单测全过 + 本地模拟 bootstrap 证据 + 分支推送至
`fix/executor-go-toolchain-20261216` 并 `ls-remote` 复核」为准。
合并并部署后仍需后验：新租约里 `go version` 命中 1.27.5 且 bridge
包 `go test` 可跑（kaggle/vm/colab 三面各抽查一次），以及 doctor
页 `go` 项显示版本。该后验归合并后的 backtesting，不在本 lane
阻塞范围。

EXECUTOR-GO-TOOLCHAIN-0118-DONE
