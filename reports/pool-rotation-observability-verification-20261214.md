# 池子 2→1 遗留两项：资格可观测性 / 陈旧 failed 租约占号（COLAB-ROTATION-OBS-20261214）

Lane：`fix/colab-rotation-observability-20261214`
基线：`origin/beta 198cbe3`（Merge fix/kaggle-successor-leadtime-20261213）
隔离目录：`/work/colab-rotation-obs-20261214a/repo`
临时目录：`/tmp/lane-colab-rotation-obs/`
性质：**先核实**。两项主体修复已在 beta（`7288a3d` + 测试补强 `a4db4df`），
本次不重复改主体逻辑；只补上“一个账号同时卡多项时只看到第一项”“排除文案笼统
（近期失败窗口也写‘当前 active’）”这两个可观测性缺口，并补齐 ② 的状态机边界
测试。

## 1. 结论摘要

| # | 遗留问题 | beta 现状 | 本 lane |
| --- | --- | --- | --- |
| ① | `pick_account` 候选资格行被丢弃、未记日志，无法定位“为何无可用账号” | 已修复：`_log_eligibility` 逐账号输出 + 900s 限频（`7288a3d`） | 补强：候选行 `blockers` 逐项列出**全部**卡点；`exclude_reasons` 写真实排除原因；日志输出 `blockers=`/`blocker_items=` |
| ② | 陈旧 `failed` 租约永不释放，远端 runtime 永久占号 | 已修复：`_converge_terminal_leases`，restore + monitor 双入口（`7288a3d`） | 只补测试：`lost` 幂等、`stopped` 不越权；生产语义/阈值未改 |

`7288a3d`、`a4db4df` 均为 `origin/beta` 祖先（`git merge-base --is-ancestor` 已验），
基线已含两项主体修复，无回归。

## 2. ① 资格日志：beta 已有 + 本 lane 补强

### 2.1 beta 已有行为（核实）

- `rotation.pick_account` 每账号候选行含 `ok/reason/blocked_by/tier/
  tier_samples/probe_eligible/cooldown_until/backoff_until/
  death_backoff_until/short_claim_backoff_until/starts_24h/
  budget_starts_24h/hours_24h/budget_hours_24h/consecutive_failures`。
- 档位门控不再静默丢弃：回填 `ok=False`、`reason="档位门控：T4 仅探针级，
  不接班/不扩容"`、`blocked_by="tier"`（`harness/rotation.py:1481-1491`）。
- `RotationController._log_eligibility`（`harness/rotation_controller.py:3091`）
  在“有候选表 + 本轮无 `CreateLease` + 有 `min_serving_unmet`/`no_account`/
  `no_successor`/`pool_replace_no_account`/`pool_no_account` 告警”时逐账号输出；
  按（账号, ok, 去数字原因）签名 900s 限频，`suppressed` 计数可见；只写
  slug/backend，不写凭据；纯内存日志，不改决策/状态。

### 2.2 本 lane 补强（`a149c19`）

原实现一个账号只写**首个** blocker（`_eligibility` 按决策顺序 return 第一项）：
“冷却 + 退避 + 预算 + 槽位”同时成立时，线上只能看到冷却，容易误判为“等冷却
就好”。另外 `exclude` 集合里的账号一律写“当前 active，跳过”，包括近期失败
窗口/同账号已有 STARTING 的情况——“9 个号里 6 个看似空闲却查不到原因”的一部分
正来自这里。

改动（`harness/rotation.py` / `harness/rotation_controller.py`）：

- 新增 `_eligibility_blockers(...)`：与 `_eligibility` 同一判定口径，逐项返回
  `disabled` / `slot_held` / `cooldown:Ns` / `backoff:Ns` / `death_backoff:Ns` /
  `short_claim:Ns` / `min_interval:Ns` / `budget_starts:used/cap` /
  `budget_hours:24h=…,7d=…`；档位门控追加 `tier_gated:<tier>`。
  纯观测：不参与候选集合、排序或任何决策。
- `pick_account` 候选行新增 `blockers`；新增可选 `exclude_reasons` 参数，把
  “当前 active / 近期失败（warm 窗口内）/ 同账号已有 STARTING 租约 / 池成员
  刚失败（窗口内）”写进 `reason`，决策不变。
- 全部 `pick_account` 调用点（rotation 的 warm/active 接班、pool 补位/扩容）
  传入对应 `exclude_reasons`。
- `_log_eligibility` 每行输出 `blockers=a|b|…`，汇总行追加
  `blocker_items=cooldown=1,budget_starts=1,…` 维度计数。
- `budgets_enabled` 默认仍 false，预算开关/认领语义/排序均未改。

### 2.3 探针证据（真实 tick 流程，非单测桩）

用测试替身构造“primary 冷却+starts/hours 预算打顶、cozzy 启动退避+死亡冷却”，
`tick()` → `plan()` → `_log_eligibility` 实际输出：

```
rotation eligibility account=cozzy1141 backend=colab-b eligible=false reason=启动失败退避中：还剩 300 秒 blockers=backoff:300s|death_backoff:600s blocked_by=- tier=- tier_samples=- probe_eligible=false remaining_s=600 starts_24h=0/10 hours_24h=0.00/8.00 failures=0 cooldown_s=0 backoff_s=300 death_backoff_s=600 short_claim_s=0
rotation eligibility account=primary backend=colab-a eligible=false reason=冷却中：还剩 120 秒 blockers=cooldown:120s|budget_starts:50/10|budget_hours:24h=24.00/8.0,7d=24.00/40.0 blocked_by=- tier=- tier_samples=- probe_eligible=false remaining_s=120 starts_24h=50/10 hours_24h=24.00/8.00 failures=0 cooldown_s=120 backoff_s=0 death_backoff_s=0 short_claim_s=0
rotation eligibility stuck accounts=2 blocked=2 reasons=冷却中=1,启动失败退避中=1 blocker_items=backoff=1,budget_hours=1,budget_starts=1,cooldown=1,death_backoff=1
```

另用同一流程逐个验证六类单因阻塞均可落日志：冷却、启动失败退避、确认死亡
冷却、短命认领退避、预算耗尽（`starts_24h=50/12`）、槽位占用
（`reason=占用中：该号还有一个 runtime`）；档位门控已有 beta 测试断言
`blocked_by=tier` / `tier=T4`。凭这些行即可回答“为何无可用账号”。

## 3. ② 陈旧 failed 租约收敛（核实，不改语义）

`LeaseManager._converge_terminal_leases(now)`（`harness/executor_lease.py:3726`）：

- 入口：`restore()` 启动收敛一次 + monitor 每 tick；`_converging` 单飞防并发重复。
- 目标：`failed/lost`、未 `unassigned`、终态（`finished`，缺失回退 `created`）
  已超 `TERMINAL_CONVERGE_AFTER_S=900s`、同账号无 holding 租约
  （`HOLDING_STATUSES=starting/active/stopping`）。
- 成功：`unassigned=True`/`released_at`/`release_error=None`，日志
  `terminal_converge_released`；无 `endpoint` 记 `release_note="no_endpoint"`。
- 失败：`release_attempts+1`，`next_release_at=now+300s*2^(n-1)`（封顶 6h），
  最多 `TERMINAL_CONVERGE_MAX_ATTEMPTS=6` 次；到上限写
  `release_abandoned=True`+`unassigned=True` 并停止重试，保留 `release_error`。
- 同账号有 holding 租约时绝不 unassign（避免拔掉按 notebook hash 复用的新执行端）。
- 阈值：收敛常量保守（900s / 300s / 6h / 6 次），与 `rotation.json`
  `unassign_after_s`（默认 900s，**可配**，plan 路径沿用）对齐；本 lane 未改
  默认值、未新增生产配置项。

测试（beta 已有 + 本 lane 补齐）：`tests/test_executor_lease.py`
- 已有：成功释放、新鲜失败跳过、同账号 live 保护、无 endpoint、退避→放弃、
  `restore()` 一次性收敛；
- 本 lane 新增：`lost` 走同一路径且已收敛行不重复 unassign（幂等）、
  `stopped` 不归终态收敛管（仍由 plan 的 `unassign_after_s` 处理），
  锁定状态机边界，避免收敛越权。

## 4. 回测

代码树 = `198cbe3` + `a149c19`（本 lane 唯一代码提交）+ 本报告。

| 套件 | 结果 |
| --- | --- |
| 轮转/租约相关 20 个测试文件 | `843 passed, 31 subtests passed`（86.8s） |
| 其中 rotation/controller/tiers/executor_lease 4 文件 | `506 passed, 31 subtests passed` |
| 全量 `tests/` | `25 failed, 1952 passed, 8 skipped`（23min；失败与 beta 基线 `25 failed, 1945 passed` 逐条同名） |

`843` 相对 beta 基线 `836` 的 +7 即本 lane 新增用例（rotation 2、controller 1、
executor_lease 2 个方法，controller 测试类被继承时重复收集）。
全量 25 个失败与 beta 基线（`198cbe3`，未带宽改动时实测
`25 failed, 1945 passed`）**逐条同名**，全部是环境缺依赖类：
`mcp_server_colab_exec` 缺失（`test_colab_auth` / `test_login_*` /
`test_run_remote` / `test_remote_runner`）、`test_env_report` 主机断言、
`test_config` 干净环境断言、`test_admin_app` 可选依赖状态。
通过数 1945 → 1952 的 +7 即本 lane 新增用例；轮转/租约相关套件 0 失败，无新增失败。

## 5. Gate0 与合规

- Gate0 正面通过：租约宿主、`/work` 存在、staged 凭据
  `/work/gitcred-stage/.git-credentials`（store helper），`/work` 可用 98G（>20G）。
- 凭据 clone：`git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials' clone`；
  无匿名 clone 私仓、无 `--no-filter/--unshallow`、无批量 blob 比对、无 force push。
- 未重启生产、未改生产配置、未碰真实凭据值；`budgets_enabled` 默认关、预算不回写。
- 仅推 `fix/colab-rotation-observability-20261214`，不合 main/beta（由 supervisor 处理）。

COLAB-ROTATION-OBS-20261214-DONE
