# SCHED-REGION-AWARE — 按地区实际运行时长优化 Colab 调度层（2026-12-10）

## 0. Gate0 / 范围

- Gate0 只读检查：`hostname=72cb0069a267`（不是 `hcss-ecs-47d5`），`/work` 存在且可写 → 不 BLOCKED。
- branch-only：从当前 `origin/main`（`68f983e`）切 `fix/sched-region-aware-20261210`；只改调度纯决策层、控制器状态与单测/报告。
- 未部署、未重启、未改生产配置/凭据；未碰 bridge、Kaggle、ModelScope。
- 合入 lane 期间 `origin/main` 由 `9cfdfea` 前移到 `68f983e`（okx hygiene 合入），本分支已重放到当前 main 基线。

## 1. 地区存活数据引用

数据由任务方给出并标注“已核实”（2026-12-08/09 实测），实现里按此口径落常量与注释：

| 样本 | 中位寿命 | >1h 存活率 | 调度口径 |
| --- | ---: | ---: | --- |
| 美国 `use/usc/usw` | 1510s（约 25min） | 41% | 短命地区，选号降权 |
| 非美国 | 11660s（约 3.2h） | 88% | 长寿地区，优先 |
| `euw4` | — | 22/22 >1h | 最优地区，最高优先级 |
| `probe_failed_4x` (n=115) | p5=1225s / p50=1309s / p75=1599s；1200–1500s 占 66% | — | 与既有 `SHORT_LIVED_S=1800s` 熔断一致 |

仓库内可交叉引用的背景：`docs/LEASE-ROTATION.md:380` 记录 `probe_failed_4x` 死亡确认与事件接线问题；`harness/rotation.py` 原有 `SHORT_LIVED_S=1800` / `short_lived_backoff()` 就是针对这组 20–30 分钟死亡模式。本次不改这些阈值，只在**地区维度**增加事后偏好。

免费 Colab 分配不支持地区参数，地区只能在 `create()` 后从租约 `endpoint` 的 `m-s-<region>` 前缀读回（例：`m-s-usc1c1-…` → `usc`，`m-s-use1d10-…` → `use`，`m-s-euw4-…` → `euw4`）。

## 2. 两个前置问题的核实结论

### 2.1 被拒分配是否计入 CreateLease 预算：**不计入**

代码路径（`harness/rotation_controller.py`，`origin/main` 已含 #37 修复）：

1. `_create_with_short_retry()` 发现 `remaining_s < short_remaining_threshold_s` 时，把 lease_id 写进持久化的 `_short_claim_leases`，调 `mgr.stop(..., force_unassign=True)` 释放，然后返回 `None`。
2. `_execute_one()` 仅在 `rec is not None` 时执行 `ledger.record_start(now)`；因此被拒认领不增加账号 `starts_24h`。
3. `_creates_last_hour()` 按租约 `created` 统计近 1h 创建数，但显式跳过 `_short_claim_leases` 中的 id；全局 `max_creates_per_hour` 熔断复用同一口径。
4. `_short_claim_leases` 随状态文件持久化，保留窗口 2h、上限 512 条，覆盖 1h 统计窗口；重启后不会把被拒认领算回 creates。

注意：被拒租约在 lease store 里仍留下 `created` 记录，但由 id 白名单确定性地剔除，不影响预算与速率熔断。本 lane 未改动这套口径。

### 2.2 unassign → 再分配有无冷却/惩罚：**有冷却；外部惩罚不可直接观测，按“有风险”保守处理**

1. 短命认领被拒后写 `_short_claim_backoff[account] = now + short_claim_backoff_s`（默认 900s，`rotation.json` 可覆盖），暴露为 `AccountView.short_claim_backoff_until`；`rot._eligibility()` 在 `> now` 期间排除该账号，`_pick_short_retry_account()` 也把它加入 excluded。截止时间**恰好等于 now** 即放行（半开区间）。该状态持久化。
2. 死亡/短命熔断均保留且未绕过：`DEATH_BACKOFF_S=120`、`SHORT_LIVED_S=1800`、`short_lived_backoff()` 档位 120→600→1800→7200、`max_creates_per_hour`、`budget_safety_factor`。
3. 文档侧（`docs/EXECUTOR.md`、`docs/ADMIN.md`）明确 `force_unassign` 可能把免费账号推进 412/惩罚态；这类外部惩罚没有生产可观测口径，因此本次**不因地区本身触发 unassign 或额外 create**。

### 2.3 由此确定的决策

采用**降权/延迟重试**，不采用立即 unassign：

- 美区（短命）：保留当前租约，只把该账号写入地区观察状态，后续 tick 的 `pick_account` 排序降权；若该租约随后按既有短 TTL/死亡规则被处理，原退避照常生效。
- 非美/euw4（长寿）：优先保留；不新增任何 unassign 路径。

## 3. 实现方案

### `harness/rotation.py`（纯决策层）

- 新增 `parse_lease_region(endpoint)`：从 `m-s-<region>` 解析规范地区；按 `euw4 → usc/use/usw → us* → eu*` 顺序匹配，避免 `use1d10` 被 `us` 抢先归类；解析失败返回空串。
- 新增 `region_survival_class()` / `region_preference_rank()`：
  - `preferred` = `euw4`（rank 0）
  - `long` = 其他 `eu*`（rank 1）
  - `unknown` = 无地区数据（rank 2，排在美区之前，避免误伤）
  - `short` = `use/usc/usw/us*`（rank 3）
- `LeaseView` 增加 `region`；`AccountView` 增加 `region`/`region_class`。
- `pick_account()` 在 **tier 门控之后**加入地区名次作为排序键；资格、预算、`_eligibility()`、冷却和 `max_creates_per_hour` 完全不变。地区只改“谁先被选”，不改“能不能选”。

### `harness/rotation_controller.py`（执行/状态层）

- `create()` 成功后立刻调用 `_observe_lease_region(rec, now)`：读 endpoint 地区，写持久化 `_region_hints[slug]`（上限 512，按时间裁剪），追加到 `last_plan.region_aware`；美区额外发 `region_short_lived_claim` 告警。
- `_lease_views()` 把 endpoint 解析结果填进 `LeaseView.region`；`_account_views()` 合并持久化观察与租约记录推导（以时间较新者为准）写入 `AccountView`。
- 新增状态键 `region_hints`（load / tick state / snapshot 三处），持久化里的 `class` 不信任，加载时按当前规则重算。
- 地区偏好**不调用** `mgr.stop()`/unassign，也不产生第二次 `create()`；短 TTL 拒绝仍走原 `_create_with_short_retry()` 逻辑。

## 4. 测试结果

新增 `tests/test_sched_region_aware_20261210.py`（8 个用例）：

1. endpoint 解析：`usc/use/usw/euw4/eu-other/未知`、带 scheme/path、空值。
2. 分类与名次：`preferred < long < unknown < short`。
3. 选号分支：euw4 胜出；排除 euw4 后未知区先于美区；只剩美区时仍可选（降权≠拉黑）。
4. 边界不绕过：预算耗尽的 euw4 不被选；T4 的 euw4 被 tier 门控排除；退避 `until > now` 排除、`until == now` 放行。
5. `_lease_views` / `_account_views` 从 endpoint 填充地区，持久化观察优先级正确。
6. 美区 create 后：只有 1 次 create、0 次 stop/unassign；告警与 `region_aware` 记录正确；该租约仍计 1 次成功创建、0 次被拒。
7. 被拒认领：不计入 `_creates_last_hour`，计入 `_rejected_claims_last_hour`，退避 60s 边界（59s 阻塞 / 60s 放行）。
8. `region_hints` 状态持久化与分类重算。

执行命令与结果：

```text
python -m py_compile harness/rotation.py harness/rotation_controller.py   # COMPILE_OK
python -m pytest -q tests/test_rotation.py tests/test_rotation_controller.py \
  tests/test_sched_budget_priority.py tests/test_budget_calibration_20261209.py \
  tests/test_sched_region_aware_20261210.py tests/test_okx_disk_hygiene.py
252 passed, 6 subtests passed in 5.26s
```

全量套件在一台缺 `mcp_server_colab_exec` 的执行环境上为 `1621 passed, 25 failed`；失败集中在 auth/login/remote_runner/env_report 等缺依赖用例。用 `origin/main` 的 detached worktree 复核其中一个失败用例（`test_install_patches_both_modules`）同样 `ModuleNotFoundError: mcp_server_colab_exec`，确认与本 lane 改动无关。

## 5. 交付边界

- 本 lane 只做到：本地实现 + 单测 + 报告 + 推 `fix/sched-region-aware-20261210` 分支。
- 不推 main、不部署、不重启、不改生产配置/凭据；后续合入、CNB 构建、控制面拉镜像由合入 lane 负责。
