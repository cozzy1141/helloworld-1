# git-credential capability bootstrap 失败告警（2026-12-15）

- lane: `fix/cred-capability-alert-20261215`
- 基线: `beta` @ `6149093f7b9ab1b3e71b3ca816da01947d2520a9`
- 隔离目录: `/work/colab-cred-cap-alert-0926`
- 标记: `CRED-CAP-ALERT-DONE`

## 问题

capability-only 模式下，create 预检 / bootstrap 的 `GitCredCapabilityMissing`
只会让本次请求失败（或把租约标 failed），没有可直接被外部监控读取的
“近 1h 是否发生过失败”状态。事故里可能出现池子里没有租约、监控却看不到
持续 bootstrap 失败的情况。

## 实现

只增加计数/状态暴露，不改变 fail-closed 语义、不增加 PAT 回退、不读写任何
真实凭据值。

| 文件 | 变更 |
|---|---|
| `harness/executor_lease.py` | 新增纯状态机 `GitCredCapabilityFailureWindow`（1h 时间戳窗口）；create capability 预检失败、`_bootstrap` 外层 `GitCredCapabilityMissing` 各记一次；`_publish()` 顶层发布 `gitcred_capability` 告警块 |
| `harness/lease_health.py` | 摘要原样带出 `gitcred_capability` 块；无租约（`status=none`）也输出；旧 state 无该字段时输出保持原样；读取时对超过窗口的旧 state 自动把计数归零 |
| `harness/scheduler.py` | `StateStore` 持久化内部窗口事件到 `state.json.gitcred_capability_failures`，admin 重启后恢复近 1h 计数 |
| `tests/test_gitcred_capability.py` | 新增 5 个离线用例：create 预检计数/state/health、bootstrap 注入失败只计一次、窗口过期、旧 health 形状不变、stale state 窗口过期 |
| `docs/EXECUTOR.md` / `docs/CONFIG.md` / `docs/LEASE-ROTATION.md` / `docs/gitcred-capability-20261214.md` | 字段与判定口径文档 |

公开 state（`--lease-state-file`）示例：

```json
{
  "version": 1,
  "updated": 1797300000,
  "gitcred_capability": {
    "window_s": 3600,
    "failures_1h": 1,
    "last_failure_at": 1797299990,
    "last_failure_reason": "git_credentials_capability_missing: ...缺少 BRIDGE_CRED_URL...",
    "alert": true
  },
  "leases": []
}
```

所有发布时间戳均为 int 秒（bridge 侧按 int64 解析）；`leases` 为空时该块仍
发布。reason 只含错误码、键名、路径/通用消息，先 redact 再截断到 400 字符。

## 计数口径

- 统计 **lease bootstrap 被 capability 检查/注入阻断的失败尝试**：create
  预检失败，或 `_bootstrap` 中复核七值、预同步注入、helper 注入抛
  `GitCredCapabilityMissing`。
- 每次失败尝试只计一次；create 预检失败不会进入 `_bootstrap`，`_bootstrap`
  内层日志/标记不会再次递增。
- 窗口 3600s，`now - failure_at >= 3600` 即出窗；`failures_1h >= 1` 时
  `alert=true`。
- 周期 existing-lease cred refresh / workspace sync 的 capability 失败不进入
  该计数器（仍保留原有日志限频与 degraded/draining 标记），因此该告警专门
  对应“新租约 bootstrap 建不起来”。
- `last_failure_at` / `last_failure_reason` 保留最近一次，即使已出窗，供排障；
  `alert` 只由窗口内计数决定。

## 外部判定

```bash
python3 harness/lease_health.py /path/to/colab-lease.json \
  | jq -e '.gitcred_capability.alert == true'
```

或直接读公开 state：`jq -e '.gitcred_capability.failures_1h >= 1'`。
无该字段的旧 state 文件在 health 中保持旧输出，不会误报。

## 测试

新增用例（离线，不触网、不读真实凭据）：

```text
tests/test_gitcred_capability.py ... 35 passed
```

相关套件：

```text
test_executor_lease.py             167 passed
test_scheduler.py                   21 passed
test_admin_lease_routes.py          15 passed
test_cred_existing_lease_refresh    16 passed
test_colab_cred_helper_install      10 passed (pytest)
test_lease_bridge_refresh           11 passed (pytest)
test_bootstrap_credstage            12 passed (pytest)
```

全仓对比（同一主机、同一环境、顺序执行）：

| 版本 | 结果 |
|---|---|
| 基线 `6149093` | **25 failed, 2155 passed, 8 skipped** |
| 本分支（修改后） | **25 failed, 2160 passed, 8 skipped** |

逐条 `FAILED` 列表 `diff` 为空；新增通过数 = 5 个新告警用例。25 个既有失败
均为环境依赖/主机断言（缺 `mcp_server_colab_exec`、`google.colab` 等），
与本次改动无关。

## 边界

- `GitCredCapabilityMissing` 仍原样抛出；错误码/失败路径不变。
- 无任何 PAT/staged 回退；未读取、未写入、未记录任何 `BRIDGE_CRED_*` 值。
- 未修改 `beta`/`main`，未部署、未合并。
