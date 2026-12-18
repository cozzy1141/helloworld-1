# KAGGLE-SHAPING-SIM-BACKTEST-20261218：2 槽接班流水线 72h 离线仿真回测

- marker：`KAGGLE-SHAPING-SIM-BACKTEST-DONE`
- 分支：`fix/kaggle-shaping-sim-backtest-20261218`
- 性质：新增仿真脚本 + 本报告；**未改生产调度参数**（`harness/kaggle_lease.py`、`harness/kaggle-accounts.json` 均未改）。
- 仓库：`stickland1101/colab-lab`
- 隔离 clone：`/work/colab-lab-lane-est-20261218`
- 会话临时目录：`/tmp/lane-est-20261218/`
- 回测基线：`origin/beta` @ `92271c7`（含 shaping 祖先 `f0392ae`）

## 0. Gate0 与会话迁移

| 检查 | 实测 |
|---|---|
| hostname | `592c006984c3`（12 位 hex，**不单独**作为沙箱证据） |
| `/work` | 存在可写；`df -h /work` → `overlay 108G ... 107G avail`（>20G） |
| `/work/colab-lab` | `git rev-parse --is-inside-work-tree` → `true` |
| insteadOf | `https://github.com/` 与 `git@github.com:` → `https://code.stickland.top/v1/cred/v1/git/git/github/`；`https://cnb.cool/` → 对应 broker 路径 |
| credential.helper | `!cred-git-helper`（凭据走 capability broker；本报告不含凭据值） |
| 隔离 | 独立 clone + 独立 `/tmp/lane-est-20261218`，未使用共享 checkout |

结论：Gate0 **PASS**，未 BLOCKED。

**会话迁移说明（如实记录）**：本次任务期间发生多次网关错误/会话迁移。迁移后旧主机上的
`/work/*-*` 与 `/tmp/lane-*` 隔离目录不再可达，未提交内容无法确认保留。由于迁移前尚未产生
任何 git 提交，**没有已提交工作丢失**；每次迁移后均从磁盘现状重建隔离 clone，并以已推送的
checkpoint 为准继续。

## 1. 基线与祖先关系

```
$ git rev-parse origin/beta
92271c7734c1c06f52f51e63aac96333cbb283d6
$ git merge-base --is-ancestor f0392ae origin/beta; echo rc=$?
rc=0
$ git merge-base --is-ancestor f0392ae origin/main; echo rc=$?
rc=1
```

即 shaping 已在 beta 祖先链，main 尚未包含；本次回测基于 `origin/beta`。

## 2. 回测口径与参数

- 驱动的是**真实的** `kaggle_lease.KaggleLeaseController.reconcile()`，只把 Kaggle API 换成内存假实现、时钟按 tick 注入（复用 `harness/kaggle_stagger_sim.py`）；不触网、不读 token。
- 槽位：5 = online 目标 3 + 接班流水线 2（`DEFAULT_ONLINE_TARGET=3`、`DEFAULT_SUCCESSOR_SLOTS=2`）。
- 相位目标：`stagger_interval_s(5, 12h, 3.9h) = 11448s = 3.18h`，即 `(12h + 3.9h) / 5`。
- 提交硬底：
  - **生产现状**：账号文件 `stagger_min_push_gap_s=1800s`（30min）；
  - **PLAN 4h 场景**：命令行 `--push-gap-h 4`（只作用于仿真，不写回生产配置）。
- 时长：总 72h，预热 24h，**测量窗口 48h**；tick 300s（主）、1800s、60s（复核）。
- 验收：预热后**连续两个周期** `min online >= 2` 且空窗 = 0；周期按 `max(相位, 提交硬底) × 5` 计（4h 场景为 20h，3.18h 场景为 15.9h）。另检查同 tick 替换 <=1、滚动 4h 提交 <=1、接班管线 `ceil(lead/phase) <= 2`。

## 3. 结果

| 场景 | tick | 提交硬底 | 有效间隔 | online min/avg/max | 空窗 | 连续两周期 min | 同 tick 替换 | 滚动 4h 提交 | 结论 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| A 生产现状 | 300 | 1800s | 3.18h | 3 / 3.69 / 4 | 0h | [3, 3] | 1 | **2** | FAIL（4h 提交） |
| A 生产现状 | 60 | 1800s | 3.18h | 3 / 3.71 / 4 | 0h | [3, 3] | 1 | **2** | FAIL（4h 提交） |
| B PLAN 4h | 300 | 14400s | 4.00h | 3 / 3.00 / 3 | 0h | [3, 3] | 1 | 1 | PASS |
| B PLAN 4h | 1800 | 14400s | 4.00h | 3 / 3.00 / 3 | 0h | [3, 3] | 1 | 1 | PASS（rc=0） |
| B PLAN 4h | 60 | 14400s | 4.00h | 3 / 3.00 / 3 | 0h | [3, 3] | 1 | 1 | PASS |

**验收结论**：两种场景下「连续两周期 min online >= 2、空窗 0」均通过（实测 min=3）。
「提交 <= 1 台/4h」只在 B（显式 4h 提交硬底）通过；生产现状 A 在滚动 4h 内出现 2 次提交。

### 3.1 场景 A（生产现状 30min 硬底，tick=60）关键原文

```
"ok": false,
"phase_target": {"interval_s": 11448, "interval_h": 3.18, "push_gap_s": 1800, "effective_gap_h": 3.18},
"online_min": 3, "online_avg": 3.71, "online_max": 4, "online_zero_hours": 0.0,
"pushes": 15, "retires": 15, "ticks_with_batch_push": 0,
"pushes_per_slot": {"0": 3, "1": 3, "2": 3, "3": 3, "4": 3},
"slot_first_push_phase_h": {"0": 6.52, "1": 9.7, "2": 13.03, "3": 0.0, "4": 3.33},
"slot_avg_cycle_h": {"0": 16.14, "1": 16.22, "2": 16.14, "3": 16.22, "4": 16.14},
"min_push_gap_s": 11460,
"checks": {
  "acceptance_two_cycles_min_online": {"ok": true},
  "zero_gap_measure_window": {"ok": true, "value_h": 0.0},
  "one_replacement_per_tick": {"ok": true, "max_slots_touched_per_tick": 1},
  "submit_at_most_one_per_4h": {"ok": false, "max_pushes_in_rolling_4h": 2},
  "successor_pipeline_2_slots": {"ok": true}
}
```

### 3.2 场景 B（PLAN 4h 提交硬底，tick=60）关键原文

```
"ok": true,
"phase_target": {"interval_s": 11448, "interval_h": 3.18, "push_gap_s": 14400, "effective_gap_h": 4.0},
"online_min": 3, "online_avg": 3.0, "online_max": 3, "online_zero_hours": 0.0,
"pushes": 13, "retires": 12, "ticks_with_batch_push": 0,
"pushes_per_slot": {"0": 3, "1": 3, "2": 4, "3": 3},
"slot_first_push_phase_h": {"0": 8.0, "1": 12.0, "2": 0.0, "3": 4.0},
"slot_avg_cycle_h": {"0": 16.0, "1": 16.0, "2": 16.0, "3": 16.0},
"min_push_gap_s": 14400,
"checks": {
  "acceptance_two_cycles_min_online": {"ok": true, "cycle_h": 20.0,
    "value": [{"start_h": 0.0, "end_h": 20.0, "min_online": 3, "zero_ticks": 0, "ok": true},
              {"start_h": 20.0, "end_h": 40.0, "min_online": 3, "zero_ticks": 0, "ok": true}]},
  "one_replacement_per_tick": {"ok": true, "max_pushes_per_tick": 1, "max_retires_per_tick": 1, "max_slots_touched_per_tick": 1},
  "submit_at_most_one_per_4h": {"ok": true, "max_pushes_in_rolling_4h": 1},
  "successor_pipeline_2_slots": {"ok": true, "ceil_lead_over_phase": 2, "successor_slots": 2, "lead_h": 5.2}
}
```

### 3.3 2 槽接班流水线核验

`lead=5.2h`，相位 3.18h → `ceil(5.2/3.18)=2`；4h 有效间隔 → `ceil(5.2/4)=2`，均不超过 2 槽。
仿真中前代 drain 前后继已可接班，未出现空窗。

## 4. 新问题

1. **3.18h 相位与「提交 <=1 台/4h」数学冲突（已 `lane_notify` milestone seq=1）。**
   - 现象：生产提交硬底为 30min 时，3.18h 相位导致滚动 4h 内出现 2 次提交。
   - 证据：场景 A tick=60/300 均为 `"submit_at_most_one_per_4h": {"ok": false, "max_pushes_in_rolling_4h": 2}`；实测 `min_push_gap_s=11460`（tick=60）。
   - 影响：PLAN 的 4h 提交整形目标在生产现状下不成立；若要满足 4h，有效间隔被抬到 4h，本次仿真中轮转槽从 5 个降到 4 个（槽 4 在测量窗内无提交），online 恒为 3。
   - 建议：明确取舍——保留 4h 硬底（接受 4/5 槽轮转），或接受 3.18h 相位（放弃 4h 提交上限）。本 lane 未改生产参数。
2. **观察（非阻塞）**：4h 场景下 `pushes_per_slot` 只有槽 0–3，槽 4 未轮转；但 `online_min=3`、空窗 0，验收不受影响。属备用槽未启用，不是本次验收失败项。

## 5. 冒烟

- 模块：`scripts/kaggle_pipeline_backtest_20261218.py`（新增；真实调用 `KaggleLeaseController.reconcile()`，内存 API，不触网）。
- 确切命令（前台，72h 全量，tick=1800）：
  ```
  python3 scripts/kaggle_pipeline_backtest_20261218.py --hours 72 --warmup-h 24 --tick-s 1800 --push-gap-h 4 --json
  ```
- 结果：`RC=0`。关键指标原文：
  ```
  "ok": true
  "online_min": 3
  "online_avg": 3.0
  "online_zero_hours": 0.0
  "min_push_gap_s": 14400
  "max_pushes_4h": 1
  "max_slots_touched": 1
  "two_cycles": [3, 3]
  ```
- 72h/tick=60 同场景复核：JSON `"ok": true`，`online_min=3`、`online_zero_hours=0.0`、`max_pushes_in_rolling_4h=1`、`max_slots_touched_per_tick=1`。
- 负对照（生产 30min 硬底，tick=300/60）：JSON `"ok": false`，`"submit_at_most_one_per_4h": {"ok": false, "max_pushes_in_rolling_4h": 2}`（脚本按 `ok` 返回退出码 1）。

## 6. 改动文件

- `scripts/kaggle_pipeline_backtest_20261218.py`（新增）
- `reports/kaggle-shaping-sim-backtest-20261218.md`（本报告）

## 7. 推送与回读

- 只推本 lane 的 `fix/kaggle-shaping-sim-backtest-20261218`；未推 `main`/`beta`。
- 结算前回读：

```
$ git ls-remote origin refs/heads/fix/kaggle-shaping-sim-backtest-20261218
0c18dc17cd2eaa021b568265f4a3c2504ef5bf6e	refs/heads/fix/kaggle-shaping-sim-backtest-20261218
```

本报告提交前回读；本报告提交后的最终 HEAD 见结算 `lane_notify` done 的 commit 字段。
