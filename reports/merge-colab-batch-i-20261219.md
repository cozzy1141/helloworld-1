# MERGE-COLAB-BATCH-I-20261219：批 I 合入 beta（逐支核头 + 祖先 + 冒烟）

- 分支：`fix/merge-colab-batch-i-20261219`
- Marker：`MERGE-COLAB-BATCH-I-DONE`
- 性质：merge 类（目标 `beta`）；本批实际合入 **0 支**，候选提交均为目标 `beta` 既有祖先（含 1 项跨仓 bridge、1 项在飞 shaping 仿真排除）；未直推 `main`，未 force，未部署/重启。
- 仓库：`stickland1101/colab-lab`（`repo workdir=/work/colab-lab`）
- 隔离 worktree：`/tmp/lane-merge-batch-i-0448/repo`（基于 `origin/beta`，未改共享 checkout）
- 会话临时目录：`/tmp/lane-merge-batch-i-0448/`

## Gate0

| 检查 | 实测 |
|---|---|
| hostname | `0def35f8ad90`（12 位 hex，非控制面 `hcss-ecs-47d5`；未单独据此判沙箱） |
| `/work` | 存在；`/work/colab-lab` 为真实 git 仓（`git rev-parse --show-toplevel` → `/work/colab-lab`） |
| 磁盘 | `df -h /work /tmp`：overlay 108G，可用 `105G`（>=20G 门槛，未拒绝） |
| remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`（broker，非匿名直连 GitHub） |
| insteadOf | 4 条：`https://github.com/`、`git@github.com:` → `https://code.stickland.top/v1/cred/v1/git/git/github/`；`https://cnb.cool/`、`git@cnb.cool:` → `.../git/git/cnb/` |
| credential helper | `!cred-git-helper`（凭据走 capability，未读取/回显任何凭据值） |
| 隔离方式 | `git worktree add --detach /tmp/lane-merge-batch-i-0448/repo origin/beta`，再建本 lane 分支；未在共享 checkout 上切分支 |

结论：Gate0 通过，未 BLOCKED。

## 合并前 ls-remote（原文，任务基线）

```text
0ec54707c2a61bc1326a97dac6c3799619b2234d	refs/heads/beta
1234619fed8e63be41e74de9b91cb4c39f7cb051	refs/heads/fix/kaggle-shaping-conflict-20261218
a1fbc8e9e267fb67a582d70929deb194ff1bdfcf	refs/heads/fix/colab-harness-cred-module-20261218
22d3a7678cff736edb1c1de7bf59a8ef0dd12319	refs/heads/fix/workspace-sync-newapi-outage-20261215
```

`fix/colab-harness-cred-entry-20261218`、`fix/workspace-sync-source-missing-20261218` 已在批 G 删除，本批无此 ref。
跨仓 bridge：`git ls-remote --heads origin` 返回
`fatal: unable to access '.../bridge.git/': The requested URL returned error: 403`（未重试、未绕权），改用本机既有 remote-tracking ref 核验。

## 逐支头核、祖先核、独有提交与处理

| 批次项 | 远端/本机实测 | 祖先核（beta） | 独有提交 | 处理 |
|---|---|---|---|---|
| executor tier `f92baa8`（bridge 仓） | 无任何 ref 头等于 `f92baa8`；bridge `origin/beta`=`386e417` | `git merge-base --is-ancestor f92baa8 origin/beta` → rc=0 | `git rev-list --count origin/beta..f92baa8` = 0 | 已是 bridge beta 祖先 → **no-op**；无源支头可删（ls-remote 403） |
| Kaggle shaping `1234619` | `fix/kaggle-shaping-conflict-20261218` = `1234619`（头精确对上） | rc=0 | 0 | 已是 beta 祖先（`84a345f Merge fix/kaggle-shaping-conflict-20261218 (1234619) into beta`）→ **no-op 入清理** |
| harness cred 模块 `3e04b0c` | 精确支 `fix/colab-harness-cred-entry-20261218` 已由批 G 删除；另 `fix/colab-harness-cred-module-20261218`=`a1fbc8e` 含该提交 | rc=0 | 0 | 已是 beta 祖先（`f054f45 Merge fix/colab-harness-cred-entry-20261218 (3e04b0c) into beta`）→ **no-op 入清理** |
| workspace_sync newapi source_missing `3c48de8` | 精确支 `fix/workspace-sync-source-missing-20261218` 已由批 G 删除；另 `fix/workspace-sync-newapi-outage-20261215`=`22d3a76` 含该提交 | rc=0 | 0 | 已是 beta 祖先（`f0392ae Merge commit '3c48de8...' into beta`）→ **no-op 入清理** |
| shaping 仿真 6329（在飞） | 本地支 `fix/colab-kaggle-shaping-sim-20261219`，worktree `/work/colab-lab-kaggle-shaping-sim-20261219`，头 `0ec5470`（= beta 头；未在 ls-remote heads 中） | 头即 beta 头 | 0 | **在飞，排除**：未 merge、未删除、未改动其分支/工作树，避免冲突强合 |

实际合入尝试（隔离 worktree，beta 树；对 no-op 项各跑一次）：

```text
$ git merge --no-ff --no-edit -m "Merge fix/kaggle-shaping-conflict-20261218 (1234619) into beta" 1234619
Already up to date.
MERGE_RC=0
$ git merge --no-ff --no-edit -m "Merge fix/colab-harness-cred-entry-20261218 (3e04b0c) into beta" 3e04b0c
Already up to date.
MERGE_RC=0
$ git merge --no-ff --no-edit -m "Merge fix/workspace-sync-source-missing-20261218 (3c48de8) into beta" 3c48de8
Already up to date.
MERGE_RC=0
```

- 冲突：0；跳过项：0（在飞项按规则排除，不算跳过）。
- beta 代码树未变。

## 源支报告冒烟节查收

- `1234619`（`fix/kaggle-shaping-conflict-20261218`）：`reports/kaggle-shaping-conflict-20261218.md` 含 `## 5. 冒烟（dry 形态，真跑控制器/调度仿真）`：72h `kaggle_stagger_sim.py` rc=0 与只读 `kaggle_lease.py status` rc=0 原文，带 `KAGGLE-SHAPING-CONFLICT-DONE`。查收通过。
- `3e04b0c`（harness cred 模块入口）：无可独立查收的单独报告；diff 为 `harness/__main__.py` + `tests/test_harness_main.py`。在 beta 树复跑 CLI 与测试，见下节。
- `3c48de8`（workspace sync source missing）：`reports/workspace-sync-source-missing-20261218.md` 含 `## 冒烟（改动模块真实调用，原文脱敏）`：absent/empty/recovered 三形态真 `LeaseManager.sync_workspace` 调用与 `SMOKE_RESULT`/`CLI_RC=0` 原文。查收通过；本批在 beta 树复跑 empty 形态，见下节。
- `f92baa8`（bridge）：无报告 smoke 节可查收；在隔离 bridge worktree 真跑 Go 测试，见下节。

## 合并后冒烟（beta 树，确切命令 + 结果原文，已脱敏）

执行目录：`/tmp/lane-merge-batch-i-0448/repo`（bridge 项为 `/tmp/lane-merge-batch-i-0448/bridge-f92baa8`）；日志：`/tmp/lane-merge-batch-i-0448/{kaggle_sim.json,kaggle_backtest.json}`。

```text
=== CMD1 关键模块真 import ===
$ python3 -c "import harness.__main__, harness.cred, harness.executor_lease, harness.kaggle_lease, harness.kaggle_stagger_sim; print('IMPORT_OK')"
IMPORT_OK
IMPORT_RC=0

=== CMD2 harness cred CLI ===
$ python3 -m harness cred --help
usage: cred.py [-h] [--vault VAULT] [--key-file KEY_FILE]
               {init,put,get,list,rm,rotate,materialize-rclone,doctor} ...
positional arguments:
  {init,put,get,list,rm,rotate,materialize-rclone,doctor}
options:
  -h, --help            show this help message and exit
  --vault VAULT         仓库路径（默认 /tmp/.config/colab-lab/vault.json）
  --key-file KEY_FILE   密钥文件（默认 /tmp/.config/colab-lab/master.key）
CRED_HELP_RC=0
$ python3 -m harness cred doctor
[info ] master_key  无密钥文件（口令模式）
[warn ] vault       /tmp/.config/colab-lab/vault.json 还不存在
CRED_DOCTOR_RC=0

=== CMD3 workspace_sync 真调用（LeaseManager.sync_workspace，临时 StateStore + 假 runtime + 假凭据；源 newapi 为仅 .secrets 的空壳） ===
$ python3 /tmp/lane-merge-batch-i-0448/smoke_workspace_sync.py
{"lease": {"error": null, "workspace_sync_reason": "newapi=repo_empty", "workspace_sync_state": "no_data"}, "published_row": {"last_error": "", "workspace_sync_reason": "newapi=repo_empty", "workspace_sync_state": "no_data"}, "sync_workspace_rc": false}
CLI_RC=0

=== CMD4 Kaggle 调度仿真（真实 KaggleLeaseController.reconcile 路径，离线） ===
$ python3 harness/kaggle_stagger_sim.py --hours 72 --warmup-h 24 --queue-h 5 --tick-s 1800 --json
{"max_pushes_in_rolling_4h": 1, "max_same_tick_slot_replacements": 0, "min_push_gap_s": 14400, "ok": true, "online_avg": 3.0, "online_max": 3, "online_min": 3, "online_zero_hours": 0.0, "pushes": 13, "pushes_per_slot": {"0": 2, "1": 3, "2": 3, "3": 3, "4": 2}, "retires": 12, "slot_avg_cycle_h": {"0": 20.0, "1": 20.0, "2": 20.0, "3": 20.0, "4": 20.0}, "slot_first_push_phase_h": {"0": 16.0, "1": 0.0, "2": 4.0, "3": 8.0, "4": 12.0}, "ticks_with_batch_push": 0, "window_h": 48.0}
checks_ok=True n=7
min_online = {"ok": true, "required": 3, "value": 3}
push_gap_floor = {"ok": true, "required_min_s": 14400, "value_s": 14400}
no_same_tick_batch_push = {"ok": true, "required": 0, "value": 0}
SIM_RC=0

=== CMD5 Kaggle pipeline 72h 回测（真实控制器，内存 API） ===
$ python3 scripts/kaggle_pipeline_backtest_20261218.py --json
ok= True
summary= {"expected_interval_s": 11448, "min_push_gap_s": 14400, "online_avg": 3.0, "online_max": 3, "online_min": 3, "online_zero_hours": 0.0, "pushes": 13, "pushes_per_slot": {"0": 3, "1": 3, "2": 4, "3": 3}, "retires": 12, "slot_avg_cycle_h": {"0": 16.0, "1": 16.0, "2": 16.0, "3": 16.0}, "slot_first_push_phase_h": {"0": 8.0, "1": 12.0, "2": 0.0, "3": 4.0}, "ticks_with_batch_push": 0}
checks= {'acceptance_two_cycles_min_online': True, 'zero_gap_measure_window': True, 'min_online_measure_window': True, 'one_replacement_per_tick': True, 'submit_at_most_one_per_4h': True, 'successor_pipeline_2_slots': True, 'no_same_tick_batch_push': True, 'phase_cycle_not_faster': True, 'push_gap_floor': True}
BACKTEST_RC=0

=== CMD6 beta 树 Python 编译 ===
$ python3 -m compileall -q harness
COMPILEALL_RC=0

=== CMD7 pytest 关键集 ===
$ python3 -m pytest -q tests/test_kaggle_shaping_conflict_20261218.py tests/test_kaggle_stagger_plan_20261218.py tests/test_kaggle_stagger_phase_20261215.py tests/test_kaggle_stagger.py tests/test_kaggle_stagger_sim.py tests/test_kaggle_lease.py tests/test_harness_main.py
146 passed in 248.33s (0:04:08)
PYTEST_PIPE_RC=0
$ python3 -m pytest -q tests/test_executor_lease.py -k "WorkspaceSource or source_missing or empty_shell or absent_source or git_missing_source or note_skipped or WorkspaceSyncBackoff"
24 passed, 178 deselected in 2.65s
PYTEST_WS_PIPE_RC=0

=== CMD8 bridge f92baa8 Go 关键包测试（隔离 worktree） ===
$ git -C /work/bridge worktree add --detach /tmp/lane-merge-batch-i-0448/bridge-f92baa8 f92baa8
HEAD is now at f92baa8 feat(sched): executor tier grading for -backend auto
$ go test ./internal/sched ./internal/preflight ./cmd/bridge ./cmd/acp-remote
ok  	github.com/stickland1101/bridge/internal/sched	4.366s
ok  	github.com/stickland1101/bridge/internal/preflight	23.017s
ok  	github.com/stickland1101/bridge/cmd/bridge	31.597s
ok  	github.com/stickland1101/bridge/cmd/acp-remote	86.456s
GO_TEST_PIPE_RC=0
```

## 源支删除尝试与结果

仅在确认头为 `beta` 祖先、冒烟通过后，逐支尝试一次（未重试、未 force、未扩权）：

```text
$ git push origin --delete fix/kaggle-shaping-conflict-20261218
 - [deleted]         fix/kaggle-shaping-conflict-20261218
DELETE_ATTEMPT_RC=0
$ git push origin --delete fix/colab-harness-cred-module-20261218
 - [deleted]         fix/colab-harness-cred-module-20261218
DELETE_ATTEMPT_RC=0
$ git push origin --delete fix/workspace-sync-newapi-outage-20261215
 - [deleted]         fix/workspace-sync-newapi-outage-20261215
DELETE_ATTEMPT_RC=0
$ git ls-remote origin refs/heads/fix/kaggle-shaping-conflict-20261218 refs/heads/fix/colab-harness-cred-module-20261218 refs/heads/fix/workspace-sync-newapi-outage-20261215
（无输出）
```

- `fix/colab-harness-cred-entry-20261218`、`fix/workspace-sync-source-missing-20261218`：批 G 已删除，本次 ls-remote 无 ref，未再尝试。
- bridge `f92baa8`：无同头源支；且 bridge ls-remote 403，未尝试删除。
- 在飞 `fix/colab-kaggle-shaping-sim-20261219`：**未尝试删除**。
- 403 清单：bridge ls-remote 读 403（记录，不重试）；colab-lab 删除均 rc=0。

## 推送结算

- 本批实际合入 0 支，`beta` 无需移动：推送前后 `git ls-remote origin refs/heads/beta` = `0ec54707c2a61bc1326a97dac6c3799619b2234d`（中途一次 522 瞬时错误，重试后正常；非 403，未绕权）。
- 只推本 lane 分支 `fix/merge-colab-batch-i-20261219`（含本报告与 marker）；未直推 `main`，未 force。
- 推送后 `ls-remote` 头自核：beta 仍为 `0ec5470`；lane 分支头 = 本报告提交（以 `lane_notify done` 的 `commit` 字段为准）。

## 新问题

- 无新增代码/阻塞问题。
- 观察 1：本批 4 个候选提交全部已是 beta 祖先（批 G/H 已合入或清理），说明分发清单与前批清理存在重叠；建议分发前按 ls-remote + 祖先核去重。
- 观察 2：bridge 仓 ls-remote 读返回 403，本批无法远端核头，只能以本机既有 ref 核验；若后续需要 bridge 写操作，需先解决该仓凭据/权限。

MERGE-COLAB-BATCH-I-DONE
