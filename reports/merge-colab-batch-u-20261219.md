# MERGE-COLAB-BATCH-U-20261219：已结算报告支合入 beta

- 分支：`fix/merge-colab-batch-u-20261219`
- Marker：`MERGE-COLAB-BATCH-U-DONE`
- 性质：merge 类（目标 `beta`）。合入 1 支：`fix/merge-colab-batch-t-20261219@7439c88`（6489 结算报告）。`beta` 只 push 一次；未直推 `main`，未 force，未部署/重启。
- 仓库：`stickland1101/colab-lab`（`repo=colab-lab`）
- 隔离目录：`/work/colab-merge-u-d7b44c04`（唯一后缀 `d7b44c04`；未修改共享 `/work/colab-lab` 工作树）
- 会话临时目录：`/tmp/merge-u-d7b44c04/`
- 执行时间：2026-12-19（容器时钟）

## Gate0

| 检查 | 实测 | 判定 |
|---|---|---|
| hostname | `ed20a5f0e5bb`（12 位 hex 仅记录，**未单独据此判沙箱**） | INFO |
| `/work` | 存在（`drwxr-xr-x root root /work`） | PASS |
| `/work/colab-lab` | `git rev-parse --show-toplevel` → `/work/colab-lab`（正面核验为 git 仓） | PASS |
| remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`（broker，非匿名直连 GitHub） | PASS |
| insteadOf | 4 条：GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:` → broker；`credential.helper` 在位 | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 `107G`（≥20G） | PASS |
| clone 纪律 | 隔离 clone 使用 `--filter=blob:none`；未匿名 clone 私仓，未读真实密钥，未 `--unshallow` | PASS |

Gate0 正向条件满足，继续；未 BLOCKED。

## 1. 合并前核验

`ls-remote`（隔离 clone 的 origin，仅列出真实存在的 ref）：

```text
$ git ls-remote origin refs/heads/beta refs/heads/main \
    refs/heads/fix/merge-colab-batch-t-20261219 \
    refs/heads/fix/colab-promote-verify-20261219 \
    refs/heads/fix/merge-colab-batch-s-20261219 \
    refs/heads/fix/merge-colab-batch-r-20261219 \
    refs/heads/fix/colab-promote-integrate-20261219
07a996dcb92e8fa771cbe559b52411c61cfd8df4  refs/heads/beta
7439c88233a9b7f99a71142e64e7df3f5e47dae0  refs/heads/fix/merge-colab-batch-t-20261219
33305706178acea72886f67eda303481e00bd067  refs/heads/main
```

全史隔离 clone（`.git/shallow` 不存在），祖先判定无 shallow 假阴性。

| # | 任务语义 | 远端支/头 | 祖先判定 | 独有 | 处置 |
|---|---|---|---|---|---|
| 6489 | merge-T 报告 | `fix/merge-colab-batch-t-20261219@7439c88`（ls-remote 一致） | 非 beta 祖先 `rc=1` | `1`（`beta...支` = `0 1`） | **合入 beta** |
| 6486 | colab-promote-verify 报告 | 支已不存在；头 `d13a471` | beta 祖先 `rc=0` | 0 | no-op，入清理清单（已删） |
| 6471 | merge-S 报告 | 支不存在，头 **UNKNOWN** | UNKNOWN | UNKNOWN | no-op，入清理清单（已删，无法核头） |
| 6460 | merge-R 报告 | 支已不存在；头 `807f7d0` | beta 祖先 `rc=0` | 0 | no-op，入清理清单（已删） |
| 6481 | integrate 供 PR | 支已不存在；头 `e980bed` | main 祖先 `rc=0`；beta 祖先 `rc=1` | 仅在 main 侧 | **不合 beta、不删**，仅供 PR |

6489 细节：

```text
$ git rev-list --parents -1 7439c88
7439c88... 07a996d...
$ git rev-list --left-right --count origin/beta...7439c88
0	1
$ git log --oneline origin/beta..7439c88
7439c88 docs(reports): MERGE-COLAB-BATCH-T-DONE (6486 report merged to beta 07a996d; 6471 missing skipped; pytest 15 passed + CLI smoke)
$ git diff --stat origin/beta 7439c88
 reports/merge-colab-batch-t-20261219.md | 126 ++++++++++++++++++++++++++++++++
 1 file changed, 126 insertions(+)
$ git merge-tree --write-tree origin/beta 7439c88
1f7d18f7dcb36328b2ce6d2bff93fa56a022e2f6
MERGE_TREE_RC=0
```

- 源支相对 beta 仅 1 个纯报告提交，无代码/测试/配置变更；冲突预判 rc=0（无冲突）。
- 6486/6460 的头已是 beta 祖先，且对应报告文件已在 beta：`reports/colab-promote-verify-20261219.md`、`reports/merge-colab-batch-r-20261219.md`。
- 6471 无远端 ref 可核头；旁证：beta 已含 `reports/merge-colab-batch-s-20261219.md`（`f02a3ca`，MERGE-COLAB-BATCH-S-DONE）。
- 6481 `e980bed`（COLAB-PROMOTE-INTEGRATE-DONE）只在 main 历史内（`3330570` PR #10 merge），不在 beta；按任务要求不并入 beta、不删除。

## 2. 合并与推送（beta 仅一次）

```text
$ git merge --no-ff --no-edit \
    -m "merge: fix/merge-colab-batch-t-20261219@7439c88 into beta (batch U)" 7439c88
Merge made by the 'ort' strategy.
 reports/merge-colab-batch-t-20261219.md | 126 ++++++++++++++++++++++++++++++++
 1 file changed, 126 insertions(+)
 create mode 100644 reports/merge-colab-batch-t-20261219.md
MERGE_RC=0
# 合并提交 60b40b35ad51eda5436d918487c3e7da65112a04

$ git push origin beta:beta
   07a996d..60b40b3  beta -> beta
PUSH_RC=0
```

推后 `ls-remote`：

```text
60b40b35ad51eda5436d918487c3e7da65112a04  refs/heads/beta
33305706178acea72886f67eda303481e00bd067  refs/heads/main
```

## 3. 合并后冒烟（目标头 `60b40b3`）

判定：**PASS**（pytest 与真 CLI 均 rc=0）。

聚焦 pytest：

```text
$ python3 -m pytest -q tests/test_cred.py
...............                                                          [100%]
15 passed in 0.57s
PYTEST_RC=0
```

真 CLI 执行（`COLAB_LAB_CONFIG=/tmp/merge-u-d7b44c04/credtest`，不触碰真实凭证库）：

```text
$ python3 harness/cred.py init
仓库已就绪：/tmp/merge-u-d7b44c04/credtest/vault.json
密钥来源：/tmp/merge-u-d7b44c04/credtest/master.key
RC_INIT=0

$ python3 harness/cred.py put demo/smoke --from-file /tmp/merge-u-d7b44c04/secret.txt
已写入 demo/smoke
RC_PUT=0

$ python3 harness/cred.py get demo/smoke
{
  "text": "smoke-value-42"
}
RC_GET=0

$ python3 harness/cred.py list
demo/smoke               2026-12-19T05:16:19Z  {}
RC_LIST=0

$ python3 harness/cred.py doctor
[ok   ] config_dir        /tmp/merge-u-d7b44c04/credtest 权限 0o700
[ok   ] master_key        /tmp/merge-u-d7b44c04/credtest/master.key 权限 0o600
[ok   ] vault             /tmp/merge-u-d7b44c04/credtest/vault.json 权限 0o600
[info ] kdf               {"algo": "keyfile", "key_id": "7557b68731bd2385"}
[ok   ] entry:demo/smoke  解密通过
RC_DOCTOR=0
```

冒烟含真 CLI 调用（非仅 unit/build）。

## 4. 源支删除尝试与结果

```text
$ git push origin --delete fix/merge-colab-batch-t-20261219
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
 - [deleted]         fix/merge-colab-batch-t-20261219
DEL_RC=0
# 删除后 ls-remote 复核：0 行
```

清理清单（全部为已删/no-op，无剩余可删）：

| 支 | 结果 |
|---|---|
| `fix/merge-colab-batch-t-20261219` | 本次合并后删除成功（rc=0） |
| `fix/colab-promote-verify-20261219`（6486） | 远端本就不存在，无需操作 |
| `fix/merge-colab-batch-s-20261219`（6471） | 远端本就不存在，无需操作 |
| `fix/merge-colab-batch-r-20261219`（6460） | 远端本就不存在，无需操作 |
| `fix/colab-promote-integrate-20261219`（6481） | 按要求**不删**（供 PR；远端已无该支，`e980bed` 保留于 main 历史） |

## 5. 头状态汇总

- `beta`：`07a996d` → **`60b40b3`**（本次唯一一次 push，快进）。
- `main`：`3330570`（未推未动）。
- 供 PR 的 `e980bed`：main 祖先（`rc=0`），非 beta 祖先（`rc=1`）；未合入 beta，未删除。

## 6. 判定（三态）

- 6489 合并：**PASS**（无冲突，仅 +1 纯报告文件）。
- pytest 关键集：**PASS**（15 passed）。
- CLI 真跑冒烟：**PASS**（init/put/get/list/doctor 全 rc=0）。
- 6471：**UNKNOWN**（远端支不存在，无法核头；报告内容已在 beta）。
- 部署：**未执行**（按要求只合 beta）。

## 7. 新问题

无新增问题。既有情况：6471 源支已删且无头可核，只能以 beta 内报告提交作旁证（UNKNOWN）。
