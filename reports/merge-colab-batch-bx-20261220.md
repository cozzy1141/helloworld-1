# merge-colab-batch-bx-20261220

- Marker: `MERGE-COLAB-BATCH-BX-DONE`
- repo: `colab-lab`
- 隔离目录：`/work/colab-merge-bx-1433`（唯一后缀 `1433`，未共用共享 checkout）
- 会话专属 tmp：`/tmp/lane-1433-bx/`
- 任务：merge 批 BX。`ls-remote` 全清单后，合入已结算未合 beta 的支；优先 `fix/merge-colab-batch-bw-20261220@e1f896b` 报告支，其余已结算 cleanup/merge 报告支，代码支优先（本批尝试代码支 3 个，未超 5）。逐支核祖先，冲突跳过不强解。

## 0. Gate0 / 环境正面核

- `hostname` → `ee8bfec42f3f`（12 位 hex，**不单独**作为沙箱证明）。
- `/work` 存在：`ls -d /work` → `/work`。
- 磁盘：`df -h /work` → `overlay 108G 8.9G 99G 9% /`（可用 99G ≥ 20G）。
- rewrite 通路：`git config --get-regexp insteadOf` 已有
  `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/` 等 4 条，无需手动补。
- 隔离 clone 成功（`git clone --no-checkout https://github.com/stickland1101/colab-lab.git /work/colab-merge-bx-1433`，rc=0）→ 与 `/work` 存在共同构成正面核。
- 凭据值未写入任何文件/报告。

## 1. ls-remote 全清单与排除

合前 `git ls-remote --heads origin` 共 19 个 heads。保护支（排除）：`main`（3442365）、`beta`（2a84da1）、`colab-lab-backup-20261207`、`colab-lab-backup-20261207-local`；`live` 不存在。
在飞支（排除）：`fix/cleanup-colab31-20261220`、`fix/executor-units-backtest-fix-20261220`（清单中均不存在）。
非 cleanup/merge 报告支或旧 integration/investigate 支不纳入本批（沿用 BW 口径）：`fix/colab-beta-main-audit-20261218`、`fix/colab-integration-20261215`、`fix/colab-integration2-20261215`、`fix/colab-integration2-20261215-probe-b55e33c9`、`fix/cred-beta-push-retest-20261216`、4 个 `investigate/*`。

## 2. 候选与祖先核（合前 beta=`2a84da1`）

逐支 `git merge-base --is-ancestor origin/<b> origin/beta` 均为 rc=1（未合入）：

| 支 | head | 合前祖先核 |
|---|---|---|
| fix/merge-colab-batch-bw-20261220 | e1f896b | UNMERGED |
| fix/provision-auth403-20261218 | 35aed77 | UNMERGED |
| fix/executor-units-backtest-20261215 | 17a592e | UNMERGED |
| fix/cred-lane-bridge-version-20261215 | c80f2ce | UNMERGED |
| fix/cleanup-colab16-20261220 | 4738c1f | UNMERGED |
| fix/cleanup-colab5-20261219-fresh | 30476b0 | UNMERGED |

**清理清单（已祖先 no-op）：无。**

## 3. 合入结果（本地 `beta-work` ← `origin/beta`）

按序 `git merge --no-ff`，冲突即 `git merge --abort` 跳过，未强解：

- MERGED `fix/merge-colab-batch-bw-20261220` → `1d9a335`
- MERGED `fix/provision-auth403-20261218` → `fd383ef`
- MERGED `fix/executor-units-backtest-20261215` → `7db3a75`，冒烟 FAIL 后 `git reset --hard fd383ef` 排除（见 §4）
- CONFLICT `fix/cred-lane-bridge-version-20261215` → 跳过（`harness/colab_templates.py`）
- CONFLICT `fix/cleanup-colab16-20261220` → 跳过（`CLEANUP_REPORT.md`）
- CONFLICT `fix/cleanup-colab5-20261219-fresh` → 跳过（`reports/cleanup-colab5-20261219.md`）

三个冲突与 7000 已报冲突一致，未强解。

最终 beta 合入 diff（`origin/beta..HEAD`）：仅 2 个 harness 文件 + 报告/测试，无其它产品代码：

```
 harness/executor_lease.py                          |  14 +-
 harness/gitcred_capability.py                      |   9 +-
 reports/merge-colab-batch-bw-20261220.md           | 174 +++++++++++++++++++++
 reports/provision-degraded-3repo-20261218.md       |  28 ++++
 ..._workspace_provision_stage_repo_env_20261218.py |  33 ++++
 5 files changed, 251 insertions(+), 7 deletions(-)
```

## 4. 冒烟（受影响模块：provisioning / gitcred capability）

合后 beta 头 `fd383ef`，受影响模块：`provisioning`（`harness/executor_lease.py`、`harness/gitcred_capability.py`）。

单元/回归：

```
$ TMPDIR=/tmp/lane-1433-bx/pytest python3 -m pytest -q -p no:cacheprovider \
    tests/test_workspace_provision_stage_repo_env_20261218.py \
    tests/test_gitcred_capability.py tests/test_executor_lease.py \
    tests/test_gitcred_dead_lease_20261218.py tests/test_gitcred_renew_socket_provision_20261218.py
251 passed, 23 subtests passed in 88.48s
```

真实接口调用（`/tmp/lane-1433-bx/smoke_provision.py`，临时目录，非仓库内）：

```
$ TMPDIR=/tmp/lane-1433-bx PYTHONPATH=harness python3 /tmp/lane-1433-bx/smoke_provision.py
pre_exists = True
scrub_rc = 0
scrub_state_keys = ['absent', 'helper_unset', 'removed', 'repo_env_stage_removed']
post_stage_exists = False
```

```
$ TMPDIR=/tmp/lane-1433-bx python3 /tmp/lane-1433-bx/smoke_provision2.py
repo_envs_keys = ['newapi']
newapi_token_fp12 = 26f2baf20dd1
```

（`scrub_code()` 生成脚本真实执行：rc=0，staging 目录被实际删除；`collect_repo_envs()` 真实调用：只有存在 per-repo 文件的仓入选，其余回落 generic；token 仅以指纹出现。）

**冒烟判定：PASS**（251 passed + 真实 scrub/collect 接口 rc=0）。

被排除支的冒烟 FAIL 证据（`fix/executor-units-backtest-20261215`，与 BW 报告一致）：

```
$ TMPDIR=/tmp/lane-1433-bx/pytest python3 -m pytest -q -p no:cacheprovider \
    tests/test_executor_units_backtest_20261215.py
FAILED tests/test_executor_units_backtest_20261215.py::test_persist_evidence_line_direct_success_and_failure
E       assert (True, '') is True
1 failed, 5 passed in 0.69s
```

## 5. 推送 beta（仅 1 次）

```
$ git ls-remote origin refs/heads/beta   # 推前复核
2a84da13562bbc2a2cc8e309df7a8632d0112936 refs/heads/beta
$ git push origin HEAD:refs/heads/beta
   2a84da1..fd383ef  HEAD -> beta
PUSH_BETA_RC=0
$ git ls-remote origin refs/heads/beta   # 推后自核
fd383efcf148b8a61b4f4def901356449754e4fa refs/heads/beta
```

未直推 `main`。

## 6. 源支删除尝试

已合入支逐个 `git push origin --delete <b>`，全部 rc=0：

- `fix/merge-colab-batch-bw-20261220` → deleted
- `fix/provision-auth403-20261218` → deleted

**403/无权限清单：空。**
（冲突跳过支与冒烟 FAIL 排除支未删，保留供后续处理。）

## 7. 新问题

无。（三个冲突为 7000 已报问题，非新增。）

## 8. 备注

会话迁移中断后按磁盘现状续作：恢复包 manifest 显示 `branch=beta-work`、`head=be88588`、`dirty=false`、`diff_bytes=0`，无未落盘 diff；随后在隔离目录重新 clone 并重放同样的 merge 序列，本报告中的 `1d9a335`/`fd383ef` 为重放后的最终提交。
