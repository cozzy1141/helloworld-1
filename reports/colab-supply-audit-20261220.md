# Colab 补台/供给闭环审计（CHECKPOINT）

- 任务：`COLAB-SUPPLY-AUDIT-DONE` / lane `d8a8465c`
- 分支：`fix/colab-supply-audit-20261220`
- 合并目标：`beta`（本报告分支不合并）
- 状态：调查进行中（checkpoint，30 分钟内先推分支）

## Gate0

- `/work` 存在（`/work/bridge`、`/work/colab-lab`），lease `lease-cred-prod-20261214`，未过期。
- hostname `3b8378512014` ≠ `hcss-ecs-47d5`。
- 可用磁盘约 101G（> 20G）。
- 隔离目录：`/work/bridge-supply-audit-d8a8465c`；session tmp：`/tmp/lane-d8a8465c`。
- 克隆经 broker `insteadOf` 重写到 `code.stickland.top`，非匿名克隆。

## 已确认的代码事实（file:line）

| 主题 | 证据 |
| --- | --- |
| 目标台数不是独立水位，而是由启用账号数 N 推导 | `harness/rotation.py:621` `derive_min_serving`，`:649` `effective_min_serving`：N<=3→2，N>=4→ceil(N/2)，上限 N-1；`harness/rotation_controller.py:3409` 传 `pool.min_serving` |
| 服务上限 | `harness/rotation.py:656` `max_serving` = N-1 |
| 补台动作 | `harness/rotation.py:1981` `_capacity_actions`；`:2655` `_pool_scale_out`；`:2473` `_pool_replace_dead` |
| 全局创建速率 | `harness/rotation.py:218` `DEFAULT_MAX_CREATES_PER_HOUR=8`；`:1760` `_apply_create_rate_limit`（只限 warm/pool，active 接班豁免） |
| 创建错峰 | `harness/rotation.py:223` `DEFAULT_CREATE_STAGGER_S=1800`；`:374` 文档 |
| 并行 bring-up | `harness/rotation.py:308` `DEFAULT_MAX_PARALLEL_BRINGUPS=2`；`:304` grace 120s；`:2034-2039` |
| 短命/死亡退避 | `harness/rotation.py:127` `DEATH_BACKOFF_S=120`；`:135-144` 短命退避 120/600/1800/7200，连续 3 次休息 >=7200；`:93` 短认领退避 900 |
| 控制器退避表 | `harness/rotation_controller.py:231` `BACKOFF_SCHEDULE_S=(60,120,240,480,900)` |
| 503 判定 | `harness/rotation_controller.py:462` 503/空响应/拒连都算“不可达”；`:3893` 不可达权重 0；`harness/rotation.py:888` `serviceable_leases` 排除不可达 |
| 账号元数据/池 | `harness/scheduler.py:30` `DEFAULT_STATE=config.config_dir()/state.json`；`:238` `accounts()`；`docs/LEASE-ROTATION.md:46`（state.json accounts + vault colab/account/<slug>） |

## 首轮 probe（真实执行，节选）

命令：`PYTHONPATH=/work/colab-lab/harness python3 probe_supply.py`（合成账号/租约，无网络无凭据）

```
N= 3 derive_min_serving=2 max_serving=2 effective_min_serving=2
N= 6 derive_min_serving=3 max_serving=5 effective_min_serving=3
N= 2 derive_min_serving=1 max_serving=1 effective_min_serving=1

total wipe N=6, no leases -> ['CreateLease:active'] (bootstrap first lease)
total wipe + active STARTING fresh -> [] (active 仍在 bootstrap)
active STARTING aged 121s -> ['CreateLease:warm']
two STARTING leases -> [] (parallel cap 2)
creates_last_hour=8 -> ['Alert:create_rate_limited']
503/unreachable active -> ['CreateLease:warm']（只补 warm，不替换 active）
pool lost, no STARTING -> ['UnassignLease', 'CreateLease:pool']
pool lost, one STARTING -> ['UnassignLease']（补台被 STARTING 挡住）
```

## 待完成

- 假设表与逐项 UNKNOWN 标注
- 先失败验收脚本草稿及失败输出
- 相关测试真跑结果
- 新问题 / 结算（纯调查，无冒烟）
