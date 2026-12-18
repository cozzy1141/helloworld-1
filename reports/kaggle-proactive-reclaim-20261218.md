# KAGGLE-PROACTIVE-RECLAIM-20261218：proactive_reclaim 不得击穿 min_online=3

- marker：`KAGGLE-PROACTIVE-RECLAIM-DONE`
- 分支：`fix/kaggle-proactive-reclaim-20261218`（基于 `beta@1ae3378`）
- 隔离工作树：`/work/colab-lab-reclaim-2233`（未改共享 `/work/colab-lab` checkout）
- 临时目录：`/tmp/lane-reclaim-2233/`
- 代码 checkpoint：`37f191081802f37610b3cb4864c92d1524baf294`（已推本分支）
- 基线：`1ae337862a64108bb282da2c39ca3ea0101c7847`（`beta`）

## 0. Gate0 / 会话恢复说明

- 原会话在传输中断后迁移；重建前确认当前主机 `/work/colab-lab-reclaim-2233` 与原 `/tmp/lane-reclaim-2233` 均不存在，旧会话未提交改动未保留。本报告所有结果均在新隔离树重放并重新真跑取得，未复用旧会话输出作为落盘证据。
- 当前主机 `/work` 存在，`df` 可用约 107G；`/work/colab-lab` 为 git 仓；`origin` 为 broker URL `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`，`insteadOf` 已将 `github.com`/`git@github.com` 指到 broker，`credential.helper=!cred-git-helper`。
- 仅从 broker clone 到唯一后缀隔离目录，仅推本 fix 分支；未推 `main`/`beta`，未删分支。

## 1. 根因与单机制修复

- 接缝：`harness/kaggle_lease.py::_tick_lease` 第 5 步 proactive drain 在 `now >= drain_at`（started+11h）就标记 draining 并在会话空时退休；`reconcile` 的 desync/handover/successor 路径下，4h push gap 使 successor 有时要到前代 drain 之后才 running，于是 5 槽/4h 硬底/11h 生命会周期出现 1h 在线缺口，`min_online=2`。
- 修复：新增 `_proactive_reclaim_keeps_online(account)`，在 proactive reclaim 退休门前检查同账号当前 ACTIVE 数；shaping 启用且账号容量 ≥ `DEFAULT_ONLINE_TARGET=3` 时，只有 `active > 3` 才允许提前排空。在线为 3 时保留前代到 successor 接班或 `expires_at` 自然到期；容量 <3 的旧夹具（1/2 槽）不套用该下限，避免改变既有 desync 语义。
- 未放宽 4h push gap，也未放宽滚动 4h≤1；`min_online>=3` 与滚动提交上限同时成立。
- `harness/kaggle_stagger_sim.py` 增加 `--proactive-reclaim` CLI 开关，使 proactive 冲突场景可真实 CLI 冒烟并写入配置回显。
- 回归测试：
  - `tests/test_kaggle_stagger.py::test_proactive_reclaim_defers_drain_below_online_floor_until_successor_ready`：在线=3 时 11h 不退休/不进 draining；在线=4 时只回收一个且仍保持 3 ACTIVE。
  - `tests/test_kaggle_lead_stagger_20261215.py` 与 `tests/test_kaggle_stagger_phase_20261215.py` 中原先按旧取舍写 `min>=2` 的 proactive 仿真断言/注释，校准为 `min>=3`；shaping 冲突文档说明同步修正。

## 2. 先失败后绿证据

红线（仅加回归测试、未加生产修复时）：

```bash
python3 -m pytest -q tests/test_kaggle_stagger.py::test_proactive_reclaim_defers_drain_below_online_floor_until_successor_ready
```

结果：`1 failed in 1.54s`；失败原文：

```text
>           assert row["status"] == kl.LEASE_ACTIVE, "在线=3 时不得提前回收"
E           AssertionError: 在线=3 时不得提前回收
E           assert 'stopped' == 'active'
E             
E             - active
E             + stopped
```

绿线（加生产修复后）：

```bash
python3 -m pytest -q tests/test_kaggle_stagger.py::test_proactive_reclaim_defers_drain_below_online_floor_until_successor_ready
```

结果：`1 passed in 1.57s`。

## 3. 相关 pytest 全量结果

```bash
python3 -m pytest -q \
  tests/test_kaggle_stagger.py \
  tests/test_kaggle_lead_stagger_20261215.py \
  tests/test_kaggle_stagger_phase_20261215.py \
  tests/test_kaggle_shaping_conflict_20261218.py \
  tests/test_kaggle_stagger_sim.py \
  tests/test_lease_no_reclaim_record_times_20261215.py \
  tests/test_kaggle_lease.py
```

结果：`rc=0`，`159 passed in 257.95s (0:04:17)`。

## 4. 72h simulator 真跑冒烟原文

真实 CLI 驱动真实 `KaggleLeaseController.reconcile()`（仅 Kaggle API 为内存假实现；日志隔离到 `/tmp/lane-reclaim-2233/smoke`）：

```bash
python3 harness/kaggle_stagger_sim.py --hours 72 --warmup-h 24 \
  --queue-h 3 --slots 5 --tick-s 1800 --min-online 3 \
  --proactive-reclaim --json --workdir /tmp/lane-reclaim-2233/smoke
```

- `rc=0`；`ok=true`
- `config`: `{"hours": 72.0, "warmup_h": 24.0, "queue_h": 3.0, "slots": 5, "busy_ratio": 0.0, "legacy": false, "cold_start_batch": false, "proactive_reclaim": true}`
- `online_min: 3`（要求 ≥3）
- `online_avg: 3.0`
- `online_zero_hours: 0.0`
- `pushes: 13`；`retires: 12`；`ticks_with_batch_push: 0`
- `min_push_gap_s: 14400`（要求 ≥14400）
- `max_pushes_in_rolling_4h: 1`（要求 ≤1）
- `max_same_tick_slot_replacements: 0`（要求 ≤1）
- `slot_avg_cycle_h`: `{"0": 16.0, "1": 16.0, "2": 16.0, "3": 16.0}`
- checks 原文：
  `{"min_online": {"ok": true, "value": 3, "required": 3}, "no_same_tick_batch_push": {"ok": true, "value": 0, "required": 0}, "push_gap_floor": {"ok": true, "value_s": 14400, "required_min_s": 14400}, "submit_at_most_one_per_4h": {"ok": true, "value": 1, "required": 1}, "same_tick_replacement_at_most_one": {"ok": true, "value": 0, "required": 1}, "phase_cycle": {"ok": true, "value_h": {"2": 16.0, "3": 16.0, "0": 16.0, "1": 16.0}, "expected_h": 20.0, "min_rotation_slots": 4, "required_min_h": 15.2}, "phase_gap": {"ok": true, "value_s": 14400, "required_min_s": 13680}}`

## 5. 冒烟（修改模块 + 确切命令 + 脱敏结果）

| 修改模块 | 真跑命令 | 脱敏结果 |
|---|---|---|
| `harness/kaggle_lease.py` | 上述 72h simulator CLI（内部真实启动/推进 `KaggleLeaseController.reconcile()`）及全量相关 pytest | `rc=0`；`ok=true`；`online_min=3`、`online_zero_hours=0.0`、`max_pushes_in_rolling_4h=1`、`max_same_tick_slot_replacements=0`；pytest `159 passed` |
| `harness/kaggle_stagger_sim.py` | 上述 CLI 带新参数 `--proactive-reclaim` | `rc=0`；配置回显 `proactive_reclaim=true`；JSON 摘要与上节一致；无凭据输出 |
| `tests/test_kaggle_stagger.py` / `tests/test_kaggle_lead_stagger_20261215.py` / `tests/test_kaggle_shaping_conflict_20261218.py` | `pytest -q` 对应 7 个相关测试文件 | `rc=0`；`159 passed in 257.95s`；红线用例先 `1 failed` 后 `1 passed` |

## 6. 新问题

无产品新问题。运维过程记录：会话迁移导致旧隔离目录丢失，已在当前主机从 broker 重建隔离 clone 并重跑全部验收；未触碰共享 checkout 或远端 `main`/`beta`。

## 7. 推送边界与远端头

- 代码 checkpoint 已推：`fix/kaggle-proactive-reclaim-20261218` → `37f191081802f37610b3cb4864c92d1524baf294`。
- `git ls-remote origin refs/heads/fix/kaggle-proactive-reclaim-20261218 refs/heads/beta`：
  - `fix/kaggle-proactive-reclaim-20261218` → `37f191081802f37610b3cb4864c92d1524baf294`（报告提交后最终头另附在结算）
  - `beta` → `1ae337862a64108bb282da2c39ca3ea0101c7847`（未改）
