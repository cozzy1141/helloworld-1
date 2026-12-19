# COLAB-PROMOTE-VERIFY 结算报告（20261219）

- 分支：`fix/colab-promote-verify-20261219`
- 仓库：`colab-lab`
- 隔离工作目录：`/work/colab-promote-verify-20261219-044410-a0169d07`
- 会话临时目录：`/tmp/colab-promote-verify-20261219-044410-a0169d07`
- 执行时间：2026-12-19（容器时钟）

## Gate0 / 环境预检

- 落点：`/work/colab-lab` 已存在目标仓 checkout；本会话在带 `/work` 的执行侧隔离目录工作，不落在仅控制面主机。
- 磁盘：`df -h /work` 显示可用约 `105G`，远高于 `20G` 开工下限。
- 凭据：沿用已注入的 `insteadOf` rewrite + `credential.helper`；本报告不记录任何凭据值。
- 开工时 `ls-remote` 复核：

```text
70ff3e6d6e249287ff37b3dcd29a9bbb8c80c170  refs/heads/beta
e980bedee4f4f951010709365288453245c0f679  refs/heads/fix/colab-promote-integrate-20261219
f02a3ca888356296bbbaaa5c2f39f069ab7cd434  refs/heads/fix/merge-colab-batch-s-20261219
05b1abaeed54b8c28d157e230e481ab8407c1b1c  refs/heads/main
```

## (a) `fix/merge-colab-batch-s-20261219@f02a3ca` 合入 beta

### 合并前核验

- `ls-remote` 头复核：beta=`70ff3e6`，源支=`f02a3ca`，main=`05b1aba`（与任务给定一致）。
- `git rev-list --left-right --count origin/beta...origin/fix/merge-colab-batch-s-20261219` => `0	1`。
- `git merge-base --is-ancestor origin/beta <source>` => 真；merge-base=`70ff3e6`。
- 源支独有提交：`f02a3ca docs(reports): MERGE-COLAB-BATCH-S-DONE (...)`。
- 源支相对 merge-base 的 diff：仅 `reports/merge-colab-batch-s-20261219.md`（+131），无代码变更，冲突预判为 0。

### 合并与推送（一次）

```text
$ git checkout -B beta origin/beta
$ git merge --ff-only origin/fix/merge-colab-batch-s-20261219
Updating 70ff3e6..f02a3ca
Fast-forward
 reports/merge-colab-batch-s-20261219.md | 131 ++++++++++++++++++++++++++++++++
 1 file changed, 131 insertions(+)
 create mode 100644 reports/merge-colab-batch-s-20261219.md

$ git push origin beta:beta
   70ff3e6..f02a3ca  beta -> beta
（exit 0）
```

推送后自核：

```text
f02a3ca888356296bbbaaa5c2f39f069ab7cd434  refs/heads/beta
05b1abaeed54b8c28d157e230e481ab8407c1b1c  refs/heads/main
```

beta 已推进到 `f02a3ca`；main 未动，仍为 `05b1aba`。

### 源支删除尝试与结果

```text
$ git push origin --delete fix/merge-colab-batch-s-20261219
 - [deleted]         fix/merge-colab-batch-s-20261219
（exit 0）
```

删除后 `ls-remote` 查询该 ref 为空，删除成功。只推了 beta 与本次报告分支，未推 main。

## (b) 核验 PR 支 `fix/colab-promote-integrate-20261219@e980bed`

`ls-remote` 复核头：`e980bedee4f4f951010709365288453245c0f679`，与任务给定一致。以下祖先/计数均在租约内本地对象上计算，未做懒取回。

### 与 main / beta 的祖先方向与 ahead/behind

| 基线 | merge-base | ahead/behind（基线独有 / PR 独有） | 祖先关系 |
|---|---|---|---|
| main `05b1aba` | `fb05771` | `1 / 10` | 互不为祖先 |
| 开工时 beta `70ff3e6` | `70ff3e6` | `0 / 1` | beta 是 PR 祖先 |
| (a) 推送后 beta `f02a3ca` | `70ff3e6` | `1 / 1` | 互不为祖先 |

说明：PR 不包含 main 当前的 `05b1aba`（PR #9 合并提交），即落后 main 1 个提交；相对开工时 beta 仅多 1 个结算报告提交。

### PR 独有提交清单摘要（相对 main，共 10 个）

```text
a11ca7e docs(reports): COLAB-PROMOTE-DEPLOY-MANIFEST-DONE deployment manifest / rollback / canary audit (pure report)
588bca0 docs(reports): record concurrent PR #9 main advance + force-push 403; keep manifest audit append-only
50cf0b5 merge: fix/colab-promote-deploy-manifest-20261219@588bca0 into beta (batch O)
59e6bbb docs(reports): MERGE-COLAB-BATCH-P-DONE (...)
e8f9512 merge: fix/merge-colab-batch-p-20261219@59e6bbb into beta (batch Q)
cc4af62 docs(reports): MERGE-COLAB-BATCH-Q-DONE (...)
fb8aa2c merge: fix/merge-colab-batch-q-20261219@cc4af62 into beta (batch R)
807f7d0 docs(reports): MERGE-COLAB-BATCH-R-DONE (...)
70ff3e6 merge: fix/merge-colab-batch-r-20261219@807f7d0 into beta (batch S)
e980bed docs(reports): COLAB-PROMOTE-INTEGRATE-DONE settlement (...)
```

摘要：均为 beta 推广/合并链与报告提交；`git diff --name-status main..PR` 只有 5 个新增报告文件（`reports/colab-promote-deploy-manifest-20261219.md`、`reports/colab-promote-integrate-settle-20261219.md`、`reports/merge-colab-batch-p/q/r-20261219.md`），共 +807，无代码、测试或配置差异。

## 冒烟

修改模块：无。本 PR 相对 main 仅新增 `reports/*.md`（纯报告），但按要求在 PR 头 `e980bed` 真跑以下核验。

### pytest 关键集

```text
$ python3 -m pytest -q tests/test_harness_main.py tests/test_cred.py tests/test_config.py \
    tests/test_admin_app.py tests/test_deploy_cf.py tests/test_deploy_cf_routes.py tests/test_env_report.py
3 failed, 123 passed, 1 skipped in 91.71s (0:01:31)
```

失败项：

- `tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env`
- `tests/test_env_report.py::CollectHostTest::test_keys_present`
- `tests/test_env_report.py::CollectHostTest::test_runtime_quirks_keys`

在 main 头 `05b1aba` 上复跑同 3 项：`3 failed in 6.46s`，失败项完全相同。原因均为容器环境差异（Python 3.13 而测试期望 3.11；`/content` 在本容器存在；HOME=/tmp 影响默认配置路径），非本 PR 引入。

### CLI `--help`

```text
$ python3 -m harness cred --help        # rc=0，打印 cred 子命令帮助
$ python3 -m harness env-report --help  # rc=0，打印 env_report 参数帮助
$ python3 -m harness --help            # rc=2，打印工具总览用法（既有行为，非本次引入）
```

## 判定（三态）

- pytest 关键集：**PASS**（无 PR 引入失败；123 passed / 1 skipped；3 个失败在 main 同样复现，属既有环境性失败）。
- CLI `--help`：**PASS**（子命令 rc=0；顶层 rc=2 为仓库既有用法行为）。
- 合并预判：**PASS**（纯报告，无代码冲突面；但 PR 落后 main 1 个提交，不能 fast-forward）。

## 整提 PR 建议

**GO**（docs-only 推广/结算报告；无代码变更、无测试回归）。

附条件与说明：

- 合入 main 时需 merge commit（或先 rebase 到最新 main），因 `05b1aba` 不在 PR 祖先链上；合入前再 `ls-remote` 复核 main 未继续前进。
- 不部署：本 PR 无运行时代码或配置变更。
- 本次未合 main、未部署。

## 新问题

无新增问题。

既有/非新增观察：上述 3 个环境性 pytest 失败在 main 可复现；PR 落后 main 1 个合并提交，属分支时序而非代码分歧。

COLAB-PROMOTE-VERIFY-DONE
