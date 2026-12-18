# Colab executor-telemetry producer 缺口补齐（EXECUTOR-TELEMETRY-COLAB-PRODUCER-DONE）

## Gate0

- hostname：`40052c1ecfb0`（非 `hcss-ecs-47d5`）。
- `/work` 存在；`df -h /` 可用约 `105G`（>= 20G）。
- `git config --get-regexp insteadof` 已含 broker 重写（GitHub / CNB），未新增或改写全局 rewrite，未读取/输出任何凭据。
- 隔离工作目录：`/tmp/lane-executor-telemetry-colab-producer-20261218/colab-lab.kUOm4C`；仅操作此 clone 与同 lane 临时目录。

## 远端核实（ls-remote / ancestry）

- `origin/beta` = `761754c634c929b52eb19309368e17554f4eeb72`。
- `origin/feat/executor-telemetry-colab-20261218` = `f9b2616370884f1d910c66a646702e64de54801e`。
- 用户所述 `8a28058` 实际是 `origin/fix/merge-colab-after-fork-20261218` 的合并提交（标题含 `Merge feat/executor-telemetry-colab-20261218 (f9b2616) into fork integration`）。
- `git merge-base --is-ancestor f9b2616 origin/beta` 返回 `rc=0`，即实际 `origin/beta` 已包含 `f9b2616`；未重复创建既有 producer。
- 现存 producer 已覆盖嵌套 `telemetry` 解析、`load`/`mem_pct` 投影、optional `telemetry` 快照、读侧 stale 判定、`health_ok`/`max` 等字段。发现缺口：未知 `sessions.active` 在 `provider_status.normalize_backend` 与卡片投影中被兜底为 `0`；旧 provider-status 文档缺少 telemetry 扩展时卡片也不显式投影缺失观测。

## 本次缺口修复

- `harness/provider_status.py`
  - `normalize_backend` 保留缺失 `sessions.active` 为 `null`（no_data），显式 `0` 仍原样保留。
  - `resident_readiness.real_session` 对缺失 active 返回 `null`（未知），显式 0 仍为 `false`。
- `harness/admin_pools.py`
  - `build_card` 保留 `sessions.active/max` 的 `null`，不再把缺失值折算成 `0`。
  - `_card_from_backend` 对旧文档缺失 `telemetry` 时显式投影 `source=missing` 的缺失视图（所有数值 null，读侧 stale_reason=missing）。
- 回归测试更新/补充：
  - `tests/test_colab_provider_status_20261216.py`：探活失败/回退路径断言 active 为 `null`（非 0）。
  - `tests/test_executor_telemetry_colab_20261218.py`：新增缺失 sessions 显式 no_data/null、显式 0 保留、旧文档缺失 telemetry 投影等用例。

## 测试

```text
$ python -m pytest -q tests/test_executor_telemetry_colab_20261218.py tests/test_colab_provider_status_20261216.py
.........................                                                [100%]
25 passed in 8.01s
```

```text
$ python -m pytest -q tests/test_executor_telemetry_colab_20261218.py tests/test_colab_provider_status_20261216.py tests/test_kaggle_provider_sessions_max_20261215.py tests/test_plug_admin_ui.py tests/test_admin_leased_pools.py tests/test_console_lease_list_20261214.py tests/test_lease_no_reclaim_record_times_20261215.py tests/test_rotation_rescue.py
........................................................................ [ 54%]
.............................................................            [100%]
133 passed in 18.98s
```

## 真实 smoke（producer 一轮）

覆盖改动模块：`harness/provider_status.py`（真实发布 `provider-status/colab.json`）与 `harness/admin_pools.py`（真实读取快照并生成卡片 telemetry 视图）；同时经真实本地 HTTP `/v1/health` 调用 `serve_client.bridge_health`，无注入假探针、无凭据输出。

命令：

```bash
cd /tmp/lane-executor-telemetry-colab-producer-20261218/colab-lab.kUOm4C
python /tmp/lane-executor-telemetry-colab-producer-20261218/smoke_producer.py
```

原始脱敏输出（rc 由 shell 单独捕获）：

```json
{"admin_card": {"health_ok": true, "sessions": {"active": 2, "max": 4}, "telemetry_complete": true, "telemetry_mem_pct": 60.0, "telemetry_source": "measured", "telemetry_stale": false}, "backend": {"health_ok": true, "instance_id": "lease-smoke-1", "lease_role": "active", "load": 0.0, "mem_pct": 60.0, "name": "colab-smoke", "sessions": {"active": 2, "max": 4}, "state": "active", "telemetry": {"acp_sessions": 2, "backend": "colab-smoke", "captured_at_ms": 1797535547403, "load1": 0.0, "mem_avail_mb": 400, "mem_total_mb": 1000, "source": "measured", "synthetic": false}}, "cmd": "python smoke_producer.py", "http_probe": [["GET", "/v1/health"]], "provider_status_file": "provider-status/colab.json", "publish_error": "", "rc": 0, "updated_at": 1797535547}
```

```text
SMOKE_RC=0
```

## 新问题（new issues）

无。
