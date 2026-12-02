# ROOTFIX-L2FIX4：starts 预算按账号数动态调配

日期：2026-12-02 · 分支 `rootfix-l2fix4-20261202`（基于 `b6e0aa1`）· 状态：完成

## 1. 问题：固定 8 次/账号/天 数学上撑不住 `min_serving=3`

L2FIX3 为了让池子在连续回收中活下来，把每账号 starts 预算从 3 提到 8
（6 账号 × 8 = 48/天）。但需要的启动速率与账号数无关，只由 floor 和
平均寿命决定：

```
需要 starts/天 = floor × 24h ÷ 平均寿命h = 3 × 24 ÷ 1.4488 = 49.70
实际供给       = 6 × 8 = 48.00
可持续常驻     = 48 × 1.4488 ÷ 24 = 2.898 条   ← 少于 floor=3
```

也就是说固定 8 是**用账号数量赌 floor**：账号多了白占配额，账号少了直接
不够。用户 2026-12-02 14:24 的裁决是：不要拍固定数字，让额度**按实际账号
数推导**，账号增减时自动重算。

## 2. 公式与参数

```
每账号每日 starts = clamp(ceil(floor × 24 ÷ 均值寿命h × 安全系数 ÷ N), 8, 20)
```

| 项 | 取值 / 来源 |
| --- | --- |
| `N` | 实际账号数 = 手动映射 + 自动分配（`_account_views` 里按启用账号计数） |
| `floor` | 生效 `min_serving`：未配置时 N≤3 → 2，N≥4 → `ceil(N/2)`，上限 `N-1` |
| `均值寿命` | executor-events / 状态历史里 24h 内**异常死亡**样本的滚动均值；样本 <3 条回退 `5215.6s`（日志标 `source=fallback`） |
| `安全系数` | `budget_safety_factor`，默认 **1.45**（= L2FIX3「≥12 留 buffer」的口径）；N=6 时正好 12 |
| clamp | 下界 `8`（旧默认，任何号至少还能拉起后继）、上界 `20`（L2FIX3 扛 L5R3 突发的上界） |
| 量化 | 向上取整，但余数 < `0.05` 视为噪声：`12.0101 → 12`（不多占一个配额） |

`5215.6s` = L5R3 窗口 5 条确认死亡的实测均值（312 / 300 / 8333 / 5759 / 11374）。

参数都在 `harness/rotation.py` 常量里：`FALLBACK_MEAN_LIFETIME_S`、
`MIN_LIFETIME_SAMPLES`、`DEFAULT_BUDGET_SAFETY_FACTOR`、`STARTS_BUDGET_MIN/MAX`、
`STARTS_BUDGET_EPS`、`STARTS_BUDGET_DRIFT_RATIO`；安全系数可在
`rotation.json` 顶层用 `budget_safety_factor` 覆盖（非法/≤0 回退 1.45）。

### 2.1 生效规则（手动优先）

* 账号在 `rotation.json` 里**显式写了** `max_starts_24h` → 用手写值，推导值
  永不覆盖（`AccountConfig.budget_starts_explicit`）；
* 只写了小时预算（`max_hours_24h/7d`）或什么都没写 → starts 走推导，小时预算
  保持原值。原因：现有语义里 24h/7d 预算都是 **runtime 小时**，没有“7 天
  starts”这个口径，所以“周预算按日预算×7 同步”只对小时数成立（默认
  `24h / 168h = 24×7`，见 `DEFAULT_ACCOUNT_HOURS_7D`）；
* 自动映射的账号（`account-backends.json` 里 `source=auto`）不再拿模板里的
  死值 8，直接拿推导值。

每次重算记一行日志：

```
rotation starts budget allocated N=6 floor=3 mean_lifetime_s=5215.6
mean_lifetime_h=1.4488 source=fallback samples=0 safety=1.45
starts_per_account=12 total_starts_24h=72 reason=init
effective={'cozzy1141': 10, 'cozzy1147': 12, ...}
```

同样的内容写进状态文件：`budget_allocation`（N/floor/寿命/来源/样本数/
每账号值/总量/原因/时间）与 `effective_starts_budget`（每账号生效值）。

### 2.2 重算触发（不打断进行中的 bring-up）

| 触发 | reason |
| --- | --- |
| 首次推导 | `init` |
| 账号数 N 变化 | `accounts_changed`（**本 tick 立即生效**） |
| `min_serving`/floor 变化 | `floor_changed` |
| 寿命来源变化（回退 ↔ 实测） | `lifetime_source_changed` |
| 寿命均值漂移 > ±20% | `lifetime_drift` |
| 其余情况 | 复用上次结果（额度不抖） |

重算只替换“后续分配判定用的额度”，**不碰**任何 `STARTING/ACTIVE` 租约、
不重置退避、不改探活计数；`test_recompute_does_not_interrupt_bringup`
断言重算前后 `stop/release_runtime` 调用数为 0、进行中的 `starting` 租约
状态不变。

生命周期估计本身也做了工程约束：executor-events 只读尾部 512KB、按
(path,size,mtime) 缓存、只取 `dead_at` 在 24h 窗口内的异常死亡（计划内
断开不算，否则正常轮换的 window 截断会把均值抬高）；executor-events 与
状态历史按 `round(uptime/5s)` 去重，同一次死亡不投两票。

## 3. 推导结果对照表

平均寿命 5215.6s（1.4488h）、安全系数 1.45：

| N | floor | 每账号 starts | 24h 总量 | floor 需要 | 可持续常驻 | floor+1 需要 |
| --- | --- | --- | --- | --- | --- | --- |
| 3 | 2 | 16 | 48 | 33.13 | 2.898 | 49.70 ❌ |
| **4** | **2** | **12** | **48** | 33.13 | 2.898 | 49.70 ❌ |
| 5 | 3 | 15 | 75 | 49.70 | 4.527 | 66.26 ✅ |
| **6** | **3** | **12** | **72** | 49.70 | 4.346 | 66.26 ✅ |
| 7 | 4 | 14 | 98 | 66.26 | 5.916 | 82.83 ✅ |
| **8** | **4** | **12** | **96** | 66.26 | 5.795 | 82.83 ✅ |
| 10 | 5 | 12 | 120 | 82.83 | 7.244 | 99.39 ✅ |
| 12 | 6 | 12 | 144 | 99.39 | 8.693 | 115.96 ✅ |
| 20 | 10 | 12 | 240 | 165.66 | 14.488 | 182.16 ✅ |

读法：

* 每账号额度稳定在 12 附近（floor 与 N 同步涨，`floor/N ≈ 0.5`），**总量**
  随账号数线性放大（48 → 72 → 96）——这就是“按账号数调配”的实际效果；
* 奇数 N 的 `floor/N` 更高（5→15、7→14、9→14），偶数 N 都是 12；
* **N=4 是唯一 floor+1 养不起的一档**：(floor+1)/floor = 1.5 > 安全系数 1.45，
  N=6 (1.33) / N=8 (1.25) 都白送一条 buffer；
* 对比旧口径：6 账号 × 8 = 48/天 → 2.898 条，比 floor=3 差 1.7 starts/天；
  新口径 72/天 → 4.346 条，到 floor 只用 69% 额度。

## 4. L5R3 窗口回放（02:12–03:20Z，273 个 15s tick，5 次异常死亡）

命令：`python3 -m harness.rotation_replay`（或直接调 `replay_l5r3_dynamic(...)`）。

| 场景 | 每账号 cap | floor | 常驻 | `serviceable≥3` | 恢复时延 |
| --- | --- | --- | --- | --- | --- |
| 动态预算，稳态 3 条（默认） | 12 | 3 | 3 | **90.48%**（247/273） | 93–128s |
| 动态预算 + 1 条 buffer（预算允许） | 12 | 3 | 4 | **92.67%**（253/273） | 9/93–128s |
| `min_serving=4` → 推导 16 | 16 | 4 | 4 | **98.53%**（269/273） | 6–63s |
| `min_serving=5` → 推导 20（clamp 上限） | 20 | 5 | 5 | **100%**（273/273） | 3–14s |

对照：L2FIX3 固定 8 的同一窗口回放是 90.48%。**动态调配把预算从 48 提到
72，投影却没变**——这正好证明了两件事：

1. 在 floor=3、稳态 3 条常驻的前提下，**预算已经不是瓶颈**（L2FIX3 报告里
   “必须 ≥12/账号/天”的结论是对的，12 已满足）；回放里 90.48% 的下探
   全部来自 **floor 语义**：常驻就是 3 条，死一条就少一条，直到 bootstrap
   （90s）完成；
2. 预算真正买到的东西是 **buffer**：48/天养不起第 4 条（需 49.70），72/天
   养得起（需 66.26，用 92% 额度）——于是 projection 从 90.48% 抬到 92.67%。

### 4.1 没到 99% 的差额来源（点名到 tick）

L5R3 窗口里有一次**双死亡**：`02:47:37`（cozzy1148）+ `02:48:12`（cozzy1149），
间隔 **35s < 90s bootstrap**。要让 `serviceable` 在这一段不掉到 3 以下，必须
同时补两条 → 需要 `floor+2 = 5` 条常驻：

```
5 × 24 ÷ 1.4488 = 82.83 starts/天  →  82.83 ÷ 6 = 13.81 每账号/天 > 12
```

即：**默认 floor=3 的推导额度（12）买不起 floor+2**，这段 35s 双死在
floor=3 的配置下数学上不可覆盖（差额 13.81 − 12 = 1.81 starts/账号/天，
合计 10.86 starts/天）。它不是预算公式的偏差，而是“floor 与 N 的组合”问题：

* `min_serving=5`（N=6 时 `max_serving=5`，即峰值）→ 公式自动把额度抬到
  **20**（仍在上限 20 之内，不是破例调参）→ 5 条常驻吸收双死 → 回放 **100%**；
* `min_serving=4` → 额度 16 → 98.53%（双死那 63s 掉到 2）。

结论：**要让 L5R3 这类窗口 ≥99%，靠的是把 floor 提到 5，公式会自动跟着给
20/账号/天**；如果维持 floor=3，99% 不可达，投影就是 90.48%（稳态 3 条）
~92.67%（加 buffer）。

## 5. 测试

```bash
python3 -m pytest tests/test_rotation_l2fix4.py -q      # 29 passed
python3 -m pytest -q                                    # 与基线同一失败集
```

* 基线（`b6e0aa1`，改动前）：**822 passed / 25 failed**（25 个失败与本次
  无关：`test_admin_app`/`test_colab_auth`/`test_run_remote` 等缺可选依赖）。
* 改动后：**851 passed / 25 failed**，失败集与基线逐条相同
  （`diff` 后 0 差异），新增 29 个用例全绿。
* 相关子集（rotation / pool / executor_lease / admin_lease_routes）：365 passed。

新增 `tests/test_rotation_l2fix4.py` 覆盖：

| 用例 | 断言 |
| --- | --- |
| `test_n6_floor3_is_12` | N=6/floor=3 → 12，raw=12.0101 |
| `test_n4_n6_n8_table` | 4/6/8 → 12/12/12，总量 48/72/96；5→15、7→14 |
| `test_floor_derivation_matches_min_serving` | floor 派生与 `effective_min_serving` 同口径；显式覆盖受 N-1 约束；4→16、5→20 |
| `test_clamp_lower_bound` / `test_clamp_upper_bound` | 寿命极长 → 8；寿命极短 → 20 |
| `test_safety_factor_scales` | 1.0→9、1.45→12、1.8→15；0/NaN 回退 1.0 |
| `test_quantization_epsilon_avoids_overflow` | 12.01→12，12.2→13 |
| `test_fallback_mean_when_history_missing` | 0/-1/NaN/inf 寿命均回退 5215.6s |
| `test_lifetime_drift_threshold` | ±19% 不重算、±21% 重算、非法值算漂移 |
| `test_manual_starts_wins` / `test_weekly_budget_is_seven_days` | 手动值原样保留；小时预算不动；`7d = 24h×7` |
| `test_default_six_accounts_derive_12` | 视图、日志、状态文件三处都是 12 |
| `test_account_count_change_recomputes_immediately` | 4→5 账号：本 tick 生效，reason=`accounts_changed`，日志含 `N=5 floor=3 starts_per_account=15` |
| `test_no_recompute_without_change` | 无变化复用同一对象、不再刷日志 |
| `test_manual_starts_is_respected` | 手写 6 保留；其它账号 12 |
| `test_manual_hours_only_still_derives_starts` | 只写 8h/40h：小时保留、starts 推导 12 |
| `test_auto_mapped_account_uses_derived_value` | `source=auto` 的账号拿 12（不是 8） |
| `test_explicit_min_serving_drives_budget` | `min_serving=5`→20；改回派生 → `floor_changed`→12 |
| `test_lifetime_from_executor_events` | 3 条 1810s 样本 → `source=events`、clamp 20 |
| `test_fallback_logged_when_history_is_thin` | 1 条样本 → `source=fallback samples=1` |
| `test_lifetime_drift_recomputes` | 1.5× 漂移 → `lifetime_drift`，额度 12→8 |
| `test_small_lifetime_drift_keeps_allocation` | 1.1× 不重算 |
| `test_recompute_does_not_interrupt_bringup` | 重算后 `starting` 租约不变、无 stop/release |
| `test_dynamic_default_keeps_floor3_projection` | 动态 12 的投影 == L2FIX3 的 90.48% |
| `test_budget_is_capable_of_one_buffer_resident` | 72/天 ≥ floor+1 需要的 66.26 |
| `test_floor_plus_two_reaches_99_percent` | `min_serving=5` → cap 20、100%、min serviceable 3 |
| `test_projection_table_n4_n6_n8` | 表结构 + N=4 的 buffer 不可负担（如实断言） |
| `test_capacity_math_agrees_with_dynamic_budget` | 8/天 → 可持续 floor <3；12/天 → ≥4 |

## 6. 顺带修掉的坑

`resolve_account_configs`（自动映射）与 `_apply_primary_migration`（primary
换端口）都会**重建** `AccountConfig`，最初漏了 `budget_starts_explicit`，
导致"手写 starts 优先"在自动映射之后就丢了——表现是
`test_budget_warning_fires_once_per_crossing` 里手写的
`max_starts_24h=4` 被推导值 12 覆盖，预算预警不再触发。两处都已补上标记，
现有 365 条 rotation 相关用例全绿。

## 7. 改动清单

| 文件 | 内容 |
| --- | --- |
| `harness/rotation.py` | 推导常量 + `starts_budget_floor` / `derive_starts_budget` / `derive_budget_allocation` / `apply_budget_allocation` / `lifetime_drifted` + `BudgetAllocation` + `RotationConfig.budget_safety_factor` |
| `harness/rotation_controller.py` | `DEFAULT_ACCOUNT_*` 模板、`budget_starts_explicit`、寿命估计（`_events_uptimes` / `_lease_uptimes` / `_lifetime_estimate`）、`_refresh_budget_allocation`、`_effective_budget`、`_account_views` 先算 N 再出视图、`_capacity` 增加 `starts_per_account`/`starts_total_24h`、状态文件 `budget_allocation` + `effective_starts_budget` |
| `harness/rotation_replay.py` | `replay_l5r3_dynamic` / `dynamic_budget_allocation` / `budget_projection_table`、`ReplayResult.target`（固定按 `serviceable≥3` 口径报）、`_initial_leases(residents=)` |
| `tests/test_rotation_l2fix4.py` | 新增 29 个用例 |
| `docs/LEASE-ROTATION.md` | §3.1.1 增补「starts 预算按账号数动态调配」 |

## 8. 兼容性与边界

* **不改** L2FIX3 的 fast-path / 探活 / 退避逻辑，只在预算分配外面加一层推导；
* 没配 `budget_safety_factor` 的旧配置：默认 1.45，N=6 仍是 12；
* 手写 `max_starts_24h` 的账号行为完全不变（手动优先）；
* 只有小时预算的账号：小时数不变，只把 starts 从死值 8 换成推导值；
* `min_serving` 显式配置仍压过派生 floor（预算跟着显式 floor 走）；
* `N=0`（全停用）→ 推导为空，不写额度；
* 预算仍是 8..20 的**软**约束，422/429 反馈修正照旧。

## 9. 后续观察项

1. 寿命估计真正跑起来后（≥3 条 24h 样本），看 `source=events` 的均值落点；
   若实测均值明显短于 5215.6s，额度会自动上扬（上限 20），需要观察账号
   配额是否被打满。
2. `min_serving` 要不要按窗口压力动态抬（本次没做，只证明 floor=5 能到
   100%）：L5R3 这种 35s 双死在 floor=3 下确实无解。
3. N=4 的 buffer 缺口（1.5× > 1.45）：如果 4 账号是常态配置，可以考虑把安全
   系数提到 1.5，或让 floor+1 成为显式目标。
