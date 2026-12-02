# ROOTFIX-PORTFIX：自动映射端口分配避开宿主已占用端口

日期：2026-12-02 · 分支 `rootfix-portfix-20261202` · 合入 main `3a2b183`

## 根因（已实证）

自动映射给 cozzy1163 分了 `colab-h` / 端口 19010，而 19010 早已被宿主 nginx
stream 的 Xray 入站占用（`nginx.conf` SNI `www.bing.com` → `127.0.0.1:19010`）。
分配器只检查“自己记着的端口”（`used`），从不探测宿主：

1. relay 绑 19010 失败 → 每 30s 重试 → 永远绑不上；
2. 该 backend 不在 relay 的监听集合 → executor REGISTER 被拒（`not in backend list`）；
3. cozzy1163 永远挂不上后端 → 前端 Colab 恒显 503，而映射文件里一切“正常”。

现场已人工改到 19012 并验证 REGISTER OK、`/v1/health` 200；本刀修分配器本身。

## 改动

### `harness/rotation.py`

- `RotationConfig.reserved_ports: tuple[int, ...] = ()`，由 `rotation.json` 顶层
  `reserved_ports` 解析（非法项丢弃并告警，缺省空集——正常靠试绑兜底）。

### `harness/rotation_controller.py`

- `probe_port_bindable(port, host=PROXY_HOST)`：在宿主 `127.0.0.1:<port>` 只
  `bind` 不 `listen`、立即释放。**故意不设 `SO_REUSEADDR`**——两个都设了
  `SO_REUSEADDR` 的 socket 在 Linux 上能同时绑同一 `addr:port`，会把“已占用”
  误判成空闲，流量被撕成两半，比拒绝更糟。
- 分配路径（`_next_free_port` / `allocate_slot` / `resolve_account_configs`）：
  跳过 `used`、`reserved_ports` 和试绑失败的端口；历史映射条目不可用则重新分配。
  （任务 1：避让 + 分配后持久化，relay 热加载以持久化映射为准。）
- `reconcile_mapping_ports(...)`：复核已持久化的自动映射端口。
  - 试绑失败 **且** `relay-status.json` 表明该 backend 未在该端口监听 → 改派到
    下一个可用端口，写 `reassigned_from/at/reason`，持久化并立即下发 relay 策略；
  - `relay-status` 不可确认（缺失/过期/损坏，返回 `None`）→ 只告警
    `port_conflict_unverified`，**不改派**（误判正在服务的后端代价更高）；
  - 手动映射（`DEFAULT_BACKENDS` / `rotation.json` 的 `accounts` / `source=manual`）
    → 只告警 `port_conflict_manual`，永不自动改派；
  - 预留端口上的自动映射也要改派（原因 `reserved`），手动映射只告警。
  （任务 2：启动/重载对账。）
- `RotationController`：首 tick 必跑、映射端口分配变化立即跑、`reserved_ports`
  变化立即跑、其余每 300s（`PORT_RECONCILE_INTERVAL_S`）复查一次；对账放在
  `_resolve_accounts` 之后、`_activate_pending_migrations` 之前（迁移目标端口不能
  指向刚改派掉的端口）；映射文件被外部改写时重载后再对账；状态文件回显
  `port_reconcile` / `reserved_ports`。任何异常只记日志 + 告警，不影响 tick。
- `rotation.json` 顶层 `reserved_ports`：分配与对账都跳过。（任务 3）

### `tests/test_rotation_portfix.py`（新增，24 例）

覆盖：真实 socket 占用时试绑判占用（`test_probe_detects_real_listener`、
`test_next_free_port_skips_really_bound_port`、`test_reconcile_with_real_socket_occupied`）、
分配跳过占用/预留、对账改派 + 持久化、relay 自己在监听不算冲突、relay-status 未知
不改派、手动映射（含 `source=manual`）只告警不改派、`reserved_ports` 生效、
改派目标跳过预留与占用、控制器节流与“映射变化/预留集变化立即复核”。（任务 4）

## 测试

命令（全量在后台 `nohup` 跑，避免长静默）：

```bash
python -m pytest tests/test_rotation_portfix.py -q          # 24 passed
python -m pytest -q                                        # 分支全量
git worktree add /tmp/portfix-baseline origin/main && cd /tmp/portfix-baseline
python -m pytest -q                                        # 基线全量
```

| 运行 | 结果 |
| --- | --- |
| 分支 `tests/test_rotation_portfix.py` | **24 passed** |
| 分支全量（900 collected） | **875 passed / 25 failed**，158.09s |
| `origin/main` 基线（46c29de） | **851 passed / 25 failed**，151.33s |
| 失败集对比 | `diff` 为空——**完全一致**，差值 24 即新增用例 |

基线失败均为环境既有问题（`test_colab_auth` 凭据环境、`test_login_*`/`test_run_remote`/
`test_remote_runner` 的 `ModuleNotFound`、`test_env_report` 主机探针等），非本刀引入。

## 交付

- 分支 `rootfix-portfix-20261202`：`182fc9c`（主修复）+ `dcdcd06`（预留集变更
  立即对账的补强），均已 push。
- `origin/main` 已是最新（46c29de），分支基于它，无需 rebase。
- 合入 main：**`3a2b183`** `merge: ROOTFIX-PORTFIX 自动映射端口分配避开宿主已占用端口 + 启动/重载对账`，已 push。
- 未拉镜像、未重启容器（部署由监督统一执行）。
