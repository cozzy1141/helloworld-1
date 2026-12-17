# KAGGLE-SHAPING-CONFLICT-20261218：4h shaping floor 与 min online>=3 冲突 + lead_reserved 饿死第 5 槽

- marker：`KAGGLE-SHAPING-CONFLICT-DONE`
- 分支：`fix/kaggle-shaping-conflict-20261218`（基于 `8a28058`，已推 `a1899e1`；本报告提交随后推同支）
- 隔离工作树：`/work/colab-lab-kaggle-shaping-conflict-20261218`（未共享 `/work/colab-lab` checkout）
- 会话临时目录：`/tmp/lane-kaggle-shaping-conflict-20261218/`

## 0. Gate0 / 现场

- `hostname=023f7a9cb1ff`（12 位 hex 不单独作为沙箱证据）；`/work` 存在且可写，`df -h /work` 可用 107G（>20G）→ PASS。
- `git config --global --get-regexp insteadof` 已有 `https://github.com/` → cred 代理 rewrite；cred helper 沿用租约配置，未读取/回显任何 token。
- 迁移说明：上一租约中断后本机原 `/work/colab-lab-kaggle-shaping-conflict-20261218` 与 `/tmp/lane-*` 不在，已按远端分支 `origin/fix/kaggle-shaping-conflict-20261218` @ `a1899e1` 恢复；未重做已提交代码。

## 1. 根因

1. **数学冲突**：5 槽、`SESSION_MAX_S=12h`、`queue_est=5h`、`DRAIN_AT_S=11h`、online 目标 3。
   - 稳态要求每槽相位间隔 `<= DRAIN_AT_S / online_target = 11h / 3 = 3h40m (13200s)`；
   - 生命周期导出的相位 `(12h+5h)/5 = 3.4h (12240s)` 原本可达标；
   - 修前把 shaping 硬底/最小相位抬到 4h (14400s)，在线均值上限跌到 `5*11/20=2.75`，`min online>=3` 数学上不可达（回测 `min=2`、均值 2.41）。
2. **第 5 槽饿死**：`ensure_pool` 的 `lead_reserved` 在前代尚未进入 lead 窗口（`remaining > lead`）时也按 lookahead 预留相位，空槽补位被长期挡住，只轮转 4 槽（回测槽相位仅 0/1/2/3 有记录，槽 4 为 0）。
3. **参数口径未对齐**：PLAN 目标为 online 3 + successor 2 槽 = 总并发 5、successor lead 5.2h (18720s，锚 `drain_at`)，修前仍为 lead 4h、hard gap/phase 4h。

## 2. FAIL_TO_PASS（修前失败原文脱敏）

脚本：`tests/test_kaggle_shaping_conflict_20261218.py`（参数契约 + `lead_reserved` 场景 + 72h/1800s tick 仿真；`--quick` 跳过仿真）。

修前（`abcd934`，即本支修复前、等价于 4h shaping floor 口径）命令：

```
git archive abcd934 | tar -x -C /tmp/lane-kaggle-shaping-conflict-20261218/pre_abcd934
cp tests/test_kaggle_shaping_conflict_20261218.py /tmp/lane-kaggle-shaping-conflict-20261218/pre_abcd934/tests/
cd /tmp/lane-kaggle-shaping-conflict-20261218/pre_abcd934
python tests/test_kaggle_shaping_conflict_20261218.py
```

rc=`1`，关键失败原文：

```
FAIL_TO_PASS shaping contract: FAIL
 - shape_interval_conflict: interval=14400s (4.00h) > DRAIN_AT_S/online_target=13200s (3.67h) => avg online<=2.75 < 3
 - min_push_gap_conflict: 14400s > DRAIN_AT_S/online_target=13200s
 - lead_reserved_starvation: ensure_pool started=0 (remaining=5.80h > lead=5.20h, slot0 drain_at=1800039600, last_push_at=1800000000, endpoint expects empty slot fill when predecessor not yet in lead window)
 - sim_min_online_conflict: online_min=2 (required 3), avg=2.41, interval=14400s, phases={'0': 15.0, '1': 0.0, '2': 5.0, '3': 10.0}
 - sim_fifth_slot_starved: active rotating slots=4/5 phases={'0': 15.0, '1': 0.0, '2': 5.0, '3': 10.0}
```

修后同脚本（当前分支）：

```
python tests/test_kaggle_shaping_conflict_20261218.py
```

rc=`0`，关键输出：

```
FAIL_TO_PASS shaping contract: PASS
 - lead=5.2h, online_target=3, successor_slots=2, max_concurrent=5, phase_interval<=DRAIN_AT_S/3, 5 slots resident, min_online>=3
```

## 3. 修法（单机制：shaping 自洽 + 补槽不被 lead 预留饿死）

- `harness/kaggle_lease.py`：
  - `SUCCESSOR_LEAD_MIN_S = int(5.2 * 3600)`（18720s），`DEFAULT_SUCCESSOR_LEAD_S` / alert horizon 同步；`clamp_successor_lead_s` 下限保护为 5.2h；`kaggle-accounts.json` 的 `successor_lead_s`、`successor_lead_min_s`、`successor_lead_alert_horizon_s` 对齐 18720。
  - 明确 PLAN 常量：`DEFAULT_ONLINE_TARGET=3`、`DEFAULT_SUCCESSOR_SLOTS=2`、`DEFAULT_MAX_CONCURRENT=5`。
  - 移除 4h shaping 硬底：`DEFAULT_STAGGER_MIN_INTERVAL_S=0`，`stagger_interval_s` 由生命周期/槽数导出 `(12h+5h)/5=3.4h`；`DEFAULT_STAGGER_MIN_PUSH_GAP_S=30min`，仅作 `expiry_override` 防连推硬底。
  - `ensure_pool` 的 `lead_reserved` 增加 resident 门槛：`resident_floor = min(DEFAULT_ONLINE_TARGET, max(1, account.max_concurrent - DEFAULT_SUCCESSOR_SLOTS))`，仅当 `live_now >= resident_floor`（默认 3）才预留相位给 lead；未达目标时空槽可补，第 5 槽不再饿死。
- `harness/kaggle_stagger_sim.py`：同步仿真文档口径（3.4h 相位、5.2h lead、30min 防连推底）。
- `tests/test_kaggle_shaping_conflict_20261218.py`：FAIL_TO_PASS 契约/仿真脚本；`tests/test_kaggle_stagger_plan_20261218.py`：PLAN 参数与 phase gate 回归；既有 lead/lease/phase/stagger 测试按新口径对齐。

## 4. PASS_TO_PASS 相关回归

全部离线，未触网、未读凭据：

- `tests/test_kaggle_shaping_conflict_20261218.py`：2 passed
- `tests/test_kaggle_stagger_plan_20261218.py` + `test_kaggle_stagger_phase_20261215.py` + `test_kaggle_stagger.py` + `test_kaggle_lease.py`：136 passed（含 shaping/plan）
- `tests/test_kaggle_lead_stagger_20261215.py`：11 passed
- `tests/test_kaggle_stagger_sim.py`：2 passed
- 相关补充（`test_kaggle_successor_link.py`、`test_lease_params.py`、`test_kaggle_provider_sessions_max_20261215.py`、`test_lease_no_reclaim_record_times_20261215.py`、`test_claim.py`、`test_survival_log.py`）：139 passed

## 5. 冒烟（dry 形态，真跑控制器/调度仿真）

1. 调度控制器 72h 离线仿真（真实 `KaggleLeaseController.reconcile()`，内存假 API）：

```
python3 harness/kaggle_stagger_sim.py --hours 72 --warmup-h 24 --queue-h 5 --tick-s 1800 --json
```

rc=`0`，关键输出行（JSON 摘要）：

```
online_min=3
online_avg=3.41
min_push_gap_s=12600
ticks_with_batch_push=0
slot_first_push_phase_h={'0': 10.5, '1': 14.0, '2': 0.0, '3': 3.5, '4': 7.0}
slot_avg_cycle_h={'0': 17.5, '1': 17.5, '2': 17.5, '3': 17.5, '4': 17.5}
checks={'min_online': {'ok': True, 'value': 3, 'required': 3}, ... 'push_gap_floor': {'ok': True, 'value_s': 12600, 'required_min_s': 1800}}
```

2. 租约控制器只读快照（dry status，状态/租约文件隔离到 `/tmp/lane-.../smoke_state`）：

```
python3 harness/kaggle_lease.py --config harness/kaggle-accounts.json \
  --state-dir /tmp/lane-kaggle-shaping-conflict-20261218/smoke_state \
  --lease-file /tmp/lane-kaggle-shaping-conflict-20261218/smoke_state/kaggle-lease.json status
```

rc=`0`，关键输出：

```
successor_lead={'effective_s': 18720, 'hours': 5.2, 'anchor': 'drain_at', 'alert_horizon_s': 18720, 'configured_s': 18720, 'min_s': 18720, ...}
stagger=... 'default_queue_est_s': 18000, 'min_push_gap_s': 1800, 'accounts': {'balsercamps': {'cycle_s': 61200, 'slots': 5, 'interval_s': 12240, ...}}
leases=0
```

## 6. 改动文件

- `harness/kaggle-accounts.json`
- `harness/kaggle_lease.py`
- `harness/kaggle_stagger_sim.py`
- `tests/test_kaggle_shaping_conflict_20261218.py`
- `tests/test_kaggle_stagger_plan_20261218.py`
- `tests/test_kaggle_lead_stagger_20261215.py`
- `tests/test_kaggle_lease.py`
- `tests/test_kaggle_stagger.py`
- `tests/test_kaggle_stagger_phase_20261215.py`
- `tests/test_kaggle_stagger_sim.py`
- `reports/kaggle-shaping-conflict-20261218.md`

## 7. 新问题

- 无。
