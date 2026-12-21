# Colab 供台变薄核查 thin3（2026-12-22，checkpoint）

- Lane：`fix/colab-supply-thin3-20261222`
- Marker：`COLAB-SUPPLY-THIN3-DONE`
- Repo：`colab-lab`
- 工作区：`/work/colab-lab-thin3`（`git worktree`，基于 `origin/beta`）
- 基线：`beta` = `f113a73fb19724f220e15481cc0b4558617a429e`（`git ls-remote` 实核）
- 部署：**未部署**。只推本分支；不合 beta/main。

## 0. Gate0（正面核）

| 条件 | 实际值 | 结论 |
| --- | --- | --- |
| 主机名不是控制面 `hcss-ecs-47d5` | `ba6b8d04279a`（12 位 hex 不单独当沙箱证明，其余条件同时正面核） | 通过 |
| `/work` 存在 | 存在 | 通过 |
| 目标仓是 git 仓 | `/work/colab-lab` 是 git 仓（HEAD `9af8612` main） | 通过 |
| remote 经 insteadOf 指向 broker | `https://github.com/` → `https://code.stickland.top/.../github/`；`origin` 指 broker | 通过 |
| 磁盘充足 | `df -h /work`：108G，107G avail（2% used） | 通过 |

## 1. 现状核对（checkpoint，续写中）

- `beta f113a73` = `main 9af8612` + thin2（`0fbc52d`）：
  ```
  $ git log --oneline -6 origin/beta
  f113a73 docs(reports): merge-colab-batch2-20261221 (MERGE-COLAB-BATCH2-DONE)
  6187205 Merge fix/colab-supply-thin2-20261221 into beta (no-ff; merge-colab-batch2)
  0fbc52d fix(rotation): unblock supply thin top-up and register relay policy before create
  25ea8f3 chore(checkpoint): start colab supply thin2 lane
  1a6b887 Merge branch 'fix/colab-replenish-stagger-minserving-20261221' into beta
  c8dfd4b fix(rotation): 低于 min_serving 时错峰不挡补位
  ```
- `git diff --stat origin/main..origin/beta -- harness/rotation.py harness/rotation_controller.py harness/supply_policy.py harness/scheduler.py`
  ```
   harness/rotation.py            |  23 +++++--
   harness/rotation_controller.py | 140 +++++++++++++++++++++++++++++++++++++++++
   2 files changed, 158 insertions(+), 5 deletions(-)
  ```
- 定向回归（beta 基线）：`PYTHONPATH=harness python3 -m pytest tests/test_supply_policy.py tests/test_rotation.py tests/test_bringup_backoff_counted_20261220.py -q` → `161 passed, 8 subtests passed in 1.70s`
- thin2 真冒烟（beta 基线）：
  ```
  $ PYTHONPATH=harness python3 tests/smoke_colab_supply_thin2_20261221.py
  SMOKE_OK
  SMOKE_RC=0
  ```
  `pool_state={serviceable:2, min_serving:4, gap:2, stagger_bypass:"below_min_serving", ...}`

（本文件为 checkpoint，最终结算会补：relay 证据口径核查、代码小修 + 冒烟 rc 原文、假设表、全流程节、新问题、护栏。）
