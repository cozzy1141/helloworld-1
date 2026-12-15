# Kaggle successor lead time × 5 槽 stagger 失效根因与修复（2026-12-15 06:25 批）

- 分支：`fix/kaggle-successor-lead-stagger-20261215`（基于 `beta/main` @ `6149093`；只推分支，不合 beta/main、不部署）
- marker：`KAGGLE-SUCCESSOR-LEAD-DONE`
- 隔离工作树：`/work/colab-kaggle-lead-0906/`；临时目录：`/tmp/lane-kaggle-lead-0906/`
- lane inbox：`~/.local/state/bridge/lane-inbox/kaggle-lead-0906/`

## 0. Gate0 证据

- `hostname=83cbdd4c7013`（≠ 控制面 `hcss-ecs-47d5`）；`/work` 存在且可写，可创建隔离目录。
- `df /work` 可用 **102G**（> 20G 拒绝线）。
- staged 凭据：`git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials'`；文件 0600 在位，未打印、未复制、未入库。
- 基线：`beta=main=6149093`（clone/开分支时）。push 前复核 `origin/beta` 前进到 `7837290`（仅 merge `a8caa21 fix(lease): persist workspace sync suppression state`，workspace-sync 抑制状态持久化，与本分支改动面不同）；本分支仍以 `6149093` 开出，留 merge lane 正常 rebase/merge。内部 `git fetch --filter=tree:0 origin refs/heads/beta`，未 `--all/--no-filter/--unshallow`，未懒取全量。

## 1. 根因（本批 06:25 drain）

扫描口径：2026-12-15 09:00，06:25 drain 的 5 台：successors 直到 **05:07–05:31** 才 push（lead ≈ **0.9h**，queue 167–191min），5 台 started/expires/drain 全同，agent 空闲缺口 ≈1.9h，零 stagger。

代码级三条原因（`harness/kaggle_lease.py`，改前）：

1. **lead 锚错在 `expires_at`**：`_start_lead_successors` 用 `remaining = expires_at - now`，而生产 `proactive_reclaim` 下前代在 `drain_at = started + 11h` 就离场（比 `expires_at` 早 1h）。窗口白算 1h，且 lead 下限 6h 与 margin 15min 的组合在 queue≈3h 时过早/过粗（6h 窗口在 5 槽满票时根本推不出去，见 2）。
2. **5 槽 live 占满 `max_concurrent=5` → lead 永远被吞成 0**：`_start_lead_successors` 先查 live 数，满则 `at_max_concurrent` 告警并 `continue`，直到前代自己 drain/退休才腾票；于是「lead 6h」实际退化为「drain 前 ≈queue 已过去后才 push」→ 本批 0.9h。没有任何机制在「前代无会话空闲但要等到 06:25 才走」时提前腾票。
3. **没有 pushed stagger 底线**：lead 窗口一开，5 个槽在同一/相邻 tick 连推（本批 24min 内 5 台），相位门又被 `expiry_override`（为保覆盖）放行 → 5 台 started/expires 全同，下一轮继续整批；`stagger` 的存在只体现在「等相位」，一旦覆盖告急就整批。

结论：不是单一参数问题，是**锚点（drain vs expires）+ 票数门（满票无可推）+ 推送串行化缺失（无 ≥30min 硬闸）**三者叠加。

## 2. 修复

### 2.1 `harness/kaggle_lease.py`

- **锚点**：新增 `_lead_anchor_at(rec)` → `drain_at`（缺字段回退 `expires_at - (session_max-drain_at)`）；`_start_lead_successors` / `_lead_urgent_expiry` / snapshot 全部改用该锚。
- **lead 公式（可配置）**：`lead = max(4h 下限, 近 7 天 queue_latency p95 + 1h margin)`，锚 drain_at。
  - `SUCCESSOR_LEAD_MIN_S = DEFAULT_SUCCESSOR_LEAD_S = 4h`，`DEFAULT_SUCCESSOR_LEAD_MARGIN_S = 1h`；
  - 配置面：`successor_lead_s / successor_lead_min_s / successor_lead_margin_s / successor_lead_adaptive`（账号文件 `lease` 节或 env）；写小于下限仍夹回 4h。
  - 现 queue≈3h → p95+1h=4h，即 **drain 前 ≥4h 必 push**；queue 涨到 5.4h → 自动变 6.4h（不被 queue 吃掉）。
- **票满交接（只在安全边界内）**：`_can_lead_handover`：`proactive_reclaim`（默认 **False**，语义不变）+ `successor_lead_handover`（默认 True，可关）+ 该槽实测会话数 `==0`（`None` 未知不动）+ 距上次 push ≥30min + 未 `skip_drain/desync` → 提前 `_retire(reason=lead_handover_drain)` 腾票，同 tick 在其空出的槽 push successor，并留 `lead_handover_at / lead_handover_prev_drain_at` 审计。`proactive_reclaim=False` 时**只告警、不动任何健康租约**。
- **5 槽 pushed 强制 stagger ≥30min**：新增 `_min_push_gap_detail` 硬闸，接入 `_stagger_gate` 的 `expiry_override` 与 `phase_due` 两条放行路径（reason=`min_push_gap`，写 `next_allowed_at/wait_s`）；`DEFAULT_STAGGER_MIN_PUSH_GAP_S=1800`，env `KAGGLE_STAGGER_MIN_PUSH_GAP_S`。
- **同波次阶梯**：`_lead_wave_pending`（同账号、锚相距 ≤2×min_gap、无 live successor 的 active）→ 触发窗口额外提前 `min_gap*(n-1)`，保证 5 个 successor 串行化后**每个仍 ≥4h**（本批 5 槽：13:17 起每 30min 一个，最后一个正好 drain-4h）。稳态错峰（波次=1）行为不变。
- **告警（state 可判）**：`_alert_lead_horizon` 在 `reconcile` 内（`_ensure_pool` 之后、publish 之前）执行：`0 < drain_at-now < 4h` 且同槽无 starting/live successor → `ALERT successor_lead_short reason=drain_horizon_no_successor`（每小时/槽抑制），并写 `lead_short / lead_short_horizon_s / successor_alert_reason`；snapshot 行新增 `drain_at / drain_in_s / in_lead_window / has_live_successor / lead_short / successor_alert_reason / lead_successor_at / lead_handover_at`，`successor_lead` 块新增 `anchor:"drain_at" / trigger / alert_horizon_s / handover`，`stagger` 块新增 `min_push_gap_s`。
- 告警失败（探针异常）只记 `_last_error=lead_horizon_alert_failed:<type>`，不影响租约主流程。

### 2.2 `harness/kaggle-accounts.json`

`lease` 节：`successor_lead_s=14400`、`successor_lead_min_s=14400`、`successor_lead_margin_s=3600`、`successor_lead_alert_horizon_s=14400`、`successor_lead_handover=true`、`stagger_min_push_gap_s=1800`（`successor_lead_adaptive/alert_s` 保留）。

### 2.3 语义保持

- `proactive_reclaim` 默认 False 未改；`test_lease_no_reclaim_record_times_20261215.py`（`KaggleLeaseConfig().proactive_reclaim is False`、健康租约默认不回收）保持绿。
- `max_concurrent=5` 未改（运维决定，非平台实证上限）。
- 相位门、`expiry_override`、`_desync`、coverage 去重（link ∪ account-level）语义保留；新增的只是「30min 硬闸 + 锚点 + 满票安全交接 + 4h 告警视野」。

### 2.4 `harness/kaggle_stagger_sim.py`

仿真器支持 `proactive_reclaim` / `lease_overrides`（默认仍 False）；`summarize` 验收项改为口径：`push_gap_floor`（相邻 push ≥30min，硬性）、`phase_cycle`（每槽平均周期 **不得快于** `(session+queue)`，5% 容差）、`min_online`、`no_same_tick_batch_push`；`phase_gap` 保留为诊断项（lead/覆盖 override 允许提前、不允许提频）。

## 3. 回测

### 3.1 基线（改动前，同工作树）

- `tests/test_kaggle_lease.py test_kaggle_stagger.py test_kaggle_stagger_sim.py test_kaggle_successor_link.py` → **140 passed in 214.97s**。
- 周边 `test_lease_no_reclaim_record_times_20261215.py test_lease_params.py test_kaggle_successor_link.py test_rotation.py test_rotation_controller.py` → **385 passed, 8 subtests in 37.03s**。
- 无预存在失败。

### 3.2 改动后

`pytest tests/test_kaggle_lease.py tests/test_kaggle_stagger.py tests/test_kaggle_stagger_sim.py tests/test_kaggle_successor_link.py tests/test_kaggle_lead_stagger_20261215.py tests/test_lease_no_reclaim_record_times_20261215.py tests/test_lease_params.py -q`

→ **199 passed in 248.91s（EXIT=0）**，无失败、无跳过。

新增 `tests/test_kaggle_lead_stagger_20261215.py`（11 条）：

| 覆盖点 | 用例 |
|---|---|
| lead 触发点 = `drain_at-4h`（早 60s 不推、到点必推；不误用 `expires_at-6h`） | `test_lead_trigger_zero_point_is_four_hours_before_drain_at` |
| 自适应 `queue p95+1h` 提前触发（5.4h→6.4h）且 snapshot `anchor/trigger` 正确 | `test_adaptive_lead_queue_p95_plus_one_hour_moves_trigger_earlier` |
| lead 可配置 + 4h 下限保护 | `test_lead_trigger_is_configurable_via_accounts_file` |
| 30min 硬闸连 `expiry_override` 也破不了 | `test_min_push_gap_blocks_even_expiry_override` |
| 被硬闸挡住时留审计、到点立即放行 | `test_min_push_gap_waits_and_stamps_state` |
| `drain<4h` 无 starting successor → ALERT + `lead_short` state | `test_lead_horizon_alert_fires_without_starting_successor_and_is_in_state` |
| 有 starting successor / 在 4h 视野外 → 不告警且 state 可区分 | `test_lead_horizon_alert_silent_when_starting_successor_or_outside_window` |
| 端到端 reconcile 告警（票满、proactive_reclaim 关） | `test_reconcile_emits_horizon_alert_when_lead_push_blocked` |
| **本批时间线**：5 槽 08:17 started/19:17 drain、queue 3h | `test_batch_20261215_timeline_successors_four_hours_before_drain_with_stagger` |
| `proactive_reclaim=False`：健康租约不回收、不提前 push、只告警 | `test_batch_proactive_reclaim_off_does_not_reclaim_or_push_healthy_leases` |
| 36h 仿真（proactive_reclaim 开、queue 3h）稳态 | `test_sim_proactive_reclaim_steady_state_keeps_coverage_with_stagger` |

更新的既有用例：`test_kaggle_lease.py` lead 块按新口径重写（4h 锚 drain、可配置、phase 优先场景用 queue_est 2.5h、48h 时序注入 3 条历史 queue 样本 → lead=6.4h）；`test_kaggle_stagger_sim.py` 验收改为硬闸 + 槽周期（见 2.4）。

### 3.3 本批时间线仿真（drain 19:17、queue≈3h，tick 60s）

`/tmp/lane-kaggle-lead-0906/batch-sim.txt`（真实 `reconcile()`，5 槽 08:17 started，前代无会话，`proactive_reclaim=True`）：

```
slot=0 push=+05:00h lead=6.00h start=+08:00h expires=+20:00h
slot=1 push=+05:30h lead=5.50h start=+08:30h expires=+20:30h
slot=2 push=+06:00h lead=5.00h start=+09:00h expires=+21:00h
slot=3 push=+06:30h lead=4.50h start=+09:30h expires=+21:30h
slot=4 push=+07:00h lead=4.00h start=+10:00h expires=+22:00h
pushes=5 all<=drain-4h(15:17)=True
push gaps (s)=[1800, 1800, 1800, 1800] min=1800s (floor 1800s)
started distinct=5/5 expires distinct=5/5   min push span=7200s
```

对照本批实测：05:07–05:31（24min、lead≈0.9h、started/expires 全同）→ 修复后 13:17–15:17（2h、lead 6.0h→4.0h、5 个 started 各差 30min）。

### 3.4 72h 稳态仿真（`harness/kaggle_stagger_sim.py`，tick 600s，warmup 24h）

| queue | ok | online_min | online_avg | pushes | 同 tick 整批 | min push gap | 每槽周期 |
|---|---|---|---|---|---|---|---|
| 3h | True | 3 | 3.60 | 14 | 0 | 10800s（3h） | 16.0–17.0h |
| 5h | True | 3 | 3.52 | 15 | 0 | 10800s（3h） | 17.0h |

（min push gap 3h ≥ 30min 硬闸；lead/覆盖 override 只把个别 push 提前，不提高频率：queue 5h 时槽周期严格 17h；queue 3h 时 5 票+3h 相位受票数联动拉长到 ≈16.5h，仍不快于理论 15h。）

## 4. 验收对照

| 要求 | 证据 |
|---|---|
| lead = `drain - (queue p95 + 1h)`，可配置，现 queue ≥4h | `_effective_successor_lead_s` + 单测（4h/6.4h/可配置/下限）+ snapshot `successor_lead.{anchor,trigger,effective_s}` |
| 5 槽 pushed stagger ≥30min（started/expires 不同） | `_min_push_gap_detail`（两条放行路径）+ 单测 + 本批仿真 gaps=[1800×4]、started/expires 各 5 个不同 |
| `drain-now<4h` 且同槽无 starting successor → 告警且 state 可区分 | `_alert_lead_horizon` + 单测（ALERT 文本/`lead_short`/`successor_alert_reason`/抑制）+ snapshot 字段 |
| 不破坏「健康租约默认不回收」 | `proactive_reclaim` 默认 False 不变；交接要求 proactive_reclaim 且会话数==0；`test_batch_proactive_reclaim_off_...` + `test_lease_no_reclaim_record_times_20261215.py` |
| 既有 switch 语义/测试不回退 | 199 passed；`max_concurrent=5`、相位门、coverage 去重未改 |
