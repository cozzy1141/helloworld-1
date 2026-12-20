# executor-telemetry.jsonl 大小/年龄轮转 + retention + 消费端兼容（EXECUTOR-TELEMETRY-ROTATION-DONE）

分支：`fix/executor-telemetry-rotation-20261220`（仅推此分支，未合 beta/main）。

## Gate0

- 宿主租约：`BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216`；hostname `de3778cb8c04`（仅作辅助，不单独作为沙箱证明）。
- `/work/colab-lab` 为 git 仓；`origin` 经全局 `insteadOf` 指向 `https://code.stickland.top/...` capability broker；未新增/改写 rewrite，未读取或输出凭据。
- `df -h /work` 可用约 `107G`（>= 20G）。
- 隔离工作目录：`/work/colab-telemetry1133`（独立 clone）；临时目录使用会话专属 `/tmp/.pi/agent/sessions/tmp/colab-telemetry1133.jXlPJD`；未使用共享 checkout。

## 根因与修复

- 根因：`harness/executor_telemetry.py` 的 `append_record/append_records` 只对 `executor-telemetry.jsonl` 持续 open("a")，无大小/年龄轮转与保留上限；生产端约 830B/s 持续增长（617MB）不收敛。
- 源码级修复（`harness/executor_telemetry.py`）：
  - 大小/年龄轮转：写入前检查当前文件大小与年龄（mtime 与首条记录时间较早者，避免连续追加刷新 mtime 导致年龄轮转失效）；超限即轮转。
  - 原子 rename：按 `.1 … .N` 降序移位并 `os.replace()` 同目录原子覆盖，无半截文件；轮转与追加在进程内锁内串行。
  - retention：保留 `max_backups` 份，超份裁剪；`0` 表示不保留备份。
  - 消费端兼容：`load_records()` 按旧->新读取 `.N … .1` + 当前文件，跳过坏行/缺失文件；CLI `show`/`validate` 同样读取备份，轮转边界不丢最近窗口。
  - 可配置：默认 `10 MiB / 5 份 / 24h`；env `COLAB_LAB_EXECUTOR_TELEMETRY_MAX_BYTES` / `COLAB_LAB_EXECUTOR_TELEMETRY_MAX_BACKUPS` / `COLAB_LAB_EXECUTOR_TELEMETRY_MAX_AGE_S`；CLI 支持 `--max-bytes` / `--max-backups` / `--max-age-s`；非法值回退默认。
- 回归测试：`tests/test_executor_telemetry_rotation_20261220.py` 覆盖失败验收、超限收敛、age 轮转、原子移位/retention/无临时残留、CLI env 轮转与消费者读备份。

## 先失败验收（无轮转原文不收敛）→ 转绿

修复前基线（旧实现，超限文件继续追加，无备份，不收敛）：

```json
{"baseline_before_bytes": 6660, "baseline_after_bytes": 6882, "over_limit_after": true, "backup_exists": false, "rc": 0}
```

修复前新增测试（4 failed）：

```text
4 failed in 0.13s
PYTEST_RC=1
```

修复后聚焦测试（转绿）：

```bash
python3 -m pytest -q tests/test_executor_telemetry_rotation_20261220.py tests/test_executor_telemetry_colab_20261218.py tests/test_executor_telemetry_colab_producer_20261218.py
```

```text
......................                                                   [100%]
22 passed in 3.44s
PYTEST_RC=0
```

## 真实 smoke（生产端 + 消费端模块小样本轮转）

覆盖模块：`harness/executor_lease.py`（真实 `LeaseManager.publish_provider_status(force=True)` 16 tick 产出）→ `harness/executor_telemetry.py`（真实轮转落盘）→ CLI `show`/`validate` 消费端；非仅 unit/build。

命令：

```bash
python3 /tmp/.pi/agent/sessions/tmp/colab-telemetry1133.jXlPJD/smoke.py /work/colab-telemetry1133 /tmp/.pi/agent/sessions/tmp/colab-telemetry1133.jXlPJD/run
```

原始脱敏输出：

```json
{"active_bytes": 1460, "api_load_count": 12, "cmd": "python smoke.py <repo> <tmp>", "consumer_count": 12, "consumer_valid": true, "files": ["executor-telemetry.jsonl", "executor-telemetry.jsonl.1", "executor-telemetry.jsonl.2"], "max_bytes": 1500, "module": "harness/executor_lease.py+executor_telemetry.py", "newest_observed_at_ms": 1800000015000, "publish_ticks": 16, "rc_emit": 0, "rc_show": 0, "rc_validate": 0, "within_limit": true}
```

```text
SMOKE_RC=0
```

## 新问题（new issues）

无。
