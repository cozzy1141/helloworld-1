# MERGE-COLAB-BATCH-V-20261219：已结算报告支合入 beta

- 分支：`fix/merge-colab-batch-v-20261219`
- Marker：`MERGE-COLAB-BATCH-V-DONE`
- 性质：merge 类（目标 `beta`）。合入 1 支：`fix/merge-colab-batch-u-20261219@724da35`（6496 结算报告）。`beta` 只 push 一次；未直推 `main`，未 force，未部署/重启。
- 仓库：`stickland1101/colab-lab`（`repo=colab-lab`）
- 隔离目录：`/work/colab-lab-merge-v-20261219-052811-8115`（唯一后缀 `v-20261219-052811-8115`；未修改共享 `/work/colab-lab` 工作树）
- 会话临时目录：`/tmp/colab-v-20261219/`
- 执行时间：2026-12-19（容器时钟）

## Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| hostname | `2b0a50d903aa`（12 位 hex 仅记录，**未单独据此判沙箱**） | INFO |
| `/work` | 存在（`ls -d /work` → `/work`） | PASS |
| `/work/colab-lab` | `git rev-parse --show-toplevel` → `/work/colab-lab`（正面核验为 git 仓） | PASS |
| remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`（broker，非匿名直连 GitHub） | PASS |
| insteadOf | 4 条：GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:` → broker | PASS |
| 磁盘 | `df -h /work /tmp` → overlay 108G，可用 `107G`（≥20G） | PASS |
| clone 纪律 | 隔离 clone 使用 `--filter=blob:none`；未匿名 clone 私仓，未读真实密钥，未 `--unshallow` | PASS |

Gate0 正向条件满足，继续；未 BLOCKED。

## 1. 合并前核验

`ls-remote`（隔离 clone 的 origin，仅列出真实存在的 ref，2026-12-19 05:28 前后）：

```text
$ git ls-remote --heads origin
60b40b35ad51eda5436d918487c3e7da65112a04  refs/heads/beta
724da35f861f6f3d8b02183104ee963ce73f9697  refs/heads/fix/merge-colab-batch-u-20261219
33305706178acea72886f67eda303481e00bd067  refs/heads/main
# 其余支略；6481 无对应 heads 支
```

6481 的 `e980bed` 位于 PR ref：`e980bedee4f4f951010709365288453245c0f679  refs/pull/10/head`。

| # | 任务语义 | 远端支/头 | 祖先判定 | 独有 | 处置 |
|---|---|---|---|---|---|
| 6496 | merge-U 报告 | `fix/merge-colab-batch-u-20261219@724da35`（ls-remote 一致） | 非 beta 祖先 `rc=1` | `1`（`beta...支` = `0 1`） | **合入 beta** |
| 6481 | integrate 供 PR | 无 heads 支；`refs/pull/10/head@e980bed` | main 祖先 `rc=0`；beta 祖先 `rc=1` | 仅在 main 侧 | **不合 beta、不删**，仅供 PR |
| 6486 | colab-promote-verify 报告 | 支不存在 | 已为祖先（前批已核） | 0 | no-op，入清理清单 |
| 6471 | merge-S 报告 | 支不存在，头 UNKNOWN | UNKNOWN（前批） | UNKNOWN | no-op，入清理清单 |
| 6460 | merge-R 报告 | 支不存在 | 已为祖先（前批已核） | 0 | no-op，入清理清单 |

6496 细节：

```text
$ git rev-list --parents -1 724da35
724da35f861f6f3d8b02183104ee963ce73f9697 60b40b35ad51eda5436d918487c3e7da65112a04
$ git rev-list --left-right --count origin/beta...724da35
0	1
$ git log --oneline origin/beta..724da35
724da35 docs(reports): MERGE-COLAB-BATCH-U-DONE (6489 merge-T report merged to beta 60b40b3; 6486/6460 ancestors no-op; 6471 missing; 6481 kept for PR; source deleted; pytest 15 passed + CLI smoke)
$ git diff --stat origin/beta 724da35
 reports/merge-colab-batch-u-20261219.md | 179 ++++++++++++++++++++++++++++++++
 1 file changed, 179 insertions(+)
$ git merge-tree --write-tree --name-only origin/beta 724da35
f00595ec9b6fca7efabfc17fe31dded4e95b6ba1
MERGE_TREE_RC=0
```

- 源支相对 beta 仅 1 个纯报告提交，无代码/测试/配置变更；冲突预判 rc=0（无冲突）。
- 报告支冒烟查收：报告内记录 pytest 15 passed + CLI 真跑（init/put/get/list/doctor 全 rc=0），本次合并后另行复跑。
- 6481 `e980bed` 只在 main 历史内（`3330570` PR #10 merge），不在 beta；按要求不并入 beta、不删除。

## 2. 合并与推送（beta 仅一次）

```text
$ git merge --no-ff --no-edit \
    -m "merge: fix/merge-colab-batch-u-20261219@724da35 into beta (batch V)" 724da35
Merge made by the 'ort' strategy.
 reports/merge-colab-batch-u-20261219.md | 179 ++++++++++++++++++++++++++++++++
 1 file changed, 179 insertions(+)
 create mode 100644 reports/merge-colab-batch-u-20261219.md
MERGE_RC=0
# 合并提交 31f675a713ef9cb5d75f8a6504faef09565d8bd4

$ git push origin beta:beta
   60b40b3..31f675a  beta -> beta
PUSH_RC=0
```

推后 `ls-remote`：

```text
31f675a713ef9cb5d75f8a6504faef09565d8bd4  refs/heads/beta
33305706178acea72886f67eda303481e00bd067  refs/heads/main
```

## 3. 合并后冒烟（目标头 `31f675a`）

判定：**PASS**（pytest 与真 CLI 均 rc=0）。

聚焦 pytest：

```text
$ python3 -m pytest -q tests/test_cred.py
...............                                                          [100%]
15 passed in 0.71s
PYTEST_RC=0
```

真 CLI 执行（`COLAB_LAB_CONFIG=/tmp/colab-v-20261219/credtest`，不触碰真实凭证库）：

```text
$ python3 harness/cred.py init
仓库已就绪：/tmp/colab-v-20261219/credtest/vault.json
密钥来源：/tmp/colab-v-20261219/credtest/master.key
RC_INIT=0

$ python3 harness/cred.py put demo/smoke --from-file /tmp/colab-v-20261219/secret.txt
已写入 demo/smoke
RC_PUT=0

$ python3 harness/cred.py get demo/smoke
{
  "text": "smoke-value-42"
}
RC_GET=0

$ python3 harness/cred.py list
demo/smoke               2026-12-19T05:29:22Z  {}
RC_LIST=0

$ python3 harness/cred.py doctor
[ok   ] config_dir        /tmp/colab-v-20261219/credtest 权限 0o700
[ok   ] master_key        /tmp/colab-v-20261219/credtest/master.key 权限 0o600
[ok   ] vault             /tmp/colab-v-20261219/credtest/vault.json 权限 0o600
[info ] kdf               {"algo": "keyfile", "key_id": "157acd11a70f2713"}
[ok   ] entry:demo/smoke  解密通过
RC_DOCTOR=0
```

冒烟含真 CLI 调用（非仅 unit/build）。

## 4. 源支删除尝试与结果

```text
$ git push origin --delete fix/merge-colab-batch-u-20261219
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
 - [deleted]         fix/merge-colab-batch-u-20261219
DEL_RC=0
# 删除后 ls-remote 复核：0 行
```

清理清单（全部为已删/no-op，无剩余可删）：

| 支 | 结果 |
|---|---|
| `fix/merge-colab-batch-u-20261219` | 本次合并后删除成功（rc=0） |
| `fix/colab-promote-verify-20261219`（6486） | 远端本就不存在（ABSENT），无需操作 |
| `fix/merge-colab-batch-s-20261219`（6471） | 远端本就不存在（ABSENT），无需操作 |
| `fix/merge-colab-batch-r-20261219`（6460） | 远端本就不存在（ABSENT），无需操作 |
| `refs/pull/10/head@e980bed`（6481） | 按要求**不删**（PR ref，非 heads 支） |

无 403；未重试。

## 5. 头状态汇总

- `beta`：`60b40b3` → **`31f675a`**（本次唯一一次 beta push，快进后 merge commit）。
- `main`：`3330570`（未推未动）。
- 供 PR 的 `e980bed`：main 祖先（`rc=0`），非 beta 祖先（`rc=1`）；未合入 beta，未删除。

## 6. 判定（三态）

- 6496 合并：**PASS**（无冲突，仅 +1 纯报告文件）。
- pytest 关键集：**PASS**（15 passed）。
- CLI 真跑冒烟：**PASS**（init/put/get/list/doctor 全 rc=0）。
- 6481：**PASS**（按约束保持供 PR，不动）。
- 6471：**UNKNOWN**（远端支不存在，无法核头；报告内容已在 beta）。
- 部署：**未执行**（按要求只合 beta）。

## 7. 新问题

- 隔离 clone 无 git identity，首次 `git merge` 报 `fatal: unable to auto-detect email address`；已在隔离仓内设置本地 `user.name`/`user.email` 后重试成功（MERGE_RC=0）。非阻塞，未改全局配置。
- 其余无新增问题。
