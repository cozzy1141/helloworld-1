# Iteration：轮转排空接真实会话数 + Stop 前抢救未提交工作

分支：`rotation-drain-rescue-20261126`（从 `main` 的 `5245971` 切出，**未合并 main、未部署、未重启 admin 容器**）。本次只改 `colab-lab` 一个仓库，不动 bridge / newapi / 执行端，不改 `rotation.json`。

> 说明：任务书指定的深度分析报告 `/tmp/colab-lifecycle-analysis-20261126.md` 在本机不存在（`/tmp`、`/home/collin`、全盘搜索均无此文件，也无同名 `.md`）。本次改动的事实依据来自任务书里复述的三条根因（排空只给 300 秒、排空判断没接真实会话数、Stop 时 kill 脚本杀 bridge serve）以及对 bridge 源码与实况状态的直接勘察（见下文数据源部分）。

## 改动一：真实会话数进排空判断（方案 F）

### 改了哪些文件和函数

- **新增 `harness/rotation_rescue.py`**
  - `parse_health_sessions(doc)`：从 bridge `/v1/health` 报文取真实会话数。
  - `read_backend_session_count(port, ...)`：查询某 relay 后端端口的 `/v1/health`，任何异常返回 `None`。
  - `backend_ports(...)`：backend 名 → 本机 relay 端口（与 `RotationController` 同源：内置 `DEFAULT_BACKENDS` + `rotation.json` 覆盖）。
  - `make_session_count_provider(...)`：构造 `provider(backend_name) -> int | None`。
- **`harness/rotation_controller.py` → `RotationController._active_sessions`（约 550 行）**
  - 配置了 `session_count_provider` 时**以它为准**：只有真实会话数为 0 才判排空（提前交接）；提供方返回 `None`（连不上/超时/未知 backend）则退回 `drain_timeout_s` 时间口径，**不再拿代理连接数兜底**（代理连接数含 keep-alive 残留，会误判）。
  - 未配置提供方时保持旧逻辑不变（代理连接数为 0 视为提前排空），向后兼容。
- **`harness/admin_app.py` → `main()`（约 3451 行，原构造 `RotationController(app.leases)` 处）**
  - 创建控制器时传入 `session_count_provider=rotation_rescue.make_session_count_provider()`。

### 数据源选择与理由

**选 relay 后端端口的 `/v1/health` 作为真实会话数来源**（按 lease 的 backend 名映射到端口，如 `colab-c → 127.0.0.1:19004`）。会话数取报文中 `sessions` / `suspended` / `resumable_sessions` 三者的**最大值**：

- `sessions`：当前占着会话槽位的会话数（≈ 已连接活跃会话）；
- `suspended`：断开但进程仍在的会话（含冻结保活）；
- `resumable_sessions`：执行端会话管理器里的存活会话总数。

三者含义不同、可能部分重叠，取最大值保证“只要还有任何活会话就 > 0”，宁可多等也不早杀。

**为什么不是其它来源（实测对比）：**

- **代理 `colab-proxy-status.json` 的 `connections`（原有逻辑）**：实况里 `colab-c` 上报 `connections: 5`，而同一台 runtime 的 `/v1/health` 报 `sessions: 0, suspended: 2`。代理数含 bridge HTTP client 的 idle keep-alive（约 90s 才消失），正是任务书点名的误判来源，不能作为真实会话数。
- **控制面 `colab-control.json`**：实况文件内容是 `{"version":1,"backends":{}}`，没有任何会话信息。
- **`tasks.jsonl`**：只记 exec（一次性任务）的 start/end，不覆盖长驻会话。
- **`bridge session ps` / `sched`**：会话查询走签名端点且**只能经当前代理 target** 看到那一台；Stop 时旧 runtime 已经不是 target，拿不到它的会话。backend 名在 bridge 的 `backends.json`/sessionlog 里只有 `colab` 一个聚合名，没有 `colab-c` 这种 per-lease 名。

relay 后端 `/v1/health` 是免签名的只读端点（bridge `internal/server/server.go` 的 `handleHealth`），per-lease、逐端口直连，不受代理 target 切换影响，是本场景最可靠且开销最低的来源（单次 3s 超时）。

### 局限（需知道的边界）

- **依赖 relay 把该 backend 端口挂在本机**：只有 relay 已为该 backend 名导出端口（`19002–19005`，见 `harness/relay-backends/*.json`）时才能查到；端口没挂或 runtime 已死会返回 `None` → 退回时间口径。
- **会话数是“存活会话”，不等于“正在跑一轮对话”**：`suspended`（断线保活/冻结）也算 > 0。这符合“排空=没有会话”的目标，但如果某个会话长期挂住不结束，会一直等到 `drain_timeout_s` 才交接（这是期望的硬兜底，不是 bug）。
- 只读取本机回环 `127.0.0.1`，健康端点被防火墙/端口占用扰动时也会退回时间口径（安全方向）。

## 改动二：轮转前抢救未提交工作（方案 B）

### 改了哪些文件和函数

- **新增 `harness/rotation_rescue.py`**
  - `rescue_workspace_before_stop(...)`：真正的抢救逻辑，用 `bridge sync pull` 逐个仓库拉回。
  - `make_pre_stop_rescue(...)`：构造 `rescue(lease_id, backend)` 回调，内部整体 try/except。
  - `discover_workspace_repos(root)`：控制面下带 `.git` 的子目录名 ≈ 工作区仓库清单。
  - `_write_backend_config(...)`：写一份只含旧后端的临时 bridge 配置（直连旧端口，而非代理 :19000）。
- **`harness/rotation_controller.py` → `_execute_one` 的 `StopLease` 分支（约 752 行）**
  - 在 `mgr.stop(...)` **之前**调用 `self._rescue_before_stop(action.lease_id, before)`。
- **新增 `RotationController._rescue_before_stop`（约 773 行）**：控制器侧再包一层 try/except，异常只记 `rescue_failed` 告警。
- **`harness/admin_app.py` → `main()`**：构造 `pre_stop_rescue=rotation_rescue.make_pre_stop_rescue(bridge_bin=app.bridge_bin, token_file=app.relay_token_file, dest_root=<state>/rescue)` 并传入控制器。

### 落点规则

- 落点：`<state_dir>/rescue/<UTC 时间戳 Z>/<repo>/`（`state_dir` 默认 `~/.local/state/colab-lab`；`RESCUE_DIRNAME = "rescue"`）。
- **绝不覆盖控制面已有内容**：每次抢救写一个带时间戳的**新目录**，不写控制面在用的仓库工作区。已验证：控制面 `~/colab-lab/keep.txt` 在抢救后内容不变（`test_does_not_overwrite_existing_control_plane_content`）。
- 只拉**工作区仓库**（控制面下有 `.git` 的目录名，逐个 `/work/<repo>`），**不拉整个 runtime**（不碰 `/work/.cache`、二进制、`.codex` 等）。

### 超时上限

- 总预算 `DEFAULT_RESCUE_TIMEOUT_S = 120s`，单仓 `DEFAULT_PER_REPO_TIMEOUT_S = 60s`；每仓实际 `timeout = min(per_repo, 剩余总预算)`，到总预算即跳过剩余仓库。
- 单次 `subprocess.run` 用 `timeout=` 硬截断；捕获 `subprocess.TimeoutExpired` 记 `reason=timeout`，继续下一个。

### 抢救失败不阻塞 Stop 是怎么保证的（代码路径）

三道保险，任意一层失败都不会执行不到 `mgr.stop`：

1. **`_execute_one` 的 StopLease 分支**：`self._rescue_before_stop(...)` 调用在 `mgr.stop(...)` 之前，且 `_rescue_before_stop` 自带 try/except（捕获所有异常，仅 `_record_alert("rescue_failed", ...)`），函数正常返回后**无条件**继续执行 `mgr.stop`。
2. **`_rescue_before_stop` 内部**：`pre_stop_rescue is None` 或 `before` 里没有该租约 → 直接 return；有则 `try: self._pre_stop_rescue(...) except Exception: 记告警`，异常不外传。
3. **`make_pre_stop_rescue` 返回的 `rescue` 回调**：自身 try/except；其调用的 `rescue_workspace_before_stop` 也有整体 try/except，`finally` 里清理临时配置和临时目录。

此外 `_execute` 层还有一层 per-action try/except（原有），但即便没有它，第 1 层也已保证 Stop 不被抢救异常阻断。**测试覆盖**：`test_rescue_failure_does_not_block_stop`（回调直接抛 `RuntimeError`，断言 `mgr.stop` 仍被调用、租约变 `stopped`、留 `rescue_failed` 告警）。

### 边界：只救文件，救不了内存态

抢救只把旧 runtime 磁盘上的工作区文件拉回控制面。**agent 的内存/进程状态、未落盘的会话上下文、未完成的一轮推理都救不回来**——Stop 会销毁旧 runtime，那些东西随之消失。这个改动降低“未提交代码丢失”的损失，不改变“会话不能跨机热迁移”的事实（参见 `docs/LEASE-ROTATION.md` §0/§8：进程级热迁移做不到，Phase 2 才是会话迁移）。

### 为什么抢救必须直连旧端口（而不是默认 `bridge sync pull`）

默认 `backends.json` 的 `colab` 指向代理 `:19000`；Stop 前代理 target 已切到 warm，用默认后端拉会拉到**新** runtime。所以 `rescue_workspace_before_stop` 用旧 backend 的端口写一份临时 bridge 配置（仅含 `url=http://127.0.0.1:<旧端口>`），`bridge sync pull <dest> -config <tmp> -backend <旧名> -from /work/<repo>` 精确指向旧 runtime。实况验证：从 `colab-c:19004` 拉 `codex-verify/marker.txt` 成功落到时间戳目录。

## 测试结果

改动相关测试全部通过，lint/format 干净。

- `python3 -m unittest tests.test_rotation_rescue -q` → **18 项通过**（新增文件）。
- `python3 -m unittest tests.test_rotation_controller tests.test_rotation -q` → **56 项通过**（原 50 + 新增 6）。
- 合并跑 `tests.test_rotation_rescue tests.test_rotation_controller tests.test_rotation` → **74 项通过**。
- `ruff check`：`harness/rotation_rescue.py`、`harness/rotation_controller.py`、`harness/admin_app.py`、两个测试文件 → All checks passed。
- `black --check`：上述 5 个文件 → 无需改动。

新增测试覆盖任务书点名的两处硬要求：

- **排空判断用真实会话数**：
  - `test_real_sessions_block_early_handoff_even_if_proxy_zero`：代理连接数 0 但真实会话 2 → 不交接（`reason=draining`，不停旧租约）。
  - `test_real_sessions_zero_ends_drain_even_if_proxy_busy`：代理连接数 3 但真实会话 0 → 提前交接。
  - `test_session_provider_failure_falls_back_to_time`：提供方抛异常 → 退回时间口径，未到 `drain_timeout` 不交接，tick 不崩。
  - `test_session_provider_none_falls_back_to_time_then_timeout_hands_off`：提供方持续 `None` → 到 `drain_timeout_s` 仍按时交接。
  - `test_rotation_rescue` 里 `ParseHealthTest` / `SessionCountProviderTest` 覆盖取值、缺字段、bool 排除、传输错误、坏 JSON、未知 backend。
- **抢救失败不阻塞 Stop**：`test_rescue_failure_does_not_block_stop`（见上）+ `PreStopRescueFactoryTest`（回调吞异常、未知 backend 跳过）+ `RescueWorkspaceTest`（超时/非零 rc/到总预算跳过/不覆盖控制面/不写默认端口）。

### 全量测试

跑全量 `python3 -m unittest discover -s tests`：527 项，其中 27 项失败/错误。**这些失败与本次改动无关**——用 `git stash` 回到干净树重跑，基线同样是 27 项失败/错误（503 项），失败集合与新代码**逐条一致**（`diff` 为空）。失败原因是本机环境：缺 `rclone` 可执行、缺可选依赖模块（`test_bridge_executor` import 失败、`test_colab_auth`/`test_remote_runner` 等）、`test_config` 的 HOME 路径与预期不符。本次新增的 24 项测试（18 rescue + 6 controller）全部在通过集合里。

## 未做 / 不改的

- 未改 `rotation.json`（`drain_timeout_s` 保持 1800）。
- 未改 bridge / newapi / 执行端代码；未合并 main、未部署、未重启 admin 容器。
- 未把抢救扩展成周期 checkpoint（那是 Phase 2 会话迁移范畴）。
