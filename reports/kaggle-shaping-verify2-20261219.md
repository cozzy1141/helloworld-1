# KAGGLE-SHAPING-VERIFY2-20261219：beta b1a242c 上 72h shaping 结论复核

- marker：`COLAB-KAGGLE-SHAPING-VERIFY2-DONE`
- 分支：`fix/colab-kaggle-shaping-verify2-20261219`
- 性质：**纯报告**；未改代码、未改生产调度参数（`harness/kaggle_lease.py`、`harness/kaggle-accounts.json` 均未改）。
- 仓库：`stickland1101/colab-lab`
- 回测基线：`origin/beta` @ `b1a242c474c94534ec59952f097ee4c25afc575e`
- 隔离 worktree：`/work/colab-lab-lane-15652`（未在共享 checkout 上改动）
- 会话临时目录：`/tmp/lane-colab-kaggle-shaping-verify2-20261219/`

## 0. Gate0

| 检查 | 实测 |
|---|---|
| hostname | `b28bc286a7ab`（12 位 hex，非 `hcss-ecs-47d5`） |
| `/work` | 存在且可写；在 `/work/colab-lab-lane-15652` 独立 clone |
| 磁盘 | `overlay 108G ... 106G avail`（>20G，未拒绝） |
| insteadOf | `https://github.com/`、`git@github.com:` → `https://code.stickland.top/v1/cred/v1/git/git/github/`；`cnb.cool` 同理。clone 未使用匿名私仓路径 |
| 凭据 | 走 capability broker；本报告不含任何凭据值 |
| 隔离 | 独立目录 + 独立 `/tmp` 会话目录；只操作本 lane 分支，未直推 `main` |

结论：Gate0 **PASS**，未 BLOCKED。

## 1. 基线核验

```
$ git rev-parse HEAD
b1a242c474c94534ec59952f097ee4c25afc575e
$ git merge-base --is-ancestor f0392ae HEAD; echo rc=$?
rc=0
$ git merge-base --is-ancestor 9d4853c HEAD; echo rc=$?
rc=0
$ git diff --stat 0ec5470..origin/beta -- \
    harness/kaggle_lease.py harness/kaggle_stagger_sim.py \
    scripts/kaggle_pipeline_backtest_20261218.py \
    tests/test_kaggle_stagger_sim.py tests/test_kaggle_shaping_conflict_20261218.py \
    harness/kaggle-accounts.json
(空输出)
```

即 shaping 祖先 `f0392ae`、4h 提交硬底 `9d4853c` 都在 beta 祖先链；相对上次 72h 仿真报告基线 `0ec5470`，上述 shaping 相关文件**无任何 diff**。

任务中的 `6329` 标识在本仓未检索到（`rg -n '6329'` 仅命中无关 fixture 数值）；按任务描述与既有 `reports/kaggle-shaping-sim-20261219.md` 的 72h 结论（两周期 `min online=3`、空窗 0）对齐复核。

## 2. shaping 代码在 beta 的形态

- `harness/kaggle_lease.py:136`：`DEFAULT_STAGGER_MIN_PUSH_GAP_S = 4 * 3600`（4h）。
- `harness/kaggle-accounts.json:13`：`"stagger_min_push_gap_s": 14400`（生产账号文件也是 4h，不依赖命令行覆盖）。
- `harness/kaggle_lease.py:2818`：`effective_interval = max(float(interval), float(min_gap))`；`phase_s = slot * max(interval, min_push_gap)`（见 2794–2800 注释）。
- `harness/kaggle_lease.py:2896` 起 `_min_push_gap_detail()`：即使 `expiry_override` 为保覆盖破相位，4h 硬闸仍是最终安全闸。
- 有效提交间距 = `max(相位 interval, 4h)`。queue≈3.9h 时相位 3.18h 被 4h 托底，代价是仅轮转 4/5 槽（第 5 槽备用）；这是 `KAGGLE-SHAPING-PUSHGAP` 已记录的显式取舍，不是新问题。

## 3. 72h 仿真复核

### 3.1 主回测：pipeline，queue=3.9h，tick=300

```
$ python3 scripts/kaggle_pipeline_backtest_20261218.py --hours 72 --warmup-h 24 \
    --queue-h 3.9 --tick-s 300 --push-gap-h 4 --min-online 2 --json
rc=0
"ok": true,
"phase_target": {"interval_s": 11448, "interval_h": 3.18, "formula": "(12h + 3.9h) / 5",
                 "push_gap_s": 14400, "effective_gap_s": 14400, "effective_gap_h": 4.0},
"online_min": 3, "online_avg": 3.0, "online_max": 3, "online_zero_hours": 0.0,
"pushes": 13,
"pushes_per_slot": {"0": 3, "1": 3, "2": 4, "3": 3},
"slot_first_push_phase_h": {"0": 8.0, "1": 12.0, "2": 0.0, "3": 4.0},
"slot_avg_cycle_h": {"0": 16.0, "1": 16.0, "2": 16.0, "3": 16.0},
"min_push_gap_s": 14400,
```

验收项原文（`checks`）：

```
"acceptance_two_cycles_min_online": {"ok": true,
  "value": [{"start_h": 0.0, "end_h": 20.0, "min_online": 3, "zero_ticks": 0, "ok": true},
            {"start_h": 20.0, "end_h": 40.0, "min_online": 3, "zero_ticks": 0, "ok": true}],
  "required": "2 个连续周期 min_online>=2 且空窗=0", "cycle_h": 20.0},
"zero_gap_measure_window": {"ok": true, "value_h": 0.0, "required": 0.0},
"min_online_measure_window": {"ok": true, "value": 3, "required": 2},
"submit_at_most_one_per_4h": {"ok": true, "max_pushes_in_rolling_4h": 1, "required": 1},
"push_gap_floor": {"ok": true, "value_s": 14400, "required_min_s": 14400},
```

与既有 6329/72h 结论一致：**连续两周期 min online=3、空窗 0**，滚动 4h 提交 1。

### 3.2 交叉复核

| 场景 | 命令要点 | online min/avg/max | 空窗 | 滚动 4h | 轮转槽 |
|---|---|---:|---:|---:|---|
| harness，queue=3.9h，tick=1800 | `harness/kaggle_stagger_sim.py --hours 72 --warmup-h 24 --queue-h 3.9 --tick-s 1800 --min-online 2 --json` | 3 / 3.0 / 3 | 0h | 1 | 4 × 16h |
| harness，queue=3.9h，tick=60 | 同上，`--tick-s 60` | 3 / 3.0 / 3 | 0h | 1 | 4 × 16h |
| pipeline，queue=5.0h，tick=300 | `... --queue-h 5.0 --tick-s 300 --push-gap-h 4 --min-online 2 --json` | 3 / 3.0 / 3 | 0h | 1 | 5 × 20h |

tick=60 原文关键项：

```
"ok": true, "window_h": 48.0,
"online_min": 3, "online_avg": 3.0, "online_max": 3, "online_zero_hours": 0.0,
"min_push_gap_s": 14400, "max_pushes_in_rolling_4h": 1, "max_same_tick_slot_replacements": 0,
"checks": {"min_online": {"ok": true, "value": 3, "required": 2},
           "submit_at_most_one_per_4h": {"ok": true, "value": 1, "required": 1},
           "push_gap_floor": {"ok": true, "value_s": 14400, "required_min_s": 14400}}
```

queue=5.0h 时两周期验收同为 `min_online=3`、`zero_ticks=0`、`ok=true`。

口径说明：harness 的验收窗口是预热 24h 后的 48h；`full_window`（含冷启动的 72h）会出现 `min_online=0`/空窗，这是冷启动阶段，不是验收窗口结论。

## 4. pytest 子集

```
$ python3 -m pytest -q tests/test_kaggle_stagger_sim.py tests/test_kaggle_stagger_plan_20261218.py \
    tests/test_kaggle_shaping_conflict_20261218.py tests/test_kaggle_stagger_phase_20261215.py \
    tests/test_kaggle_stagger.py tests/test_kaggle_lead_stagger_20261215.py
rc=0
47 passed in 480.00s (0:07:59)
```

## 5. 冒烟（CLI 真调用）

本 lane 为**纯报告**，未改模块。冒烟为真实 CLI 进程调用（不是仅 unit）：

1. 模块 `harness/kaggle_lease.py`
   - 命令：`python3 harness/kaggle_lease.py --state-dir /tmp/lane-colab-kaggle-shaping-verify2-20261219/state --lease-file /tmp/lane-colab-kaggle-shaping-verify2-20261219/lease.json status`
   - 结果：`rc=0`。快照含 `"stagger": {"enabled": true, "min_push_gap_s": 14400, "accounts": {"balsercamps": {"effective_interval_s": 14400, "slot_phase_s": [0, 14400, 28800, 43200, 57600], "gate_reason": "cold_start"}}}}`（无凭据）。
2. 模块 `harness/kaggle_lease.py`
   - 命令：`... smoke-list`
   - 结果：`rc=3`；stderr 原文：`账号 balsercamps 的 token 文件不可用，跳过只读冒烟`。
3. 模块 `scripts/kaggle_pipeline_backtest_20261218.py` / `harness/kaggle_stagger_sim.py`
   - 命令与结果见 §3；均为真实脚本进程调用。

未跑 `tick`/`run`：它们会走真实 Kaggle 写/提交路径，缺生产凭据且本 lane 不应产生远端副作用。

## 6. 生产回测 UNKNOWN 项

以下均**UNKNOWN，未假过**（无生产凭据）：

- Kaggle 真实 API 的 kernel 列表/状态/排队延迟：`smoke-list` 因 token 文件缺失未触达 API（rc=3）。
- 真实生产队列分布、失败/驱逐率、限额下的实际接班行为：离线仿真用内存 API + 注入时钟，不能替代生产观测。
- 生产参数是否已在部署面生效：本 lane 只读 beta 代码与账号配置，未部署、未跑生产 `tick`。

## 7. 新问题

无。4/5 槽轮转、第 5 槽备用是既有 `KAGGLE-SHAPING-PUSHGAP` 取舍；未发现代码回归。

## 8. 结论

1. beta `b1a242c` 上 shaping 形态未变：4h 硬底 + `max(相位, 4h)` + expiry override 仍受 4h 最终硬闸。
2. 72h 回测结论仍成立：预热后连续两周期 **min online=3、空窗 0**，滚动 4h 提交 ≤1，同 tick 替换 ≤1；tick=60/300/1800 与 queue=3.9/5.0h 一致。
3. 生产回测为 **UNKNOWN**（缺生产凭据），本 lane 不据此声称生产通过。
