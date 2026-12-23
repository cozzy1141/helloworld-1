# 配置：环境变量

唯一事实来源是 `harness/config.py`（`SETTINGS` 注册表 + 命名访问器）。
各模块不要再各自 `os.environ.get`。非法值在启动/import 时即抛
`ValueError`，而不是带着错误配置悄悄跑。

## 变量表

| 变量 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `COLAB_LAB_CONFIG` | path | `~/.config/colab-lab` | 凭证库/状态/审计等配置根目录 |
| `COLAB_LAB_STATE` | path | `~/.local/state/colab-lab` | 运行时状态与日志根目录 |
| `COLAB_LAB_LOG_DIR` | path | 跟随 `COLAB_LAB_STATE/logs` | 日志目录 |
| `COLAB_LAB_LOG_LEVEL` | str | `INFO` | DEBUG/INFO/WARNING/ERROR/CRITICAL |
| `COLAB_LAB_LOG_MAX_BYTES` | int | `10485760` | 单个日志文件上限（字节，至少 1024） |
| `COLAB_LAB_LOG_BACKUPS` | int | `10` | 日志轮转保留份数（至少 1） |
| `COLAB_LAB_LOG_CONSOLE` | bool | 跟随 stderr 是否 tty | 强制日志是否同时打到 stderr |
| `COLAB_LEASE_SESSION_MEM_MB` | int | `300` | 每个 codeg 会话的内存预算（MiB） |
| `COLAB_LEASE_SUSPEND_TTL` | str | `2h` | 断线会话冻结保活时长（Go duration；注入 `-session-suspend-ttl`） |
| `ADMIN_PASS` | str | 空 | 管理员初始口令（配合 `--set-password` 非交互使用） |
| `COLAB_TOKEN` | str | 空（走凭证库/文件） | Colab OAuth access token（探测用） |
| `COLAB_LAB_BACKUP_REMOTE` | str | `colab-lab-backup:vault` | vault 备份的 rclone 远端 |
| `RCLONE_BIN` | str | `rclone` | rclone 可执行文件路径 |
| `COLAB_LEASE_PROBE_INTERVAL_S` | float | `60.0` | active 租约探活间隔（秒，至少 1） |
| `COLAB_LEASE_PROBE_FAIL_LIMIT` | int | `4` | 探活连续失败多少次后完整恢复/判 lost（至少 1） |
| `COLAB_LEASE_PROBE_DEGRADED_AT` | int | `2` | 探活失败多少次标记 degraded（至少 1，不大于 FAIL_LIMIT） |
| `COLAB_LEASE_PROBE_TIMEOUT_S` | int | `30` | 单次探活超时（秒，至少 1） |
| `COLAB_LEASE_EXECUTE_HEARTBEAT` | bool | `1` | monitor 的 execute_code 心跳开关（关闭即回到纯探活） |
| `COLAB_LEASE_EXECUTE_HEARTBEAT_INTERVAL_S` | float | `600.0` | 心跳间隔（秒，至少 30） |
| `COLAB_LEASE_EXECUTE_HEARTBEAT_TIMEOUT_S` | int | `60` | 单次心跳 execute_code 超时（秒，至少 5） |
| `COLAB_LEASE_EXECUTOR_CONFIG` | path | 空 | 运行时 executor.yaml 路径（空=专用子目录 `~/.config/colab-lab/executor/executor.yaml` 优先，再回退镜像 `/app/executor.yaml`；见 `docs/EXECUTOR.md` §11） |
| `COLAB_LAB_CRED_SOURCE` | str | `db` | 凭证读取源：`db`=统一 DB 优先、vault 兜底；`vault`/`vault.json`/`legacy`/`file`/`keys_json`/`old`=一步回退旧 vault（见 `docs/cred-db-dual-read.md`） |
| `COLAB_LAB_CRED_DB` | path | 跟随 `BRIDGE_DB` / `BRIDGE_STATE_DIR/bridge.db`，否则 `~/.local/state/bridge/bridge.db` | 统一凭证数据库路径（`cred_secrets` / `cred_events`） |
| `COLAB_LAB_CRED_KEY_FILE` | path | `~/.local/state/bridge/cred-broker/master.key` | 统一 DB `cred_secrets` 加密主密钥（0600；与 bridge credbroker 兼容的 hex/base64/raw 32 字节格式） |

不在这里的变量：`OAUTHLIB_INSECURE_TRANSPORT`（login 的 setdefault，
不是用户配置）、`LANG`/`LC_ALL`（cpu_runner 透传给子进程）、
`BRIDGE_REAP`（Colab 模板内读的开关，跑在远端）、`RCLONE_CONFIG`/
`XDG_CONFIG_HOME`（rclone 自身的标准变量）。

`COLAB_LAB_CRED_DB` 未显式设置时读取 bridge 的 `BRIDGE_DB` /
`BRIDGE_STATE_DIR` 作为路径发现兜底，但不在本仓注册/修改这两个变量。

## 探活参数（五档租约改进后）

`active` 租约每 `COLAB_LEASE_PROBE_INTERVAL_S`（默认 60s）用原 kernel
跑一次 `pgrep` 探活：

- `probe_failures` 达到 `COLAB_LEASE_PROBE_DEGRADED_AT`（默认 2）→ 标记
  `degraded`：bridge 停接新会话，但已有会话的接续不受影响；
- 达到 `COLAB_LEASE_PROBE_FAIL_LIMIT`（默认 4）→ 做一次完整恢复
  （重新 allocate + 新 kernel + probe），仍探不到才标记 `lost` 并发布；
- 单次探活超时 `COLAB_LEASE_PROBE_TIMEOUT_S`（默认 30s）。

代码：`harness/executor_lease.py` 的 `PROBE_*` 常量（import 时从环境变量
读入，非法值/`DEGRADED_AT > FAIL_LIMIT` 直接抛错）与
`LeaseConfig.probe_interval_s/probe_fail_limit/probe_degraded_at`；
测试：`tests/test_executor_lease.py::ProbeEnvTest`（改 env 后 reload 验证）。

## execute_code 心跳（实验 2）

`active` 租约的 monitor 每 `COLAB_LEASE_EXECUTE_HEARTBEAT_INTERVAL_S`
（默认 600s）给 kernel 发一个 trivial `print('lease-heartbeat')` cell，
避免 bootstrap cell 跑完后 kernel 空闲到被上游按 idle 回收。心跳在独立
worker 线程执行且单飞；失败只记日志和 `heartbeat_failures`，不碰探活计数、
不触发恢复，也不改 `bootstrap_blocking`（实验 1）。关掉开关即完全回退。
状态字段：`last_heartbeat_at` / `heartbeats` / `heartbeat_failures`。

## 租约健康摘要

`harness/lease_health.py`：读 admin 发布的租约状态文件
（默认 `~/.config/bridge/colab-lease.json`，与 admin 的
`--lease-state-file` 一致），输出一行 JSON。

```bash
python3 harness/lease_health.py [state-file]
```

取 `updated` 最大的那条租约（与 bridge `LeaseFor`“取最新的一条”一致）；
没有租约时输出 `{"status": "none"}`，文件读不到时输出
`{"status": "unreadable", ...}` 并返回 1。字段：
`lease_id / status / remaining_s / degraded / probe_failures / last_probe_at /
last_error / lost_reason / rotation / rotated_from / endpoint / account`。
公开 state 带 `gitcred_capability` 时，摘要并列输出同名字段块：
`window_s`（3600）/ `failures_1h` / `last_failure_at`（int 秒）/
`last_failure_reason` / `alert`（`failures_1h >= 1`）。即使 `status=none`
也会输出该块，外部告警直接判 `gitcred_capability.alert`；无该字段的旧
state 文件保持原输出不变。
