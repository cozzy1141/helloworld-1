# 存量重复代码盘点与模块化分批方案（colab-lab）

- Lane：`COLAB-DEDUP-INVENTORY-DONE`
- Marker：`COLAB-DEDUP-INVENTORY-DONE`
- Branch：`fix/colab-dedup-inventory-20261221`
- Date：2026-12-21
- Baseline（最终 `git ls-remote` 实核）：beta `f5a4004a970794f4ba81238e00b7c3b22f5ba150`（未动）；main `9af86124c9705bd07076aa38851394d3dedfccd3`（任务开始时线上 colab 为 `d1fe1e090bff83540d22a0e8b74f3a7de00e20c5`，期间 main 已前进）
- Isolation：`/work/colab-dedup-1245`；会话目录 `/tmp/lane-dedup-colab-1245/`
- Nature：**纯文档/报告，无冒烟**。本 lane 不改产品代码、不重构、不部署、不推 main/beta。

## Gate0（通过）

| 检查 | 实测 | 判定 |
|---|---|---|
| hostname 不是控制面 `hcss-ecs-47d5` | `d0a5c64f0dbd`（12 位 hex，按规则不单独证明沙箱） | 通过 |
| `/work` 存在且目标仓是 git 仓 | `/work/colab-lab`、`/work/colab-dedup-1245` 均为 git 仓 | 通过 |
| remote 经 insteadOf 指向 broker | 全局 `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadOf` ← `https://github.com/`、`git@github.com:`；隔离 clone 的 origin 显示 broker URL | 通过 |
| df 充足 | 约 100G 可用 | 通过 |

凭据只来自既有 broker/env 通路；本报告只记录路径、键名、行号，**不含任何凭据值**。

## 0. 方法与口径

- 基线以 `git ls-remote origin HEAD beta main` 实核，不信本地缓存。
- 只读调查：`rg` 定位 + 小段 `sed -n` 阅读；不整读大文件。
- Python 克隆组：按函数/方法体做归一化 AST 序列（去 docstring、标识符/常量归一），用 `difflib` 分组；Shell 按去注释行做匹配段。排除 `reports/`、`docs/reports/`、`artifacts/`、`results/`、`notebooks/`、`tests/fixtures/`（归档证据/生成物/夹具）。
- 复跑口径：会话内有一个 156 行只读盘点脚本 `dup_inventory.py --root . --min-lines 8`（临时，未入库；会话迁移后可能不存在），其口径见本节。近似克隆实验参数为 ≥10 行、ratio≥0.75、非 tests；另有 8 行窗口滚动块匹配。关键证据可用文末 `rg` 命令复跑。
- 行数口径：克隆组按“最大副本行数 × (副本数−1)”计“额外重复行”，是下界，不含语义相同的不同写法。
- “真相同”= 归一化后逐行相同/几乎相同且行为契约一致；“表面相似”= 形状像但状态机、返回值或失败语义不同。

仓库画像（beta `f5a4004`）：669 个 tracked 文件（338 md、225 py、41 json、10 sh），约 19M；`reports/` 338、`tests/` 158、`harness/` 107、`docs/` 31。最大文件：`harness/executor_lease.py` 9278L、`harness/rotation_controller.py` 5877L、`harness/admin_app.py` 5682L、`tests/test_executor_lease.py` 4628L、`harness/kaggle_lease.py` 4607L、`harness/modelscope_lease.py` 3058L、`harness/rotation.py` 2843L、`harness/colab_templates.py` 2565L、`kaggle/bootstrap.py` 1878L、`harness/provider_bootstrap.py` 1798L。

## 1. 假设表与证据

| # | 假设 | 判定 | 关键证据 |
|---|---|---|---|
| H1 | 租约生命周期（Colab/Kaggle/魔搭）是复制后分叉，而非共享实现 | **CONFIRMED** | `kaggle_lease.py` ↔ `modelscope_lease.py`：文件级归一化相似度 0.186，14 段 ≥8L 匹配块、109 匹配行；17 个函数体完全相同（60L）；17 个同名函数共 301 匹配行。`_publish_provider_status` 在 executor↔kaggle 同名同注释但 ratio 0.07（行为已分叉）。 |
| H2 | git 凭据 staging / bootstrap 有多份手工拷贝 | **CONFIRMED** | `_GIT_CRED_STAGE_TEMPLATE` 定义在 `colab_templates.py:22-119`，`provider_bootstrap.py:44` import；`kaggle/bootstrap.py:955-1050` 注释自认“逐字镜像”。`colab_templates.py` ↔ `kaggle/bootstrap.py` 归一化后 286 匹配行、14 段 ≥6L，最大 135L。 |
| H3 | chromium deps 清单有五个落点 | **CONFIRMED** | `tests/test_chromium_deps.py:165 test_five_landing_points_same_lists` 钉住：colab 模板、kaggle 模块、kernel-blocking 渲染 python、vm-systemd 渲染 bash、docker bake。常量在 `colab_templates.py:2073/2101/2124`、`kaggle/bootstrap.py:1678/1706/1729`、`provider_bootstrap.py:116/144/167`，三表合计 75 行 × 5 落点。 |
| H4 | lane.env / per-repo env 解析在 credential 与 workspace 两条链路各写一份 | **CONFIRMED** | `gitcred_capability.py:1013-1030` 与 `workspace_provision.py:370-387` 的 `_parse_print_env` 完全相同（18L）；`_parse_lease_env` ↔ `_parse_lane_env_text` ratio 0.73（14 匹配行；差异只在空值兜底与键集合常量）；`repo_env_filename` 同源（`gitcred_capability.py:379` 注释明说）；`LEASE_ENV_FILE_ENV`/`LEASE_ENV_DEFAULT_PATHS` 两处重复定义（`gitcred_capability.py:73-82`、`workspace_provision.py:73-82`）。 |
| H5 | `/v1/health` 探活有多份实现 | **CONFIRMED** | 4 份：`serve_client.py:74-88`、`rotation_controller.py:456-478`、`rotation_rescue.py:326-343`、`kaggle_lease.py:954-987`。`modelscope_lease.py` 反过来复用了 `rc.read_backend_health`（正面例子）。 |
| H6 | 原子写工具重复 | **CONFIRMED** | 15 个定义/13 个文件；去掉 `disk_guard` 的 canonical 实现与 `kaggle_lease` 的两个委托 wrapper，仍有 11 份独立实现（见 F7）。`disk_guard.py:46/79` 是既有共享实现，但 `modelscope_lease.py:601`、`provider_lifecycle.py:97`、`relay_policy.py:153`、`lease_params.py:1023`、`admin_pools.py:234`、`acp_env.py:109`、`acp_agent_env_migrate.py:108`、`executor_loader.py:741`、`sync_executor_loader.py:282` 各自实现。 |
| H7 | 指数退避公式多处重写 | **CONFIRMED** | `scheduler.py:52`、`kaggle_lease.py:2565-2570`、`modelscope_lease.py:526-536` 与模板镜像 `1215-1223`、`executor_lease.py:7046` 与 `7615`；另有 `disk_guard.ExponentialBackoff` 共享类、`prized_provider.py:150-175` 的 503/429 重试。 |
| H8 | 测试夹具与路径样板大量重复 | **CONFIRMED** | 136 个测试文件、**没有** `tests/conftest.py`；131/136 文件手写 `sys.path.insert`（148 行）、114 文件定义 `ROOT`；纯测试克隆组 26 个、额外重复 521 行（`account_dicts`×6、`create`×4、`_lease_row`×3 等）。 |
| H9 | workspace 同步代码是复制粘贴重灾区 | **REJECTED（按现有证据）** | 各层职责不同：`executor_lease.py:340-521/1883-2010`（源分类+tar）、`workspace_provision.py:708+`（checkout）、`rotation_rescue.py:376-410/814+`（Stop 前抢救）、`drive_scheduler.py`/`vault_backup.py`（rclone，且 drive_scheduler 已 import `vault_backup.Rclone`）。只有 `default_workspace_fetch` ↔ `..._to_file` 的 tar argv 有 14 匹配行（`executor_lease.py:1949-1981` ↔ `1983-2015`）。 |
| H10 | WS404/heartbeat 在多处重复实现 | **PARTIAL / 主要是单点** | 404 按 `(lease,kernel)` 实例指数退避集中在 `executor_lease.py:982-983、2714、2735、4586-4593、4668`；`rotation_controller.py:5112、5168` 只引用同一语义。`kaggle/modelscope` 里没有第二份 404 strike 实现（`rg 'strike|kernel_dead|404'` 仅命中 `modelscope_lease.py:1460` 的本地 handler `send_response(404)`）。真正重复的是其相邻的 `/v1/health` GET（H5）。 |
| H11 | HTTP 重试逻辑大量重复 | **WEAK** | `urllib.request.urlopen` 共 29 处/17 文件，但带 503/429 指数重试循环的只有 `prized_provider.py:150-175`；`modelscope_lease.HttpStudioApi._request` 不做重试。多数只是 urlopen+JSON 样板，鉴权/超时/错误契约各不相同。 |
| H12 | 配置/env 加载没有统一入口 | **CONFIRMED（既有入口但大量绕过）** | `config.py:160-211` 有 `env_str/env_int/env_float/env_bool/env_path`，被 24 个模块 import；但仍有两百多处直接 `os.environ/getenv`（`kaggle/bootstrap.py` 46、`modelscope_lease.py` 25、`gitcred_capability.py` 16、`colab_templates.py` 16、`admin_pools.py` 11、`admin_app.py` 8、`config.py` 自身 8、`kaggle_lease.py` 7…）。`_env_flag_opt` 在 `executor_lease.py:1413` 与 `kaggle_lease.py:307` 完全相同；`_env_int`（`executor_telemetry.py:650`）、`_env_float`（`kaggle/bootstrap.py:166`）与 config 同名助手重叠。 |
| H13 | 日志/遥测代码重复 | **PARTIAL** | `logging_setup.configure` 调用 4 处（`admin_app.py:5489/5551`、`bridge_executor.py:555`、`colab_proxy.py:768`），`--log-no-console` argparse 块 4 份（`admin_app.py:5387`、`bridge_executor.py:548`、`colab_proxy.py:762` 等）。`logging_setup` ↔ `survival_log` 无实质重复（0 匹配块）——两者是不同领域。 |
| H14 | 与 bridge/deploy 等仓有跨仓拷贝 | **UNKNOWN** | 唯一证据是注释：`harness/bridge_executor_keepalive.sh:3`“与 deploy/offload-keepalive.sh 同款”。本仓没有 `deploy/`，也没有 bridge 源码；按规则不跨仓克隆凑数。 |
| H15 | marker 归一化有第二份实现 | **CONFIRMED** | `admin_pools.py:154-230` 与 `sentinel.py:52-91` 的 `normalize_marker/load_marker/marker_lease` 近同；`SENTINEL_STATE_ENV`/`DEFAULT_SENTINEL_STATE` 也重复（`admin_pools.py:41-42`、`sentinel.py:24-25`）。 |

## 2. 按族量化

> 下表的“额外重复行”是下界。`harness/` 内的克隆组 8 个共 96 行；测试克隆组 26 个共 521 行；两者合计 617 行，尚未计入近似克隆、模板字面量和仅为结构相似的代码。

### F1 租约生命周期（Colab / Kaggle / 魔搭）

- 规模：`executor_lease.py` 9278L、`kaggle_lease.py` 4607L、`modelscope_lease.py` 3058L。
- Kaggle ↔ 魔搭：归一化文件相似度 **0.186**；14 段 ≥8L、109 匹配行；**17 个函数体完全相同（60L）**；同名函数共 **301 匹配行**。
  - 完全相同示例：`find`（`kaggle_lease.py:1356-1366` = `modelscope_lease.py:668-678`，11L）、`_today`（1246-1252 = 568-574）、`_as_float`（299-304 = 184-189）、`_as_int`（292-296 = 177-181）、`upsert`（1344-1348 = 656-660）、`consume`（0.95）。
  - 近似：`_load` ×2 ratio 0.91（`1220-1237` ↔ `549-563`、`1309-1326` ↔ `630-644`）、`_holding` 0.89、`public_row` 0.79（21 匹配行）。
  - 同名但部分相同：`_publish_provider_status` 36、`main` 35、`_tick_lease` 33、`_start_successors` 27、`public_row` 21、`snapshot` 19、`_start_lease` 18、`build_controller` 14、`_parser` 13、`_pick_account` 12。
- 跨三种 provider：`_publish_provider_status` 在 `executor_lease.py:3485-3566`、`kaggle_lease.py:4062-4143`、`modelscope_lease.py:2756-2807` 同名同注释，但 executor↔kaggle ratio **0.07**、kaggle↔魔搭 0.62（36 匹配行）→ **kaggle/魔搭 是真分叉，executor 是另一套行为**，不能整段合并。
- 文件内重复：`kaggle_lease.StartBudget._load` ↔ `LeaseStore._load` 0.91，`__init__` 0.79。
- 判定：**真相同（Kaggle/魔搭之间）**；executor 与它们是**表面相似**。

### F2 bootstrap / provisioning

- `colab_templates.py` ↔ `kaggle/bootstrap.py`：286 归一化匹配行、14 段 ≥6L；最大 135L（`colab_templates.py:2070-2204` ↔ `kaggle/bootstrap.py:1675-1809`），其次 43L（`1254-1296` ↔ `1164-1206`）、28L（`1119-1146` ↔ `904-931`）。
- `kaggle/bootstrap.py` ↔ `provider_bootstrap.py`：74L（`1678-1751` ↔ `116-189`）、47L（`1753-1807` ↔ `192-246`）。
- git 凭据 staging：`colab_templates.py:22-119` 是源；`provider_bootstrap.py:44` import；`kaggle/bootstrap.py:955-1050` 手工镜像（约 95L）。
- 下载/校验/领取家族：
  - `sha256_file` 共 **10 个定义/9 个文件**（`provider_bootstrap.py:1137`、`kaggle/bootstrap.py:282`、`modelscope_lease.py:938`、`executor_lease.py:2032`、`gitcred_capability.py:611`、`colab_templates.py:961`、`sync_executor_loader.py:161`、`drive_scheduler.py:244`、`vault_backup.py:176` 等）；其中流式读取版本 5 份。
  - `download(url, dest)`：`provider_bootstrap.py:1145` ↔ `kaggle/bootstrap.py:290` 近似完全相同（约 11L）；`colab_templates._download:1192` 是返回 bytes 的变体。
  - `claim_config` 3 份：`provider_bootstrap.py:1156`、`kaggle/bootstrap.py:313`、`modelscope_lease.py:914`（各约 25L，错误类型不同）。
- 判定：**真相同（模板/单文件 kernel 的镜像）**；镜像原因见 §5。

### F3 Chromium deps 五落点

- 单一清单被复制到 5 个落点（`tests/test_chromium_deps.py:165-187` 钉住同值）：
  1. `colab_templates._BOOTSTRAP_TEMPLATE`
  2. `kaggle/bootstrap.py:1678/1706/1729`
  3. `provider_bootstrap.render_kernel_blocking` 渲染的 python
  4. `provider_bootstrap.render_vm_systemd_install` 渲染的 bash
  5. `provider_bootstrap.render_docker` 的 Dockerfile（base || t64）
- 体量：三张表 75 行 × 5 = **约 375 行字面量**；块匹配 55L/47L/47L（`colab_templates.py:2139-2195` ↔ `kaggle/bootstrap.py:1744-1800` ↔ `provider_bootstrap.py:192-239`）。
- 判定：**真相同**（测试已显式钉住），但落点受单文件约束。

### F4 探活 / heartbeat / WS404 / 退避

- `/v1/health` GET 4 份：
  - `serve_client.py:74-88`（base_url，返回 doc/None）
  - `rotation_controller.py:456-478`（host:port，返回 doc/None）
  - `rotation_rescue.py:326-343`（host:port，返回 sessions/None）
  - `kaggle_lease.py:954-987`（host:port，返回 `(status, doc, evidence)`）
  - 合计约 90L；共同的 `urlopen` + JSON + 吞异常结构约 15L × 4。
- WS404：单点（见 H10），无第二份实现。
- 退避公式：6 处文本实现（见 H7）+ `disk_guard.ExponentialBackoff` 共享类 + `prized_provider` HTTP 重试。公式都是 `min(cap, base * 2**(n-1))`，但状态载体不同。
- 判定：health GET **真相同（接口形状不同）**；WS404 **不成立**；退避 **公式真相同、状态机不同**。

### F5 Workspace 同步

- 未发现跨文件复制粘贴簇（见 H9）。分层：
  - `executor_lease.py:340-521`（manifest/源分类/缺源原因）、`1883-2010`（plan + tar fetch）；
  - `workspace_provision.py:708+`（幂等 checkout/state）；
  - `rotation_rescue.py:376-410`（发现仓库）、`814+`（Stop 前抢救）；
  - `drive_scheduler.py` / `vault_backup.py`（rclone，drive 复用 vault 的 `Rclone` 类）。
- 文件内：`default_workspace_fetch:1949-1981` ↔ `default_workspace_fetch_to_file:1983-2015` 14 匹配行（同一 tar argv；后者是内存峰值修复版）。
- Shell 看护样板：`keepalive.sh` 251L、`colab-proxy-keepalive.sh` 124L、`bridge_executor_keepalive.sh` 26L、`run_lab.sh` 58L；flock/pidfile/setsid/nohup 模式每份约 10-15L。
- 判定：**表面相似为主**；只有 tar argv 与 shell 样板是真重复。

### F6 Cred 注入 / insteadOf / git 配方

- 写入点：`colab_templates.py:67/99/203-277`（canonical 模板）、`kaggle/bootstrap.py:1004/1033`（镜像）、`gitcred_capability.py`（capability CLI）、`workspace_provision.py:504-548`（`GIT_CONFIG_COUNT` + `credential.helper` + `insteadOf`）、`executor_lease.py:1213-1215/4511/7087`、`modelscope_lease.py:1982`、`okx_hygiene.py:552-572`。
- 解析/选择逻辑两套（见 H4）：约 100L 近同（`_parse_*`、候选路径、per-repo 文件、进程 env 与文件 EXPIRES 比较）。
- `_resolve_admin_socket` 两份（`gitcred_capability.py:824-846`、`workspace_provision.py:322-339`），`_resolve_bridge_bin` 两份（`799-821`、`299-320`）。
- 判定：**真相同为主**；`insteadOf` 的写入机制有 env 注入与 .gitconfig 两种，属行为不同。

### F7 Kaggle-Colab 共用逻辑 / 小工具

- `colab_templates` ↔ `kaggle/bootstrap` 286L；`kaggle_lease` ↔ `modelscope_lease` 同名函数 249 匹配行（块 ≥4 行）。
- marker：`admin_pools.py:154-230` vs `sentinel.py:52-91`（3 个函数近同，约 45L + 2 个常量）。
- `_number` 3 份完全相同：`sentinel.py:41`、`admin_pools.py:147`、`provider_status.py:111`。
- `_as_int/_as_float`：`kaggle_lease.py:292/299` = `modelscope_lease.py:177/184`。
- `utc_day`：`kaggle_lease.py:464` = `modelscope_lease.py:192`。
- 原子写 15 个定义/13 文件；独立实现 11 份（见 H6）。
- 判定：小工具**真相同**；控制器主体**分叉**。

### F8 脚本

- 10 个 shell 文件共 862L：`keepalive.sh` 251、`session_backup_cron.sh` 126、`colab-proxy-keepalive.sh` 124、`stage_bridge_bin.sh` 114、`verify_go_toolchain.sh` 74、`run_lab.sh` 58、`entrypoint.sh` 38、`drive_scheduler_cron.sh` 29、`bridge_executor_keepalive.sh` 26、`vault_backup_cron.sh` 22。
- flock + setsid/nohup + pidfile 簇：4 个（keepalive、colab-proxy-keepalive、bridge_executor_keepalive、run_lab）。
- cron 包装（`flock -n ... exec` + `mktemp` + `trap`）：5 个。
- 判定：样板**真相同**（约 10-15L/份），业务逻辑不同。

### F9 配置 / env 加载

- 既有入口：`config.py:160-211`（5 个 env_* 助手），24 个模块 import。
- 绕过：见 H12 的直接读取计数。
- 重复小函数：`_env_flag_opt` ×2 完全相同；`_env_int` ×1、`_env_float` ×1 与 config 重叠；JSON 读助手 7 个命名实现（`rotation_controller.py:444`、`kaggle_slot_backends.py:100`、`relay_policy.py:50`、`lease_params.py:901`、`colab_proxy.py:142`、`admin_pools.py:227`、`account_prep.py:182`）。
- 判定：**入口存在但未复用**；直接读取中很多是子进程 env 构造（不应强行统一），但解析型读取重复。

### F10 日志 / 遥测

- `logging_setup.configure` 4 调用点；`--log-no-console` 块 4 份。
- `logging_setup` 与 `survival_log` 是不同领域，0 匹配块，**不合并**。
- 判定：样板**真相同**（约 10L × 4）；领域逻辑不重复。

### F11 HTTP 重试

- 29 处 `urlopen`/17 文件；JSON 客户端样板（构造 Request、HTTPError、json.loads、异常收敛）在多处形状相同，但签名/鉴权/超时/返回契约不同。
- 真正带重试循环的只有 `prized_provider.py:150-175`（503/429、`base*2**attempts`、`max_retries`）。
- 判定：**表面相似为主**；只值得抽一个极小的 `http_json` GET 助手，优先级最低。

### F12 测试夹具与冒烟

- 136 个测试文件，无 `tests/conftest.py`；131 文件 148 行 `sys.path.insert`；114 文件定义 `ROOT`。
- 26 个纯测试克隆组，额外重复 **521 行**。最高价值：
  - `account_dicts` ×6（11L，55 额外行）
  - `create` ×4（12-14L，42）
  - `_lease_row`/`_row` ×3（20L，40）
  - `lease_row` ×2（29L，29）
  - `load_entry` ×2（25L，25）
  - `write_config` ×2（24L，24）
  - `_config_text` ×3（12L，24）
  - `_dockerfile_instructions` ×2（19-20L）
  - `boot` ×3（9L）
  - `_make_bare_repo` ×2、`_manager` ×2、`_upstream`/`handler` ×2、`_install`/`_loader`/`_colab_defs`/`_bootstrap_ns` ×2
- 冒烟入口：README 写 `python3 -m unittest discover -s tests -v`；`requirements-dev.txt` 同时装 pytest 9.2.0，本沙箱可用。

## 3. 已有共享模块清单与未复用原因

| 共享模块 | 谁在用 | 谁没用（重复实现） | 未复用原因（证据/推断） |
|---|---|---|---|
| `disk_guard.atomic_write_*` / `ResilientStateWriter` | `provider_status`、`kaggle_lease`、`rotation_controller`、`survival_log`、`claim` | `modelscope_lease:601`、`provider_lifecycle:97`、`relay_policy:153`、`lease_params:1023`、`admin_pools:234`、`acp_env:109`、`acp_agent_env_migrate:108`、`executor_loader:741`、`sync_executor_loader:282` | 历史演进 + 各写各的格式（缩进/尾换行/mode 不同）。`modelscope_lease` 连 import 都没有 → 失去 ENOSPC 降级保护，是最值得统一的一处。 |
| `rotation_controller.read_backend_health` / `probe_backend_reachable` | `modelscope_lease.relay_mount_probe` | `kaggle_lease.fetch_relay_health`、`rotation_rescue.read_backend_session_count`、`serve_client.bridge_health` | 返回契约不同：doc/None vs sessions/None vs `(status, doc, evidence)`。 |
| `sentinel` marker 助手 | `rotation.py`、`kaggle_lease`、`modelscope_lease` | `admin_pools.py:154-230` | `admin_pools` 需要兼容 published 列表形态，先复制后分叉。 |
| `config.env_*` | 24 个模块 | 大量直接 `os.environ`；`_env_flag_opt`×2、`_env_int`、`_env_float` | 子进程 env 构造不该走 config；解析型读取是漏用。 |
| `provider_status` | `executor_lease`、`kaggle_lease`、`modelscope_lease`、`admin_pools` | — | 已被 4 处复用（正面例子）。 |
| `survival_log` | `executor_lease`、`kaggle_lease`、`modelscope_lease` | — | 3 处复用（正面例子）。 |
| `vault_backup.Rclone` | `drive_scheduler`、`admin_app` | — | 2 处复用（正面例子）。 |
| `logging_setup` | `admin_app`、`bridge_executor`、`colab_proxy` | 看护脚本仍自带 shell 日志 | 4 个入口已统一；shell 脚本是另一语言。 |
| `claim` | `kaggle_lease`、`modelscope_lease` 控制器 | 客户端 `claim_config` ×3（模板/kernel 内） | 客户端要在单文件 kernel 里跑，不能 import harness。 |
| `lease_params` | `recalibrate.py`、`supply_policy.py` | 三个租约控制器都不 import | 它是生存/危害模型参数（`BUCKET_EDGES`、`DEFAULT_WINDOW_S` 等），不是租约生命周期参数；控制器不 import 是合理的，只是名字易误导。 |

## 4. 模块化分批

> 顺序按“收益/风险”：先测试与纯工具，再凭据/env，再探活，最后两个高风险大件。每批都必须先写行为不变式，再迁移，再跑指定回测。本报告是纯调查，以下均为**待实施计划**，无冒烟。

### B1 tests 脚手架（最低风险，最高行数收益）

- 范围：新增 `tests/conftest.py`、`tests/support.py`；优先迁移 `test_rotation*.py`、`test_colab_provider_status_20261216.py`、`test_executor_telemetry_colab_*.py`、`test_executor_evidence_line_*.py`、`test_kaggle_bootstrap_*.py`。
- 目标接口：`support.ROOT`、`support.HARNESS`（conftest 统一 `sys.path`）、`make_account(...)`、`make_lease_row(...)`、`write_rotation_config(tmp_path, accounts, ...)`、`boot_kaggle(...)`。
- 行为不变式：不改产品代码；测试集合与断言语义不变；每个 helper 默认值与旧副本一致（含 `account_dicts` 的字段顺序无关性）。
- 等价验收：迁移前后 `python3 -m pytest tests -q` 的通过/失败/跳过集合一致（记录基线）；`rg -l 'sys\.path\.insert' tests | wc -l` 收敛到 conftest/support；`python3 -m unittest discover -s tests` 计数不变。
- 冒烟/回测：全量测试即可（纯测试改动）。
- 风险：低。个别测试依赖导入顺序或就地修改共享 fixture；helper 必须返回新对象。
- 预估：新增约 150 行，删除约 600 行。

### B2 纯工具模块

- 范围：新增 `harness/backoff.py`（`exponential_delay(attempt, base, cap)`）、`harness/hashutil.py`（`sha256_bytes/sha256_file`）、`harness/jsonio.py`（`read_json(path, default=None, expect=...)`、`atomic_write_json(path, doc, **format)` 委托 disk_guard）、`harness/coerce.py`（`as_int/as_float/number/as_bool_loose/env_flag_opt`）。
- 迁移点：3 份 `_number`、2 份 `_as_int/_as_float`、2 份 `_env_flag_opt`、`executor_telemetry._env_int`、7 个 `_read_json`、宿主侧 `sha256_file`（模板字符串里的副本不动，交给 B6）。
- 行为不变式：坏输入矩阵（None/""/"x"/bool/NaN/inf/负数）返回值逐一不变；异常类型不变；原子写的缩进/尾换行/mode 由调用方显式传参保持字节级一致。
- 等价验收：为每个 helper 加参数化单测；迁移模块跑 `test_logging_setup.py`、`test_executor_telemetry_*`、`test_kaggle_lease.py`、`test_modelscope_lease.py`、`test_rotation_controller.py`；`rg '^def _number\b|^def _env_flag_opt\b' harness` 只剩定义处。
- 冒烟/回测：上述测试文件全量。
- 风险：低；按模块逐个迁移。
- 预估：新增约 120 行，删除约 150 行。

### B3 lane.env / capability 单一来源

- 范围：新增 `harness/lane_env.py`：常量 `LEASE_ENV_FILE_ENV`、`LEASE_ENV_DEFAULT_PATHS`；`parse_lane_env_text`、`lease_env_candidates`、`repo_env_filename`、`read_repo_lane_env`、`merge_process_and_file`（含 EXPIRES 比较）、`resolve_admin_socket`、`resolve_bridge_bin`。
- 消费者：`gitcred_capability.py`、`workspace_provision.py`；保留旧私有名作为薄 wrapper，避免一次改测试。
- 行为不变式：七键选择不变；进程 env 与文件的优先级及“仅当文件完整且 EXPIRES 更晚才覆盖”规则不变；错误只含路径/异常类型，绝不含值；不缓存、不回退 PAT。
- 等价验收：`test_gitcred_capability.py`、`test_workspace_provision_4repo_20261217.py`、`test_workspace_provision_okx_20261219.py`、`test_workspace_provision_per_repo_env_20261218.py`、`test_workspace_provision_stage_repo_env_20261218.py`、`test_gitcred_dead_lease_20261218.py`、`test_gitcred_renew_socket_provision_20261218.py`；另加新旧实现对同一组合成样例的等价测试（样例不含真实凭据）。
- 冒烟/回测：上述测试 + 一次 `workspace_provision.provision_workspaces` 的本地临时仓（测试内已有 bare repo 夹具）。
- 风险：低-中（凭据路径，但契约被测试钉住）。
- 预估：新增约 180 行，删除约 150 行。

### B4 relay 探活单一来源

- 范围：新增 `harness/relay_health.py`：`fetch(host, port, timeout) -> HealthResult(status, doc, evidence)`、`probe(...) -> bool | None`、`sessions(doc) -> int | None`。
- 迁移：`serve_client.bridge_health`（base_url 变体包装）、`rotation_controller.read_backend_health/probe_backend_reachable`、`rotation_rescue.read_backend_session_count`、`kaggle_lease.fetch_relay_health/probe_relay_health/relay_session_count/relay_health_probe`（保留旧名 wrapper）。
- 行为不变式：三态契约（None=未知，绝不把测不到写成 False）；503/拒连/超时/坏 JSON 在各方言下的返回值不变；evidence 只含 URL/状态类/异常类型；只连回环；timeout 下限 0.1s；读取上限 65536 字节。
- 等价验收：`test_rotation_reachability.py`、`test_rotation_rescue.py`、`test_kaggle_lease.py`、`test_rotation_controller.py`；新增 fake urlopen 覆盖 200/503/拒连/超时/坏 JSON/非对象；evidence 字符串 golden。
- 冒烟/回测：上述测试 + 一次真实回环 HTTP server（测试内 `ThreadingHTTPServer`）。
- 风险：中（False/None 直接影响 drain/回收决策）。
- 预估：新增约 120 行，删除约 90 行。

### B5 租约 provider-neutral 基类

- 范围：新增 `harness/lease_common.py`：`BudgetStore`（按日计数 + ResilientStateWriter）、`LeaseStoreBase`（`_load/_save/disk_status`）、`utc_day`、`successor_delay`、账号选择比较器、provider-status 公共行字段。`kaggle_lease.py` 与 `modelscope_lease.py` 每次迁一个类，控制器 tick/claim/deploy 不动。
- 行为不变式：状态 JSON schema/version 不变；provider-status 发布 JSON 结构不变（用脱敏 fixture golden）；预算跨日翻转、降级内存态、租约 ID 生成不变；不改变任何默认超时/上限。
- 等价验收：`test_kaggle_lease.py`、`test_modelscope_lease.py`、`test_provider_status_tracking.py`、`test_kaggle_provider_sessions_max_20261215.py`、`test_console_kaggle_leases_key_20261214.py`；对同一输入集跑旧/新 `_load` 与 budget 算术的差分测试；两控制器 `--dry-run`（如支持）输出 golden。
- 冒烟/回测：上述测试 + 一周 provider-status 脱敏样本重放（若有）。
- 风险：中-高（两套生产控制器、状态文件兼容）。
- 预估：新增约 300 行，删除约 400 行。

### B6 bootstrap 单一来源（生成而非 import）

- 范围：`harness/bootstrap_snippets/`（或 `bootstrap_shared.py` 的 render 函数）+ `scripts/gen_kaggle_bootstrap.py`：chromium deps 只保留一份 tuple，渲染到 5 个落点；`download/sha256_file/claim_config` 作为共享片段渲染到 `kaggle/bootstrap.py`、魔搭内嵌 app 模板、provider_bootstrap 渲染产物。
- 硬约束：`kaggle/bootstrap.py` 与魔搭 app 模板在运行期不能 import harness（单文件 kernel/Space），所以是**构建期生成 + 漂移测试**，不是运行期 import。
- 行为不变式：生成后的 bootstrap 与当前版本逐字节一致（首个 PR 只建立生成器并产出零 diff）；单文件产物仍是纯 stdlib、自包含；生成物不含任何凭据值；五个 chromium 落点始终同值；git 提交里不同时出现“生成器改了但产物没重生成”。
- 等价验收：`test_chromium_deps.py`、`test_kaggle_bootstrap_register_wiring.py`、`test_kaggle_claim_doc_register_name.py`、`test_kaggle_gitcred_staging.py`、`test_bootstrap_credstage.py`、`test_bootstrap_sha_hardfail.py`、`test_plug_provider_bootstrap.py`；`python3 scripts/gen_kaggle_bootstrap.py && git diff --exit-code`；再跑一次确认幂等。
- 冒烟/回测：本地渲染 + 上述测试；不触发真实 kernel。
- 风险：高（生产启动路径、单文件约束、五落点）。
- 预估：新增约 250 行，删除约 350 行。

### B7 跨仓契约（本批不动代码）

- 范围：`docs/contracts/keepalive.md`、`docs/contracts/cred-injection.md`；记录 broker URL/insteadOf 契约、keepalive 生命周期契约、各仓 UNKNOWN。
- 行为不变式：本批零代码改动。
- 等价验收：文档评审；在拿到共享包通路前不做跨仓合并。
- 风险：无（文档）。
- 预估：2 份文档。

**建议顺序**：B1 → B2 → B3 → B4 → B5 → B6；B7 并行。B1/B2 行数收益大且几乎零风险；B3 把凭据解析收敛到一处；B4 解决 False/None 语义；B5/B6 收益最大但必须 golden 先行。

## 5. 不该合并的反例

1. **`kaggle/bootstrap.py` 不能 import harness**：单文件 script kernel（`kaggle/bootstrap.py:957-961` 注释明说）。正确做法是构建期生成 + 漂移测试，不是运行期共享。
2. **魔搭内嵌 app 模板**：`modelscope_lease.py:1215-1223` 的 `reconnect_delay` 是渲染进 Space 的 app 源码镜像，宿主实现 `526-536` 必须同步但无法 import。同上，只能生成/测试。
3. **`_publish_provider_status` 三种 provider**：executor（`3485-3566`，接收 rows+now）、kaggle（`4062-4143`）、魔搭（`2756-2807`）同名同注释，但 executor↔kaggle ratio 0.07，数据源和签名不同。只可抽公共行字段/写出封装，不可整段合并。
4. **退避公式 ≠ 退避状态机**：`scheduler.py:52`（GPU 任务队列的 `cooldown_until`）、`kaggle_lease._successor_delay`、`executor_lease:7046` 只是数学相同；各自的重置条件、持久化、上限来源不同。只抽纯函数。
5. **`admin_app` 路由对**：`_route_job_artifact` 与 `_route_job_log` 0.83、`_route_lease_create` 与 `_route_lease_ensure` 0.76；路径、权限、返回体不同，合并会制造分支地狱。
6. **`vault_backup` 的 Drive/OneDrive 操作**：`delete_drive_account` 与 `delete_onedrive_account` 0.83，但远端后端、OAuth section、错误语义不同；共享的应是 `Rclone`/Vault 原语，不是这两个函数。
7. **同一测试文件内的 `setUp` 重复**（`test_rotation_controller.py:205-212` 与 `2036-2043`）：不同测试类故意隔离状态；抽基类会把两个 fixture 生命周期耦合。只在语义确实相同时抽 helper。
8. **同名常量 ≠ 同语义**：`DEFAULT_CLAIM_TTL_S` 在 `kaggle_lease.py:213` 是 32400（队列+注册余量），在 `modelscope_lease.py:125` 是 600。合并常量会直接改行为。
9. **原子写的格式差异**：`relay_policy` 用 indent=1、`rotation_controller` 用尾换行、`provider_lifecycle` 用 sort_keys。统一实现时必须显式传格式，不能为了“一个函数”改变磁盘字节。

## 6. UNKNOWN

- **跨仓拷贝**（bridge、deploy 等）：只有 `bridge_executor_keepalive.sh:3` 的注释证据；本仓无对应源码，无法实核。**UNKNOWN**，不跨仓克隆凑数。
- **运行期模板漂移**：仓库里的镜像与真实 kernel/Space 里跑的是否一致，仅有部分测试钉住（chromium、gitcred staging）；其余无运行时样本。**UNKNOWN**。
- **生产状态文件形态**：沙箱内没有真实 `rotation.json`、`provider-status.json`、`kaggle-lease-state.json`；B5 的 golden 需要从脱敏样本取得。**UNKNOWN**。
- **跨仓共享包通路**：是否存在可放共享模块的包/镜像，本仓内无法判定。**UNKNOWN**。

---

### 附：关键可复跑命令

```bash
cd /work/colab-dedup-1245
git ls-remote origin HEAD beta main
# 会话内只读盘点脚本（临时，未入库）：dup_inventory.py --root . --min-lines 8；
# 其口径见 §0，会话迁移后该临时文件可能不存在，关键证据以下面的 rg 命令为准
rg -n 'strike|kernel_dead|404' harness/kaggle_lease.py harness/modelscope_lease.py
rg -n 'urlopen' harness/*.py kaggle/*.py
rg -n 'def _atomic_write_json|def .*atomic.*write|def write_secure' harness/*.py kaggle/*.py
rg -n 'def sha256_file|def _sha256|def _hash_file' harness/*.py kaggle/*.py
rg -n 'def claim_config|def download\(' harness/*.py kaggle/*.py
rg -n 'sys\.path\.(insert|append)' tests/*.py | wc -l
rg -n '^def _number|^def _as_int|^def _as_float|^def _env_flag_opt' harness/*.py kaggle/*.py
```
