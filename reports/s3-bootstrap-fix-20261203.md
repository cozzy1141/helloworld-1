# S3 三池 bootstrap 修复（2026-12-03）

分支：`s3-bootstrap-fix-20261203`（从 `origin/main` / `d0c110d` 切出，只在该分支推送）。
范围：魔搭 secret 更新 409、魔搭新一代执行端 bootstrap 资产缺失、Kaggle QUEUED 无超时。
**没有合入 main、没有部署、没有真连 Kaggle / 魔搭做任何写操作。**

## Gate0（推送前核对）

```
$ git ls-remote https://github.com/stickland1101/colab-lab.git main
d0c110d68366006d78e679b6a2d8a71cfa32e93f  refs/heads/main
$ git push --dry-run -u origin s3-bootstrap-fix-20261203
 * [new branch]  s3-bootstrap-fix-20261203 -> s3-bootstrap-fix-20261203
```

基线 `origin/main = d0c110d` 与任务给定值一致；推送通路可用（凭据只经 staging
`/work/credstage/.git-credentials`，未在任何文件、命令输出或提交中出现明文）。

## 全量 pytest：基线 vs 分支

两次都是 `python3 -m pytest -q`（同一容器、同一依赖），分支仅多出本次新增用例。

| 运行点 | 结果 | 失败集 |
| --- | --- | --- |
| 基线 `d0c110d` | **9 failed / 999 passed**（176.57s） | 9 条（见下） |
| 分支 `0778bae` | **9 failed / 1017 passed**（250.62s） | **与基线逐条一致**（`diff` 为空） |

新增用例全部通过：**+18**（魔搭 13、Kaggle 5）。

基线失败集（环境性，全部未触碰）：

```
tests/test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status
tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env
tests/test_env_report.py::CollectHostTest::test_keys_present
tests/test_env_report.py::CollectHostTest::test_runtime_quirks_keys
tests/test_run_remote.py::MainTest::test_main_artifact_written
tests/test_run_remote.py::MainTest::test_main_remote_failure_rc
tests/test_run_remote.py::MainTest::test_main_returns_remote_rc
tests/test_run_remote.py::MainTest::test_no_args_returns_2
tests/test_run_remote.py::MainTest::test_template_executes_locally
```

（`test_run_remote` 为 `ModuleNotFoundError`，其余为主机环境/可选依赖差异 —— 与本次
改动无关，分支上失败集逐条不变即证明没有回退。）

## 问题 1：modelscope `put_secret` 遇 409 直接 start_failed

**根因**：`StudioNonceChannel.inject()` 走 `POST /studios/{o}/{r}/secrets` 创建 secret。
空间重启 / 重建时旧 secret 仍在平台上，创建回 `409 DuplicateEntity`；`_start_lease`
的 except 把整代租约判死（`start_failed`），CN g8 连续两次失败。

**改法**（`harness/modelscope_lease.py`）：

- `HttpStudioApi.put_secret`：先 POST；捕获 `StudioApiError` 后，仅当判定为
  「已存在」才回落 `PUT` 同路径同 body（`{key,value}` 幂等更新），非 409
  （401 / 配额 / 5xx）仍然上抛，不做静默降级。
- 新增 `_is_duplicate_entity(exc)`：同时认 `DuplicateEntity`、`http_409`、`conflict`、
  message 含 `duplicate … entity` / `already exists` 的两种平台信封（有/无 `error` 段）。
- 回落时只记 `secret_exists_use_put key=<key> space=<owner/repo>`，不记值。

**测试**（`tests/test_modelscope_lease.py`，+5）：409→PUT 成功（含路径/body/幂等断言）、
409 但平台不给 code（`http_409`）同样回落、非 409 只发一次 POST 且异常透出、
POST 成功不发 PUT、分类器真/假双向断言。

## 问题 2：魔搭新一代执行端 bootstrap 资产缺失

**根因（两条，同一次启动内都触发）**：

1. 新 generation 的 `/work` 是空目录（只有 `.cache`），镜像里**没有 curl**；
   bridge 的 `artifacts ensure` 把 curl 当必需工具 → `exit=4`，资产一条都装不上。
2. pi 适配器 `/work/pi-acp-pkg.mjs` 缺失 → `pi-ms-intl-probe` 会话 Initialize 60s 超时，
   变成 NULL 空壳。artifacts 清单里的 `pi-acp-pkg` 是 **CJS bundle**
   （607679 字节，`c3834966…9602`），直接当 `.mjs` 运行会
   `ReferenceError: require is not defined`。

**改法**（`SpaceBuilder` 生成的 `app.py` 模板，无秘密、不写死 token）：

- `bootstrap_tooling()`：boot 线程第一步执行，失败只记账到 `/status`，不阻塞 bridge
  启动（保命优先）。`/status` 新增 `curl`、`pi_acp` 两个字段，监督轮可直接远程判定。
- `ensure_curl()`（**选定策略：apt-get 为唯一主路径**）：镜像为 Debian 系
  `python:3.12-slim` 且容器内是 root，`apt-get update -qq` +
  `apt-get install -y --no-install-recommends curl`，输出丢弃、`check=False`、
  单步 180s 超时。**兜底仅在显式提供 `BRIDGE_CURL_URL` + `BRIDGE_CURL_SHA256`
  时启用**：用 python `urllib` 下载静态 curl 二进制到 `BRIDGE_CURL_BIN`
  （默认 `/usr/local/bin/curl`）并校验 sha256。两者都拿不到就记 `curl=missing`
  并只打一行 stderr，不抛异常 —— 这样“没有 apt 的镜像”不会把整个空间启动拖死。
- `install_pi_acp_pkg()`：双文件安装，每次启动自愈。
  - `/work/pi-acp-pkg.cjs`：原样 CJS bundle，**sha256 必须等于清单值**，不符即删临时
    文件报错（不留半成品、不生成包装器）；
  - `/work/pi-acp-pkg.mjs`：`createRequire(import.meta.url)` 包装器，`export default`
    再导出 CJS 模块，每次都按当前 `.cjs` 路径对齐重写（内容一致则不写）。
- 常量与 `harness/artifacts-colab.json` 的 `pi-acp-pkg` 条目同源（url / sha256 / dest），
  有测试做交叉校验，避免两处漂移。

**测试**（+8，全离线）：模板字符串断言（`ensure_curl`/apt 命令/双路径/`createRequire`/
sha256/无秘密）、清单一致性、`file://` 本地源安装 `.cjs` + 包装器且二次安装不重下
（下载器换成必炸的仍成功）、坏 sha 拒装且不留 `.tmp`/包装器、已有 curl 时不调 apt、
apt 不可用时走 python 兜底并置可执行位、全缺时记 `missing` 不抛、
`bootstrap_tooling` 记账与资产失败容错、`/status` 含两字段。

**额外本地验证**（不真连魔搭）：把模板渲染出的 `install_pi_acp_pkg()` 指向
`file://` 假 bundle 跑一遍，再 `node pi-acp-pkg.mjs` → **exit 0**（包装器语法/加载路径正确）。

## 问题 3：Kaggle QUEUED 无超时，排队 69 分钟仍占着租约

**根因**：`kaggle_lease` 只有 `register_timeout_s`（1800s，且含义是“没 REGISTER 上”），
对 `KernelWorkerStatus.QUEUED` 没有任何专属判定；attempt3 实测 lastRun
`2026-12-03 13:55:58 CST`，15 时仍 QUEUED（>69 分钟），health 19018 503，接班逻辑
要等到 30 分钟 REGISTER 超时才动，且失败重试没有退避。

**改法**（`harness/kaggle_lease.py`）：

- 新 `queue_timeout_s`（默认 **900s**，与任务口径一致；背景里 push→active 预算 8 分钟，
  15 分钟已明确排不上）：`status=starting 且 last_status=queued` 且
  `now - pushed_at >= queue_timeout_s` → `_retire(rec, "queue_timeout", lost=True)`，
  删除 kernel（`api.delete`）释放配额，`successor_needed=True` 触发接班。
- 记录口径：每次 queued 轮询更新 `queue_latency_s`（秒），成功转 active 时定格；
  失败额外置 `queue_timeout=True`，失败原因写 `lost_reason="queue_timeout"`。
  `public_row()` / `snapshot()` 都暴露 `queue_latency_s`（公开行是 `ColabLease`
  schema 的超集，新增键不破坏既有对端）。
- 接班退避：`_start_successors` 增加 `successor_next_at` 窗口，失败按
  `base=30s → ×2 → 封顶 600s`（`_successor_delay`），成功接班清空窗口并把
  `successor_backoff_s` 记进记录；首次尝试不等待（保持原“接班目标 300s”行为）。
  新 version 由既有 `kernel_slug(..., now)` 时间戳保证（每次 push 都是新 ref）。

**测试**（+5）：14 分钟不判死且 `queue_latency_s` 累计、15 分钟判 `queue_timeout`
（latency/原因/删 kernel/同 tick 换新 version 接班）、阈值可配 + 公开行断言、
active 时 latency 定格且无超时标记、指数退避（含窗口内不刷、窗口到翻倍、次日接班成功）。
原 `test_register_timeout_marks_dead` 改为 `last_status=unknown`（queued 现在优先命中
queue_timeout，两条语义按新口径拆开，不是放宽断言）。

## 边界声明

- 只推 `s3-bootstrap-fix-20261203`；main 保持 `d0c110d` 未动。
- 未部署、未改生产配置、未调用 Kaggle / 魔搭任何写接口；单测全部 mock 或 `file://`。
- 未出现任何 token / nonce 明文：代码、测试、报告、提交里只有 staging **路径**引用；
  魔搭/ Kaggle token 仍只在进程内从 staging 读取，app.py 模板只读 secrets 通道。

## 监督轮建议验证（真平台，需要时再做）

1. CN g8：对已有空间连续两次 `start_lease`（第二次必撞 409），确认日志出现
   `secret_exists_use_put` 且 `deploy=ok`，不再 `start_failed`。
2. 新 generation 空间启动后 `GET /status`：`curl` 非 `missing`、`pi_acp == "ok"`；
   容器内 `ls -l /work/pi-acp-pkg.{cjs,mjs}` 且
   `node /work/pi-acp-pkg.mjs` exit 0。
3. Kaggle：故意让 kernel 卡 QUEUED，`kaggle-lease.json` 里应在 ~15 分钟后出现
   `lost_reason=queue_timeout`、`queue_latency_s≈900`，并看到新 ref 接班；
   `successor_backoff_s` 在配额耗尽时按 30/60/120… 递增。

S3-BOOTSTRAP-FIX-DONE
---

# fix2（补修重派 r2）：pi-acp 包装器可直接执行 + 每代注入租约/运行时标识

首验 conv2626 判 FAIL 的两条在本节修复：V2（`/work/pi-acp-pkg.mjs` 无 shebang、
落盘 0644，pi 直接 execve 时 exit 126）与 V5-A（`modelscope_lease` 没注入
`BRIDGE_LEASE_ID` / `BRIDGE_RUNTIME_ID`，执行端 `/v1/health` 自报为空）。
修改提交：**`d488114`**（`fix(modelscope): pi-acp 包装器 shebang+0755，每代注入
BRIDGE_LEASE_ID/BRIDGE_RUNTIME_ID`，+188/-19，仍只推
`s3-bootstrap-fix-20261203`）。

## fix2 修改内容

**V2 — 包装器可执行（`harness/modelscope_lease.py` 生成模板）**

- `PI_ACP_MJS_SOURCE` 首行改为 `#!/usr/bin/env node`；
- `install_pi_acp_pkg()`：内容一致也校正权限为 `0755`（历史 0644 残留自愈），
  `.cjs` 仍 `0644`（`require()` 的库文件）；
- 新增 `_dest_mode()`：`_download()` 默认按扩展名给权限（`.mjs`/`.sh` → `0755`，
  其它 → `0644`），显式 `mode=` 仍优先。

**V5-A — 每代注入租约/运行时标识**

- `StudioNonceChannel.inject()` 增加 `lease_id` / `runtime_id` 形参，secrets 与
  variables 两条通道都注入 `BRIDGE_LEASE_ID` + `BRIDGE_RUNTIME_ID`；
- `_start_lease()`：** inject 之前**先算好本代 `rec_id = lease_id(...)` 与
  `runtime_id(...)`（`modelscope-<site>-<slug>-g<N>`，只含安全字符），注入值与
  本地记录逐字一致，`runtime_id` 落进记录；
- `_wake()`：同一代重建，注入**既有记录**的 `id` / `runtime_id`（不换身份），
  nonce 仍每次轮换；
- 生成 `app.py` 的 `spawn()` 显式导出 `BRIDGE_RUNTIME_KIND=modelscope`、
  `BRIDGE_LEASE_ID`、`BRIDGE_RUNTIME_ID` 给 bridge 子进程（空值写空串，
  清掉从上一代继承的风险），token 仍只在 env、不进 argv。

**单测**（`tests/test_modelscope_lease.py`，+5）：每代注入值与记录一致、接班新代换
id、wake 沿用既有 id 且 nonce 轮换、`_download` 按扩展名置位、包装器 0644 残留自愈。

## targeted

```
$ python3 -m pytest -q tests/test_modelscope_lease.py tests/test_kaggle_lease.py
87 passed in 3.93s
```

（本沙箱重跑确认；5 条新增/改动用例逐条 PASSED。）

## 同环境全量回归（junitxml 口径）

同一容器、同一 Python 3.13.18、同一依赖集（`pip install --target /tmp/w/deps -r
requirements.txt`，仅装依赖、未打包、未改仓库环境文件），基线 worktree
`/tmp/w/base = d0c110d` 与分支 worktree `/tmp/w/repo = d488114` 各跑一次全量：

| 运行点 | junitxml | passed | 失败集 |
| --- | --- | --- | --- |
| 基线 `d0c110d` | 1008 testcases / **9F** | 999 | 9 条（下表） |
| 分支 `d488114` | 1031 testcases / **9F** | 1022 | **与基线逐条一致**（`diff` 空） |

- 分支比基线多 **+23** testcases（fix1 的 +18 与 fix2 的 +5），失败数不变，
  `diff -u base-fails.txt branch-fails.txt` 输出为空（`FAILURE-SET-DIFF-EMPTY`）。
- 未装依赖的干净沙箱基线是 25F/983P（21 条 `mcp_server_colab_exec` 缺失 + 4 条
  主机路径/可选依赖），装 `requirements.txt` 后即上表的 9F/999P —— 与 fix1 报告
  口径一致，属环境性。

基线失败集（与 fix1 报告同 9 条，分支逐条未变）：

```
tests/test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status
tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env
tests/test_env_report.py::CollectHostTest::test_keys_present
tests/test_env_report.py::CollectHostTest::test_runtime_quirks_keys
tests/test_run_remote.py::MainTest::test_main_artifact_written
tests/test_run_remote.py::MainTest::test_main_remote_failure_rc
tests/test_run_remote.py::MainTest::test_main_returns_remote_rc
tests/test_run_remote.py::MainTest::test_no_args_returns_2
tests/test_run_remote.py::MainTest::test_template_executes_locally
```

### 旧汇总 9F/1054P 的异常说明

旧汇总的 `9F/1054P` 与 junitxml 的 `1031 testcases` 对不上（多 23 条），是早期
串行汇总把 `-q` 文本行与上一次运行混计的产物；**以 junitxml 的 1031/1008 为准**。
fix1 报告里的 `1031 testcases`（当时 10F/1021P）与本轮 1031 完全同口径，差的 1 条
就是单列的 `test_cpu_runner` 时序 flake（本轮全量未触发，故为 9F/1022P）。

## `test_cpu_runner` 时序 flake 证伪（单列，不计入失败集）

全量运行里两侧都**没有**出现 cpu_runner 失败；再把该文件双边隔离复跑，并在
8～12 个 CPU 忙循环背景下加跑（有界、跑完清理）：

| 侧 | 无负载隔离 | 有负载隔离 | 失败用例 |
| --- | --- | --- | --- |
| 分支 `d488114` | 3 跑 3 绿（19 passed） | 5 跑 2 红 / 3 绿 | 2× `test_abort_event_terminates_quickly` |
| 基线 `d0c110d` | 3 跑 3 绿（19 passed） | 5 跑 1 红 / 4 绿 | 1× `test_timeout_kills_whole_process_group` |

失败形态是「1s 超时/abort 期间子进程被饿死、`pids.txt` 来不及写」，两侧都会中、
只是概率不同 → **时序 flake，不是分支引入**；与 fix1 证据（分支隔离 2F/1F/1F、
基线隔离 1F）同结论，故单列，不计入失败集。

## V2 / V5-A 自证（本沙箱实测）

V2（真实 execve，渲染后的安装函数 + `file://` 假 bundle，node v22.23.4）：

```
wrapper mode = 0755  cjs mode = 0644
first line   = '#!/usr/bin/env node'
direct exec (0755+shebang)     rc=0
direct exec (0644, old bug)    execve OSError errno=13 (Permission denied) ~ exit 126
direct exec (no shebang)       execve OSError errno=8 (Exec format error) ~ exit 126
self-heal mode = 0755
direct exec after self-heal    rc=0
```

V5-A（控制器内存假平台，不触网）：

```
g1 rec.id      = stickland/bridge-ms-stickland#g1
g1 injected    = stickland/bridge-ms-stickland#g1 | modelscope-cn-stickland-g1
g2 rec.id      = stickland/bridge-ms-stickland#g2
g2 injected    = stickland/bridge-ms-stickland#g2 | modelscope-cn-stickland-g2
wake re-inject = stickland/bridge-ms-stickland#g1 | modelscope-cn-stickland-g1
ids consistent: True    nonce rotated on wake: True
```

## 续跑 / 租约死亡记录（防再丢）

1. **conv2636（首派）**：完成 V2/V5-A 修改并本地提交 `fc831eb`，但租约 1006 死亡，
   未推送 → 该提交在远端不存在（本轮 Gate0 `git cat-file fc831eb` = not a valid
   object 复核过）。重建会话又因租约死亡 + 网关重试耗尽被取消，零产出。
2. **本派（重建，第一次会话）**：重新实现同一修复（不依赖丢失的 commit），targeted
   87 绿后**先 push checkpoint** `d488114`（ls-remote 已确认），再跑全量。全量对照
   进行中网关 Retrying，`turn_end` 空转，产物随沙箱消失。
3. **本派（续跑会话，本报告所在地）**：Gate0 重新核对（`/work/credstage/.git-credentials`
   重新 staging 后 system+global helper 同值、`ls-remote HEAD` rc=0），分支头
   `d488114` 无漂移（不重做修改），补跑基线/分支全量与 flake 证据。
   其中一次全量误在分支 worktree 起跑（标成 base 的那份），已作废并在
   `/tmp/w/base` 重跑基线；上表只用重跑后的 junitxml。
4. 纪律：checkpoint 先行（d488114）、逐段 `ls-remote` 核 tip、未合 main、
   未部署、未本地打包；凭据只查存在性，未 cat/打印。

## 边界声明（fix2）

- 只推 `s3-bootstrap-fix-20261203`（tip `d488114`），main 保持 `d0c110d`。
- 未部署、未改生产配置、未调用 Kaggle / 魔搭任何写接口；单测/自证全离线
  （`file://` 假 bundle + 内存假平台）。
- 未出现任何 token / nonce 明文；报告仅含路径与占位符。

S3-BOOTSTRAP-FIX2-DONE
