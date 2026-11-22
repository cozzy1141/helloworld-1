# 日志系统

colab-lab 的日志分四层，各自解决不同问题：

| 层 | 位置 | 内容 | 保留 |
|---|---|---|---|
| 审计 | `~/.config/colab-lab/audit.jsonl` | 安全事实：登录成败/锁定、CSRF 拒绝、账号增删改、任务提交/取消、上传增删 | 只追加，不自动删 |
| 结构化运行日志 | `~/.local/state/colab-lab/logs/<component>.jsonl` | 访问日志、任务生命周期、worker 错误、provider/代理事件；**审计事件也会镜像到这里** | 10 MiB × 10 份（可调） |
| 任务日志 | `~/.local/state/colab-lab/logs/jobs/<job_id>.log` | 单次任务完整 stdout/stderr（脱敏，默认 2 MiB 截断） | 最近 500 份 / 总 256 MiB |
| 进程 stderr | `<logs>/admin.out`、`cloudflared.log` 等 | 解释器崩溃、第三方库输出、启动打印 | 由 systemd/脚本自身管理 |

审计文件仍然独立存在：它是安全事件的权威记录，格式稳定、只追加；
结构化日志只是把同一批事件再写一遍，方便和 `request_id`、访问日志、任务日志
放在同一条时间线上。两者都不记录明文口令。

## 快速使用

后台页面 **日志** 标签：

* 合并显示 `admin` / `bridge-executor` / `colab-proxy` 最近的日志；
* 按级别（DEBUG/INFO/WARNING/ERROR）过滤；
* 搜索 `event`、`job`、`request_id`、错误原文；
* 下载当前或轮转后的 `.jsonl` 文件；
* 任务行的 **日志** 链接下载该任务完整输出。

命令行：

```bash
LOGS=~/.local/state/colab-lab/logs

tail -f "$LOGS/admin.jsonl" | jq -c '{ts,level,event,msg,job,request_id,status}'
jq -c 'select(.level=="ERROR" or .level=="WARNING")' "$LOGS/admin.jsonl" | tail -50
jq -c 'select(.job=="0123456789ab")' "$LOGS/admin.jsonl"
jq -c 'select(.request_id=="8hexid")' "$LOGS/admin.jsonl"
grep -h '"event": "job_finish"' "$LOGS"/*.jsonl | jq -s 'sort_by(.ts) | .[-20:]'
```

每个任务：

```bash
ls ~/.local/state/colab-lab/logs/jobs/
less ~/.local/state/colab-lab/logs/jobs/<job_id>.log
```

## JSON 行格式

每行一个对象，固定字段 + 业务字段：

```json
{
  "v": 1,
  "ts": "2026-11-22T05:55:03.037Z",
  "level": "INFO",
  "component": "admin",
  "event": "job_finish",
  "msg": "job finished",
  "thread": "job-worker",
  "request_id": "826eff81",
  "job": "4be90323c743",
  "device": "gpu",
  "account": "acc1",
  "status": "ok",
  "rc": 0,
  "duration_s": 18.42
}
```

常见 `event`：

| 事件 | 级别 | 含义 |
|---|---|---|
| `http_access` | INFO | 每个 HTTP 请求：`method/path/status/duration_ms/ip/request_id` |
| `job_start` / `job_finish` | INFO / WARNING | 任务开始、结束；失败为 WARNING，含 `rc/duration_s/error` |
| `job_submit` / `job_cancel` | INFO | 审计事件镜像 |
| `job_requeue` | DEBUG | rank 后账号被租约抢走，任务放回队首 |
| `job_error` | ERROR | worker 线程意外崩溃（带 traceback） |
| `worker_start` / `worker_stop` | INFO | worker 生命周期 |
| `login_ok` / `login_fail` / `login_locked` | INFO | 认证事件 |
| `server_error` | ERROR | 未捕获异常（带 traceback 和 `request_id`） |
| `startup` / `shutdown` | INFO | 进程启动/退出及非敏感配置摘要 |
| `proxy_start` / `health_lost` / `mount_failed` | INFO/WARNING/ERROR | 执行端/代理状态 |

## 配置

优先级：命令行参数 > 环境变量 > 默认值。

| 参数 | 环境变量 | 默认 | 说明 |
|---|---|---|---|
| `--log-dir` | `COLAB_LAB_LOG_DIR` | `~/.local/state/colab-lab/logs` | 日志根目录 |
| `--log-level` | `COLAB_LAB_LOG_LEVEL` | `INFO` | DEBUG/INFO/WARNING/ERROR |
| `--log-no-console` | `COLAB_LAB_LOG_CONSOLE=0` | 仅 TTY 输出 | 关闭 stderr；后台守护建议关 |
| `--log-max-bytes` | `COLAB_LAB_LOG_MAX_BYTES` | 10 MiB | 单文件轮转阈值 |
| `--log-backups` | `COLAB_LAB_LOG_BACKUPS` | 10 | 轮转保留份数 |

`admin_app.py`、`bridge_executor.py`、`colab_proxy.py` 都接受同一组参数；
`run_lab.sh` / `keepalive.sh` / `*keepalive.sh` 已经传好，并把 stderr 重定向到
`<logs>/*.out`。

目录和文件权限：目录 `0700`、`.jsonl` 与任务日志 `0600`；轮转后的新文件也保持 `0600`。

## HTTP API

```
GET /api/logs?limit=200&level=WARNING&q=keyword
    → {entries:[...], files:[{name,size,mtime}], limit, level}

GET /api/logs/download?file=admin.jsonl
    → application/x-ndjson，attachment；超过 20 MiB 截断并带 X-Log-Truncated: 1

GET /api/jobs/<id>/log
    → text/plain，任务完整 stdout/stderr
```

下载名只接受 `[A-Za-z0-9._-]+.jsonl(.N)?`，并校验真实路径仍在日志目录内；
`../`、符号链接、未知文件名一律 404 `no_log_file`。

## 脱敏

写入文件前统一处理：

* 字段名命中 `password/passwd/token/secret/authorization/cookie/session/api_key/credential/private_key`
  → 整个值替换为 `[redacted]`；
* 字符串值中的 `ya29.*`、`Bearer ...`、`cl_session=...`、`password=...` / `"token": "..."` 打码；
* 超长字符串截断到 4000 字符，异常 traceback 截断到 12000 字符；
* 请求 query 里 `token/secret/pass/code/state/cookie` 的值一律记成 `[redacted]`。

**不要**把日志本身当成秘密存储：它能记录代码输出、路径和错误堆栈；发送日志前先确认
其中没有业务数据。审计与结构化日志都永远不会记录管理员口令。

## 任务日志

* 位置：`<logs>/jobs/<job_id>.log`，12-hex id 由服务端生成。
* 内容：任务元数据头 + `--- stdout ---` + `--- stderr ---`；GPU 与 CPU 使用同一格式。
* 上限：默认 2 MiB，超出在末尾追加 `... (job log truncated)`。
* 清理：每次写入后按「最多 500 份 / 总 256 MiB」删最旧；至少保留一份。
* 生命周期：源文件缺失、取消、超时、异常也会写一份最小日志（含 `error`）。
* 下载：页面任务行的「日志」或 `GET /api/jobs/<id>/log`；日志不存在时 404 `no_job_log`。

## 运维

| 现象 | 怎么看 |
|---|---|
| 某个请求 500 | 响应里的 `request_id` → `jq 'select(.request_id=="…")' "$LOGS/admin.jsonl"` |
| 任务失败原因 | 任务详情 + `logs/jobs/<id>.log`；`job_finish` 的 `error` 字段 |
| 登录被限速 | `grep login_locked "$LOGS/admin.jsonl"`，再看 `ip` |
| 日志占磁盘 | `du -sh "$LOGS"`；轮转在 `admin.jsonl.1…`，任务日志按 500 份/256 MiB 自动清理 |
| 想临时看全部 | `--log-level DEBUG` 重启 admin（注意 `job_requeue` 等会变多） |
| 执行端掉线 | `tail -f "$LOGS/bridge-executor.jsonl"`，看 `health_lost` / `runtime_lost` |
| 代理切换异常 | `tail -f "$LOGS/colab-proxy.jsonl"`，看 `status_write_failed` |

## 边界

* 轮转是**每个进程各自**做的：同一组件不要起两个实例写同一个 `.jsonl`。
* 合并视图按 `ts` 字符串排序；跨进程时钟偏差会让顺序略有出入。
* 远端 Colab runtime 上的 `bridge serve` 日志仍在远端文件里（`executor_lease` 的
  `--log-path`），不会自动回传到控制面；控制面只记录 mount/健康检查结果。
* 日志系统不替代审计：审计文件不要改格式、不要自动轮转删除。
