# Merge batch CI · colab-lab · 2026-12-20

- Lane: `fix/merge-colab-batch-ci-20261220`
- Marker: **`MERGE-COLAB-CI-BLOCKED`**（DONE marker 未写：源支 (2) 不存在）
- Repo: `colab-lab`
- 隔离目录: `/work/colab-merge-ci-1933`（唯一后缀 `1933`）
- 会话临时: `/tmp/lane-merge-colab-batch-ci-20261220/`
- 性质: merge 批 CI。任务指定按序合 (1) `fix/bringup-backoff-counted-20261220`（7091）
  与 (2) `fix/merge-colab-batch-ch-20261220`（7089 报告支，已合 7074 kaggle-push-silence）。

## 0. Gate0

| 检查 | 证据 | 结果 |
|---|---|---|
| `/work` 正面证实 | `ls -d /work` → `/work`；`/work/colab-lab` 为 git checkout | PASS |
| 主机 | `hostname` → `3b8378512014`（12 位 hex，**不单独**作为沙箱证据）；`workspace_info` 正面给出 `control_host=hcss-ecs-47d5` | PASS（辅助） |
| 磁盘 | `df -h /work` → overlay 108G，可用 90G（≥ 2G 停止线，远高于 20G 重活线） | PASS |
| remote 走 broker | `git config --get-regexp 'url\..*\.insteadof'` 已有 github https/ssh、cnb https/ssh 4 条重写；`credential.helper=!cred-git-helper`；`origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git` | PASS |
| 隔离 | broker URL 独立 clone `/work/colab-merge-ci-1933`，未在共享 checkout 改动 | PASS |

判定：**Gate0 PASS**，非 BLOCKED。

## 1. 合前源支核验（`ls-remote` 现查）

合前 `beta=c2b9275ab1c8fae508550ab335f5d5cd84f3222a`。

```text
$ git ls-remote origin refs/heads/fix/bringup-backoff-counted-20261220 \
    refs/heads/fix/merge-colab-batch-ch-20261220 refs/heads/beta
c2b9275ab1c8fae508550ab335f5d5cd84f3222a	refs/heads/beta
c6766d597d3286d97b689d395c7b242abb1222bb	refs/heads/fix/bringup-backoff-counted-20261220
（fix/merge-colab-batch-ch-20261220：0 行）
```

| 源支 | ls-remote | 与 beta 关系 | 独有提交 | 变更文件 | 处置 |
|---|---|---|---|---|---|
| (1) `fix/bringup-backoff-counted-20261220` | `c6766d597d32` | 非 beta 祖先；merge-base=`3442365c`（main） | 1（`c6766d5`） | `harness/rotation_controller.py`、`tests/test_bringup_backoff_counted_20261220.py`、`tests/smoke_bringup_backoff_counted_20261220.py` | 合入 |
| (2) `fix/merge-colab-batch-ch-20261220` | **不存在（0 行）** | N/A | N/A | N/A | **跳过 / BLOCKED，不伪造** |

### 1.1 (1) 祖先/独有/冲突预判

```text
$ git merge-base origin/beta c6766d5
3442365cf7d16071622ea9a1b4e29a8b9b739968
$ git merge-base --is-ancestor origin/beta c6766d5; echo $?
1
$ git merge-base --is-ancestor c6766d5 origin/beta; echo $?
1
$ git log --oneline origin/beta..c6766d5
c6766d5 fix(rotation): keep live failed lease ids when trimming backoff_counted
$ git merge-tree --write-tree origin/beta c6766d5
f0f1be43c47ace9a0e9b0a3ae0db7e46f8a536e7
rc=0
```

无冲突（merge-tree rc=0），可合。

### 1.2 (2) 缺失，不伪造

`git ls-remote` 全量 `refs/heads/fix/*` 只有 `fix/merge-colab-batch-cg-20261220`，没有 `...-ch-...`；
本机所有 checkout 的 ref 也无该支。**未**用 cg 或 beta 冒充。

可核实的既有事实：CH lane 的实际合入工作已经在 beta：

```text
$ git log --oneline -1 origin/beta
c2b9275 Merge fix/kaggle-push-silence-20261220 into beta (no-ff; PLAN§3)
```

CH lane 的 done 通知记录（本机 session 记录）为
`lane_id=merge-colab-batch-ch-20261220 marker=MERGE-COLAB-CH-DONE branch=beta commit=c2b9275`。
即 CH 的内容已在 beta；但它没有留下任务所称的 `fix/merge-colab-batch-ch-20261220` 报告支，
因此没有可合 ref，也没有可查的 branch report。

### 1.3 7091 settlement smoke 查收

指定的 (2) 报告支不存在，无法从 branch report 查。改查本机 7091 lane 的结算记录
（`/tmp/.pi/agent/sessions/2026-12-20T11-24-19-910Z_01a29332-0a2c-7229-bb2c-6d6b34ede14b.jsonl`）：

- 单元 fixture：`Ran 5 tests ... OK`，FAIL_TO_PASS 修复前 `AssertionError: 9 != 7`。
- 冒烟：`python3 tests/smoke_bringup_backoff_counted_20261220.py` → `SMOKE_OK`，
  `{"backoff_counted_in": 216, "backoff_counted_out": 200, "cozzy1147_failures_after_two_ticks": 5495, ...}`。
- 已在合后 beta+7091 头重跑，结果见 §3。

## 2. 合并

从 `origin/beta`（`c2b9275`）开本支，`--no-ff` 合入 (1)：

```text
$ git merge --no-ff --no-edit origin/fix/bringup-backoff-counted-20261220
Merge made by the 'ort' strategy.
 harness/rotation_controller.py                  |  55 +++-
 tests/smoke_bringup_backoff_counted_20261220.py | 182 +++++++++
 tests/test_bringup_backoff_counted_20261220.py  | 395 +++++++++++++++
 3 files changed, 622 insertions(+), 10 deletions(-)
rc=0
```

- 合并提交：`6f5b849635adf5a00b7e9c8ea6deda5ce0abf2fb`
  （父：`c2b9275ab1c8` + `c6766d597d32`）
- 无冲突，未强解。
- (2)：**未合**（无 ref；内容已在 beta，不重复合、不伪造）。

## 3. 合后冒烟（`6f5b849`，真执行）

修改模块：`harness/rotation_controller.py` + 两个 bringup/backoff 测试/冒烟 fixture。

### 3.1 7091 单元 fixture

```text
$ TMPDIR=/tmp/lane-merge-colab-batch-ci-20261220 python3 tests/test_bringup_backoff_counted_20261220.py -v
...
Ran 5 tests in 0.186s
OK
rc=0
```

### 3.2 7091 冒烟（真 tick + 合成 state/rotation 快照 dry-run）

```text
$ TMPDIR=/tmp/lane-merge-colab-batch-ci-20261220 python3 tests/smoke_bringup_backoff_counted_20261220.py
SMOKE_OK
{"backoff_counted_in": 216, "backoff_counted_out": 200, "cozzy1147_failures_after_two_ticks": 5495, "cozzy1147_until_delta_from_now": 900.0, "create_accounts": ["cozzy1148"], "leases": 200, "plan_actions": ["UnassignLease", "UnassignLease", "Alert", "CreateLease"], "plan_reason": "warm ready, active healthy + min_serving top-up", "pool_state": {"gap": 2, "max_serving": 8, "min_serving": 4, "serviceable": 2, "top_up": "pool", "top_up_blocked": null, "top_up_blocked_detail": null, "warm_present": true, "warm_valid": true}}
rc=0
```

### 3.3 rotation 回归 pytest

```text
$ TMPDIR=/tmp/lane-merge-colab-batch-ci-20261220 python3 -m pytest -q -p no:cacheprovider \
    tests/test_rotation.py tests/test_rotation_controller.py tests/test_rotation_dual_lease.py \
    tests/test_rotation_executor_events.py tests/test_rotation_l2fix3.py tests/test_rotation_l2fix4.py \
    tests/test_rotation_portfix.py tests/test_rotation_proxy_target.py tests/test_rotation_reachability.py \
    tests/test_rotation_rescue.py tests/test_rotation_tiers.py tests/test_admin_ensure_rotation_gate.py \
    tests/test_bringup_backoff_counted_20261220.py
553 passed, 8 subtests passed in 47.96s
rc=0
```

### 3.4 CLI/import smoke

`rotation_controller` 无 CLI main；做 import + 编译冒烟：

```text
$ PYTHONPATH=harness python3 -c 'import rotation_controller; print("IMPORT_OK", rotation_controller.__name__)'
IMPORT_OK rotation_controller
rc=0
$ python3 -m py_compile harness/rotation_controller.py && echo COMPILE_OK
COMPILE_OK
rc=0
```

## 4. beta 头 before/after

- before: `c2b9275ab1c8fae508550ab335f5d5cd84f3222a`
- after: `c2b9275ab1c8fae508550ab335f5d5cd84f3222a`（本 lane 未推 beta；只推本分支，待主会话合入）

## 5. 源支删除

- 未删除。本支尚未合入 beta，删 (1) 会丢掉待合/待主会话 PR 的源；7091 的部署还需主会话对 main 开 PR。
- (2) 本就不存在，无可删。
- 403：无（未发起删除）。

## 6. 新问题

1. **任务前提不成立**：`fix/merge-colab-batch-ch-20261220` 远端不存在。CH lane 的工作已直接在 beta
   `c2b9275`，没有报告支。已 `lane_notify blocked` 记录，不做替代/伪造。
2. **7091 的部署仍需主会话**：7091 只基于 main，尚未进 beta/main；部署需主会话对 main 开 PR 并走部署。
   本次只把 7091 合到本分支，未部署、未合 main。

## 7. 判定

- (1) 7091 合入 + 合后 smoke：**PASS**（单元 5 OK、SMOKE_OK、rotation 553 passed、import/compile rc=0）。
- (2) CH 报告支：**BLOCKED/UNKNOWN**（源支缺失；内容已在 beta，无可合 ref）。
- 总体：**BLOCKED（部分完成）**，不写 `MERGE-COLAB-CI-DONE`。
