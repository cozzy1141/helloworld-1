# MERGE-COLAB-BATCH-R-20261219：已结算报告支合入 beta

- 分支：`fix/merge-colab-batch-r-20261219`
- Marker：`MERGE-COLAB-BATCH-R-DONE`
- 性质：merge 类（目标 `beta`）。合入 1 支：`fix/merge-colab-batch-q-20261219@cc4af62`（6454 结算，报告 `reports/merge-colab-batch-q-20261219.md`）。只推 `beta` 一次；未直推 `main`，未 force，未部署/重启。
- 仓库：`stickland1101/colab-lab`（`repo=colab-lab`）
- 隔离目录：`/work/merge-colabr-1118`（未改共享 `/work/colab-lab` 工作树）
- 会话临时目录：`/tmp/lane-merge-colabr-1118/`

## Gate0

| 检查 | 实测 |
|---|---|
| hostname | `786cf766b2f5`（容器；非控制面主机 `hcss-ecs-47d5`） |
| 控制面/执行端 | 本会话带 `/work` 执行根；未在控制面主机上执行 |
| `/work` | 存在（`drwxr-xr-x root root /work`），正面核验通过 |
| 磁盘 | `df -h /work`：overlay 108G，可用 `101G`（≥20G，未拒绝） |
| remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`（broker，非匿名直连 GitHub） |
| insteadOf | 4 条：GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:` → broker；已存在，直接用于隔离克隆 |
| 身份 | 仅本仓库 `merge-lane <merge-lane@local>`（与 beta 既有 merge 提交一致） |

结论：Gate0 通过，未 BLOCKED。

## 1. 合并前核验

`ls-remote`（隔离 clone 的 origin）：

```text
$ git ls-remote origin refs/heads/beta refs/heads/fix/merge-colab-batch-q-20261219 refs/heads/fix/merge-colab-batch-r-20261219 refs/heads/main
e8f95121f3907168acc65b3cd200dd0326ee789b  refs/heads/beta
cc4af626b311b12506b7e53cdc76fe732bf426f3  refs/heads/fix/merge-colab-batch-q-20261219
05b1abaeed54b8c28d157e230e481ab8407c1b1c  refs/heads/main
```

- 源支头 `cc4af62` 与结算给出的头一致；报告支 `fix/merge-colab-batch-r-20261219` 合并前不存在。
- `git merge-base --is-ancestor origin/fix/merge-colab-batch-q-20261219 origin/beta` → rc=1（**非祖先**，需合并而非 no-op）。
- `git log --oneline origin/beta..origin/fix/merge-colab-batch-q-20261219`：1 个独有提交 `cc4af62 docs(reports): MERGE-COLAB-BATCH-Q-DONE ...`；`origin/fix/...q..origin/beta` 为空（beta 是源支祖先）。
- 报告文件存在：`reports/merge-colab-batch-q-20261219.md`（blob `f126278`，diff 为 `A`，+156）。
- 冲突预判：`git merge-tree --write-tree origin/beta origin/fix/merge-colab-batch-q-20261219` → rc=0，tree `ceae45cab4b97aa5b8ae864d59f1001660c59c88`，无冲突。

## 2. 合并与推送

```text
$ git merge --no-ff --no-edit -m "merge: fix/merge-colab-batch-q-20261219@cc4af62 into beta (batch R)" origin/fix/merge-colab-batch-q-20261219
Merge made by the 'ort' strategy.
 reports/merge-colab-batch-q-20261219.md | 156 ++++++++++++++++++++++++++++++++
 1 file changed, 156 insertions(+)
 create mode 100644 reports/merge-colab-batch-q-20261219.md
MERGE_RC=0
# 合并提交 fb8aa2c3404637e553c88e040c4b98fb5d02932a
```

`beta` 只 push 一次：

```text
$ git push origin beta:beta
   e8f9512..fb8aa2c  beta -> beta
PUSH_RC=0
$ git ls-remote origin refs/heads/beta refs/heads/main
fb8aa2c3404637e553c88e040c4b98fb5d02932a  refs/heads/beta
05b1abaeed54b8c28d157e230e481ab8407c1b1c  refs/heads/main
```

`main` 保持 `05b1aba` 不动；`git merge-base --is-ancestor cc4af62 beta` → rc=0（源支已入 beta）。

## 3. 合并后冒烟（目标头 `fb8aa2c`）

聚焦 pytest：

```text
$ python3 -m pytest -q tests/test_cred.py
...............                                                          [100%]
15 passed in 0.72s
PYTEST_RC=0
```

真 CLI 执行（临时 `COLAB_LAB_CONFIG=/tmp/lane-merge-colabr-1118/credtest`，不触碰真实凭证库）：

```text
$ python3 harness/cred.py init
仓库已就绪：/tmp/lane-merge-colabr-1118/credtest/vault.json
密钥来源：/tmp/lane-merge-colabr-1118/credtest/master.key
RC_INIT=0

$ python3 harness/cred.py put demo/smoke --from-file /tmp/lane-merge-colabr-1118/secret.txt
已写入 demo/smoke
RC_PUT=0

$ python3 harness/cred.py get demo/smoke
{
  "text": "smoke-value-42"
}
RC_GET=0

$ python3 harness/cred.py list
demo/smoke               2026-12-19T03:35:59Z  {}
RC_LIST=0

$ python3 harness/cred.py doctor
[ok   ] config_dir        /tmp/lane-merge-colabr-1118/credtest 权限 0o700
[ok   ] master_key        /tmp/lane-merge-colabr-1118/credtest/master.key 权限 0o600
[ok   ] vault             /tmp/lane-merge-colabr-1118/credtest/vault.json 权限 0o600
[info ] kdf               {"algo": "keyfile", "key_id": "800eea14c58ab696"}
[ok   ] entry:demo/smoke  解密通过
RC_DOCTOR=0
```

冒烟含真 CLI 调用（非仅 unit）。

## 4. 源支删除

合并后尝试删除已结算源支：

```text
$ git push origin --delete fix/merge-colab-batch-q-20261219
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
 - [deleted]         fix/merge-colab-batch-q-20261219
DEL_RC=0
```

删除成功（**未出现 403**）；`ls-remote` 已不再列出该支。

## 5. 新问题

无。
