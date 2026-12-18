# KAGGLE-SHAPING-PUSHGAP-20261218：4h 提交硬底落到生产 shaping

- marker：`KAGGLE-SHAPING-PUSHGAP-DONE`
- 分支：`fix/kaggle-shaping-pushgap-20261218`（基于 `origin/beta` @ `92271c7`）
- 隔离工作树：`/work/colab-lab-lane-gap-20261218`（未改共享 `/work/colab-lab` checkout）
- 会话临时目录：`/tmp/lane-gap-20261218/`
- 代码 checkpoint：`9d4853c1576a8870bd4de2a7d81b3ef8fa0d2667`（已推本分支）
- 基线/祖先：shaping 已在 beta 祖先 `f0392ae`；其中 `fix/kaggle-shaping-conflict-20261218` @ `1234619` 为 beta 祖先（`84a345f` 合入），无重复实现。

## 0. Gate0 / 范围核对

- 当前主机 `285ef896a879`，`/work` 存在、`df` 可用空间 >20G；`/work/colab-lab` 为 git 仓且 `origin` 经 broker `code.stickland.top`。
- 只从 broker clone 私仓到隔离目录；未直推 `main`，未推 `beta`。
- `git ls-remote --heads origin` 已核对：
  - 本支 `fix/kaggle-shaping-pushgap-20261218` 为新建并推送；
  - `6155 align` 对应远端 `fix/colab-beta-main-align-20261218` @ `4bd50cc` 存在且未触碰；
  - 未在远端 heads、当前树或 `reports/` 命中 `5880`（见「新问题」）。
- `origin/beta` 当前头仍为 `92271c7`，未被本支改动。

## 1. 改动摘要

1. `harness/kaggle_lease.py`
   - `DEFAULT_STAGGER_MIN_PUSH_GAP_S = 4 * 3600`（原 `30 * 60`）：相邻 kernel 全局提交硬底 ≥4h，即滚动 4h 内至多提交 1 台。
   - `DEFAULT_STAGGER_MIN_INTERVAL_S` 保持 `0`；有效提交间隔统一为 `max(相位 interval, min_push_gap) = 4h`（当前 3.4h/3.18h 相位被 4h 托底）。
   - `_stagger_gate` 的 `next_at`、`phase_s`、状态快照 `slot_phase_s` 全部改用有效间隔；相位已到但 4h 未满时返回 `reason="min_push_gap"`（`next_allowed_at` 为硬底到点时刻），不再误报 `phase_pace`。
   - 保留 `resident_floor`：live 未达到 `online_target=3` 时不得走 `lead_reserved`，避免第 5 槽被预留逻辑永久饿死。
   - 同步更新配置字段/路径注释，清除仍指向旧 30min 硬底的现行口径描述。
2. `harness/kaggle-accounts.json`
   - `lease.stagger_min_push_gap_s`: `1800` → `14400`；`balsercamps` 仍 `max_concurrent=5`，`cozzy1146` 仍 disabled。
3. `harness/kaggle_stagger_sim.py`
   - 新增滚动 4h 提交数 `max_pushes_in_rolling_4h` 与同 tick 槽替换统计 `max_same_tick_slot_replacements`。
   - 新增检查 `submit_at_most_one_per_4h`（≤1）、`same_tick_replacement_at_most_one`（≤1），并入 `ok` 汇总。
   - CLI 的期望有效间隔改为 `max(stagger_interval_s(...), DEFAULT_STAGGER_MIN_PUSH_GAP_S)`；`phase_cycle` 按显式取舍允许 4/5 槽轮转（第 5 槽备用），避免把合法的 16h 四槽周期误判为过快。
4. 测试同步更新
   - `tests/test_kaggle_stagger_plan_20261218.py`、`tests/test_kaggle_shaping_conflict_20261218.py`、`tests/test_kaggle_lease.py`、`tests/test_kaggle_stagger.py`、`tests/test_kaggle_stagger_phase_20261215.py`、`tests/test_kaggle_stagger_sim.py`、`tests/test_kaggle_lead_stagger_20261215.py`、`tests/test_kaggle_autostart.py`。
   - 旧 30min 断言改为 4h 合同/配置检查；仿真测试改为验证 `min_push_gap_s=14400`、滚动 4h≤1、同 tick 替换≤1、`max(相位,4h)` 周期。
   - `proactive_reclaim=True` 的旧 36h 仿真用例按实际取舍更新为 min online≥2 / 4-of-5 槽（见「取舍」与「新问题」）；未放宽 4h 硬底。

## 2. `lead_reserved` 与第 5 槽取舍

- `resident_floor` 的作用是防饿死：当 live 数 < `min(DEFAULT_ONLINE_TARGET=3, max(1, max_concurrent-2)=3)` 时，不允许 `lead_reserved` 占用空槽相位，空槽可以补位，因此第 5 槽不会被无限期挡住。
- 但 4h 硬底优先于「五槽全部进入稳定轮转」：`queue≈3.9h` 时 `(12h+queue)/5≈3.18h < 4h`，串行提交节拍由 4h 决定，稳态只轮转 4/5 槽，第 5 槽作为备用槽待命（需要补位时可启用）；这样才满足「滚动 4h 至多提交 1 台」。若强行让 5 槽都按 3.18h/3.4h 节奏推，就会违反 4h 硬底。
- 生产默认 `proactive_reclaim=False`（租约跑满 12h）时，4 槽 × 12h / 16h = 3，在线 `min=3`、均值 3.0。若显式打开 `proactive_reclaim=True` 且 queue=3h，ACTIVE 生命为 11h，4 槽稳态均值上限为 `4×11/16=2.75`（`min=2`）——这是 4h 硬底/4-of-5 轮转的数学必然代价，已在测试中注明且未以放宽 4h 来换取旧预期。

## 3. 验收：72h 仿真真跑真实 `reconcile`

所有命令在隔离工作树执行，`SURVIVAL_LOG_PATH` / `SURVIVAL_SESSIONS_PATH` 已隔离到 `/tmp/lane-gap-20261218/`。仿真驱动真实 `KaggleLeaseController.reconcile()`，仅替换 Kaggle API 为内存假实现。

### 3.1 生产口径 queue=5h（5 槽全轮转）

```bash
SURVIVAL_LOG_PATH=/tmp/lane-gap-20261218/smoke_prod/s.jsonl \
SURVIVAL_SESSIONS_PATH=/tmp/lane-gap-20261218/smoke_prod/ss.jsonl \
python3 harness/kaggle_stagger_sim.py --hours 72 --warmup-h 24 --queue-h 5 \
  --tick-s 1800 --workdir /tmp/lane-gap-20261218/smoke_prod --json
```

- `rc=0`；`ok=true`
- `online_min=3`（要求 ≥3），`online_avg=3.0`，`online_max=3`，`online_zero_hours=0.0`
- `pushes=13`，`ticks_with_batch_push=0`
- `min_push_gap_s=14400`（4h），`max_pushes_in_rolling_4h=1`（要求 ≤1）
- `max_same_tick_slot_replacements=0`（要求 ≤1）
- `slot_avg_cycle_h={"0":20.0,"1":20.0,"2":20.0,"3":20.0,"4":20.0}`
- `pushes_per_slot={"0":2,"1":3,"2":3,"3":3,"4":2}`
- `expected_interval_s=14400`；检查项 `min_online/no_same_tick_batch_push/push_gap_floor/submit_at_most_one_per_4h/same_tick_replacement_at_most_one/phase_cycle` 全部 `true`。

### 3.2 queue≈3.9h 取舍场景（4/5 槽轮转，第 5 槽备用）

```bash
SURVIVAL_LOG_PATH=/tmp/lane-gap-20261218/smoke_39/s.jsonl \
SURVIVAL_SESSIONS_PATH=/tmp/lane-gap-20261218/smoke_39/ss.jsonl \
python3 harness/kaggle_stagger_sim.py --hours 72 --warmup-h 24 --queue-h 3.9 \
  --tick-s 1800 --workdir /tmp/lane-gap-20261218/smoke_39 --json
```

- `rc=0`；`ok=true`
- `online_min=3`，`online_avg=3.0`，`online_zero_hours=0.0`
- `pushes=13`，`ticks_with_batch_push=0`
- `min_push_gap_s=14400`，`max_pushes_in_rolling_4h=1`
- `max_same_tick_slot_replacements=1`（≤1）
- `slot_avg_cycle_h={"0":16.0,"1":16.0,"2":16.0,"3":16.0}`（槽 4 未进入稳定轮转，作备用）
- `pushes_per_slot={"0":3,"1":3,"2":4,"3":3}`；全部检查项 `true`。

（旧 30min 口径见基线报告 `reports/kaggle-shaping-backtest-20261218.md`：`min_push_gap_s=12600`、`slot_avg_cycle_h=17.5h`；本次 4h 硬底将最小提交间隔提升到 `14400s`，并消除滚动 4h 两次提交。）

## 4. 测试回归

| 命令 | 结果 |
|---|---|
| `pytest -q tests/test_kaggle_stagger_plan_20261218.py tests/test_kaggle_shaping_conflict_20261218.py::test_shaping_param_contract tests/test_kaggle_shaping_conflict_20261218.py::test_lead_reserved_does_not_require_slot_before_lead_window tests/test_kaggle_stagger.py tests/test_kaggle_lease.py -k 'stagger or shaping or plan or lead_default or lead_configurable or min_push or pool or successor_pushes' tests/test_kaggle_autostart.py::test_stagger_defaults_not_regressed_for_single_account_five_slots` | `29 passed, 101 deselected in 3.50s` |
| `pytest -q tests/test_kaggle_lead_stagger_20261215.py` | `11 passed in 45.99s` |
| `pytest -q tests/test_kaggle_stagger_phase_20261215.py` | `7 passed in 52.45s` |
| `pytest -q tests/test_kaggle_stagger_sim.py tests/test_kaggle_shaping_conflict_20261218.py` | `4 passed in 135.63s` |

## 5. 冒烟（真实模块/配置调用，非仅单测）

- `harness/kaggle_stagger_sim.py`：真实 CLI 跑完上面 §3.1、§3.2 的 72h `reconcile`，均 `rc=0`、`ok=true`，关键输出见上。
- `harness/kaggle_lease.py`：真实 CLI `status` 启动控制器并加载生产 `harness/kaggle-accounts.json`（隔离状态目录）：
  ```bash
  python3 harness/kaggle_lease.py --config harness/kaggle-accounts.json \
    --state-dir /tmp/lane-gap-20261218/smoke_cli \
    --lease-file /tmp/lane-gap-20261218/smoke_cli/kaggle-lease.json status
  ```
  结果 `rc=0`；快照关键字段：
  `stagger.min_push_gap_s=14400`；`stagger.accounts.balsercamps={cycle_s:61200, slots:5, interval_s:12240, effective_interval_s:14400, slot_phase_s:[0,14400,28800,43200,57600], gate_reason:"cold_start"}`；无凭据值输出。
- `harness/kaggle-accounts.json` + 配置加载真实调用：
  ```bash
  python3 - <<'PY'
  import sys; sys.path.insert(0,'harness')
  import kaggle_lease as kl
  accts=kl.load_accounts('harness/kaggle-accounts.json')
  cfg=kl.load_lease_config('harness/kaggle-accounts.json',
    accounts_file='harness/kaggle-accounts.json',
    state_dir='/tmp/lane-gap-20261218/smoke_cli',
    state_file='/tmp/lane-gap-20261218/smoke_cli/kaggle-lease.json')
  print([(a.slug,a.max_concurrent,a.enabled) for a in accts], cfg.stagger_min_push_gap_s)
  PY
  ```
  结果 `rc=0`，`enabled=[('balsercamps', 5, True), ('cozzy1146', 1, False)]`，`stagger_min_push_gap_s=14400`，`SUCCESSOR_LEAD_MIN_S=18720`。

## 6. 新问题

1. **会话迁移导致旧隔离目录丢失**：本 turn 开头确认旧 `/work/colab-lab-lane-gap-20261218` 与 `/tmp/lane-gap-20261218` 均不存在，已从远端 broker 重新 clone/fetch 重建；未假设旧结果仍在，未重做已提交代码。已通过 `lane_notify` 报告。
2. **`5880` 冲突路径未定位**：远端 `ls-remote --heads`、本地/远端分支、`reports/` 文本检索均未找到 `5880` 对应分支或标记；已核对 shaping 祖先 `f0392ae` 与 conflict 分支 `1234619`（已合入 beta，无重复实现）。`6155 align` 分支 `fix/colab-beta-main-align-20261218@4bd50cc` 存在且保持未触碰。
3. **`proactive_reclaim=True` 与 4h 硬底的数学取舍**：生产默认 `proactive_reclaim=False` 的 12h 生命周期满足 `min_online>=3`；若显式打开 proactive reclaim，11h 生命周期在 4h 提交硬底 + 4/5 槽轮转下均值上限 2.75（旧 36h 测试的 min≥3 断言不再成立），已按显式取舍改为 min≥2/4-of-5 并保留 4h 硬底；已 `lane_notify`。

## 7. 推送边界

- 本报告提交后仅推 `fix/kaggle-shaping-pushgap-20261218`，不推 `main`/`beta`，不删任何源分支。
- 代码 checkpoint 已推：`git ls-remote origin refs/heads/fix/kaggle-shaping-pushgap-20261218` → `9d4853c1576a8870bd4de2a7d81b3ef8fa0d2667`（报告提交后最终头以 `lane_notify done` 附上的 `ls-remote` 为准）。
