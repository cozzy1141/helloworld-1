# MERGE-COLAB-BATCH-D-20261218：harness-cred-entry@3e04b0c + okx-sweep-ws404-recheck@129360b 合入 beta

- 分支：`fix/merge-colab-batch-d-20261218`
- Marker：`MERGE-COLAB-BATCH-D-DONE`
- 性质：merge 类（合入目标 `beta`）；未直推 `main`，未删除任何分支，未部署/重启。
- 仓库：`stickland1101/colab-lab`
- 源分支：
  - `fix/colab-harness-cred-entry-20261218@3e04b0cb24bdf4f928c0c09eaf42a7f782798689`（6212）
  - `fix/colab-okx-sweep-ws404-recheck-20261218@129360bba71db9bf9ecd795e8c52c8fbb5ed5061`（6208）
- 目标 `beta` 起点：`4e5f5954f3d43cc594d32d391f621dab10f6e77a`（6214 批 C 合入后）
- 隔离 worktree：`/tmp/lane-keeper2318-merge-batch-d/repo`
- 会话临时目录：`/tmp/lane-keeper2318-merge-batch-d/`
- 批次边界：本批只合 6208 sweep recheck 与 6212 harness cred entry，不合其他在飞分支。

## Gate0

| 检查 | 实测 |
|---|---|
| hostname | `1844bb7872ad`（12 位 hex，非控制面 `hcss-ecs-47d5`；未单独据此判沙箱） |
| `/work` | 存在；`df -h /work` → 可用 `106G`（>20G 门槛，未拒绝） |
| 目标 checkout | `/work/colab-lab`：`git rev-parse --show-toplevel` → `/work/colab-lab` |
| origin | `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git` |
| insteadOf | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof` 覆盖 `https://github.com/` 与 `git@github.com:`；另有 cnb 同形 rewrite |
| credential helper | `!cred-git-helper` |
| 隔离 worktree | `git worktree add -b beta /tmp/lane-keeper2318-merge-batch-d/repo origin/beta` → `rc=0`，HEAD `4e5f595` |

结论：Gate0 通过，未 BLOCKED，未零写退出。

## ls-remote（合并前）

`git ls-remote origin refs/heads/beta refs/heads/fix/colab-harness-cred-entry-20261218 refs/heads/fix/colab-okx-sweep-ws404-recheck-20261218 refs/heads/fix/merge-colab-batch-d-20261218`：

```text
4e5f5954f3d43cc594d32d391f621dab10f6e77a	refs/heads/beta
3e04b0cb24bdf4f928c0c09eaf42a7f782798689	refs/heads/fix/colab-harness-cred-entry-20261218
129360bba71db9bf9ecd795e8c52c8fbb5ed5061	refs/heads/fix/colab-okx-sweep-ws404-recheck-20261218
e0dcb76b8b91d0e6f03f4295adb82eabbda53359	refs/heads/fix/merge-colab-batch-d-20261218
```

- 两个源支头与任务给定一致。
- 报告分支已有的 `e0dcb76` 是旧检查点，经 `git rev-list --left-right --count origin/beta...e0dcb76` → `30 0`，即它是 beta 的祖先、不含任何 beta 之外的提交；本报告分支在其上 fast-forward 续推。

## 祖先核（逐个）

| 源 | 合并前 `git merge-base --is-ancestor <src> origin/beta` | 结论 |
|---|---|---|
| `3e04b0c` | rc=1（否） | 非 no-op，需合入 |
| `129360b` | rc=1（否） | 非 no-op，需合入 |

- 两支的 merge-base 均为 `1ae337862a64108bb282da2c39ca3ea0101c7847`（批 C 之前的 beta 祖先）。
- beta 自该点后已有 4 个提交（`9d4853c`、`92271c7`、`37f1910`、`a9e2b51`、`4e5f595` 及其祖先链），与两源支改动文件无交集：`harness/__main__.py`、`tests/test_harness_main.py`、`harness/executor_lease.py`、`tests/test_gitcred_dead_lease_20261218.py`、`reports/...` 均未被 beta 侧改动。

## Merge

逐个合入（无冲突、无语义裁决、无强解）：

```bash
git -c user.name=pi-lane -c user.email=pi-lane@localhost merge --no-ff --no-edit \
  -m "Merge fix/colab-harness-cred-entry-20261218 (3e04b0c) into beta" 3e04b0c
# Merge made by the 'ort' strategy.  2 files changed, 32 insertions(+), 2 deletions(-)
# => f054f452dd20022cd2cbe531e0d4b145f7b15f27

git -c user.name=pi-lane -c user.email=pi-lane@localhost merge --no-ff --no-edit \
  -m "Merge fix/colab-okx-sweep-ws404-recheck-20261218 (129360b) into beta" 129360b
# Merge made by the 'ort' strategy.  4 files changed, 404 insertions(+), 13 deletions(-)
# => bb2dd012d1391dd273deaa06afab97085e2f3bfa
```

- `f054f45` parents：`4e5f595`（beta）+ `3e04b0c`（源）。
- `bb2dd01` parents：`f054f45` + `129360b`（源）。
- 合并后合并范围 `4e5f595..bb2dd01`：6 files changed, 436 insertions(+), 15 deletions(-)。
- 合并后祖先复核：`3e04b0c`、`129360b` 均为 `bb2dd01` 的祖先（rc=0）。

## 相关 pytest

在合并结果 `bb2dd01` 上离线执行：

```bash
python -m pytest -q \
  tests/test_executor_lease.py \
  tests/test_gitcred_capability.py \
  tests/test_kaggle_gitcred_staging.py \
  tests/test_harness_main.py \
  tests/test_gitcred_dead_lease_20261218.py
```

结果：`rc=0`，`257 passed, 23 subtests passed in 21.75s`。

两处直接改动测试文件单独复跑亦为：`rc=0`，`14 passed in 1.62s`（`tests/test_harness_main.py tests/test_gitcred_dead_lease_20261218.py`）。

## 冒烟

真实入口/关键路径调用，非仅 unit/build：

| 修改模块 | 确切命令 | 脱敏结果（rc/状态原文） |
|---|---|---|
| `harness/__main__.py`（及 `harness/cred.py` 入口链） | `python -m harness cred --help` | `rc=0`；stdout 开头：`usage: cred.py [-h] [--vault VAULT] [--key-file KEY_FILE] {init,put,get,list,rm,rotate,materialize-rclone,doctor} ...`；无 `ModuleNotFoundError`。 |
| `harness/executor_lease.py` | `python reports/colab-okx-sweep-ws404-recheck-20261218-smoke.py`（复用 6208 脚本：真实 `LeaseManager` 监控线程 + 真实 `StateStore`，离线 WS404 transport，真实 `ensure_lease_staging` 公共接口） | `rc=0`；关键行原文：`remote_calls=1 kernels=['kernel-smoke']`；`final_status=lost lost_reason=kernel_dead_404 successor_needed=True kernel_dead_streak=2 kernel_dead_source=heartbeat`；`inflight_after=heartbeat:[] sweep:[]`；`SMOKE_OK`；`gitcred_codes=['git_credentials_capability_unavailable', 'git_credentials_capability_skipped', 'ok_after_alive'] remote_calls=2 ['capability', 'capability']`；`gitcred_after_404 streak=1 source=gitcred; after_alive streak=0`；`GITCRED_SMOKE_OK`。仅使用占位 token/URL，无真实凭据值输出。 |

## 新问题

无。

## 推送与远端头

- `beta` 单次 push（无 force）：`4e5f595..bb2dd01  beta -> beta`，`push_rc=0`。
- push 后 `git ls-remote origin refs/heads/beta refs/heads/fix/colab-harness-cred-entry-20261218 refs/heads/fix/colab-okx-sweep-ws404-recheck-20261218 refs/heads/fix/merge-colab-batch-d-20261218` 原文：

```text
bb2dd012d1391dd273deaa06afab97085e2f3bfa	refs/heads/beta
3e04b0cb24bdf4f928c0c09eaf42a7f782798689	refs/heads/fix/colab-harness-cred-entry-20261218
129360bba71db9bf9ecd795e8c52c8fbb5ed5061	refs/heads/fix/colab-okx-sweep-ws404-recheck-20261218
e0dcb76b8b91d0e6f03f4295adb82eabbda53359	refs/heads/fix/merge-colab-batch-d-20261218
```

- 祖先核验：`git merge-base --is-ancestor 3e04b0c bb2dd01` → rc=0；`git merge-base --is-ancestor 129360b bb2dd01` → rc=0。
- 源支删除：未发起删除，两个源支保留原头；无 403 可记，也未重试。
- 本报告分支 `fix/merge-colab-batch-d-20261218` 在报告提交后 fast-forward 推送；其最终头以推送后的结算 ls-remote 为准。
