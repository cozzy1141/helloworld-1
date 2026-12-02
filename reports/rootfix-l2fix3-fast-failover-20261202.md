# ROOTFIX-L2FIX3：死亡快路径、跨账号补位、退避/配额分层与告警聚合

- 日期：2026-12-02
- 基线：`origin/main@2d9e779`
- 分支：`rootfix-l2fix3-20261202`
- 提交：`9be03d6`（核心修复）→ `065bc10`（回放+回归）→ `27b1fec`（死亡判定按“是否曾 READY”）
- 合并：`63fdaa1`（`--no-ff` 合入 `main`，已推送）
- 验收窗口：L5R3 `2026-12-02T02:12:00Z`–`03:20:00Z`（68 分钟）
- 约束遵守：未 `docker pull`、未重启容器、未杀任何生产租约；只改 `harness/rotation.py`、`harness/rotation_controller.py`、`harness/rotation_replay.py` 与相关测试/报告。

## 1. 结论先行

1. **912s 补位延迟的根因已消除。** 旧逻辑把“确认死亡”的账号按 `FAILED_LEASE_EXCLUDE_S=900s` 排除，且 `LOST/FAILED` 租约不立即释放；新逻辑确认死亡当 tick 释放、`DEATH_BACKOFF_S=120s`，补位不再等 900s。
2. **`bringup_failed failures=8 delay=900s` 的根因是“短命回收”被误记为“拉起失败”。** 旧逻辑用 `lifetime < lead_s(3600)` 判定 bring-up 失败；colab-c 活 312s/300s 是 READY 后被回收，却被记了 2 次，叠加其他回收累到 8 次。新逻辑按 **是否曾经 READY**（`started` 非空）区分：回收只压 120s，不累加 bring-up 次数。
3. **回放投影（重建 L5R3 窗口）：`serviceable≥3` = 247/273 = 90.48%**，较验收实测 58.4% 大幅恢复；补位时延 **93/96/99/104/128s（均值 104s，p95 128s）**，较 912s 缩短约 8.8 倍。
4. **99% 在 6 账号 × 8 starts/24h 下数学上不可达。** 实测寿命均值 5215.6s 时，维持 floor=3 需要 **49.70 starts/天**（8.28/账号/天），而 6×8 只供给 48/天，可持续 floor 仅 **2.898**。即使把自设等待全部清零，供给仍低于需求；窗口内 5 次死亡的突发速率更达到 **105.9 starts/天（17.6/账号/天）**。这不是靠再调等待能补上的缺口。
5. **告警窗口完整性已修。** `successor_failed` 不再被 `02:47:41` 的 pool promote 清窗；限频键按 `kind:backend/account/port` 区分；被抑制的告警只输出一条窗口汇总（`count=N`），不再每 31s 刷一行。

## 2. 根因（代码级）

### 2.1 死亡后 900s 才补位

- `rotation.recently_failed_accounts()` / `failed_account_is_recent()` 对所有 `LOST/FAILED` 统一套 `FAILED_LEASE_EXCLUDE_S=900s`。`account=cozzy1148` 在 02:47:37 死亡后，账号被压到 03:02:37，正好 912s。
- `_plan_rotation()` 中 `LOST/FAILED` 不产生 `UnassignLease`（只有 `STOPPED` 才走释放逻辑），死亡 runtime 占着账号槽位；`_pool_replace_dead()` 又要求池里没有 `STARTING` 才补位，死亡 + 拉起串行叠加。
- 02:28/02:43/02:48/03:03 的 `successor_failed` 是这个串行链路的重复表现，不是四个独立故障。

### 2.2 拉起失败与运行时回收混在同一计数器

`rotation_controller._update_bringup_backoff()` 旧逻辑：

```text
if lifetime >= lead_s:  # 才算 runtime 回收
    ...（旧版直接跳过，不设任何退避）
else:
    failures += 1; delay = BACKOFF_SCHEDULE_S[...]
```

`lead_s=3600s`。colab-c 的 312s、300s 两次生命周期都 `< 3600`，被当成拉起失败：`failures=2`；再叠加其他短命回收，最终 `failures=8, delay=900s`。**寿命短不等于拉起失败**，尤其在 Colab 会提前回收 runtime 的环境里。

### 2.3 单账号退避会拖住整个池

- `_capacity_actions()` 把“最近失败账号”整体排除，且 `STARTING` 被当作不可用；`max_parallel_bringups` 不存在，补位天然串行。
- `_plan_rotation()` 在 warm 处于 `STARTING` 时直接 `return`，哪怕它已卡了 10 分钟，也要等到 `lead_s` 才允许下一任；一个坏账号即可锁死池。
- `pick_account()` 的排序没有把“退避次数 / starts 压力”放在前面，配额紧的账号仍可能被反复选中。

### 2.4 告警限频被无关事件清窗 + 每行刷屏

- `Promote` 分支无条件 `_clear_alert_windows("successor_failed", ...)`。02:47:41 的 pool→active 只是容量接管，不是 successor 恢复，却把 02:43:31 刚建立的限频窗口清掉，导致 02:48:12 的 281s 内重复告警再次发出。
- `_alert_repeat_key()` 只用 `kind`，`lease_unreachable` 对 colab-a 的告警会把 colab-b 的同类告警一起静音。
- 被抑制的告警在每次触发时都写一行 `alert suppressed`，31s 节奏刷了 100 行。

## 3. 运行时寿命分布与容量数学

### 3.1 样本（L5R3 executor-events，5 条已确认死亡）

| 账号 | backend | 死亡时刻 (Z) | uptime (s) |
|---|---|---|---|
| cozzy1147 | colab-c | 02:28:21 | 312 |
| cozzy1147 | colab-c | 02:43:31 | 300 |
| cozzy1148 | colab-d | 02:47:37 | 8333 |
| cozzy1149 | colab-e | 02:48:12 | 5759 |
| cozzy1178 | colab-f | 03:03:39 | 11374 |

- n=5，min=300s，median=5759s，**mean=5215.6s（1.4488h）**，max=11374s。
- 样本是“坏窗口内死亡租约”的有偏样本；用它算的是**上界压力**，不是全天平均寿命。

### 3.2 维持 floor=3 需要多少 starts

```text
所需 starts/天 = floor / 平均寿命(h) × 24
              = 3 / 1.4488 × 24
              = 49.70 starts/天
每账号 = 49.70 / 6 = 8.28 starts/账号/天
```

6 账号 × 8 = **48 starts/天**，可持续服务数：

```text
可持续 floor = 48 × 1.4488 / 24 = 2.898 < 3
```

| 每账号 starts cap | 供给 starts/天 | 可持续 floor | 能否长期维持 ≥3 |
|---:|---:|---:|:---:|
| 3 | 18 | 1.087 | 否 |
| **8（当前）** | **48** | **2.898** | **否** |
| 10 | 60 | 3.622 | 是（无 buffer） |
| 12 | 72 | 4.346 | 是（可留 1 条 buffer） |
| 16 | 96 | 5.795 | 是 |
| 20 | 120 | 7.244 | 是 |

> 注：`DEFAULT_ACCOUNT_BUDGET.max_starts_24h=8` 是当前默认值；`cozzy1148` 在 24h 内已 7/8 次启动，`cozzy1147` 已 8/8，正是供给被耗尽的现场。

**L5R3 窗口的突发速率：**

```text
5 次死亡 / 68 分钟 × 1440 = 105.9 starts/天
每账号 = 17.6 starts/天
```

即使按均值算只差 1.7 starts/天，按窗口突发算缺口是 **57.9 starts/天**。因此：

- 8/账号/天：99% 不可达，回放 90.48% 是这套供给下的合理上限附近；
- 10/账号/天：可稳定 floor=3，但仍没有 buffer，单次死亡仍会出现一个 bootstrap 时长的下探；
- 12/账号/天：可稳定 floor=3 + 1 条 buffer；
- 要扛住 L5R3 级突发（17.6/账号/天），需 **18–20/账号/天**。

### 3.3 为什么“清零等待”仍到不了 99%

新逻辑已清零自设等待：`900s → 120s`、死亡当 tick 释放、并行 bring-up、跨账号补位。回放中 5 次死亡全部匹配、每次补位都在 **93–128s** 内完成（bootstrap 本身就是 60–120s）。剩余下探只来自一个物理事实：

> 稳态只有 3 条可服务租约，任何一条死亡都会让 `serviceable=2`，直到新租约 READY。

要把这段下探也吸收掉，必须常驻 **floor+1=4** 条可服务租约；那需要 `4/1.4488×24=66.28 starts/天=11.05/账号/天`。因此 99% 的必要条件不是“更快的等待逻辑”，而是 **starts 预算 ≥11/账号/天（稳态）或 ≥18/账号/天（突发）**。

## 4. 代码与参数变更

### `harness/rotation.py`

| 变更 | 旧 | 新 | 作用 |
|---|---|---|---|
| `DEATH_BACKOFF_S` | 无（复用 900） | **120s** | 确认死亡后的账号短冷却 |
| `DEFAULT_BRINGUP_GRACE_S` | 无（等 `lead_s=1h`） | **120s** | `STARTING` 超过 2 分钟视为卡住 |
| `DEFAULT_MAX_PARALLEL_BRINGUPS` | 无（串行） | **2** | 限制并行补位，避免打爆 starts |
| `LeaseView.death_confirmed` | 无 | 曾经 READY 后 `LOST/FAILED` | 区分“回收”与“拉起失败” |
| `failure_exclude_window()` | 固定 900s | `death_confirmed → 120s`，否则 900s | 死亡不再压 15 分钟 |
| `AccountView.death_backoff_until` | 无 | 新增 | 账号级短冷却 |
| `pick_account()` 排序 | 失败数/最后使用 | **(backoff_failures, starts 压力, consecutive_failures, last_used, slug)** | 退避/配额紧的账号自动让位 |
| `_capacity_actions()` | 全池串行、`STARTING` 阻塞 | 并行 bring-up、卡住的 warm 不阻塞、`max_parallel_bringups` 限流 | 一个账号不拖死全池 |
| `_plan_rotation()` | warm `STARTING` 直接 return | 超过 `bringup_grace_s` 在别的账号并行拉 successor | 卡住 warm 不再锁 1 小时 |
| `LOST/FAILED` 释放 | 仅 `STOPPED` | 新鲜死亡（`≤max(unassign_after_s,120)`）**当 tick `UnassignLease`** | 释放槽位与补位同 tick |
| 历史 `LOST` 行 | 可能反复触发 | 只在新鲜窗口内释放/退避 | 重启不误杀、不重复压账号 |
| plan 短路 | 任何 action 都 return | 仅 `UnassignLease` 不阻塞补位 | 先释放再补位可同一 tick |

`rotation.json` 新增可选键（缺省即默认值，旧配置无需迁移）：

```json
{
  "bringup_grace_s": 120,
  "max_parallel_bringups": 2
}
```

### `harness/rotation_controller.py`

| 变更 | 说明 |
|---|---|
| `_update_bringup_backoff()` | 两套退避：**从未 READY** → 指数 `60/120/240/480/900s`；**曾经 READY 后死亡** → `_death_backoff=120s`，不累加 bring-up 次数 |
| `_lease_views()` | `death_confirmed = started 非空 且 status∈{failed,lost}`；`starting` 期间重启的 `lost(started=None)` 仍算拉起失败 |
| `_death_backoff` | 新增并持久化到 state（`death_backoff`），过期自动清理 |
| `_clear_alert_windows(*kinds)` | 支持精确 kind 与 `kind:discriminator`；清窗时对抑制计数输出一条汇总 |
| `_alert_repeat_key()` | `kind:backend|account|port` 区分，不同 backend 不再互相静音 |
| `_record_alert()` | 抑制期间只累加 `_alert_suppressed[count]`，不写逐行日志；窗口结束输出 `alert suppressed summary ... count=N` |
| `Promote` 清窗 | **只有被 promote 的租约 role=warm 才清** `successor_failed/successor_stuck`；pool→active 是容量接管，不清 |
| `min_serving` 恢复 | 达到 floor 时清 `min_serving_unmet` |
| `lease_unreachable` 恢复 | 按 backend 清对应窗口 |

### `harness/executor_lease.py`

未改。`release_runtime()` 仍拒绝 `HOLDING_STATUSES`，快路径只对 `LOST/FAILED` 生效，不会释放仍在服务的 runtime。

## 5. 离线回放（核心证据）

脚本：`harness/rotation_replay.py`
命令：

```bash
python3 -m harness.rotation_replay
python3 -m pytest tests/test_rotation_l2fix3.py -q
```

### 5.1 方法

- 窗口 `02:12:00Z–03:20:00Z`，15s/tick，共 273 tick。
- 初始稳态 3 条可服务租约：1 ACTIVE + 1 WARM + 1 POOL（`min_serving=3` 的稳态就是 3；给 buffer 会高估新逻辑）。
- 5 次死亡按上表时间注入，`death_confirmed=True`；账号上若无对应租约，按事件标注的 role 杀当前同类租约（重建时间线，非原始日志）。
- bootstrap 固定 90s（证据 60–120s 取中）；不模拟池按负载伸缩、不模拟 session 排空。
- 账号 6 个，每账号 `max_starts_24h=8`，`lead_s=3600`。
- **未触碰任何生产租约。**

### 5.2 结果

| 指标 | L5R3 实测（旧逻辑） | 新逻辑回放 |
|---|---:|---:|
| serviceable≥3 比例 | 58.4%（59/101 样本） | **90.48%（247/273 tick）** |
| min serviceable | 有 2（甚至更低） | **2**（从未低于 2） |
| 补位时延 | 912s（02:47:37→03:02:37） | **93/96/99/104/128s，均值 104s，p95 128s** |
| death 事件匹配 | — | **5/5，unmatched=0** |
| creates / unassigns | 受 900s 阻塞 | **5 / 5** |

下探区间（serviceable=2）：5 段，每段约一个 bootstrap（93–128s），合计 26/273 tick。这与“稳态 3 条、死一条就少一条”的模型完全一致，不是新逻辑的额外等待。

### 5.3 敏感性

- `min_serving=4`：本窗口回放更差（86.8%），因为 8 starts 供给下会同时压出更多并发 bootstrap；**真正约束是 starts 预算，不是 floor 数字**。
- `starts_cap=10/12/16/18/20`：回放本身不受影响（68 分钟内未耗尽），但 24h 数学分别给出可持续 floor 3.62/4.35/5.80/6.52/7.24。
- 把 bootstrap 改到 60s 可把单段下探压到 ~60–75s，但 5 次死亡仍有约 7–9% 缺口；99% 仍需 buffer。

### 5.4 数据缺口（必须明示）

本机没有 L5R3 的原始 `executor-events` / rotation 日志（`~/.local/state/bridge` 只读挂载且该窗口文件不在本机）。回放使用验收报告中给出的 5 个 `uptime + 死亡时刻` 重建时间线，**不是原始日志逐行回放**。所有结论均标注此限制；若把原始日志放到 `harness/rotation_replay.py` 的适配器可读路径，可直接替换 `L5R3_DEATHS` 重跑，逻辑不变。

## 6. 告警行为验证

新增测试覆盖：

- 同因 `successor_failed` 900s 窗口内连续 5 次 → 只记 1 条告警 + `count=5` 汇总，抑制期间 **0 条 INFO 刷屏**；
- `min_serving_unmet` 清窗不影响 `successor_failed` 窗口；
- pool promote 不清 `successor_failed` 窗口，warm promote 才清；
- `lease_unreachable` 按 backend 独立限频，清 colab-a 不影响 colab-b；
- 汇总行格式：`rotation alert suppressed summary key=... count=N first=... last=... (window cleared)`，每个窗口仅一条。

## 7. 测试

```bash
# 新增回归
python3 -m pytest tests/test_rotation_l2fix3.py -q
# → 20 passed

# 轮转全量
python3 -m pytest tests/test_rotation.py tests/test_rotation_dual_lease.py \
  tests/test_rotation_rescue.py tests/test_pool_scaleout_optimizations.py \
  tests/test_rotation_executor_events.py tests/test_rotation_reachability.py \
  tests/test_rotation_controller.py tests/test_rotation_l2fix3.py -q
# → 273 passed in 8.15s

# 全仓
python3 -m pytest -q
# → 822 passed, 25 failed in 155.53s
```

**基线对比：** 基线为 **802 passed / 25 failed**；本次 **822 passed / 25 failed**。新增 20 个测试全部通过；25 个失败与基线**逐条一致**（`mcp_server_colab_exec` 未安装导致的 `ModuleNotFoundError`、`test_config` 环境默认值、`test_env_report` 主机字段等），无新增失败、无基线失败被“修绿”。

## 8. 部署与回滚

- 未执行 `docker pull` / 容器重启；由 supervisor 负责 colab-lab 容器重建，`~/.local/state/bridge` 仍为只读挂载。
- state 新增字段向后兼容：旧 state 无 `death_backoff` / `alert_suppressed` 时按空字典加载。
- `rotation.json` 不写新键也使用默认值（120s / 2）；若要更保守可把 `max_parallel_bringups` 设为 1（回到串行，仅保留快路径）。
- 回滚：`git revert 63fdaa1` 即可整体回退；单点回滚可把 `DEATH_BACKOFF_S` 调回 900、`max_parallel_bringups=1`，但不建议——会重新引入 912s 补位。

## 9. 建议的下一步（容量，不是代码）

1. **把 `max_starts_24h` 从 8 提到 10**：先稳定 floor=3（可持续 3.62），消除“配额耗尽→整池降级”。
2. 若要 99%，提到 **12**（floor 3 + 1 buffer）并保持 `min_serving=3`；若要扛 L5R3 级突发，提到 **18–20**。
3. 把 `cozzy1147` 这类 8/8 账号纳入 starts 压力告警（已有 `budget_warning`，阈值可提前到 cap-2）。
4. 在 supervisor 侧保留最近 24h executor-events 的只读副本，下次可直接用原始日志回放，替代重建时间线。

---

ROOTFIX-L2FIX3-DONE
