# MERGE-COLAB-BATCH-Z-20261219：fix/merge-colab-batch-y-20261219 合入 beta

MERGE-COLAB-BATCH-Z-DONE

- 仓库：`colab-lab`（`stickland1101/colab-lab`）
- 性质：merge 类（目标 `beta`）。源支 `fix/merge-colab-batch-y-20261219@c6af8ec`（批 Y 结算报告支）合入 `beta`（合并前 `3142b95`）。
- 合并前 `beta` 是源支祖先（可快进）；按仓库惯例用 `--no-ff` 生成合并提交 `a9267cc`。
- 本次 `beta` push **仅 1 次**：`3142b95..a9267cc`。
- 未直推 `main`，未 force，未部署。

## Gate0

- 主机名 `8b90d685ea82`（12 位 hex 不单独证明沙箱；以工作区正面核验为准）。
- `/work/colab-lab` 是 git 仓：`git rev-parse --show-toplevel` -> `/work/colab-lab`。
- `origin` 为 broker 通路 `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`git config --get-regexp 'url\..*\.insteadOf'` 含 `https://github.com/` 与 `git@github.com:` rewrite，`credential.helper !cred-git-helper` 已注入。
- `df -h /work`：可用 **102G**（>= 20G，继续）。
- 隔离目录：`/tmp/merge-z-20261219-064035-42276`（lane 唯一后缀，会话专属）；内部 `repo` 为隔离 clone，未共享 checkout。

## 1. 合并前核验

```text
$ git ls-remote origin 'refs/heads/*'
3142b95db73173f42d278393023547162480f940  refs/heads/beta
c6af8ecdc634f75fa9a4836081462a42120f57be  refs/heads/fix/merge-colab-batch-y-20261219
33305706178acea72886f67eda303481e00bd067  refs/heads/main
LSREMOTE_RC=0
```

| 项 | 结果 |
|---|---|
| `beta` 头 | `3142b95`（与任务给定 6513 结算 `beta=3142b95` 一致） |
| 源支头 | `c6af8ec`（与任务给定 `@c6af8ec` 一致） |
| `main` 头 | `3330570`（未动） |
| 源支是否已祖先 | **否**（`git merge-base --is-ancestor c6af8ec 3142b95` -> rc=1），不入清理清单 |
| `beta` 是否源支祖先 | **是**（`git merge-base --is-ancestor 3142b95 c6af8ec` -> rc=0） |
| 源支独有提交 | `1`：`c6af8ec docs(reports): MERGE-COLAB-BATCH-Y-DONE (...)` |
| `beta` 独有提交 | `0`（`git log c6af8ec..3142b95` 空） |
| 冲突预判 | **无冲突**（可快进；实际 `--no-ff` 合并 `ort` 策略干净） |
| 报告冒烟节查收 | **有**：`reports/merge-colab-batch-y-20261219.md` 第 3 节，pytest 15 passed + CLI init/put/get/list/doctor 全 rc=0，判定 PASS |

源支差异仅 1 个新文件：

```text
$ git diff --name-status 3142b95 c6af8ec
A   reports/merge-colab-batch-y-20261219.md
```

## 2. 合并与推送

```text
$ git merge --no-ff -m "merge: fix/merge-colab-batch-y-20261219@c6af8ec into beta (batch Z)" c6af8ec
Merge made by the 'ort' strategy.
 reports/merge-colab-batch-y-20261219.md | 140 ++++++++++++++++++++++++++++++++
 1 file changed, 140 insertions(+)
 create mode 100644 reports/merge-colab-batch-y-20261219.md
MERGE_RC=0

$ git push origin beta:beta
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
   3142b95..a9267cc  beta -> beta
PUSH_BETA_RC=0
```

合并提交：`a9267cc`（父：`3142b95`、`c6af8ec`）。`beta` push 次数：**1**。

## 3. 冒烟（合并后，beta a9267cc）

修改模块：**无代码改动**（纯报告 docs 合并）。按要求仍真跑 pytest cred 与 CLI，不仅 unit。

```text
$ python3 -m pytest tests/test_cred.py -q
...............                                                          [100%]
15 passed in 5.85s
PYTEST_RC=0
```

CLI 真跑（会话专属临时 vault，假值，不涉真实凭据）：

```text
$ python3 -m harness cred --vault .../vault-smoke/vault.json --key-file .../vault-smoke/key.bin init
仓库已就绪：.../vault-smoke/vault.json
密钥来源：.../vault-smoke/key.bin
init rc=0

$ ... put smoke-entry --value 'smoke-secret-value' --meta env=smoke
已写入 smoke-entry
put rc=0

$ ... get smoke-entry --mask
{
  "value": "smoke-secret-value"
}
get rc=0

$ ... list
smoke-entry              2026-12-19T06:42:56Z  {"env": "smoke"}
list rc=0

$ ... doctor
[ok   ] config_dir         权限 0o700
[ok   ] master_key         权限 0o600
[ok   ] vault              权限 0o600
[info ] kdf                {"algo": "keyfile", "key_id": "<redacted>"}
[ok   ] entry:smoke-entry  解密通过
doctor rc=0
```

冒烟判定：**PASS**（pytest 15 passed；CLI init/put/get/list/doctor 全 rc=0；非仅 unit）。

## 4. 源支删除尝试与结果

```text
$ git push origin --delete fix/merge-colab-batch-y-20261219
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
 - [deleted]         fix/merge-colab-batch-y-20261219
DELETE_RC=0

$ git ls-remote --heads origin refs/heads/fix/merge-colab-batch-y-20261219
# 0 行，LSREMOTE_AFTER_DELETE_RC=0
```

结果：**源支已删除**（rc=0；ls-remote 复核 0 行）。

## 5. 头状态汇总

- `beta`：`a9267cc51a8e1d15da74e37055865ec3b8f09d56`（合并后；本次 push 1 次）。
- `main`：`33305706178acea72886f67eda303481e00bd067`（未推未动）。
- `fix/merge-colab-batch-y-20261219`：已删除（ls-remote 复核不存在）。
- `fix/merge-colab-batch-z-20261219`：本报告支（含 `MERGE-COLAB-BATCH-Z-DONE`）。

## 6. 判定（三态）

- 批 Z 合并：**PASS**（源支 `c6af8ec` 合入 `beta`，无冲突，合并提交 `a9267cc`）。
- pytest cred：**PASS**（15 passed）。
- CLI 真跑冒烟：**PASS**（init/put/get/list/doctor 全 rc=0）。
- 源支删除：**PASS**（rc=0，复核已不存在）。
- 部署：**未执行**（按要求只合 beta）。

## 7. 新问题

- 无阻塞性新问题。
