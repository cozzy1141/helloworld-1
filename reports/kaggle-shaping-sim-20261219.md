# KAGGLE-SHAPING-SIM-20261219：4h 提交整形 + 相位偏移 72h 仿真复核

- marker：`COLAB-KAGGLE-SHAPING-SIM-DONE`
- 分支：`fix/colab-kaggle-shaping-sim-20261219`
- 性质：仿真回测/取证；**未改生产调度参数**（`harness/kaggle_lease.py`、`harness/kaggle-accounts.json` 均未改）。
- 仓库：`stickland1101/colab-lab`
- 隔离 worktree：`/work/colab-lab-kaggle-shaping-sim-20261219`（未在共享 checkout 上改动）
- 会话临时目录：`/tmp/lane-shaping-sim-0433/`
- 回测基线：`origin/beta` @ `0ec5470`（含 shaping 祖先 `f0392ae` 与 4h push-gap `9d4853c`；批 H 在飞，本 lane 未合并 beta）

## 0. Gate0

| 检查 | 实测 |
|---|---|
| hostname | `0def35f8ad90`（12 位 hex，非 `hcss-ecs-47d5`；不单独据此判沙箱） |
| `/work` | 存在可写；目标仓 `/work/colab-lab` 为 git 仓（`git worktree list` 可读） |
| 磁盘 | `overlay 108G ... 106G avail`（>20G） |
| insteadOf | `https://github.com/` 与 `git@github.com:` → `https://code.stickland.top/v1/cred/v1/git/git/github/`；`https://cnb.cool/` → 对应 broker 路径 |
| credential.helper | `!cred-git-helper`（凭据走 capability broker；本报告不含凭据值） |
| 隔离 | 从现有 checkout 建独立 worktree + 独立 `/tmp/lane-shaping-sim-0433`，未共享工作区 |

结论：Gate0 **PASS**，未 BLOCKED。

## 1. 基线与祖先关系

```
$ git rev-parse origin/beta
0ec54707c2a61bc1326a97dac6c3799619b2234d
$ git merge-base --is-ancestor f0392ae origin/beta; echo rc=$?
rc=0
$ git merge-base --is-ancestor 9d4853c origin/beta; echo rc=$?
rc=0
```

即 shaping 与 4h 提交硬底都已在 beta 祖先链。`origin/beta` 当前头是批 H 的报告提交，本 lane 只读该基线，未把 beta 合入本支。

## 2. 回测口径

- 驱动真实 `kaggle_lease.KaggleLeaseController.reconcile()`，只把 Kaggle API 换成内存假实现、时钟按 tick 注入；不触网、不读 token。
- 驱动脚本：`scripts/kaggle_pipeline_backtest_20261218.py`（2 槽接班流水线 72h 回测），底层复用 `harness/kaggle_stagger_sim.py`。
- 槽位 5 = online 目标 3 + 接班流水线 2；`SUCCESSOR_LEAD_MIN_S=5.2h`。
- 提交整形：`stagger_min_push_gap_s=14400`（4h），即滚动 4h 内至多 1 台提交。
- 相位：`(12h + queue_est) / 5`；queue=3.9h 时 3.18h，queue=5h 时 3.4h。有效间隔 = `max(相位, 4h) = 4h`。
- 时长：总 72h，预热 24h，测量窗口 48h；tick=300s（主）、60s（复核）、1800s（harness 冒烟）。
- 判据（任务）：预热后**连续两个周期** `min online >= 2` 且空窗 = 0；另核滚动 4h 提交 <=1、同 tick 替换 <=1。

## 3. 结果

### 3.1 tick=300（queue 扫描）

| 场景 | queue | 相位 | 有效间隔 | online min/avg/max | 空窗 | 连续两周期 min | 滚动 4h 提交 | 轮转槽 |
|---|---:|---:|---:|---|---:|---|---:|---|
| A | 3.0h | 3.0h | 4h | 3 / 3.0 / 3 | 0h | [3, 3] | 1 | 4 |
| B | 3.5h | 3.1h | 4h | 3 / 3.0 / 3 | 0h | [3, 3] | 1 | 4 |
| C | 3.9h | 3.18h | 4h | 3 / 3.0 / 3 | 0h | [3, 3] | 1 | 4 |
| D | 4.5h | 3.3h | 4h | 3 / 3.0 / 3 | 0h | [3, 3] | 1 | 5 |
| E | 5.0h | 3.4h | 4h | 3 / 3.0 / 3 | 0h | [3, 3] | 1 | 5 |

关键原文（C，queue=3.9h）：

```
"ok": true,
"phase_target": {"interval_s": 11448, "interval_h": 3.18, "formula": "(12h + 3.9h) / 5", "push_gap_s": 14400, "effective_gap_s": 14400, "effective_gap_h": 4.0},
"online_min": 3, "online_avg": 3.0, "online_max": 3, "online_zero_hours": 0.0,
"pushes": 13,
"pushes_per_slot": {"0": 3, "1": 3, "2": 4, "3": 3},
"slot_first_push_phase_h": {"0": 8.0, "1": 12.0, "2": 0.0, "3": 4.0},
"slot_avg_cycle_h": {"0": 16.0, "1": 16.0, "2": 16.0, "3": 16.0},
"min_push_gap_s": 14400, "max_pushes_in_rolling_4h": 1
acceptance_two_cycles_min_online = [(0h,20h,min=3,zero=0,ok), (20h,40h,min=3,zero=0,ok)]
```

关键原文（E，queue=5.0h）：

```
"ok": true,
"phase_target": {"interval_s": 12240, "interval_h": 3.4, "formula": "(12h + 5.0h) / 5", "push_gap_s": 14400, "effective_gap_s": 14400, "effective_gap_h": 4.0},
"online_min": 3, "online_avg": 3.0, "online_max": 3, "online_zero_hours": 0.0,
"pushes_per_slot": {"0": 2, "1": 3, "2": 3, "3": 3, "4": 2},
"slot_first_push_phase_h": {"0": 16.0, "1": 0.0, "2": 4.0, "3": 8.0, "4": 12.0},
"slot_avg_cycle_h": {"0": 20.0, "1": 20.0, "2": 20.0, "3": 20.0, "4": 20.0},
"min_push_gap_s": 14400, "max_pushes_in_rolling_4h": 1
```

### 3.2 tick=60 复核

| queue | online min/avg/max | 空窗 | 连续两周期 min | 滚动 4h 提交 | 同 tick 替换 | 轮转槽/周期 |
|---|---:|---:|---|---:|---:|---|
| 3.9h | 3 / 3.0 / 3 | 0h | [3, 3] | 1 | 1 | 4 × 16h |
| 5.0h | 3 / 3.0 / 3 | 0h | [3, 3] | 1 | 1 | 5 × 20h |

tick=60 与 tick=300 的在线数、空窗、4h 提交上限、轮转槽集合一致；1 分钟步长不改变结论。

### 3.3 proactive_reclaim=True（tick=300）

`python3 harness/kaggle_stagger_sim.py --hours 72 --warmup-h 24 --queue-h <3.0|3.9|5.0> --tick-s 300 --min-online 2 --proactive-reclaim --json`

三次均 `rc=0`、`ok=true`、`online_min=3`、`online_zero_hours=0.0`、`max_pushes_in_rolling_4h=1`、`max_same_tick_slot_replacements=0`。queue=3.9h 时仍为 4 槽轮转（16h），queue=5h 时 5 槽轮转（20h）。

### 3.4 同步存量批 + desync（tick=300）

```
python3 harness/kaggle_stagger_sim.py --hours 72 --warmup-h 24 --queue-h 3.9 \
  --tick-s 300 --min-online 2 --proactive-reclaim --cold-start-batch --json
rc=0
"ok": true, "online_min": 3, "online_avg": 3.0, "online_max": 3, "online_zero_hours": 0.0,
"max_pushes_in_rolling_4h": 1, "max_same_tick_slot_replacements": 0,
"pushes_per_slot": {"0": 3, "1": 4, "2": 3, "3": 3},
"slot_first_push_phase_h": {"0": 12.0, "1": 0.0, "2": 4.0, "3": 8.0}
```

即使显式冷启动整批 + proactive，desync 也能把相位拉开到 4h 网格且不出现空窗。

### 3.5 负对照（30min 硬底，复现 3.18h 与 4h 冲突）

```
python3 scripts/kaggle_pipeline_backtest_20261218.py --hours 72 --warmup-h 24 \
  --queue-h 3.9 --tick-s 300 --no-account-overrides --push-gap-h 0.5 --min-online 2 --json
rc=1
```

```
"ok": false,
"submit_at_most_one_per_4h": {"ok": false, "max_pushes_in_rolling_4h": 2, "required": 1},
"push_gap_floor": {"ok": false, "value_s": 11700, "required_min_s": 14400},
"online_min": 3, "online_zero_hours": 0.0,
acceptance_two_cycles_min_online: ok（两周期 min 均 3）
```

即 3.18h 相位在 30min 硬底下滚动 4h 会出现 2 次提交；4h 硬底后该冲突消失。

## 4. 结论

1. 4h 提交硬底 + 相位偏移在 72h 真 `reconcile` 仿真下满足任务判据：连续两周期 `min online >= 2`（实测 3）、空窗 0、滚动 4h 提交 <=1、同 tick 替换 <=1；tick=60/300/1800 及 queue=3.0–5.0h 均一致。
2. `3.18h` 相位与 4h 整形不是可同时全速成立的参数：有效间隔由 `max(3.18h, 4h)=4h` 托底。queue≈3.9h 时只轮转 4/5 槽（第 5 槽备用），queue>=4.5h 时 5 槽全轮转；两者 online 恒为 3，空窗 0。
3. 未发现需要改生产参数的**确凿**失败：任何把有效间隔降回 3.18h 的改动都会违反「滚动 4h 内 <=1 台提交」（负对照已复现 `max_pushes_in_rolling_4h=2`、`min_push_gap_s=11700`）；而 4/5 槽轮转是 4h 硬底的显式数学代价，第 5 槽仍可补位。故本 lane 为报告支，不推生产参数小修。

## 5. 新问题

无（4/5 槽轮转与第 5 槽备用是 `KAGGLE-SHAPING-PUSHGAP` 已记录的显式取舍，不是新问题）。

## 6. 测试回归

```
$ python3 -m pytest -q tests/test_kaggle_stagger_sim.py tests/test_kaggle_stagger_plan_20261218.py \
    tests/test_kaggle_shaping_conflict_20261218.py tests/test_kaggle_stagger_phase_20261215.py \
    tests/test_kaggle_stagger.py tests/test_kaggle_lead_stagger_20261215.py
rc=0
47 passed in 291.17s (0:04:51)
```

## 7. 冒烟

本 lane 未改代码，按要求真跑仿真脚本作为冒烟（真实 `KaggleLeaseController.reconcile()`，内存 API，不触网）：

1. 模块 `scripts/kaggle_pipeline_backtest_20261218.py`
   - 命令：`python3 scripts/kaggle_pipeline_backtest_20261218.py --hours 72 --warmup-h 24 --queue-h 3.9 --tick-s 300 --push-gap-h 4 --min-online 2 --json`
   - 结果：`rc=0`；`"ok": true`、`online_min=3`、`online_zero_hours=0.0`、`max_pushes_in_rolling_4h=1`（完整摘见 §3.1）。
2. 模块 `harness/kaggle_stagger_sim.py`
   - 命令：`python3 harness/kaggle_stagger_sim.py --hours 72 --warmup-h 24 --queue-h 3.9 --tick-s 1800 --min-online 2 --json`
   - 结果：`rc=0`；`"ok": true`、`online_min=3`、`online_zero_hours=0.0`、`min_push_gap_s=14400`、`max_pushes_in_rolling_4h=1`、`max_same_tick_slot_replacements=1`；七项 check 全 `true`。
3. 负对照：同脚本 `--push-gap-h 0.5` → `rc=1`，仅 4h/硬底检查失败（§3.5）。

## 8. 推送与回读

- 只推本 lane 的 `fix/colab-kaggle-shaping-sim-20261219`；未推 `main`/`beta`，未合并 beta。
- checkpoint 回读：

```
$ git ls-remote origin refs/heads/beta refs/heads/fix/colab-kaggle-shaping-sim-20261219
0ec54707c2a61bc1326a97dac6c3799619b2234d	refs/heads/beta
af034e93eb7cbb73bd0601375135dc09b79c1aab	refs/heads/fix/colab-kaggle-shaping-sim-20261219
```

本报告最终提交是上述 checkpoint 的后继；最终 HEAD 以结算 `lane_notify done` 的 `ls-remote` 自核为准。
