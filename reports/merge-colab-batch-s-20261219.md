# MERGE-COLAB-BATCH-S-20261219：已结算报告支合入 beta

- 分支：`fix/merge-colab-batch-s-20261219`
- Marker：`MERGE-COLAB-BATCH-S-DONE`
- 性质：merge 类（目标 `beta`）。合入 1 支：`fix/merge-colab-batch-r-20261219@807f7d0`（6460 结算，报告 `reports/merge-colab-batch-r-20261219.md`）。只推 `beta` 一次；未直推 `main`，未 force，未部署/重启。
- 仓库：`stickland1101/colab-lab`（`repo=colab-lab`）
- 隔离目录：`/tmp/colab-merge-s-532c6c2b5a1a4b47/repo`（唯一后缀；未改共享 `/work/colab-lab` 工作树）
- 会话临时目录：`/tmp/colab-merge-s-532c6c2b5a1a4b47/`

## Gate0

| 检查 | 实测 |
|---|---|
| hostname | `60be56a0ce40`（容器；非控制面主机 `hcss-ecs-47d5`，12 位 hex 不单独作为沙箱证明） |
| 控制面/执行端 | 本会话带 `/work` 执行根；未在控制面主机上执行 |
| `/work` | 存在（`drwxr-xr-x root root /work`） |
| 目标仓正面核验 | `/work/colab-lab`：`git rev-parse --is-inside-work-tree` → `true` |
| 磁盘 | `df -h /work`：overlay 108G，可用 `103G`（≥20G，未拒绝） |
| remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`（broker，非匿名直连 GitHub） |
| insteadOf | 4 条：GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:` → broker；已存在，直接用于隔离克隆 |
| 身份 | 仅本仓库 `merge-lane <merge-lane@local>`（与 beta 既有 merge 提交一致） |

结论：Gate0 通过，未 BLOCKED。

## 1. 合并前核验

隔离 clone 后 `fetch origin beta fix/merge-colab-batch-r-20261219`，再 `ls-remote` 复核头：

```text
$ git ls-remote origin refs/heads/beta refs/heads/fix/merge-colab-batch-r-20261219 refs/heads/main
fb8aa2c3404637e553c88e040c4b98fb5d02932a  refs/heads/beta
807f7d0d56b4b2b5b8954b1fb078902211355f82  refs/heads/fix/merge-colab-batch-r-20261219
05b1abaeed54b8c28d157e230e481ab8407c1b1c  refs/heads/main
```

- 源支头 `807f7d0` 与本地 fetch 一致；`beta` 头 `fb8aa2c` 与本地一致。
- `git merge-base --is-ancestor origin/beta origin/fix/merge-colab-batch-r-20261219` → rc=0（**beta 是源支祖先**）。
- `git log --oneline origin/beta..origin/fix/merge-colab-batch-r-20261219`：1 个独有提交 `807f7d0 docs(reports): MERGE-COLAB-BATCH-R-DONE ...`；反向 `origin/fix/...r..origin/beta` 为空。
- diff：`reports/merge-colab-batch-r-20261219.md`（`A`，+125）。
- 冒烟节核验：报告含“合并后冒烟”节（聚焦 pytest 15 passed + 真 CLI init/put/get/list/doctor），**不缺冒烟**。
- 冲突预判：`git merge-tree --write-tree origin/beta origin/fix/merge-colab-batch-r-20261219` → rc=0，tree `55d4eca27aeeb4889ec117e557eab4975dda68b4`，无冲突。

## 2. 合并与推送

```text
$ git merge --no-ff --no-edit -m "merge: fix/merge-colab-batch-r-20261219@807f7d0 into beta (batch S)" origin/fix/merge-colab-batch-r-20261219
Merge made by the 'ort' strategy.
 reports/merge-colab-batch-r-20261219.md | 125 ++++++++++++++++++++++++++++++++
MERGE_RC=0
# 合并提交 70ff3e6d6e249287ff37b3dcd29a9bbb8c80c170
```

`beta` 只 push 一次（推前再次 `ls-remote` 确认为 `fb8aa2c`）：

```text
$ git push origin beta:beta
   fb8aa2c..70ff3e6  beta -> beta
PUSH_RC=0
```

`main` 保持 `05b1aba` 不动；未直推 `main`，未 force，未部署。

## 3. 合并后冒烟（目标头 `70ff3e6`）

判定：**PASS**（pytest 与真 CLI 均 rc=0）。

聚焦 pytest：

```text
$ python3 -m pytest -q tests/test_cred.py
...............                                                          [100%]
15 passed in 0.62s
PYTEST_RC=0
```

真 CLI 执行（临时 `COLAB_LAB_CONFIG=/tmp/colab-merge-s-532c6c2b5a1a4b47/credtest`，不触碰真实凭证库）：

```text
$ python3 harness/cred.py init
仓库已就绪：/tmp/colab-merge-s-532c6c2b5a1a4b47/credtest/vault.json
密钥来源：/tmp/colab-merge-s-532c6c2b5a1a4b47/credtest/master.key
RC_INIT=0

$ python3 harness/cred.py put demo/smoke --from-file /tmp/colab-merge-s-532c6c2b5a1a4b47/secret.txt
已写入 demo/smoke
RC_PUT=0

$ python3 harness/cred.py get demo/smoke
{
  "text": "smoke-value-42"
}
RC_GET=0

$ python3 harness/cred.py list
demo/smoke               2026-12-19T04:03:06Z  {}
RC_LIST=0

$ python3 harness/cred.py doctor
[ok   ] config_dir        /tmp/colab-merge-s-532c6c2b5a1a4b47/credtest 权限 0o700
[ok   ] master_key        /tmp/colab-merge-s-532c6c2b5a1a4b47/credtest/master.key 权限 0o600
[ok   ] vault             /tmp/colab-merge-s-532c6c2b5a1a4b47/credtest/vault.json 权限 0o600
[info ] kdf               {"algo": "keyfile", "key_id": "4d5169db8513cc4b"}
[ok   ] entry:demo/smoke  解密通过
RC_DOCTOR=0
```

冒烟含真 CLI 调用（非仅 unit/build）。

## 4. 源支删除

合并后尝试删除已结算源支：

```text
$ git push origin --delete fix/merge-colab-batch-r-20261219
 - [deleted]         fix/merge-colab-batch-r-20261219
DEL_RC=0
```

`ls-remote` 复核：

```text
$ git ls-remote origin refs/heads/beta refs/heads/fix/merge-colab-batch-r-20261219 refs/heads/main
70ff3e6d6e249287ff37b3dcd29a9bbb8c80c170  refs/heads/beta
05b1abaeed54b8c28d157e230e481ab8407c1b1c  refs/heads/main
```

源支已不再列出；`beta` 新头 `70ff3e6`；`main` 未动。

## 5. 新问题

无。
