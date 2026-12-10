# SCHED-P01：预算优先级统一（调度设计 §4.1）

- 日期：2026-12-03（UTC）
- 分支：`feat/sched-budget-priority-20261203`（自 `origin/main` @ `93d7de8` 切出；`--filter=tree:0` + sparse，排除 `data/*`，未用 `blob:none`）
- 代码提交：`c19a0a1806adde8907633b596c49300518eda79d`
- 范围：只推本分支，未合入 `main`

## 1. 问题：两套额度并存、生效优先级未统一

L2FIX4 的每 tick 动态推导会给出 `starts_per_account`（N=6/floor=3 时为 12，floor=5
时为 20），而 `survival-tiers.py` 又把动态分档周限写回
`~/.config/colab-lab/rotation.json` 的 per-account `budget`（`max_hours_7d` /
`max_hours_24h` / `max_starts_24h`）。

旧实现里，只要账号写了 `max_starts_24h` 就判为 `budget_starts_explicit=True`，
推导值被**整段跳过**（`apply_budget_allocation` 原样返回配置值）。于是“推导”与
“分档”谁也没约束谁——分档若高于可持续产能，池子会被算成比实测寿命撑得住的
更多常驻；分档若低于推导，推导又不生效。实际优先级没有统一口径。

## 2. 设计：有效 starts = min(推导, 分档)

`harness/rotation.py:apply_budget_allocation` 改为“取小”口径，并抽出纯函数
`effective_starts_cap(derived, tier)`：

| 场景 | 有效 `max_starts_24h` |
| --- | --- |
| 无分档配置（`starts_explicit=False`） | 直接用推导值（**行为不变**） |
| 有分档且分档 < 推导 | 取分档（手动/档位优先） |
| 有分档且推导 < 分档 | 取推导（按实测寿命兜住可持续性） |
| `allocation is None`（如 N=0） | 原样返回配置值 |

小时预算（`max_hours_24h` / `max_hours_7d`）始终取分档/配置值，从不被推导覆盖。

**与既有裁决（2026-12-02 14:24）的关系**：该裁决的两条主张——(a) starts 按实际
账号数动态推导、N 变即重算；(b) 小时预算是 runtime 时长、按手动配置优先——
都原样保留。(b) 不受影响；(a) 仍在每次重算时计算。本改动只是把“分档”由“整段
旁路推导”改为“与推导取小”，使两套额度互相约束（这正是 §4.1 要求的统一）。
分档作为硬上限的意义保留：推导**不会**把有效额度抬到分档之上；只有在推导更保守
时才压低配置值，方向始终是“更可持续、更安全”。

## 3. capacity 状态块新增字段

`RotationController.tick` 组装 `self._capacity` 时新增（写入 `rotation.json`
状态文件的 `capacity` 块）：

| 字段 | 含义 |
| --- | --- |
| `per_account_limits` | `{slug: {starts, hours_24h, hours_7d}}`，每账号**有效**上限（min 后） |
| `effective_starts_total` | Σ 有效 starts/天（仅启用账号） |
| `median_lifetime_s` / `median_lifetime_source` / `median_lifetime_samples` | 24h 滚动实测**中位**寿命及其来源/样本数（不足回退 `5215.6s` 并标 `fallback`） |
| `sustainable_floor` | `floor(Σ有效 starts × 中位寿命h ÷ 24)`，可持续常驻估算（整数） |
| `sustainable_floor_exact` | 同一估算的浮点值 |

可持续 floor 公式（新增纯函数 `rotation.estimate_sustainable_floor`）：

```
sustainable = Σ(effective_starts_24h) × (median_lifetime_s / 3600) / 24
```

含义：每账号每天 `starts` 次启动，每次换来一条寿命 ≈ 中位寿命的租约；
`Σ starts × 寿命h` 是每天折合的租约小时数，除以 24h 即平均可同时服务的条数。

示例（N=6、寿命回退 5215.6s=1.4488h）：
- 默认推导 12/账号 → `Σ=72` → `sustainable≈4.346` → `floor=4` ≥ min_serving 3，不告警；
- 全部账号分档压到 8 → `Σ=48` → `sustainable≈2.898` → `floor=2` < 3，产告警。

## 4. 可持续 floor 告警

`capacity` 组装完成后，若 `sustainable_floor_exact < min_serving`（严格小于），
调用 `_record_alert("sustainable_floor_low", ...)` 写一条告警事件（带
`sustainable_floor`、`min_serving` 字段）。该 kind 已加入
`ALERT_REPEAT_LIMITED_KINDS`，同一根因 900s 窗口内只报一次，避免刷屏。
**只告警，不自动修改 `min_serving`/floor**（容量决策仍按原 min_serving 补位）。

## 5. 改动文件

| 文件 | 改动 |
| --- | --- |
| `harness/rotation.py` | 新增 `effective_starts_cap`、`estimate_sustainable_floor`；`apply_budget_allocation` 改为 min 口径 |
| `harness/rotation_controller.py` | `_lifetime_samples` 抽出复用；新增 `_lifetime_median`；`_refresh_budget_allocation` 的 effective 字典改用 min；capacity 块新增上述字段；`sustainable_floor_low` 告警+限频 |
| `docs/LEASE-ROTATION.md` | 生效规则改为 min 口径，补充 capacity 字段与告警说明 |
| `tests/test_sched_budget_priority.py` | 新增 12 条单测 |

## 6. 测试

环境实测（隔离 clone，基于 `origin/main`）：

- 改动前基线：**25 failed / 893 passed**（25 条均为既有失败：缺
  `mcp_server_colab_exec` 的 `ModuleNotFoundError`，以及 `config`/`env_report`/
  `cpu_runner` 等环境相关断言；与任务口径的 “25 既有失败” 一致，pass 数偏高是
  执行端依赖更全所致）；
- 改动后全量：**25 failed / 905 passed**——失败数**未增加**（同为 25），新增 12
  条全部通过（893 → 905）；
- 失败集合与基线完全一致，**无任何 rotation/sched/budget 相关失败**；
- rotation 及相邻套件定向回归：355 passed（含新增 12 条）。

新增单测覆盖（需求 4 的三条用例 + 附加）：

1. `test_tier_smaller_than_derived_takes_tier`：分档 8 < 推导 12 → 取 8；小时取分档值；
2. `test_derived_smaller_than_tier_takes_derived`：推导 12 < 分档 30 → 取 12；
3. `test_no_tier_config_behaviour_unchanged`：无分档 → starts 走推导、小时不变；
4. `test_no_allocation_returns_base_unchanged`：无推导结果 → 原样返回；
5. `test_helper_min_semantics`：`effective_starts_cap` 边界；
6. `SustainableFloorMathTest`：可持续 floor 公式、分档压低、退化输入；
7. `CapacityStatusTest`：capacity 写入 per_account_limits/median/sustainable；
8. `SustainableFloorAlertTest`：可持续 < min_serving 时产 `sustainable_floor_low`
   且不自动改 floor；达标时不告警。

## 7. 交付与自证

- 分支：`feat/sched-budget-priority-20261203`，基线 `origin/main` @ `93d7de8`。
- 代码提交：`c19a0a1806adde8907633b596c49300518eda79d`；本报告作为其后单独
  doc 提交追加，分支最终头即该报告 commit。
- 推送后以 `git ls-remote origin feat/sched-budget-priority-20261203` 校验分支头
  与本地 `HEAD` 一致（见交付说明中的实机输出）。只推本分支，未 push/合入 `main`。

### 并发隔离说明

实施期间，共享工作目录 `/work/colab-lab` 被另一并发任务切到
`nonce-claim-20261202` 并提交（`92cf0c2`，仅涉 claim/kaggle 等无关文件）。为避免
串扰，本次在隔离 clone `/work/colab-lab-p01` 内基于 `origin/main` 重建分支并提交/
推送，原共享目录已恢复为并发任务离开时的干净状态（未改动其提交内容）。

SCHED-P01-DONE
