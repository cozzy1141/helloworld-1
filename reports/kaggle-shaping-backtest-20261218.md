# KAGGLE-SHAPING-BACKTEST-20261218：shaping 1234619 入 beta 后的 72h 仿真回测取证

- marker：`KAGGLE-SHAPING-BACKTEST-DONE`
- 分支：`fix/kaggle-shaping-backtest-20261218`
- 性质：**纯报告/调查取证**。未改生产参数、未改代码；只新增本报告。
- 仓库：`stickland1101/colab-lab`
- 隔离 clone：`/work/colab-lab-lane-ksb-20261218-e972`
- 会话临时目录：`/tmp/lane-ksb-20261218-e972/`
- 回测对象：`origin/beta` @ `f0392ae`（shaping 源分支 `fix/kaggle-shaping-conflict-20261218` @ `1234619` 已在 beta 祖先链）

## 0. Gate0

| 检查 | 实测 |
|---|---|
| hostname | `6ca2f7a0dfc2`（12 位 hex，非 `hcss-ecs-47d5`；不单独据此判沙箱） |
| `/work` | 存在可写；`/work/colab-lab` 为目标仓 checkout，另有本 lane 隔离 clone |
| 磁盘 | `overlay 108G ... 103G avail`（>20G 门槛） |
| insteadOf | 全局已有 `https://github.com/` 与 `git@github.com:` → `https://code.stickland.top/v1/cred/v1/git/git/github/` rewrite |
| credential.helper | `!cred-git-helper`（凭据走 capability broker；本报告不含任何凭据值） |
| 隔离 | 未使用共享 checkout；本 lane 独立 clone + 独立 `/tmp/lane-ksb-20261218-e972` |

结论：Gate0 **PASS**，未 BLOCKED。

## 1. 基线/祖先关系（只读核验）

```
$ git rev-parse origin/beta
f0392aed74aa616a69c0fad84513bbae9dd1bae1

$ git merge-base --is-ancestor 1234619fed8e63be41e74de9b91cb4c39f7cb051 origin/beta
rc=0
```

即 `1234619`（KAGGLE-SHAPING-CONFLICT 报告头）确已包含在 beta `f0392ae` 中。本回测 checkout 为 `origin/beta`（本地 `beta-backtest`），未改代码。

## 2. 回测参数

- 驱动的是真实的 `kaggle_lease.KaggleLeaseController.reconcile()`，只把 Kaggle API 换成内存假实现、时钟按 tick 注入。
- `--hours 72 --warmup-h 24`：总长 72h，前 24h 预热，**测量窗口 48h**。
- `--queue-h 5 --slots 5 --busy-ratio 0`；`legacy=False`、`cold_start_batch=False`。
- tick：`1800s`（PLAN/前序取证口径）与 `60s`（脚本默认步长，稳健性复核）。
- 生命周期参数：`SESSION_MAX_S=12h`、`DRAIN_AT_S=11h`、successor lead `5.2h`。
- 相位间隔：`stagger_interval_s(5, 12h, 5h)=12240s (3.4h)`；防连推硬底 `1800s`。

## 3. 结果

### 3.1 48h 总长 / 24h warmup：rc=1（相位周期不足，复现任务描述）

```
python3 harness/kaggle_stagger_sim.py --hours 48 --warmup-h 24 --queue-h 5 --tick-s 1800 --json
rc=1
```

关键输出原文（JSON 摘要节选）：

```
"ok": false,
"window_h": 24.0,
"online_min": 3,
"online_avg": 3.41,
"online_zero_hours": 0.0,
"pushes": 7,
"retires": 7,
"ticks_with_batch_push": 0,
"slot_avg_cycle_h": {"0": null, "1": null, "2": 17.5, "3": 17.5, "4": null},
"checks": {
  "min_online": {"ok": true, "value": 3, "required": 3},
  "no_same_tick_batch_push": {"ok": true, "value": 0, "required": 0},
  "push_gap_floor": {"ok": true, "value_s": 12600, "required_min_s": 1800},
  "phase_cycle": {"ok": false, "value_h": {"2": 17.5, "3": 17.5, "4": null, "0": null, "1": null}, "expected_h": 17.0, "required_min_h": 16.15},
  "phase_gap": {"ok": true, "value_s": 12600, "required_min_s": 11628}
}
```

`rc=1` 由 `phase_cycle` 单项导致：24h 测量窗内部分槽不足两次提交，平均周期为 `null`；`min_online`、空窗、批量提交、push gap 均通过。

### 3.2 72h 总长 / 24h warmup，tick=1800：rc=0 PASS

```
python3 harness/kaggle_stagger_sim.py --hours 72 --warmup-h 24 --queue-h 5 --tick-s 1800 --json
rc=0
```

关键输出原文（JSON 摘要节选）：

```
"ok": true,
"window_h": 48.0,
"online_min": 3,
"online_avg": 3.41,
"online_max": 4,
"online_zero_hours": 0.0,
"pushes": 14,
"retires": 14,
"ticks_with_batch_push": 0,
"pushes_per_slot": {"0": 3, "1": 2, "2": 3, "3": 3, "4": 3},
"slot_first_push_phase_h": {"0": 10.5, "1": 14.0, "2": 0.0, "3": 3.5, "4": 7.0},
"slot_avg_cycle_h": {"0": 17.5, "1": 17.5, "2": 17.5, "3": 17.5, "4": 17.5},
"min_push_gap_s": 12600,
"expected_interval_s": 12240,
"checks": {
  "min_online": {"ok": true, "value": 3, "required": 3},
  "no_same_tick_batch_push": {"ok": true, "value": 0, "required": 0},
  "push_gap_floor": {"ok": true, "value_s": 12600, "required_min_s": 1800},
  "phase_cycle": {"ok": true, "value_h": {"2": 17.5, "3": 17.5, "4": 17.5, "0": 17.5, "1": 17.5}, "expected_h": 17.0, "required_min_h": 16.15},
  "phase_gap": {"ok": true, "value_s": 12600, "required_min_s": 11628}
}
```

含预热的全程摘要（原文）：`full_window: {"ok": false, "online_min": 0, "online_avg": 2.97, "online_zero_hours": 5.0, "ticks_with_batch_push": 0}`。冷启动前 5h 无在线属预热段；**测量窗口空窗为 0h**。

### 3.3 72h 总长 / 24h warmup，tick=60（默认步长）：rc=0 PASS

同一 `run_sim` + `summarize` 参数，仅 tick=60s：

```
"ok": true,
"window_h": 48.0,
"online_min": 3,
"online_avg": 3.52,
"online_max": 4,
"online_zero_hours": 0.0,
"pushes": 14,
"retires": 14,
"ticks_with_batch_push": 0,
"slot_first_push_phase_h": {"0": 6.8, "1": 10.2, "2": 13.6, "3": 0.0, "4": 3.4},
"slot_avg_cycle_h": {"0": 17.0, "1": 17.0, "2": 17.0, "3": 17.0, "4": 17.0},
"min_push_gap_s": 12240,
"expected_interval_s": 12240,
"checks": {
  "min_online": {"ok": true, "value": 3, "required": 3},
  "no_same_tick_batch_push": {"ok": true, "value": 0, "required": 0},
  "push_gap_floor": {"ok": true, "value_s": 12240, "required_min_s": 1800},
  "phase_cycle": {"ok": true, "value_h": {"3": 17.0, "4": 17.0, "0": 17.0, "1": 17.0, "2": 17.0}, "expected_h": 17.0, "required_min_h": 16.15},
  "phase_gap": {"ok": true, "value_s": 12240, "required_min_s": 11628}
}
```

## 4. 验收三项

| 验收 | tick=1800 | tick=60 | 结论 |
|---|---|---|---|
| `min online >= 3` | `online_min=3` | `online_min=3` | PASS |
| 空窗 = 0 | `online_zero_hours=0.0` | `online_zero_hours=0.0` | PASS（测量窗口） |
| 同时替换 <= 1 | 同一 tick 最多 1 次 push、1 次 retire，push+retire 合计最大 1 | 同一 tick 最多 1 次 push、1 次 retire；12 个 tick 出现 1 retire + 1 push，逐条核验为**同一 backend/slot 的 offboard→onboard**，即单槽替换 | PASS |

tick=60 的替换明细：`max_push_plus_retire_per_tick=2`，但 `max_pushes_per_tick=1`、`max_retires_per_tick=1`；对出现合计 2 的 12 个 tick，stderr 均为同一 backend 的 `offboard` + `onboard`（例如 `kaggle-balsercamps-1-...010000` → `kaggle-balsercamps-1-...180000`），不存在两个槽同 tick 替换。tick=1800 的 `max_push_plus_retire_per_tick=1`。

## 5. 相关测试（离线，未触网/未读凭据）

```
$ python3 -m pytest -q tests/test_kaggle_shaping_conflict_20261218.py tests/test_kaggle_stagger_plan_20261218.py tests/test_kaggle_stagger_phase_20261215.py tests/test_kaggle_stagger.py
rc=0
33 passed in 55.62s

$ python3 -m pytest -q tests/test_kaggle_stagger_sim.py tests/test_kaggle_lead_stagger_20261215.py tests/test_kaggle_lease.py
rc=0
116 passed in 233.63s (0:03:53)
```

合计 149 passed，rc=0。

## 6. 冒烟

本 lane 为纯报告，未修改任何模块；按要求真跑仿真脚本作为冒烟（真实 `KaggleLeaseController.reconcile()`，内存 API，不触网）：

- 模块：`harness/kaggle_stagger_sim.py`
- 命令：`python3 harness/kaggle_stagger_sim.py --hours 72 --warmup-h 24 --queue-h 5 --tick-s 1800 --json`
- 结果：`rc=0`；`"ok": true`、`online_min=3`、`online_zero_hours=0.0`、`ticks_with_batch_push=0`、`min_push_gap_s=12600`（完整摘见 §3.2）。
- 负对照：同脚本 `--hours 48 --warmup-h 24` → `rc=1`，仅 `phase_cycle` 失败（§3.1）。

## 7. 改动文件

- `reports/kaggle-shaping-backtest-20261218.md`（本报告）

## 8. 新问题

无。

## 9. 推送与回读

- 只推本 lane 的 `fix/kaggle-shaping-backtest-20261218`；不直推 `main`/`beta`。
- checkpoint `b8d8679` 推送后回读：

```
$ git ls-remote origin refs/heads/fix/kaggle-shaping-backtest-20261218
b8d8679c0b3381c31a4a4090aa2af8b3927f720d	refs/heads/fix/kaggle-shaping-backtest-20261218
```

- 本节补记提交是上述 checkpoint 的后继；最终 HEAD 以结算时的 ls-remote 为准。
