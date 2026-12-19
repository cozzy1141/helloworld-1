# MERGE-COLAB-BATCH-Q-20261219：核对 cleanup 结算 + 已结算报告支合入 beta

- 分支：`fix/merge-colab-batch-q-20261219`
- Marker：`MERGE-COLAB-BATCH-Q-DONE`
- 性质：merge 类（目标 `beta`）。实际合入 1 支（`fix/merge-colab-batch-p-20261219@59e6bbb`），推 `beta` 一次；随后清理 1 个已证祖先支。未直推 `main`，未 force，未部署/重启。
- 仓库：`stickland1101/colab-lab`
- 隔离目录：`/work/colab-merge-q1103`（唯一后缀 `q1103`；未改共享 `/work/colab-lab` 工作树）
- 会话临时目录：`/tmp/lane-merge-colab-batch-q-20261219/`

## Gate0

| 检查 | 实测 |
|---|---|
| hostname | `786cf766b2f5`（12 位 hex；未单独据此判沙箱） |
| 控制面/执行端 | workspace_info：control_host `hcss-ecs-47d5`，executor `/work/colab-lab` |
| `/work` | 存在；`/work/colab-lab` 为有效 git checkout（`git rev-parse --show-toplevel` = `/work/colab-lab`） |
| 磁盘 | `df -h /work`：overlay 108G，可用 `104G`（≥20G，未拒绝） |
| remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`（broker，非匿名直连 GitHub） |
| insteadOf | 4 条：GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:` → broker |
| credential helper | `!cred-git-helper`（capability 注入；本报告不含任何凭据值） |
| 隔离方式 | `git clone --filter=blob:none <broker-url> /work/colab-merge-q1103`；未用 `--no-filter`/`--unshallow` |

结论：Gate0 通过，未 BLOCKED。

## 1. 6451 cleanup 结算复核

证据：`/tmp/colab-cleanup1048.nuJpzo/{deleted.txt,deleted-final.txt,heads-after.txt,delete.log}`；该 lane 最终结算 marker 为 `COLAB-BRANCH-CLEANUP-DONE`。

- `deleted-final.txt` 共 **37** 支。用隔离 clone 的 `FETCH_HEAD`（清理前 fetch 的 tip 映射）逐支回溯：37/37 找到 tip，37/37 为 `beta` 或 `main` 祖先（`git merge-base --is-ancestor` rc=0），0 支非祖先。
- 被删清单中不含 `main`、`beta`、`colab-lab-backup-*`、`align2` 等在飞/保护支。
- 502 项：`fix/provisioning-4repo-20261217`，tip `af5361dcd6f4`。`delete.log` 原文首轮 `rc=1 error: RPC failed; HTTP 502 ...`；重试后成功，且该支存在于 `deleted-final.txt`、不在 `heads-after.txt`。其 tip 对 `beta`/`main` 均为祖先（rc=0）。
- `heads-after.txt` 为 **26** 个 heads，与清理后远端一致；`main`/`beta` 头未被清理改动。

结论：结算属实（已证祖先删支，瞬时 502 重试成功），无遗留。

## 2. main / beta 头关系（合并前）

```text
$ git ls-remote origin refs/heads/beta refs/heads/main refs/heads/fix/merge-colab-batch-p-20261219
50cf0b503e6c4528408ada02043e6d122158bb1f  refs/heads/beta
59e6bbbfcf92465235b84e83cb0f5e57296374e4  refs/heads/fix/merge-colab-batch-p-20261219
05b1abaeed54b8c28d157e230e481ab8407c1b1c  refs/heads/main
```

- `main=05b1aba`，`beta=50cf0b5`，`merge-base=fb05771`。
- `git rev-list --left-right --count main...beta` = `1 3`：main 独有 1，beta 独有 3。**两者互不为祖先**（main 非 beta 祖先、beta 非 main 祖先）。
- 本批只动 `beta`；`main` 保持 `05b1aba` 不动。

## 3. 合并前核验（P 报告支）

| 项 | 实测 |
|---|---|
| 源支/头 | `fix/merge-colab-batch-p-20261219` @ `59e6bbb` |
| 祖先/独有 | `merge-base(beta,P)=50cf0b5`；`beta..P=1`，`P..beta=0` |
| 内容 | `git diff --name-status beta..P` 仅 `A reports/merge-colab-batch-p-20261219.md`（+116） |
| 冒烟查收 | P 报告已记录：相关 pytest 绿子集 16 passed；`harness cred doctor` rc=0；`env_report` rc=3（无 GPU 预期）。冒烟未缺失 |
| 冲突预判 | `git merge-tree --write-tree beta P` rc=0，tree `93096d7`，无冲突 |

## 4. 合并与推送

```text
$ git merge --no-ff --no-edit -m "merge: fix/merge-colab-batch-p-20261219@59e6bbb into beta (batch Q)" origin/fix/merge-colab-batch-p-20261219
Merge made by the 'ort' strategy.
 reports/merge-colab-batch-p-20261219.md | 116 ++++++++++++++++++++++++++++++++
 1 file changed, 116 insertions(+)
 create mode 100644 reports/merge-colab-batch-p-20261219.md
MERGE_RC=0
# 合并提交 e8f95121f3907168acc65b3cd200dd0326ee789b
```

`beta` 只 push 一次：

```text
$ git push origin beta:beta
   50cf0b5..e8f9512  beta -> beta
PUSH_RC=0
$ git ls-remote origin refs/heads/beta
e8f95121f3907168acc65b3cd200dd0326ee789b  refs/heads/beta
```

## 5. 合并后冒烟（确切命令 + 结果原文，已脱敏）

模块：`harness` CLI + 相关 pytest（真实调用，非 unit/build 替代）。

1) pytest 关键集：

```text
$ python3 -m pytest -q tests/test_harness_main.py tests/test_gitcred_capability.py tests/test_gitcred_dead_lease_20261218.py tests/test_workspace_provision_per_repo_env_20261218.py
....................................................                     [100%]
52 passed in 2.31s
PYTEST_RC=0
```

2) CLI 真入口：

```text
$ python3 -m harness
用法：python3 -m harness <tool> [args...]
可用工具： admin bridge-executor deploy-cf env-report bench login-start login-finish probe run-remote gpu-run waf cred vault-backup proxy kaggle-lease kaggle-autostart modelscope-lease
RC=2   # 无子命令的用法退出码，预期

$ python3 -m harness env-report --help
usage: env_report.py [-h] [--out OUT] [--quiet] [--skip-net]
RC=0

$ python3 -m harness cred doctor
[info ] master_key  无密钥文件（口令模式）
[warn ] vault       /tmp/.config/colab-lab/vault.json 还不存在
RC=0
```

3) env_report 关键路径真跑：

```text
$ python3 harness/env_report.py --out /tmp/lane-merge-colab-batch-q-20261219/env2.json --quiet
RC=3   # 无 GPU 宿主预期判定
# JSON 已生成且可解析（解析摘要）：
schema: colab-lab/env_report/1
host: 786cf766b2f5
verdict keys: {'is_gpu_runtime': False, 'usable': False, 'gpu_name': None}
```

判定：**PASS**（pytest rc=0；CLI 真入口 rc=0/2 预期；env_report rc=3 为无 GPU 预期，非崩溃）。

## 6. 剩余已证祖先支清理尝试

合并 P 后重新以 `ls-remote` heads + 本地对象逐支核对（`beta=e8f9512`、`main=05b1aba`）：

- 保护未尝试：`main`、`beta`、2 个 `colab-lab-backup-*`、在飞 `fix/colab-beta-main-align2-20261219`（PR 供合）；remote 无 `live/*`。
- 新证祖先：`fix/merge-colab-batch-p-20261219@59e6bbb`（`beta_anc=yes`）。
- 其余 17 个 `fix/*` 支（另有 4 个 `investigate/*`）均非 `main`/`beta` 祖先（`beta_anc=no main_anc=no`），未尝试删除。

删除尝试与结果：

```text
$ git push origin --delete fix/merge-colab-batch-p-20261219
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
 - [deleted]         fix/merge-colab-batch-p-20261219
DELETE_RC=0
$ git ls-remote origin refs/heads/fix/merge-colab-batch-p-20261219
（无输出）
```

- 403 清单：空（无 403）。
- 失败清单：空。

## 7. 新问题

无新增阻塞问题。

- 观察（既有）：`tests/test_env_report.py::CollectHostTest` 假设 `/content` 不存在；本宿主为 Colab 镜像、`/content` 存在，可能 2 项失败。P 报告已记录，与本批 docs-only 合并无关。
- 观察：`main` 与 `beta` 已分叉（合并前 main 独有 1、beta 独有 3），`main` 未被本批触碰。

## 8. 自评

自写自测最高 C：完成 cleanup 结算复核、main/beta 头关系、P 报告支合并与 beta 单推、剩余祖先支清理尝试、合并后 pytest/CLI 冒烟；未做全仓回归，不称“回测完成”。
