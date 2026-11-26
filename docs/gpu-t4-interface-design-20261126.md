# GPU 接口（T4）设计与调查结论

分支：`gpu-t4-20261126`（从 `main` 5245971 切出，未合 main）。日期：2026-11-26。

## 一、调查结论：T4 链路其实已经通了，缺的是三个口子

### 现有链路（实测代码为准）

| 环节 | 位置 | 现状 |
|---|---|---|
| 开 runtime | `remote_runner.run_code(token, code, accelerator, timeout)` | `cr.allocate_runtime(token, accelerator)` → keepalive → `create_session` → `execute_code` → `finally` 里 `unassign_runtime`。加速器默认 `"T4"` |
| 账号调度 | `scheduler.rank()` + `admin_app._execute_gpu()` | 过滤（停用/冷却/占用/最小间隔 30s）→ 按（失败次数， 最久未用， slug）排序；失败即退避 `60*2^(n-1)` 秒、上限 1 小时；占用检查含 GPU job 的 `_holders` 与 executor lease 的 `holding_slugs()`（一个账号只有一个 runtime 槽位，CPU lease 也占） |
| 账号来源 | `cred.Vault` 的 `colab/account/<slug>` | 实测 4 个：`primary`、`cozzy1141`、`cozzy1147`、`cozzy1149`，全部 enabled、失败 0 次；`colab_auth.get_account_token(slug)` 解 token，过期自动刷新回写 vault |
| 租约 | `executor_lease.LeaseManager` | **CPU 租约**（`accelerator=""`，`display_accelerator="CPU"`），由 `keepalive.sh`（cron 每分钟）+ `/api/leases/ensure` 维持，默认只保 `primary`；与 GPU job 共用同一把账号锁，互斥 |
| 热轮转 | `rotation_controller` + `rotation.py` + `colab_proxy` | 只管 CPU 执行端租约的 warm/promote/drain（默认 `enabled=false` 只 dry-run）；`colab_proxy` 是 :19000 的 TCP 透传代理，只认新连接；**与 GPU job 无关** |
| 上传代码 | `POST /api/uploads`（`uploads.UploadStore`）+ `POST /api/jobs` | 单文件 `.py`、上限 128 KiB、落盘 `<id>/source.py`（0700/0600）；任务源只能是白名单内置脚本（`env_report.py`、`bench_matmul.py`）或一次上传 |
| 任务执行 | `admin_app.App._execute_gpu()` | 异步队列、GPU 单 worker 串行；`remote_runner.wrap_source()` 把源码包成远端可 `exec` 的代码，`--out /tmp/<job>.json` 回传产物；结果进 `state.json` 的 jobs（`GET /api/jobs[/<id>]`、`/log`、`/artifact`、`/cancel`） |
| 探针 | `probe_assign.py` | 只读列举 `/tun/m/assignments`，把失败翻译成 `NO_TOKEN / SCOPE_MISSING / NOT_ENTITLED / QUOTA_EXCEEDED / TOO_MANY`；免费号只有 T4 有资格，L4/A100 会 400（`NOT_ENTITLED`）；已有 runtime 再分配会 412 |
| CLI 单跑 | `run_remote.py <script> [argv]` | 走 `colab/oauth` 单账号（`colab_auth.install()`），加速器写死 `"T4"`，无账号/加速器参数 |

### 缺口（本次要补的）

1. **不能指定账号**：`submit_job()` 与 `POST /api/jobs` 都没有 account 参数，永远由 `rank()` 自动挑。
2. **不能指定加速器**：`job["accelerator"]` 恒等于启动参数 `--accelerator`（默认 T4），单次任务改不了。
3. **没有同步直跑接口**：只有异步队列任务；想要“开 T4、跑这段代码、直接拿 stdout/stderr/退出码”只能走队列 + 轮询，没有一次调用完成的入口。
4. **分配失败不换号**：`_execute_gpu()` 一次 `_run_code` 抛异常就整任务失败，不会换下一个账号重试（配额/占用类失败本可换号）。
5. **CLI 不能选账号/加速器**：`run_remote.py` 写死 T4 与 `colab/oauth` 单账号。

不做的事：不另造账号体系（复用 vault `colab/account/*` + `scheduler`）；不动租约与热轮转（GPU job 与 CPU lease 继续互斥）；不多文件上传（仍是单 `.py` / 内联代码，128 KiB 上限与现有上传一致）。

## 二、接口设计

### 新模块 `harness/gpu.py`（纯函数、可离线单测）

- `ACCELERATORS = ("T4", "L4", "A100")`，`DEFAULT_ACCELERATOR = "T4"`；`validate_accelerator()` 非法值抛 `ValueError`。
- `order_candidates(accounts, now, *, account=None, holding=(), min_interval_s=...) -> (candidates, rows)`：指定账号时只校验该账号（存在/启用/eligibility），返回单元素候选；不指定时按 `rank()` 同款排序返回全部可用账号（失败次数 → 最久未用 → slug），`rows` 是完整候选评估表（给 UI/日志用）。
- `classify_error(exc) -> str`：复用 `probe_assign.classify` 的关键词，把分配期异常归类为 `not_entitled / quota_exceeded / too_many / no_token / scope_missing / unreachable / unknown`，供换号决策与返回体使用。

### 队列任务（复用现有链路，只加两个可选字段）

- `App.submit_job(..., account=None, accelerator=None)`：`account` 须是已登记账号（否则 `unknown_account`），`accelerator` 须在白名单内（否则 `invalid_accelerator`）；记在 job 的 `account_pin` / `accelerator` 上。
- `App._execute_gpu()`：按 job 的加速器跑；候选按 `order_candidates` 取；一次分配失败（`_run_code` / 取 token 抛异常）记 `sch.on_failure` 后换下一个账号重试；远端代码返回 `rc != 0` 是代码失败，**不换号**；全部候选失败则任务 `failed`，`error` 里带每次尝试的账号与归类。

### 同步直跑（新增）

- `App.run_gpu_now(*, account=None, accelerator="T4", code=None, upload_id=None, script=None, argv=None, timeout_s=None) -> dict`：与队列同一套候选/换号逻辑，但同步返回；跑完把一条已终态的 job 记录写进 `store`（管理页任务列表可见）。返回：
  `{"ok", "account", "accelerator", "exit_code", "rc", "stdout", "stderr", "duration_s", "attempts": [{"account", "status", "error"}]}`；无可用账号或全部尝试失败时抛 `ApiError`（`no_account` / `gpu_run_failed`，附 attempts）。
- `POST /api/gpu/run`（鉴权 + CSRF + `audit("gpu_run")`）：body `{account?, accelerator?, code?, upload_id?, script?, argv?, timeout_s?}`；`code` 为内联源码（与上传上限一致，128 KiB）；长任务建议走队列任务，同步接口的超时上限与 `submit_job` 一致（1..86400 秒）。
- `GET /api/gpu/accounts`（鉴权）：返回 `{default_accelerator, accelerators, accounts: [rank 行 + has_token + holding]}`，给管理页与调用方做“先看哪个号能用”。

### CLI

- `run_remote.py` 增加 `--account`（默认走 `colab/oauth` 单账号）、`--accelerator`（默认 T4）、`--timeout`（默认 900）；`python3 -m harness gpu-run` 为 `run_remote` 的别名入口。

### 管理页

- 任务 tab 增加“GPU 直跑”卡片：账号下拉（默认自动选）+ 加速器下拉（T4/L4/A100）+ 代码文本框 + 运行按钮，结果区显示账号/加速器/rc/耗时与 stdout/stderr 尾巴；复用现有 `api()`/`esc()` 与鉴权。

## 三、测试与实测

- `tests/test_gpu.py`：加速器校验、候选排序（失败少优先/最久未用优先）、指定账号（存在/不存在/被占用）、错误归类。
- `tests/test_admin_app.py`：路由数 36 → 38；`POST /api/gpu/run`（假 `run_code`：指定账号直跑成功、首号分配失败换号成功、全部失败返回 attempts）；`POST /api/jobs` 带 `account`/`accelerator` 入队后 worker 按指定加速器与账号跑。
- 真机 T4：只用 `bench_matmul.py --quick` 或等价小任务实测一次，记录耗时与 `nvidia-smi` 结果；不为测试烧 GPU 配额。

## 四、实测结果（2026-11-26 ~14:0x CST）

- 探针（只读，不占额度）：4 个账号 token 均有效；`primary` / `cozzy1141` / `cozzy1149` 当前 0 个 runtime，`cozzy1147` 有 1 个（正在跑的 CPU 执行端租约，与预期一致）。
- 真机：`python3 harness/run_remote.py --account cozzy1141 --accelerator T4 harness/env_report.py --out /tmp/env.json`，**成功**：拿到 Tesla T4（14.56 GiB，算力 7.5，40 SM），`torch_cuda_ok=true`、`usable=true`、smoke matmul 0.209s，远端 rc=0，全程 22.7 秒。只烧了一次 23 秒的 T4。
- 遗留（既有问题，非本次引入）：`python3 -m harness run-remote` 在 main 上同样报 `ModuleNotFoundError: colab_auth`（`-m` 入口不带 harness 路径），正确用法是 `python3 harness/run_remote.py …` 或 `PYTHONPATH=harness python3 -m harness gpu-run`；内联 `code` 经 HTTP 时受 `MAX_BODY_BYTES`（64 KiB）限制，大代码请走上传接口。
