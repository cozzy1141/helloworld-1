# 管理员后台

一个页面管六件事：**谁有号**（账号）、**下一个 GPU 任务派给谁**（调度）、
**本地 CPU 池还忙不忙**（执行后端）、**跑过什么、产物在哪**（任务）、
**最近发生了什么**（日志）、**管理员口令**（设置）。代码在 `harness/admin_app.py`
（服务端）+ `harness/admin_ui.html`（单页），**零第三方依赖**。

## 启动

```bash
python3 harness/admin_app.py --set-password        # 首次：设管理员口令（≥12 位，scrypt 哈希入库）
python3 harness/admin_app.py --import-legacy primary --import-email me@gmail.com   # 可选：把老的单账号条目转成具名账号
python3 harness/admin_app.py --port 8790           # 打开 http://127.0.0.1:8790
```

常用参数：

| 参数 | 默认 | 说明 |
|---|---|---|
| `--host` / `--port` | `127.0.0.1` / `8765` | 线上用 8790；别急着改 host |
| `--min-interval` | 30s | 同号两次 GPU 分配最小间隔 |
| `--job-timeout` | 900s | GPU 单任务超时；CPU 还会再受 `--cpu-timeout` 限制 |
| `--accelerator` | `T4` | GPU 型号 |
| `--cpu-workers` | 1 | 本地 CPU 并发 worker，夹在 1..8；2C2G 控制面建议 1 |
| `--cpu-timeout` | 300s | CPU 到点 SIGTERM/SIGKILL 进程组 |
| `--max-upload-bytes` | 131072（128 KiB） | 单个上传代码上限，硬上限 1 MiB |
| `--upload-budget-bytes` | 32 MiB | 上传总预算，超出删最旧 |
| `--upload-ttl-days` | 30 | 上传保留天数 |
| `--allow-upload` / `--no-upload` | 开启 | 总开关；关闭后上传接口 403、上传任务不可提交 |
| `--cpu-mem-bytes` | 1 GiB | CPU 子进程 `RLIMIT_AS`；不要超过宿主可用内存 |
| `--cpu-fsize-bytes` | 256 MiB | CPU 子进程 `RLIMIT_FSIZE` |
| `--cpu-work-root` | `<config>/work` | CPU 每任务临时目录根 |
| `--keep-workdir` | 关 | 调试用，任务结束不删工作目录 |
| `--log-dir` | `~/.local/state/colab-lab/logs` | 结构化日志目录（`COLAB_LAB_LOG_DIR`） |
| `--log-level` | `INFO` | DEBUG/INFO/WARNING/ERROR |
| `--log-no-console` | 自动 | 关闭 stderr 输出；后台守护建议开 |
| `--log-max-bytes` / `--log-backups` | 10 MiB / 10 | 单文件轮转阈值与保留份数 |

> 本机 8765 被占（gateway 的 bridge 在听），所以示例用 8790。
> 授权回调地址固定 `http://localhost:8765/`，和监听端口无关 —— 那个页面打不开是正常的，粘 URL 回来就行。

## 管理员口令

登录后可在页面 **设置 → 修改管理员口令** 里改口令（需输入当前口令；新口令 ≥12 位）。
改完当前页面自动续上新会话，**其他已登录的浏览器/标签页立即失效**。

也可以继续用命令行（适合首次设置或忘记口令时）：

口令只以 scrypt 哈希形式存在 `admin/password` 条目；**明文**存在加密凭证库
`admin/web-password`（AES-256-GCM，0600），方便运维取回与轮换：

```bash
python3 harness/cred.py get admin/web-password --field text    # 取回当前口令（不要贴到聊天/日志）
python3 harness/admin_app.py --set-password                    # 轮换（已存在的 web-password 条目会同步更新）
```

> 取回命令会打印明文到你的终端；请在可信终端里执行。日志、审计、会话记录都不会记录口令。

## 三个任务概念

```
POST /api/jobs {device:"gpu"}  → GPU 队列 → 单 worker → 取号 → remote_runner.run_code(T4)
POST /api/jobs {device:"cpu"}  → CPU 队列 → N worker → cpu_runner.run_source()（不碰账号/token）
```

* **GPU 仍然单 worker、串行**。多账号只买故障冗余，不做多号并行，避免免费档 412。
* **CPU 与 GPU 互不阻塞**。CPU 任务不占 Colab 账号、不消耗配额、不读写账号调度状态。
* 没有“CPU 失败自动回退 GPU”的隐式行为；设备是提交时明确选的。

## 页面

### 账号

| 列 | 含义 |
|---|---|
| 凭据 | 凭证库里有没有 `colab/account/<slug>`（没有就是「缺失」，任务会失败在取 token 那一步） |
| 状态 | 可调度 / 占用中 / 暂不可用 / 停用 |
| 连续失败 | 鼠标悬停 `ⓘ` 看最后一次错误原文 |
| 操作 | **测试**（只读探 `/tun/m/assignments`，不占额度）、**清零**（清失败计数+退避）、停用、删除 |

添加账号：填 slug 和邮箱 → 发起授权 → 浏览器跳到 `localhost:8765/?code=...`（打不开，正常）→
把**整条 URL** 粘回来 → 完成。凭据进仓库 `colab/account/<slug>`，页面上永远不回显 token。

### 调度 / 执行后端

GPU 表就是「为什么没号可用」的答案，一行一个账号：

```
跳过  primary    占用中：该号当前还有一个 runtime
跳过  acct2      退避中：还剩 214 秒（连续失败 2 次）
可用  acct3      可用
```

`下一个` 标记的是真正会被派 GPU 任务的账号。任务进队列时若没号可用，状态直接记 `no_account`
并附上每条的拒绝原因，**不会去申请 runtime**（省配额，也避免撞 412）。

CPU 卡展示：worker 数、运行中任务数、排队数、本地 Python 版本，以及「CPU 任务不占用 Colab 账号/配额」。

### 任务

提交面板有两组选择：

* 设备：`CPU · 本机` / `GPU · Colab`。
* 来源：内置脚本（`env_report.py`、`bench_matmul.py`）或上传 `.py`。

上传面板只接受 `.py`，可以选文件，也可以直接粘贴源码；前端先看大小，服务端还会再校验一次。
提交后任务进入对应队列：

```
GPU：取号 → 最小间隔检查 → 分配 T4 → 包源码执行 → 回传 __PI_ARTIFACT__ → 释放 runtime → 记账
CPU：建临时目录 → 受限子进程执行 → 读 out.json → 写 results/ → 删工作目录
```

任务行显示设备、来源、状态、执行位置（账号 slug 或「本地」）、耗时、rc、下载。
运行中/排队中可点「取消」；点「详情」展开来源、sha256、argv、时间、timeout、错误、tail、
GPU 候选账号拒绝原因。日志尾巴里的 token 形式字符串已打码。
每个任务还会把完整 stdout/stderr 落盘到 `~/.local/state/colab-lab/logs/jobs/<id>.log`，
任务行「日志」可直接下载；默认 2 MiB 截断，保留最近 500 份 / 总 256 MiB。

### 日志

「日志」标签合并显示 `admin` / `bridge-executor` / `colab-proxy` 的结构化 JSONL：

* 级别过滤（DEBUG/INFO/WARNING/ERROR）与全文搜索（event/job/request_id/错误原文）；
* 文件列表可下载当前或轮转后的 `.jsonl`；
* 每行展示时间、级别、组件、事件、消息和剩余字段；
* 每个请求都有 `http_access`（含 `request_id/status/duration_ms/ip`），任务有
  `job_start`/`job_finish`，审计事件也会镜像到同一条时间线。

字段、脱敏规则、磁盘上限与运维命令见 [LOGGING.md](LOGGING.md)。

## 上传代码

* 存储位置：`~/.config/colab-lab/uploads/<upload_id>/{source.py,meta.json}`（可用 `COLAB_LAB_CONFIG` 改根）。
  目录 `0700`、文件 `0600`，写入走临时文件 + `os.replace` + `fsync`。
  **不进仓库、不进 `results/`、不进 `state.json`**。
* id 固定 12 位小写 hex；落盘路径完全由服务端生成，原始文件名只进 `meta.json` 用于展示。
* 只接受 `.py`、UTF-8、非空、无 NUL；文件名拒绝路径分隔符/冒号/点开头/超过 64 字符。
* 单文件默认 128 KiB（`--max-upload-bytes` 可调，硬上限 1 MiB）。HTTP 体上限只对 `/api/uploads`
  放宽到 `4×代码上限 + 8 KiB`，其他路由仍是 64 KiB。
* 总预算默认 32 MiB、保留 30 天；每次上传前先按 TTL/预算删最旧，仍不够返回
  `400 upload_budget_exceeded`。仍被 `queued/running/cancelling` 任务引用的上传不删。
* 任务只记 `upload_id + sha256`；提交后上传被删、执行时读不到文件 → 任务 `failed`，
  错误为「上传的代码已被删除（<id>）」，历史页仍保留文件名与 sha256。

## CPU 执行边界（重要：不是沙箱）

`harness/cpu_runner.py` 只做**误伤隔离**：

| 边界 | 做法 |
|---|---|
| 工作目录 | 每任务 `mkdtemp` 在 `<config>/work`，`cwd=workdir`；结束只把产物写进 `results/`，然后删工作目录 |
| 启动 | `python3 -I -B -u source.py *argv`，列表参数、不过 shell、`start_new_session=True` |
| 环境 | 从零重建白名单：`PATH`、`LANG/LC_ALL`、`PYTHONUNBUFFERED`、`HOME=workdir`、`TMPDIR=workdir/tmp`、`COLAB_LAB_DEVICE=cpu`、`COLAB_LAB_OUT`；不继承 `COLAB_LAB_PASS` / `ADMIN_PASS` / `PYTHONPATH` / 任何 token |
| 资源 | `RLIMIT_CPU`、`RLIMIT_AS`（默认 1 GiB）、`RLIMIT_FSIZE`（默认 256 MiB）、`RLIMIT_NOFILE=256`、`RLIMIT_CORE=0` |
| 超时 | 到点 SIGTERM 进程组，2s 宽限后 SIGKILL；`timed_out=True`、`rc=-9`、状态 `failed` |
| 输出 | stdout/stderr 各最多读 1 MiB，超出加 `…(truncated)`；`tail` 只留合并后最后 2000 字符 |
| 产物 | 服务端指定 `out.json`；拒绝符号链接/非常规文件，超过 2 MiB 截断成 `_truncated/_unparsed` |
| 参数 | 最多 20 个、总长 ≤1200，正则白名单；`--out`/`-o` 由服务端注入，外部不可覆盖 |

**它不防**：同 UID 读宿主文件、联网、fork 炸弹式的恶意行为（没设 `RLIMIT_NPROC`，因为 per-user
语义会拖垮宿主）。真正隔离需要容器 / systemd slice / firejail，非 stdlib 范围。只把可信代码放进来。

## 取消语义

| 设备 / 状态 | 取消后 |
|---|---|
| CPU 排队中 | 从队列移除，立即 `cancelled`，代码从未执行 |
| CPU 运行中 | SIGTERM 整个进程组，2s 后 SIGKILL；worker 收尾后转 `cancelled`（通常 <3s，保留 `exit_code`/`tail`/产物） |
| GPU 排队中 | 从队列移除，立即 `cancelled` |
| GPU 运行中 | 只标记 `cancelling`；远端 `execute_code` 是阻塞调用、没有 cancel API，不能强制中断。等当前调用结束/超时后转 `cancelled`，期间账号仍被占用 |
| 已终态 | `409 job_finished` |

GPU 取消**不算账号失败**（不加 `consecutive_failures`、不设 `cooldown`），但会更新 `last_used`。
不提供“强制 unassign runtime”按钮：那等于拔电，可能让账号进 412/惩罚态。

## 调度策略（GPU）

```
过滤：停用 → 占用中 → 退避中 → 距上次使用 < min_interval
排序：连续失败次数少的优先，其次最久未用的优先（轮转），最后按 slug 保证顺序稳定
失败：第 n 次连续失败冷却 60 × 2^(n-1) 秒，上限 1 小时；成功即清零
```

两条设计理由：

* **失败优先降权而不是直接排除** —— 一个号失败一次可能只是撞上邻居抢占，让它排到后面而不是永远不用。
* **最小间隔是硬门槛** —— 免费号连续两次分配很容易撞 HTTP 412（一次只能一个 runtime），
  宁可让任务等 30 秒，也别让账号进惩罚状态。

CPU 任务完全不走这套策略。

## 安全模型

| 面 | 做法 |
|---|---|
| 口令 | scrypt(n=2^14,r=8,p=1) 哈希存凭证库 `admin/password`，不可逆；改口令同时轮换会话签名密钥，其他会话立即失效 |
| 会话 | `HMAC-SHA256(secret, "session:<issued>:<expires>")`，secret 也在凭证库；Cookie `HttpOnly; SameSite=Lax`；登出时轮换 secret，旧 Cookie 重启后也失效 |
| CSRF | 所有写操作要求 `X-Colab-Lab: 1`（跨站表单带不了自定义头） |
| 暴力破解 | 同 IP 失败 5 次锁 30 秒（`429`） |
| 命令注入 | 脚本名走白名单；参数正则白名单、不过 shell；CPU 用列表 argv；`--out` 由服务端决定 |
| 上传 | 仅管理员；默认开，可 `--no-upload` 全局关；扩展名/大小/UTF-8/文件名逐层校验；路径不由用户拼 |
| 日志泄漏 | 输出尾巴/错误/上传预览里匹配 `ya29.*` 打码；结构化日志与任务日志写入前统一脱敏口令/token/Cookie/session，超长字段截断 |
| 前端转义 | 账号、错误、原因、文件名、sha256 等动态内容统一 `esc()` 后再进 HTML |
| 暴露面 | 默认只听 `127.0.0.1`；页面 `X-Frame-Options: DENY`，接口 `no-store`、`nosniff` |

**不防**：能读你 home 的攻击者（口令哈希和会话密钥都在同一台机器的凭证库里）、键盘记录、
拿到你浏览器的人。要对外暴露就得加 TLS 反代 + 单点登录，那不是这个脚本的范围。

## 错误码

成功响应保持原形状；错误统一为：

```json
{"error": "中文原文", "error_code": "机器码", "request_id": "8hex"}
```

响应头同时带 `X-Request-Id`。500 不再回内部异常原文，只给 `internal` + request_id，详情进审计。

| HTTP | 常见 `error_code` |
|---|---|
| 400 | `bad_request`、`bad_query`、`bad_level`、`invalid_device`、`unknown_upload`、`script_not_allowed`、`invalid_argv`、`out_override`、`too_many_args`、`invalid_filename`、`invalid_ext`、`empty_source`、`upload_too_large`、`upload_budget_exceeded`、`password_too_short`、`password_too_long`、`password_unchanged` |
| 401 | `unauthenticated`、`session_invalid`、`bad_password` |
| 403 | `csrf_missing`、`upload_disabled`、`wrong_password` |
| 404 | `unknown_job`、`unknown_upload`、`no_artifact`、`artifact_gone`、`no_job_log`、`no_log_file`、`not_found` |
| 405 | `method_not_allowed` |
| 409 | `job_finished`、`upload_in_use`、`password_not_set` |
| 413 | `body_too_large` |
| 415 | `unsupported_media_type` |
| 429 | `login_locked` |
| 500 | `internal` |

## 运维手册

| 现象 | 怎么看 / 怎么办 |
|---|---|
| 任务 `no_account` | 只有 GPU 会产生；看调度页那一列。「刚用过」就等，「退避中」看是不是真故障，是就「清零」 |
| 任务 `failed` 且 rc≠0 | 展开详情看 tail；完整输出在任务行「日志」或 `logs/jobs/<id>.log`；远端脚本自身报错（参数错/超时）和配额错是两回事 |
| 要看某个请求发生了什么 | 用响应里的 `request_id` 去日志页搜索，或 `jq 'select(.request_id=="…")' ~/.local/state/colab-lab/logs/admin.jsonl` |
| 日志太大 | 默认 10 MiB×10 轮转、任务日志 500 份/256 MiB；`du -sh ~/.local/state/colab-lab/logs` 看一眼 |
| CPU 任务卡住 | 看 `cpuSummary` 的运行/排队数；`--cpu-timeout` 到点会杀进程组。仍异常时看 `<config>/work` 和审计 |
| 上传预算满 | `400 upload_budget_exceeded`；删旧上传或调大 `--upload-budget-bytes`，被活动任务引用的不能删 |
| 产物 404 | 看任务详情是否 `artifact=null`（代码没写 `--out`）；文件被手工删了会 `artifact_gone` |
| GPU 一直 `cancelling` | 正常现象：远端 kernel 不能中断，等调用结束/超时后转 `cancelled`；不要重复重启服务 |
| 账号一直「占用中」 | 说明上一轮没走到 finally（进程被 kill）。确认没有运行时在用后重启服务 |
| 授权 `state 不匹配` | 授权流程超过太久或发起了两次，重新点「发起授权」 |
| `凭据缺失` | 这个 slug 只有元数据没有 token；重走一次授权，或删除重建 |
| 怀疑有孤儿 runtime | `python3 harness/probe_assign.py --list-only` → `entries` 应为 0 |
| 要异地备份凭证库 | `python3 harness/vault_backup.py backup`（只传密文，密钥不上云）；配置/恢复见 [BACKUP.md](BACKUP.md) |

**多账号策略**：免费号一人一次一个 runtime，多账号的意义是**故障冗余**，不是并行提速；
GPU 仍是单 worker 串行。要并行得把 `_holders` 改成每号一个 worker，工作量和 412 风险都更高。

## API 一览

```
GET    /                             单页界面
GET    /api/session                  是否已登录 / 是否已设口令（公开）
POST   /api/login                    {password} → 下发会话 Cookie
POST   /api/logout
POST   /api/password                 {current_password, new_password} → 改口令并续发当前会话 Cookie
GET    /api/overview                 账号评估 + 任务 + CPU 池 + 配置（每 3 秒轮询）
GET    /api/logs                     最近日志（limit/level/q），含文件列表
GET    /api/logs/download?file=…     下载 .jsonl（只允许日志目录内的合法文件名）
POST   /api/oauth/start              → {url, state}
POST   /api/oauth/finish             {redirect_url, slug, email}
POST   /api/accounts/<slug>/test     只读探测认证/分配状态
POST   /api/accounts/<slug>/toggle   {enabled}
POST   /api/accounts/<slug>/reset    清失败计数与退避
DELETE /api/accounts/<slug>          连同仓库凭据一起删

POST   /api/uploads                  {filename, code} 或 {filename, code_b64} → 201
GET    /api/uploads?limit=50         {uploads, budget_bytes, used_bytes}
GET    /api/uploads/<id>             meta + preview(≤4096) + used_by
DELETE /api/uploads/<id>             被活动任务引用时 409

POST   /api/jobs                     {device, source, argv, timeout_s}；兼容旧体 {script, argv}
GET    /api/jobs?limit=20&device=cpu&status=failed
GET    /api/jobs/<id>                完整字段 + duration/tail/artifact/candidates
GET    /api/jobs/<id>/artifact       原始 JSON 字节（attachment）
GET    /api/jobs/<id>/log            任务完整 stdout/stderr（text/plain attachment）
POST   /api/jobs/<id>/cancel         {} → {id, status:"cancelled"|"cancelling"}

GET    /api/leases                   执行端租约列表 + 公开配置（含 proactive_reclaim / activated_at / reclaimed_at / reclaim_reason）
POST   /api/leases                   {account, ttl_s?} → 202 租约记录
GET    /api/leases/<id>              单个租约
DELETE /api/leases/<id>?force_unassign=0|1   停止租约（默认不 unassign）
GET    /dl/bridge/<sha256>           公开只读：执行端二进制（按 IP 限速）
```

## 已知限制

* 队列在内存里 —— 重启服务会丢掉排队中（未开始）的任务；已开始的任务会留下 `running` 状态。
* GPU 单 worker、串行执行；CPU 池默认 1 worker，可调 1..8。
* GPU 取消不能真正中断远端 kernel，只能 `cancelling → cancelled`；CPU 取消是真杀进程组。
* 上传代码和内置脚本共用 `--out` 单 JSON 产物契约；多文件/大文件（tar、Drive）留二期。
* CPU 执行器不是沙箱；只放可信代码。
* `tail` 只留最后 2000 字符用于页面详情；完整输出另存为任务日志（默认 2 MiB 截断）。
