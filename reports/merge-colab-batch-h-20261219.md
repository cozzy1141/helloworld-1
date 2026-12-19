# MERGE-COLAB-BATCH-H-20261219：批 H 合入 beta（逐支核头 + 祖先 + 冒烟）

- 分支：`fix/merge-colab-batch-h-20261219`
- Marker：`MERGE-COLAB-BATCH-H-DONE`
- 性质：merge 类（目标 `beta`）；本批 1 支实际合入、其余为 beta 既有祖先 no-op；未直推 `main`，未 force，未部署/重启。
- 仓库：`stickland1101/colab-lab`
- 隔离 worktree：`/tmp/lane-merge-colab-batch-h-20261219-a7c3e9/repo`（基于 `origin/beta`，未改共享 `/work/colab-lab` 工作树）
- 会话临时目录：`/tmp/lane-merge-colab-batch-h-20261219-a7c3e9/`

## Gate0

| 检查 | 实测 |
|---|---|
| hostname | `15d709efb5f7`（12 位 hex，非控制面 `hcss-ecs-47d5`；未单独据此判沙箱） |
| `/work` | 存在；`/work/colab-lab/.git` 正面核验存在且为真实 git 目录，目标仓 checkout 存在 |
| 磁盘 | `df -h /work /tmp`：overlay 108G，可用 `102G`（满足门槛） |
| remote | `origin` 经 insteadOf 重写为 broker `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git` |
| insteadOf | 4 条：GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:` |
| credential helper | `!cred-git-helper`（凭据走 capability，未写入本报告） |
| 隔离方式 | `git worktree add --detach ... origin/beta`，再建本 lane 分支；未在共享 checkout 上操作 |

结论：Gate0 通过，未 BLOCKED。

## 合并前 ls-remote / 祖先核（任务基线）

```text
03c59102f6487c44c0de0b920d4cdfbde56d8b54        refs/heads/beta
b396178dfcb1b872ac8f371493a15f06180bbda2        refs/heads/fix/kaggle-shaping-sim-backtest-20261218
f9b2616370884f1d910c66a646702e64de54801e        refs/heads/feat/executor-telemetry-colab-20261218
36efb81e9237f8e5a716f48c3f7b1415d98729d8        refs/heads/fix/executor-telemetry-colab-20261218
2b5f17a5901b24e0b8676eef7efcd2b47a1b65a6        refs/heads/fix/executor-telemetry-colab-producer-20261218
214d0f4a70a32d09e21d6ab10588b1776a3a3131        refs/heads/fix/colab-test-admin-skip-20261215
（无输出）                                      refs/heads/fix/workspace-sync-source-missing-20261218
```

## 逐支头核、祖先核与处理

| 批次项 | 远端实测 | 祖先核 | 处理 |
|---|---|---|---|
| workspace_sync source_missing @ `3c48de8` | 精确同名支已不存在（批 G 已删除） | `git merge-base --is-ancestor 3c48de8 HEAD` → rc=0 | 已是 beta 祖先 → **no-op**；无支可合、无支可删 |
| Kaggle shaping 相关 | `fix/kaggle-shaping-sim-backtest-20261218` = `b396178`（头对上） | 合并前 rc=1（非祖先）；merge-base=`92271c7` | **实际合入**，无冲突 |
| executor telemetry colab | `feat/...`=`f9b2616`、`fix/...`=`36efb81`、`fix/...-producer`=`2b5f17a` | 三头均 rc=0 | 均为 beta 祖先 → **no-op**，入清理清单 |
| test_admin_app skip @ `214d0f4` | `fix/colab-test-admin-skip-20261215` = `214d0f4`（头对上） | rc=0 | 疑已祖先 → 确认 **no-op**，入清理清单 |

## 合入

```text
$ git merge --no-ff --no-edit -m "Merge fix/kaggle-shaping-sim-backtest-20261218 (b396178) into beta" b396178dfcb1b872ac8f371493a15f06180bbda2
Merge made by the 'ort' strategy.
 reports/kaggle-shaping-sim-backtest-20261218.md | 157 +++++++++++++++++++++
 scripts/kaggle_pipeline_backtest_20261218.py    | 292 ++++++++++++++++++++++++++++++++
 2 files changed, 449 insertions(+)
MERGE_RC=0
```

- merge commit：`721a6d66239e0212f34b26e53395ad3bb66cef32`
  - parents：`03c59102f6487c44c0de0b920d4cdfbde56d8b54`（beta）+ `b396178dfcb1b872ac8f371493a15f06180bbda2`（源）
- 冲突：0；跳过项：0（workspace 支不存在，按 no-op 记录）。

## 合并后冒烟（确切命令 + 结果原文，已脱敏）

执行目录：`/tmp/lane-merge-colab-batch-h-20261219-a7c3e9/repo`；日志：同 lane `/tmp/lane-merge-colab-batch-h-20261219-a7c3e9/{smoke-1.log,smoke-2.log,pytest-key.log,backtest72.json}`。

```text
=== CMD1 true import ===
$ python3 -c "import harness.__main__, harness.kaggle_lease, harness.kaggle_stagger_sim; print('IMPORT_OK')"
IMPORT_OK
IMPORT_RC=0

=== CMD2 harness CLI ===
$ python3 -m harness env-report --help
usage: env_report.py [-h] [--out OUT] [--quiet] [--skip-net]

collect environment evidence

options:
  -h, --help  show this help message and exit
  --out OUT
  --quiet
  --skip-net
ENV_REPORT_HELP_RC=0

=== CMD3 新回测脚本 CLI ===
$ python3 scripts/kaggle_pipeline_backtest_20261218.py --help
usage: kaggle_pipeline_backtest_20261218.py [-h] [--hours HOURS]
                                            [--warmup-h WARMUP_H]
                                            [--queue-h QUEUE_H]
                                            [--slots SLOTS]
                                            [--min-online MIN_ONLINE]
                                            [--tick-s TICK_S]
                                            [--push-gap-h PUSH_GAP_H]
                                            [--no-account-overrides]
                                            [--out OUT] [--json]
BACKTEST_HELP_RC=0

=== CMD4 72h 真实回测（真跑 KaggleLeaseController.reconcile，内存 API，不触网） ===
$ python3 scripts/kaggle_pipeline_backtest_20261218.py --json
ok= True
summary= {"expected_interval_s": 11448, "min_push_gap_s": 14400, "online_avg": 3.0, "online_max": 3, "online_min": 3, "online_zero_hours": 0.0, "pushes": 13, "pushes_per_slot": {"0": 3, "1": 3, "2": 4, "3": 3}, "retires": 12, "slot_avg_cycle_h": {"0": 16.0, "1": 16.0, "2": 16.0, "3": 16.0}, "slot_first_push_phase_h": {"0": 8.0, "1": 12.0, "2": 0.0, "3": 4.0}, "ticks_with_batch_push": 0}
acceptance_two_cycles_min_online ok= True value= [{"start_h": 0.0, "end_h": 20.0, "min_online": 3, "zero_ticks": 0, "ok": true}, {"start_h": 20.0, "end_h": 40.0, "min_online": 3, "zero_ticks": 0, "ok": true}]
zero_gap_measure_window ok= True
min_online_measure_window ok= True value= 3 required= 2
one_replacement_per_tick ok= True
submit_at_most_one_per_4h ok= True
successor_pipeline_2_slots ok= True
no_same_tick_batch_push ok= True value= 0 required= 0
phase_cycle_not_faster ok= True
push_gap_floor ok= True
BACKTEST_72H_RC=0

=== CMD5 pytest 关键集 ===
$ python3 -m pytest -q tests/test_kaggle_shaping_conflict_20261218.py tests/test_kaggle_stagger_plan_20261218.py tests/test_kaggle_stagger_phase_20261215.py tests/test_kaggle_stagger.py tests/test_kaggle_stagger_sim.py tests/test_kaggle_lease.py
........................................................................ [ 51%]
...................................................................      [100%]
139 passed in 229.98s (0:03:49)
PYTEST_PIPE_RC=0
```

## 源支删除尝试与结果

先推送 beta 合入（`03c5910..721a6d6`，rc=0），再逐组尝试删除源支（未重试、未 force、未扩权）：

```text
$ git push origin --delete fix/kaggle-shaping-sim-backtest-20261218
 - [deleted]         fix/kaggle-shaping-sim-backtest-20261218
DELETE_ATTEMPT_RC=0
$ git ls-remote origin refs/heads/fix/kaggle-shaping-sim-backtest-20261218
（无输出）

$ git push origin --delete fix/executor-telemetry-colab-20261218 fix/colab-test-admin-skip-20261215
 - [deleted]         fix/colab-test-admin-skip-20261215
 - [deleted]         fix/executor-telemetry-colab-20261218
DELETE_ATTEMPT_RC=0

$ git push origin --delete feat/executor-telemetry-colab-20261218 fix/executor-telemetry-colab-producer-20261218
 - [deleted]         feat/executor-telemetry-colab-20261218
 - [deleted]         fix/executor-telemetry-colab-producer-20261218
DELETE_ATTEMPT_RC=0
```

- `fix/workspace-sync-source-missing-20261218`：已由批 G 删除，本次 ls-remote 无此 ref，未再尝试。
- 403 清单：**空**（本批删除尝试均 rc=0）。

## 推送结算

- beta 合入推送：`03c5910..721a6d6`，rc=0；`721a6d6` 为合入后 beta 头。
- 本报告提交随后推 `fix/merge-colab-batch-h-20261219` 与 `beta`；最终 beta 头 = 本报告提交（以推送后 `ls-remote` 与 `lane_notify done` 的 `commit` 字段为准）。
- 未直推 `main`，未 force，未动 `crawl` 目标。

## 新问题

- 无新增代码/阻塞问题；本批未遇 403。
- 观察：workspace_sync 源支在批 G 已被删除，说明批 H 清单与前批清理清单存在重叠；后续批次可在分发前按 ls-remote 去重，减少 no-op 项。

MERGE-COLAB-BATCH-H-DONE
