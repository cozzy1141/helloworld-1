> 本文是 2026-11-21 由 pi 在 bridge 会话中产出的实施计划原文，作为实现与验收依据。
> 其中“需要确认”的取舍已由项目所有者拍板：GPU 保持串行；取消只标记（CPU 真杀）；
> 上传默认开启；只在 worktree 开发。详见 RUNLOG-2026-11-21.md。

# 侦察结论 + 实施计划

## 0. 侦察事实（影响方案的关键点）

| 事实 | 证据 | 影响 |
|---|---|---|
| 56 个测试当前全绿，`Ran 56 tests in 18.9s OK` | `python3 -m unittest discover -s tests -v` | 改动必须保持这些断言成立（尤其 `error` 里的中文子串、`script`/`argv` 旧调用形态） |
| 8790 服务活着：pid 312049，cwd 就是本仓库 | `/proc/312049/cwd -> /home/collin/colabtest/colab-lab` | 不能重启；`admin_app.py` 改动不会生效，但 **`admin_ui.html` 是每次 GET 现读磁盘**（`Handler._dispatch` 里 `read_text()`），改它等于改了线上 UI |
| 线上进程 HOME=/home/collin，用 `/home/collin/.config/colab-lab/{vault,state,master.key}` | `/proc/312049/environ`、目录 0600 | 任何本地冒烟测试必须 `COLAB_LAB_CONFIG=/tmp/...`，否则会并发写线上 `state.json` |
| 任务模型是“单队列 + 单 worker + `_holders` 记录占用” | `App._worker_loop` / `_execute` / `_queue` / `_holders` | CPU 任务必须走**独立的队列和独立的工作线程**，不能复用 `_execute` 里取号逻辑 |
| 跑代码只有一条通道：`remote_runner.run_code(token, code, accelerator, timeout)`，代码以 `repr` 内联进 kernel | `remote_runner.WRAP_TEMPLATE` / `wrap_script` | 上传代码没有“文件传输”通道，只能内联；大小上限由这条通道的 websocket/kernel 承载能力决定 |
| 请求体统一 64 KiB JSON | `MAX_BODY_BYTES` + `Handler._body()` | 上传接口需要**按路由覆盖上限**（`_body(max_bytes=...)`），不要全局放开 |
| 状态存 `state.json`（账号 + 最多 200 条 jobs） | `scheduler.StateStore` | 上传的代码**不能塞进 state.json** |
| 顺手发现一个 bug：`Handler._login` 的 `except BodyTooLarge` 分支引用了未定义的 `path` | `admin_app.py` `_login` | 现在超长登录体会变成 500（NameError）。本次一并修，属行为修正不影响测试 |

---

## 1. 数据模型与总体架构

### 1.1 任务记录字段（`state.json` 的 jobs 里追加，不改 `version=1` 的读兼容）

| 字段 | 含义 |
|---|---|
| `device` | `"cpu"` / `"gpu"`；**旧记录缺失时读侧按 `"gpu"` 处理**（`sch.job_device(job)` 新辅助函数） |
| `executor` | `"local"` / `"colab"` |
| `accelerator` | GPU 为 `self.accelerator`（默认 T4），CPU 为 `null` |
| `source` | `{"kind":"script","name":"env_report.py"}` 或 `{"kind":"upload","upload_id":"...","filename":"train.py","sha256":"..."}` |
| `account` | GPU 才有 slug，CPU 恒 `null` |
| `timed_out` / `duration_s` / `artifact_size` | 展示与排障用 |
| `cancel_requested` / `cancel_reason` | 取消语义 |
| 新增状态 | `cancelling`（GPU 过渡态）、`cancelled`（终态） |

### 1.2 两个执行后端

```
POST /api/jobs {device:"gpu"}  → _queue        → job-worker       → 取号 → remote_runner.run_code(accel=T4)
POST /api/jobs {device:"cpu"}  → _cpu_queue    → cpu-worker × N   → cpu_runner.run_source()   （不碰账号/不碰 token）
```

CPU 池与 GPU 队列互不阻塞；不做“CPU 失败回退 GPU”这种隐式行为。

---

## 2. API 形状

约定：除 `/`、`/api/session`、`/api/login` 外全部要登录；`POST`/`DELETE` 必须带 `X-Colab-Lab: 1`（沿用 `CSRF_HEADER`）；错误体统一为
`{"error": "<中文原文不变>", "error_code": "<稳定机器码>", "request_id": "<8hex>"}`，响应头加 `X-Request-Id`。

### 2.1 代码上传

| 方法/路径 | 请求 | 成功响应 | 错误 |
|---|---|---|---|
| `POST /api/uploads` | `Content-Type: application/json`，`{"filename":"train.py","code":"<UTF-8 文本>"}`（可选 `"code_b64"`，二选一） | `201 {"id":"a1b2c3d4e5f6","filename":"train.py","size":1234,"sha256":"…","created":ts,"expires":null}` | `400 invalid_filename` / `invalid_ext` / `empty_source` / `upload_too_large`（解码后超上限）/ `bad_request`；`413 body_too_large`；`415 unsupported_media_type`（非 JSON）；`401`/`403` |
| `GET /api/uploads` | `?limit=50` | `{"uploads":[{id,filename,size,sha256,created}], "budget_bytes":N, "used_bytes":N}` | `400 bad_query` |
| `GET /api/uploads/{id}` | — | `{"id","filename","size","sha256","created","preview":"前 4096 字符","used_by":[job_id,…]}` | `404 unknown_upload` |
| `DELETE /api/uploads/{id}` | — | `200 {"ok":true}` | `404`；`409 upload_in_use`（仍有 queued/running 任务引用） |

`id` 走 `UPLOAD_ID_RE = ^[0-9a-f]{12}$`，**任何接口都不接受路径/文件名参数去拼文件系统路径**。

### 2.2 任务

| 方法/路径 | 请求 | 成功响应 | 错误 |
|---|---|---|---|
| `POST /api/jobs` | `{"device":"cpu"\|"gpu"(省略→gpu),"source":{"kind":"script","script":"env_report.py"}\|{"kind":"upload","upload_id":"…"},"argv":["--size","4096"],"timeout_s":可选}`；**兼容旧体 `{"script":…,"argv":…}`**（等价 gpu） | `200 <job 完整字段>`（兼容现状返回 job dict） | `400 invalid_device` / `unknown_upload` / `script_not_allowed`（保留“白名单”字样）/ `invalid_argv` / `out_override` / `too_many_args`；`413`；`401/403` |
| `GET /api/jobs` | `?limit=20&device=cpu&status=failed` | `{"jobs":[…],"total":N}`（新→旧） | `400 bad_query` |
| `GET /api/jobs/{id}` | — | 完整字段 + `duration_s`、`tail`（≤2000）、`artifact:{name,size,content_type}`、`candidates`（仅 GPU） | `404 unknown_job` |
| `GET /api/jobs/{id}/artifact` | — | `200` 原始字节，`Content-Type: application/octet-stream`、`Content-Disposition: attachment; filename="<job_id>-<stem>.json"`、`nosniff`、`no-store` | `404 no_artifact` / `artifact_gone`；路径越界一律 404 |
| `POST /api/jobs/{id}/cancel` | `{}` | `200 {"id","status":"cancelled"\|"cancelling"}` | `404 unknown_job`；`409 job_finished`（已终态） |
| `GET /api/overview`（扩展） | — | 追加 `config:{devices,cpu_workers,cpu_timeout,max_upload_bytes,upload_exts,cpu_queue_len,queue_len(gpu,兼容)}`、`cpu:{workers,running:[ids],queued,idle}` | 不变 |

状态机：`queued → running → ok|failed|cancelled`；GPU 额外 `queued → running → cancelling → cancelled`；无账号仍是 `no_account`（只对 GPU 产生）。

### 2.3 UI 落点（`harness/admin_ui.html`）

| 区域 | 改动 |
|---|---|
| 任务页「提交任务」卡 | `#jobDevice`（`本地 CPU / Colab T4` 分段按钮或 select）、`#sourceKind`（内置脚本 / 上传代码）；上传面板：`<input type="file" accept=".py">` + 拖拽区 + `<textarea>` 兜底 + 字数/上限提示（`config.max_upload_bytes`）+「上传」按钮；内置脚本面板保持 `#jobScript` + `#jobArgs`。提交前客户端校验大小/扩展名，失败走 `toast(...,true)` 与行内 `#jobErr` |
| 任务列表 `renderJobs` | 列改为：任务 / 来源（脚本名或上传文件名）/ **设备 pill**（`CPU` 灰、`T4` 蓝）/ 状态 / **执行位置**（`本地` 或账号 slug）/ 耗时 / rc / 产物 / 操作。运行中行加「取消」按钮（`data-cancel`），产物列改真实下载 `<a href="/api/jobs/<id>/artifact" download>` |
| 任务详情 | 行内展开升级为 `renderJobDetail`：来源 + sha256、argv、created/started/finished、duration、timeout、timed_out、error、tail（`<pre>`）、产物大小 + 下载、GPU 的 `candidates` 拒绝理由表 |
| 调度页 | 新增「执行后端」卡：CPU 池（worker 数、运行中任务、排队数、`本地 Python 版本`）+ 明确文案「CPU 任务不占用 Colab 账号、不消耗配额」；GPU 表保持原样，标题改为「Colab 账号（GPU / T4）」 |
| 顶部状态 | `#who` 追加 `· CPU 池 x/y` |
| 安全 | 新增 `esc()`，对 `error`、`account`、`script`、文件名、`reason`、`verdict` 全部转义（现在 `j.error` 是直接拼 HTML 的）；上传只用 `file.text()`，不改 CSP |

---

## 3. 代码上传的存储、限制与远端传递

| 项 | 方案 |
|---|---|
| 存储位置 | `~/.config/colab-lab/uploads/<upload_id>/{source.py, meta.json}`，目录 0700、文件 0600，原子写（临时文件 + `os.replace` + `fsync`，复用 `StateStore._flush` 的做法）。可用 `COLAB_LAB_CONFIG` 覆盖根目录，测试用临时目录。**不进仓库、不进 `results/`** |
| 单文件上限 | `MAX_UPLOAD_BYTES = 128 KiB`（`--max-upload-bytes` 可调，硬上限 1 MiB）；HTTP 体上限 `MAX_UPLOAD_BODY_BYTES = 4×code + 8192`（给 JSON 转义留余量），其余路由仍 64 KiB |
| 总预算 | `--upload-budget-bytes` 默认 32 MiB + `--upload-ttl-days 30`；上传时先 GC 最旧的，仍不够返回 `507`/`400 upload_budget_exceeded`（建议 400 + 明确文案） |
| 允许扩展名 | `ALLOWED_UPLOAD_EXTS = {".py"}`（`.pyw`、`.ipynb` 二期；`.sh/.bat/.exe/.pkl/.so/.zip` 一律 `400 invalid_ext`）。内容需为合法 UTF-8，含 `\x00` 直接拒绝 |
| 文件名 | 只取 `os.path.basename`，拒绝含 `/ \ : \x00`、以 `.` 开头、非 ASCII 之外的特殊字符、长度 > 64；落盘固定叫 `source.py`，**原始名只存 meta 用于展示**（彻底消除路径穿越面） |
| 传给远端 | `remote_runner` 新增 `wrap_source(src, name, argv)`，`wrap_script` 改为读文件后调它；GPU 路径 `_execute_gpu` 用 `wrap_source(upload_text, "source.py", argv + ["--out", f"/tmp/{job_id}.json"])`。内联是唯一通道（kernel 无文件 API），因此上限受 kernel 消息体约束——**必须做一次手工实测（见 §6 验收）**确认 128 KiB 能过 |
| 传给本地 CPU | 把源文件**复制**进该任务的 `workdir/source.py` 再执行，`cwd=workdir`，不读仓库内路径 |
| 生命周期 | 任务只记 `upload_id + sha256`；上传被删但任务已提交→执行时读不到文件则 `failed`，`error="上传的代码已被删除（<id>）"`，`error_code=unknown_upload`。历史页仍能显示文件名与 sha256 |

---

## 4. CPU 执行器的安全边界（`harness/cpu_runner.py`，新文件，纯 stdlib）

调用形态（唯一入口）：
`run_source(src, name, argv, *, workdir, timeout, artifact_path, limits, on_spawn) -> {stdout,stderr,exit_code,timed_out,duration_s,truncated}`
+ `extract_local(result) -> {rc, artifact, tail}`（与 `remote_runner.extract` 同形状，便于 `App` 复用同一段收尾逻辑）。
`on_spawn(Popen)` 让 `App` 持有进程句柄以支持取消；不传则纯同步。

| 边界 | 具体做法 |
|---|---|
| 工作目录 | 每任务 `mkdtemp(prefix=f"job-{job_id}-", dir=WORK_ROOT)`（`WORK_ROOT` 默认 `~/.config/colab-lab/work`，0700），`cwd` 指它；结束后仅把产物复制到 `results/`，然后 `shutil.rmtree(ignore_errors=True)`（`--keep-workdir` 调试开关默认关） |
| 启动方式 | `subprocess.Popen([sys.executable, "-I", "-B", "-u", "source.py", *argv], cwd=workdir, stdin=DEVNULL, stdout=file, stderr=file, start_new_session=True)`。`-I` 隔离 user site/PYTHONPATH，`-B` 不写 pyc；**不过 shell**，argv 是列表 |
| 环境变量 | 白名单重建：`PATH`(最小)、`LANG/LC_ALL`、`PYTHONUNBUFFERED=1`、`HOME=workdir`、`TMPDIR=workdir/tmp`、`COLAB_LAB_DEVICE=cpu`、`COLAB_LAB_OUT=<artifact_path>`。**显式剔除** `COLAB_LAB_PASS`、`COLAB_LAB_CONFIG`、`ADMIN_PASS`、任何 `*TOKEN*`、`PYTHONPATH`、`LD_PRELOAD`。`HOME=workdir` 使子进程即使用 `colab_auth` 也找不到仓库 |
| 超时 | `timeout`（`--cpu-timeout`，默认 300s，`min(job_timeout, cpu_timeout)`）。到点先 `os.killpg(pid, SIGTERM)`，2s 宽限后 `SIGKILL`，再 `wait`；`timed_out=True`，`rc=-9`，状态 `failed`，`error="超时 …s（已强制终止进程组）"` |
| 资源 | `preexec_fn`（POSIX）：`RLIMIT_CPU=(timeout+5, timeout+10)`、`RLIMIT_AS=(--cpu-mem-bytes, 默认 4 GiB)`、`RLIMIT_FSIZE=(--cpu-fsize-bytes, 默认 256 MiB)`、`RLIMIT_NOFILE=(256,256)`、`RLIMIT_CORE=0`。**不设 `RLIMIT_NPROC`**（per-user 语义会拖垮宿主）；非 POSIX 平台跳过并记一行 `limits: unavailable` |
| 输出 | stdout/stderr 各自落文件，读取上限 `CPU_LOG_CAP_BYTES=1 MiB`，超出加 `…(truncated)` 标记；`job.tail` = 合并后最后 2000 字符，仍过 `_scrub` |
| 产物 | 服务端决定 `artifact_path = workdir/out.json` 并通过 `--out`/`COLAB_LAB_OUT` 告知；读取前 `os.lstat` 拒绝符号链接与非常规文件，`os.open(..., O_NOFOLLOW)`；大小 ≤ `MAX_ARTIFACT_BYTES=2 MiB`（超出截断并按 `_unparsed` 收尾）；JSON 解析失败存 `{"_unparsed": "前 2000 字符"}`（与 GPU 侧一致）。GPU 侧写盘时同样套 2 MiB 上限 |
| 参数校验 | 复用 `ARG_RE`（`^[A-Za-z0-9._/,=:-]{1,120}$`）+ 拒绝 `--out`/`-o`；新增 `MAX_ARGV=20`、总字符 ≤ 1200；`argv` 必须是 `list[str]` |
| 并发 | `--cpu-workers`（默认 2，夹在 1..8），固定 N 个线程消费 `_cpu_queue`，天然限流；不放信号量在图里，便于观测 |
| 不做的事（写进文档） | **它不是沙箱**：同 UID、可读宿主文件、可发网络请求。真正隔离要容器/systemd slice。建议同时提供 `--cpu-disable-network` 提示（需要 `unshare`/firejail，非 stdlib，默认关） |
| 账号隔离保障 | `_execute_cpu` 里**不出现** `_token_for` / `_run_code` / `sch.on_*` / `store.update(account)` / `_holders`；用一个 `assert not self._cpu_touches_accounts` 式的代码结构（把 GPU 收尾逻辑抽到 `_finish_gpu`，CPU 走 `_finish_cpu`），并在测试里用会抛异常的 `token_for` 锁死 |

---

## 5. 要改的文件与函数（用现有名字）

### `harness/admin_app.py`
- 常量：新增 `DEVICES`、`MAX_UPLOAD_BYTES/…BODY_BYTES`、`ALLOWED_UPLOAD_EXTS`、`UPLOAD_ID_RE`、`UPLOAD_NAME_RE`、`MAX_ARGV`、`MAX_ARTIFACT_BYTES`、`CPU_*` 上限；`ALLOWED_SCRIPTS` 保留。
- `App.__init__`：新增注入点 `cpu_run`（默认 `_default_cpu_run`）、`uploads: UploadStore`、`cpu_workers`、`cpu_timeout`、`max_upload_bytes`；新增 `_cpu_queue`、`_cpu_slots`/`_cpu_running`、`_procs: dict[job_id, Popen]`、`_remote_abort: dict[job_id, threading.Event]`、`_cancel_requested: set`。
- `App._default_cpu_run`（新）→ `import cpu_runner`。
- `App.submit_job`：签名扩为 `submit_job(script=None, argv=(), *, device="gpu", upload_id=None)`；把现校验抽成 `_validate_argv` + `_validate_source`；入队分流到 `_queue` / `_cpu_queue`。
- `App.start_worker` / `stop_worker` / `_worker_loop`：保留 GPU；新增 `_cpu_worker_loop`；`stop_worker` 里 terminate 所有 `_procs`（只本地杀，不发网络）。
- `App._execute`：改为按 `device` 派发到 `_execute_gpu`（现有逻辑 + 上传源）与 `_execute_cpu`。
- `App._finish_cpu` / `_finish_gpu`：抽出收尾（写 `results/<job_id>-<stem>.json`、`_scrub`、`update_job`）；GPU 才调 `sch.on_success/on_failure` 与 `_holders.pop`。
- `App.overview`：追加 `cpu` 块与 `config` 新字段。
- 新方法：`cancel_job(job_id)`、`job_detail(job_id)`、`job_list(limit, device, status)`、`artifact_file(job_id)`（路径必须在 `RESULTS_DIR` 内：`resolve()` 后 `is_relative_to` + `O_NOFOLLOW`）、`upload_code/list_uploads/delete_upload`。
- `App._login` 的 `BodyTooLarge` 分支修 `path` 未定义。
- `Handler`：`_body(max_bytes=MAX_BODY_BYTES)`；新增 `_json_error(code, error_code, msg)` 与 `_error_code_for(exc)`；`_dispatch` 增加新路由 + 统一异常映射（`ValueError→400 bad_request`、`LookupError→404`、`ConflictError→409`、`BodyTooLarge→413`、`PermissionError→403`）；新增 `do_PUT`/`do_PATCH`/`do_OPTIONS` → `405 method_not_allowed` + `Allow`；`_json` 中带 `X-Request-Id`；500 只回 `internal` + `request_id`（不回 `type: str(exc)` 原文，改记审计，避免把内部路径喷给公网）。
- `main()`：新增 `--cpu-workers`、`--cpu-timeout`、`--max-upload-bytes`、`--upload-budget-bytes`、`--upload-ttl-days`、`--cpu-mem-bytes`、`--keep-workdir`、`--allow-upload/--no-upload`；启动时打印 CPU 池与上传上限。

### 新文件
- `harness/uploads.py`：`UploadStore(root=None)`：`save(filename, text)` / `get(id)` / `path_for(id)` / `list(limit)` / `delete(id)` / `gc(budget, ttl)` / `used_bytes()` / `referenced(id)`；`validate_filename`、`MAX_UPLOAD_BYTES`。
- `harness/cpu_runner.py`：§4 的 `run_source` / `extract_local` / `_child_limits` / `terminate_group` / `build_env`。

### `harness/remote_runner.py`
- 新增 `wrap_source(src, name, argv)`；`wrap_script` 改为 `wrap_source(p.read_text(), p.name, argv)`（行为不变，现有测试仍看 `__PI_EXIT__`）。
- `run_code` 增加可选 `abort: threading.Event | None`（仅用于把“取消”传给调用方；真正中断仍受 kernel 阻塞限制，见风险 R2）；返回值保留 `stdout/stderr/exit_code/endpoint/proxy_url`。
- `extract` 增加 `max_artifact_bytes` 截断（默认 2 MiB），返回值不变。

### `harness/scheduler.py`
- 新增 `job_device(job)`（缺失→`"gpu"`）、`StateStore.find_job(job_id)`；`jobs(limit)` 增加可选 `device`/`status` 过滤（保持默认行为不变）；其余策略函数**一律不动**。

### `harness/admin_ui.html`
`esc`（新）、`api`（错误体带 `error_code`，401 分支保持）、`STATUS_PILL`（加 `cancelled`/`cancelling`）、`renderJobs`、`renderSchedule`（加 CPU 卡）、`renderJobDetail`（新）、`doUpload`（新）、`submitJob` 处理器（带 device/source）、`cancelJob`（新）、`refresh`/`boot`（config 新字段渲染）。样式复用现有变量，不引入外部资源（CSP 不动）。

### 文档
`docs/ADMIN.md`：API 表重写、设备语义、上传限制与存储位置、CPU 边界与“非沙箱”声明、取消语义、错误码表、运维手册新增 4 条（CPU 任务卡住、上传预算满、产物 404、GPU cancelling）。`docs/DEPLOY.md`：`/api/uploads` 的体上限、工作目录/上传目录权限、CPU 并发对宿主的影响、需在 WAF 侧确认请求体规则。`README.md`：功能列表 + 测试数更新。`.gitignore`：无需改（上传在 config 目录），可选加 `work/`。

---

## 6. 实施顺序（每步结束都 `unittest discover` 全绿）

1. **基座**：`scheduler.job_device/find_job` + 错误码骨架（`_json_error`、`X-Request-Id`、405）+ 修 `_login` 的 `path` bug。→ 56 仍绿。
2. **上传**：`uploads.py` + `POST/GET/DELETE /api/uploads` + `_body(max_bytes)`；GPU 侧 `wrap_source` 打通内置与上传两种源（不新增 CPU）。→ `tests/test_uploads.py` 落地。
3. **CPU 执行器**：`cpu_runner.py`（独立于 HTTP，先单测跑通含超时/杀进程组/产物/环境隔离）。→ `tests/test_cpu_runner.py`。
4. **双后端调度**：`submit_job(device=…)`、`_execute_cpu`、`_cpu_worker_loop`、`cancel_job`、`job_detail/job_list/artifact`、`overview` 扩展。→ 新增 HTTP 用例（含“CPU 绝不取 token”）。
5. **UI + 文档**：`admin_ui.html` 一次成型（建议在 worktree 里做，见 R8 的线上影响），最后改 `ADMIN.md`/`DEPLOY.md`/`README.md`。
6. **手工验收（不碰 8790）**：`COLAB_LAB_CONFIG=/tmp/labdev python3 harness/admin_app.py --port 8899 --set-password …` → 本机 CPU 跑 `env_report.py` 与一个上传脚本；再手工做**一次**真实 GPU 上传小脚本（`print` + 写 `--out` JSON，≤8 KiB）确认内联通道与产物回传，最后把上限调到 128 KiB 再测一次边界。

---

## 7. 测试清单

### `tests/test_uploads.py`（纯函数/文件，新增 ~14）
`save→get` 往返与 sha256；权限 0700/0600；文件名 `../x.py`、`a/b.py`、`a\\b.py`、`.hidden.py`、`x.exe`、`x.sh`、`x`（无扩展）、64 字节以上名 → 拒绝；空文件/全空白拒绝；`len==MAX` 接受、`MAX+1` 拒绝；含 `\x00` 或非法 UTF-8 拒绝；两个同名文件得不同 id；`path_for("../x")` 拒绝；`delete` 后目录消失且 `get` 404；`gc` 按 TTL 与预算剪最旧且保留最新；`used_bytes` 单调。

### `tests/test_cpu_runner.py`（真子进程，新增 ~16，全程 < 10s）
1. `print` 正常 → rc 0、stdout 命中；2. `sys.exit(3)` → rc 3；3. 未捕获异常 → rc 1 且 stderr 有 traceback；4. 语法错误 → rc 1；5. 超时：脚本 `sleep(30)` + 子进程 `sleep(30)` → `timed_out=True`、wall < timeout+3s、**进程组无残留**（用 `os.killpg(pid,0)` 断言 `ProcessLookupError`）；6. 产物 JSON 正确读回；7. 产物超上限被截断；8. 产物是符号链接 → 拒绝；9. stdout 超 `CPU_LOG_CAP_BYTES` 被截断且有标记；10. 环境隔离：子进程打印 `os.environ`，断言无 `COLAB_LAB_PASS`/`COLAB_LAB_CONFIG`/`ADMIN_PASS`、`HOME==workdir`、`cwd==workdir`；11. `-I` 生效：`PYTHONPATH=/tmp/evil` 下 `import sitecustomize` 不命中；12. `RLIMIT_FSIZE`：写 1 GiB 文件被 SIGXFSZ/EFBIG 拦住而 harness 不崩；13. `RLIMIT_AS`：申请 8 GiB → `MemoryError` 且 rc≠0；14. `--out` 出现在 argv 时被 `submit` 层拒绝（与 runner 分离，放在 admin 测试亦可）；15. `extract_local` 对非法 JSON 产出 `_unparsed`；16. 产物缺失 → `artifact is None` 且 rc 0。

### `tests/test_admin_app.py` 扩展（新增 ~22）
- **上传 API**：`POST /api/uploads` 成功包含 id/size/sha256；`.sh` → 400；`MAX+1` → 400；体 > 新上限 → 413；未登录 → 401；无 CSRF → 403；未知 id → 404；`DELETE` 被 queued 任务引用 → 409；`GET /api/uploads/{id}` 的 `preview` 长度受限且不含 token（用 `_scrub` 后的内容）。
- **CPU 任务不碰账号（核心断言）**：`token_for` 换成 `lambda slug: (_ for _ in ()).throw(AssertionError("CPU 不许取 token"))`；`run_code` 换成同样的炸弹；有 2 个账号、其中 1 个处于退避时提交 CPU 任务 → `ok`、`account is None`、`executor=="local"`、两账号的 `last_used/consecutive_failures/cooldown_until` **逐字段不变**、`overview()` 里无 `holding`、`run_calls==[]`、且 `"mcp_server_colab_exec" not in sys.modules`。
- **CPU 失败不影响调度**：CPU 任务 rc=2 → `failed`、账号计数仍为 0、下一个 GPU 任务仍能派给 `acc1`。
- **GPU 回归**：省略 `device` 的旧体仍走账号；`device:"gpu"` 时 `run_calls[0]["accelerator"]=="T4"`；上传源也能走 GPU（断言传给 `run_code` 的 `code` 含上传源码且带 `/tmp/<id>.json`）。
- **CPU 并发上限**：`cpu_workers=1`，注入记录并发峰值（`threading.Lock` + `max`）的假 `cpu_run`，每次 sleep 0.3s；提交 3 个 → 峰值 == 1、全部 `ok`。
- **取消**：排队中取消 → `cancelled` 且假 runner 从未被调用；运行中取消（假 runner 轮询 `abort` 事件）→ `cancelled`、`_procs`/`_cancel_requested` 清理干净；GPU 运行中取消（假 `run_code` 阻塞在 `Event`）→ 立即 `cancelling`，放行后 → `cancelled` 且 `holders` 空、账号 `consecutive_failures` 不增加（取消不算失败）；终态取消 → 409；未知 id → 404。
- **详情/产物/错误**：`GET /api/jobs/{id}` 字段齐全；产物下载 200 且字节一致；无产物 → 404；手工把 `state.json` 里 `artifact` 改成 `/etc/passwd` → 404（越界防护）；`PUT /api/jobs/{id}` → 405 + `Allow`；400/404/409/413 响应都含 `error_code` 与 `request_id`，且**原有中文子串不变**（“白名单”“未登录”“没有可用账号”“退避中”“缺少 X-Colab-Lab”）。
- **overview/UI**：`config.devices==["cpu","gpu"]`、`cpu.workers` 存在、`config.queue_len` 仍等于 GPU 队列；`GET /` 正文含 `id="jobDevice"`、`id="uploadFile"`、`data-cancel`，且原有 CSP nonce 断言不破。

### 如何“mock GPU 分配”
- 三层防线：① 构造 `App` 时注满 `token_for`/`run_code`/`probe` 三个钩子（现有做法）；② CPU 用例把 `token_for`/`run_code` 换成抛 `AssertionError` 的炸弹；③ 用例结束断言 `mcp_server_colab_exec`、`requests`、`google.*` 不在 `sys.modules`。测试进程本身不 import `remote_runner`/`colab_auth`（`admin_app` 的默认依赖是函数内 import，天然懒加载）。
- 全套测试不监听外网：只 bind `127.0.0.1:0`；CI 可加 `HTTP_PROXY=http://127.0.0.1:9 HTTPS_PROXY=…` 作为兜底。

### 验收口径
- `python3 -m unittest discover -s tests -v`：从 56 → 约 108，旧 56 一字不改全绿。
- 手工：本机 CPU 三种来源（内置/上传/上传+参数）各跑一次；GPU 上传一次小脚本；8790 进程 `pid` 与启动时间不变。

---

## 8. 风险与需要你确认的取舍

| # | 事项 | 我的建议 | 需要你拍板 |
|---|---|---|---|
| **R1** | **免费号 GPU 语义**：现在 GPU 是“单 worker + 串行 + 一次一个号一个 runtime”，多账号只买来容错不买并行；新方案不动它。CPU 池默认 2 并发 | 保持 GPU 串行；若要多账号并行（2 号跑 2 个 GPU 任务），需把 `_holders` 从“全局一个”改成“每号一个 worker”，工作量和 412 风险都上一个台阶 | 是否要 GPU 并行？默认我按**不并行**做 |
| **R2** | **取消能做到什么程度**：mcp 的 `execute_code` 是阻塞调用，没有 cancel API。可选：(a) 仅标记取消，远端 kernel 继续跑到超时/结束，期间账号继续被 `_holders` 占着；(b) 取消时直接 `unassign_runtime` 强制释放（等于拔电，产物全丢，且可能让账号进 412/惩罚态）；(c) 两者都做，UI 给「标记取消」和「强制释放 runtime（有风险）」两个按钮 | **(a) 为主**，CPU 任务则能真正 SIGTERM/SIGKILL 进程组立刻停；GPU 用 `cancelling` 明确表达“已受理，未中断”。(b) 只在你明确接受风险时才加，且必须二次确认 + 审计 `job_force_unassign` | 是否要 (b)/(c)？取消的 GPU 任务算不算账号失败？我按**不算失败、但更新 `last_used`** 做 |
| R3 | **上传 = 在 Colab VM 上执行任意代码**（用你的 Google 账号），本地 CPU 侧同样是同 UID 任意代码 | 仅管理员可用（现有鉴权），加 `--no-upload` 可整体关掉；文档写明 ToS/账号风险 | 是否默认开启？是否要求上传/提交前二次输入口令（re-auth）？ |
| R4 | **CPU 执行器不是沙箱**：能读你的 home、能联网（除非另装工具） | 用 rlimit + cwd + 环境清洗把“误伤”挡住；真正隔离留给容器。要不要我加 `--cpu-work-root` 指向容器挂载点 | 你能接受“同 UID 隔离”这个级别吗？ |
| R5 | **产物契约**：单文件、默认 JSON、上限 2 MiB；上传代码若忽略 `--out` 就没有产物 | 保持 JSON 单文件，非 JSON 落 `_unparsed`；多文件/大文件（tar、Drive）留二期 | 是否现在就要多文件产物？ |
| R6 | **上传保留策略**：默认 30 天 + 32 MiB 预算，超了删最旧；被非终态任务引用时拒绝删除 | 采用；`meta.json` 里同时记 sha256，历史页可追溯 | 保留期/预算取值？还是永不自动删？ |
| R7 | **依赖安装**：不允许从 UI 触发 `pip install`（会引入网络与不可控依赖） | 明确不做；用户代码只能依赖 Colab 预装包，失败时自己看 tail | 确认？还是允许一条“预装脚本”逃生门？ |
| R8 | **线上影响**：`admin_ui.html` 每请求现读 → 改完即被 8790 立即对外提供（新 UI 可能调用尚不存在的 `/api/...` 而报错）；`admin_app.py` 要重启才生效，而重启会丢内存队列、且会中断你可能在跑的任务 | **在 `/home/collin/colabtest/colab-lab-dev`（worktree）里做**，全部就绪后再同步，且由你决定何时重启 8790。开发/冒烟必须 `COLAB_LAB_CONFIG=/tmp/labdev`，不要碰 `/home/collin/.config/colab-lab` | 谁来重启、什么时候？我需要你授权“只在 worktree 内改动 + 不动线上 config” |
| R9 | **上传体上限**：`/api/uploads` 把 64 KiB 放宽到 ~520 KiB。需要确认 Cloudflare 侧没有单请求体规则打断（100 MB 是 CF 硬上限，理论上没问题），且 WAF 自定义规则里若有 `http.request.body` 检查需放行 | 只对这一个路由放宽，其余保持 64 KiB | 是否接受 128 KiB 代码上限（还是想 512 KiB？后者要重新实测内联通道） |
| R10 | **状态兼容**：`state.json` 只加字段、`job_device()` 兜底旧记录为 gpu；不升 `version`。上传/工作目录不进 `state.json` | 采用；不写迁移脚本 | 确认？ |
| R11 | **错误体变更**：`error` 原文保留（护住 56 个测试）+ 新增 `error_code`/`request_id`；500 不再回 `TypeError: …` 原文 | 采用；调试信息只进 `audit.jsonl` | 是否接受 500 详情变少（排查靠 `request_id` 对审计） |
| R12 | **取消的“清除历史”**：是否要 `DELETE /api/jobs/{id}` | 一期不做（`MAX_JOBS=200` 自动滚动） | 需要就说，我加终态专用删除 |

**最小确认集**（其余按上述默认执行即可）：R1 是否 GPU 并行、R2 是否要“强制释放 runtime”、R3 上传是否默认开 + 是否要 re-auth、R8 的 worktree/重启授权。