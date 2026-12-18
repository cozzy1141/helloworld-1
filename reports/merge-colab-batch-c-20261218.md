# MERGE-COLAB-BATCH-C-20261218：kaggle-proactive-reclaim@a9e2b51 合入 beta

- 分支：`fix/merge-colab-batch-c-20261218`
- Marker：`MERGE-COLAB-BATCH-C-DONE`
- 性质：merge 类（合入目标 `beta`）；未直推 `main`，未删除任何分支，未部署/重启。
- 仓库：`stickland1101/colab-lab`
- 源分支：`fix/kaggle-proactive-reclaim-20261218@a9e2b51dec1ab98f602b4c3530eb9af1359cd756`
- 隔离 clone：`/tmp/lane-merge-batch-c-2303/colab-lab`
- 会话临时目录：`/tmp/lane-merge-batch-c-2303/`
- 批次边界：6208 sweep / 6212 harness 在飞，不在本批；本批只合批 C。

## Gate0

| 检查 | 实测 |
|---|---|
| hostname | `42d82e7a17df`（12 位 hex，非 `hcss-ecs-47d5`；未单独据此判沙箱） |
| `/work` | 存在；`df -h /work` 可用 `106G`（>20G 门槛） |
| 目标 checkout | `/work/colab-lab`：`git rev-parse --is-inside-work-tree` → `true` |
| origin | `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git` |
| insteadOf | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof` 覆盖 `https://github.com/` 与 `git@github.com:`；另有 cnb 同形 rewrite |
| credential helper | `!cred-git-helper` |
| 隔离 clone | `git clone --no-tags https://github.com/stickland1101/colab-lab.git /tmp/lane-merge-batch-c-2303/colab-lab` → rc=0；clone 后 remote 显示 broker URL |

结论：Gate0 通过，未 BLOCKED。

## ls-remote（合并前）

| ref | 远端实测 | 说明 |
|---|---|---|
| `refs/heads/beta` | `1ae337862a64108bb282da2c39ca3ea0101c7847` | 与上轮 beta 头一致 |
| `refs/heads/fix/kaggle-proactive-reclaim-20261218` | `a9e2b51dec1ab98f602b4c3530eb9af1359cd756` | 与任务给定源支头一致 |
| `refs/heads/fix/merge-colab-batch-c-20261218` | 不存在 | 本报告分支为新建 |

- merge-base：`1ae337862a64108bb282da2c39ca3ea0101c7847`（恰为 beta 头）。
- 源支是 beta 的后代，`--is-ancestor` 合并前为否；本批非 no-op。

## Merge

```bash
git merge --no-ff --no-edit fix/kaggle-proactive-reclaim-20261218
```

- 结果：`Merge made by the 'ort' strategy.`；无冲突，无需语义裁决或强解。
- 改动：6 files changed, 197 insertions(+), 8 deletions(-)。
- merge commit：`4e5f5954f3d43cc594d32d391f621dab10f6e77a`
  - parents：`1ae337862a64108bb282da2c39ca3ea0101c7847`（beta）+ `a9e2b51dec1ab98f602b4c3530eb9af1359cd756`（源）

## 相关 pytest

全部在隔离 clone 的合并结果上离线执行。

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

结果：`rc=0`，`159 passed in 349.20s (0:05:49)`。

## 先失败后绿证据

红线：在合并前 beta 树 `1ae3378` 的临时 worktree 中，仅放入源支的新回归测试（不动生产代码），运行：

```bash
python3 -m pytest -q \
  tests/test_kaggle_stagger.py::test_proactive_reclaim_defers_drain_below_online_floor_until_successor_ready
```

结果：`rc=1`，`1 failed in 2.35s`；失败位置 `tests/test_kaggle_stagger.py:267: AssertionError`，差异原文含：

```text
E             + stopped
FAILED tests/test_kaggle_stagger.py::test_proactive_reclaim_defers_drain_below_online_floor_until_successor_ready
```

绿线：合并后同一用例：

```bash
python3 -m pytest -q \
  tests/test_kaggle_stagger.py::test_proactive_reclaim_defers_drain_below_online_floor_until_successor_ready
```

结果：`rc=0`，`1 passed in 2.11s`。

## 冒烟（修改模块 + 确切命令 + 脱敏结果）

| 修改模块 | 真跑命令 | 脱敏结果 |
|---|---|---|
| `harness/kaggle_lease.py` | 72h simulator CLI（内部真实推进 `KaggleLeaseController.reconcile()`，仅 Kaggle API 为内存假实现）：`python3 harness/kaggle_stagger_sim.py --hours 72 --warmup-h 24 --queue-h 3 --slots 5 --tick-s 1800 --min-online 3 --proactive-reclaim --json --workdir /tmp/lane-merge-batch-c-2303/smoke` | `rc=0`；`ok=true`（验收窗口 48h）；`online_min=3`、`online_avg=3.0`、`online_zero_hours=0.0`；`pushes=13`、`retires=12`；`min_push_gap_s=14400`；`max_pushes_in_rolling_4h=1`；`max_same_tick_slot_replacements=0`；`config.proactive_reclaim=true`；checks 全部 `ok=true`（`min_online` 3/3、`push_gap_floor` 14400/14400、`submit_at_most_one_per_4h` 1/1、`same_tick_replacement_at_most_one` 0/1、`phase_cycle` 16.0h≥15.2h、`phase_gap` 14400≥13680）。附注：JSON 的 `full_window`（含 24h 预热/冷启动）`online_min=0`、`online_zero_hours=3.0`，不在验收窗口内；验收窗口各项如上均达标。无凭据输出。 |
| `harness/kaggle_stagger_sim.py` | 上述 CLI 带新参数 `--proactive-reclaim` | `rc=0`；配置回显 `"proactive_reclaim": true`；JSON 摘要同上；stderr 为 `kaggle-lease` 运行日志，无 token/凭据。 |
| `harness/kaggle_lease.py` | `python3 harness/kaggle_lease.py --config harness/kaggle-accounts.json --state-dir /tmp/lane-merge-batch-c-2303/status_state --lease-file /tmp/lane-merge-batch-c-2303/status_state/kaggle-lease.json status` | `rc=0`；stderr 空；关键输出：`"leases": []`、`"min_push_gap_s": 14400`、`"effective_interval_s": 14400`、`"slot_phase_s": [0, 14400, 28800, 43200, 57600]`、`"gate_reason": "cold_start"`。 |

## 新问题

无。

## 推送与远端头

- `beta` 单次 push（无 force）：`1ae3378..4e5f595  beta -> beta`，`push_rc=0`。
- push 后 `git ls-remote origin refs/heads/beta refs/heads/fix/kaggle-proactive-reclaim-20261218`：
  - `beta` → `4e5f5954f3d43cc594d32d391f621dab10f6e77a`
  - `fix/kaggle-proactive-reclaim-20261218` → `a9e2b51dec1ab98f602b4c3530eb9af1359cd756`
- 祖先核验：`git merge-base --is-ancestor a9e2b51 4e5f595` → rc=0（源支已是新 beta 头的祖先）。
- 源支删除：按“禁删分支”要求未发起删除；源支保持 `a9e2b51`，无删除 403 可记，也未重试。
- 本报告分支 `fix/merge-colab-batch-c-20261218` 头见推送后的结算 ls-remote。
