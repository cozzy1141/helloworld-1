# MERGE-COLAB-BATCH-AA-20261219：fix/merge-colab-batch-z-20261219 合入 beta

MERGE-COLAB-BATCH-AA-DONE

- 仓库：`colab-lab`（`stickland1101/colab-lab`）
- 性质：merge 类（目标 `beta`）。源支 `fix/merge-colab-batch-z-20261219@941b9d9`（批 Z 结算报告支）合入 `beta`（合并前 `a9267cc`）。
- 合并前 `beta` 是源支祖先（可快进）；按仓库惯例用 `--no-ff` 生成合并提交 `2c4d697`。
- 本次 `beta` push **仅 1 次**：`a9267cc..2c4d697`。
- 未直推 `main`，未 force，未部署。

## Gate0

- 主机名 `8b90d685ea82`（12 位 hex，**不单独证明沙箱**；以工作区正面核验为准）。
- 工作区：`workspace_info` -> control_host `hcss-ecs-47d5`，control `/home/collin/colab-lab`，executor `/work/colab-lab`；本会话在 executor 侧，`/work` 存在。
- 租约：`BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216`（`BRIDGE_TASK_ID`/`BRIDGE_TRACE_ID=bb3076fc`）。
- `/work/colab-lab` 是 git 仓：`git rev-parse --is-inside-work-tree` -> `true`。
- `origin` 为 broker 通路 `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`。
- insteadOf rewrite：

```text
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof git@github.com:
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof https://cnb.cool/
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof git@cnb.cool:
```

- `df -h /work`：可用 **101G**（>= 20G，继续）。
- 隔离目录：`/work/colab-merge-aa-20261219-065834-81467`（lane 唯一后缀，由 `/work/colab-lab` 的 `git worktree` 创建）；会话专属临时目录：`/tmp/colab-aa-20261219-065834-81467`。

## 1. 合并前核验

```text
$ git ls-remote origin refs/heads/beta refs/heads/main refs/heads/fix/merge-colab-batch-z-20261219 refs/heads/fix/merge-colab-batch-aa-20261219
a9267cc51a8e1d15da74e37055865ec3b8f09d56	refs/heads/beta
941b9d9f5a8fda8ef5a3979dd005f4ab43c7b9a6	refs/heads/fix/merge-colab-batch-z-20261219
33305706178acea72886f67eda303481e00bd067	refs/heads/main
LSREMOTE_RC=0

$ git rev-parse origin/beta origin/fix/merge-colab-batch-z-20261219
a9267cc51a8e1d15da74e37055865ec3b8f09d56
941b9d9f5a8fda8ef5a3979dd005f4ab43c7b9a6

$ git merge-base --is-ancestor origin/beta origin/fix/merge-colab-batch-z-20261219; echo rc=$?
ANCESTOR_RC=0

$ git log --oneline origin/beta..origin/fix/merge-colab-batch-z-20261219
941b9d9 docs(reports): MERGE-COLAB-BATCH-Z-DONE (merged fix/merge-colab-batch-y-20261219@c6af8ec into beta a9267cc; source deleted; pytest 15 + CLI smoke PASS)

$ git log --oneline origin/fix/merge-colab-batch-z-20261219..origin/beta
# 0 行

$ git diff --name-status origin/beta origin/fix/merge-colab-batch-z-20261219
A	reports/merge-colab-batch-z-20261219.md

$ git merge-tree --write-tree origin/beta origin/fix/merge-colab-batch-z-20261219
06494c00573e89fc0f036418a25926fc4151c174
MERGE_TREE_RC=0
```

| 项 | 结果 |
|---|---|
| `beta` 头 | `a9267cc`（与 ls-remote 一致） |
| 源支头 | `941b9d9`（与任务给定 `@941b9d9` 一致） |
| `main` 头 | `3330570`（未动） |
| 源支是否已祖先 | **否**（独有 1 提交） |
| `beta` 是否源支祖先 | **是**（`merge-base --is-ancestor` rc=0） |
| 源支独有提交 | `1`：`941b9d9 docs(reports): MERGE-COLAB-BATCH-Z-DONE (...)` |
| `beta` 独有提交 | `0`（`git log 源..beta` 空） |
| 冲突预判 | **无冲突**（`merge-tree` rc=0；实际 `--no-ff` 合并 `ort` 策略干净） |
| 报告冒烟节查收 | **有**：源报告 `reports/merge-colab-batch-z-20261219.md` 第 3 节，pytest 15 passed + CLI init/put/get/list/doctor 全 rc=0，判定 PASS |

## 2. 合并

隔离 worktree 内设置 committer identity（`colab-merge-lane <colab-merge-lane@localhost>`）后合并：

```text
$ git merge --no-ff -m "merge: fix/merge-colab-batch-z-20261219@941b9d9 into beta (batch AA)" origin/fix/merge-colab-batch-z-20261219
Merge made by the 'ort' strategy.
 reports/merge-colab-batch-z-20261219.md | 141 ++++++++++++++++++++++++++++++++
 1 file changed, 141 insertions(+)
 create mode 100644 reports/merge-colab-batch-z-20261219.md
MERGE_RC=0

$ git rev-parse HEAD HEAD^1 HEAD^2
2c4d697964b5e6c253f8d10d34b472011dd11d80
a9267cc51a8e1d15da74e37055865ec3b8f09d56
941b9d9f5a8fda8ef5a3979dd005f4ab43c7b9a6
```

合并提交：`2c4d697`（父：`a9267cc`、`941b9d9`）。

## 3. 冒烟（合并后、推 beta 前，2c4d697）

修改模块：**无代码改动**（纯报告 docs 合并）。按要求仍真跑 pytest cred 与 CLI，不仅 unit。

```text
$ python3 -m pytest tests/test_cred.py -q
...............                                                          [100%]
15 passed in 6.58s
PYTEST_RC=0
```

CLI 真跑（会话专属临时 vault，假值，不涉真实凭据）：

```text
$ python3 -m harness cred --vault /tmp/colab-aa-20261219-065834-81467/vault-smoke/vault.json --key-file /tmp/colab-aa-20261219-065834-81467/vault-smoke/key.bin init
仓库已就绪：/tmp/colab-aa-20261219-065834-81467/vault-smoke/vault.json
密钥来源：/tmp/colab-aa-20261219-065834-81467/vault-smoke/key.bin
init rc=0

$ python3 -m harness cred --vault /tmp/colab-aa-20261219-065834-81467/vault-smoke/vault.json --key-file /tmp/colab-aa-20261219-065834-81467/vault-smoke/key.bin put smoke-entry --value 'smoke-secret-value' --meta env=smoke
已写入 smoke-entry
put rc=0

$ python3 -m harness cred --vault /tmp/colab-aa-20261219-065834-81467/vault-smoke/vault.json --key-file /tmp/colab-aa-20261219-065834-81467/vault-smoke/key.bin get smoke-entry --mask
{
  "value": "smoke-secret-value"
}
get rc=0

$ python3 -m harness cred --vault /tmp/colab-aa-20261219-065834-81467/vault-smoke/vault.json --key-file /tmp/colab-aa-20261219-065834-81467/vault-smoke/key.bin list
smoke-entry              2026-12-19T07:00:25Z  {"env": "smoke"}
list rc=0

$ python3 -m harness cred --vault /tmp/colab-aa-20261219-065834-81467/vault-smoke/vault.json --key-file /tmp/colab-aa-20261219-065834-81467/vault-smoke/key.bin doctor
[ok   ] config_dir         /tmp/colab-aa-20261219-065834-81467/vault-smoke 权限 0o700
[ok   ] master_key         /tmp/colab-aa-20261219-065834-81467/vault-smoke/key.bin 权限 0o600
[ok   ] vault              /tmp/colab-aa-20261219-065834-81467/vault-smoke/vault.json 权限 0o600
[info ] kdf                {"algo": "keyfile", "key_id": "695dade50b5bc22a"}
[ok   ] entry:smoke-entry  解密通过
doctor rc=0
```

冒烟判定：**PASS**（pytest 15 passed；CLI init/put/get/list/doctor 全 rc=0；非仅 unit）。

## 4. 推送 beta（仅 1 次）

```text
$ git push origin beta:beta
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
   a9267cc..2c4d697  beta -> beta
PUSH_BETA_RC=0

$ git ls-remote origin refs/heads/beta refs/heads/main
2c4d697964b5e6c253f8d10d34b472011dd11d80	refs/heads/beta
33305706178acea72886f67eda303481e00bd067	refs/heads/main
LSREMOTE_AFTER_PUSH_RC=0
```

## 5. 源支删除尝试与结果

```text
$ git push origin --delete fix/merge-colab-batch-z-20261219
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
 - [deleted]         fix/merge-colab-batch-z-20261219
DELETE_RC=0

$ git ls-remote --heads origin refs/heads/fix/merge-colab-batch-z-20261219
# 0 行，LSREMOTE_AFTER_DELETE_RC=0
```

结果：**源支已删除**（rc=0；ls-remote 复核 0 行，无 403）。

## 6. 头状态汇总

- `beta`：`2c4d697964b5e6c253f8d10d34b472011dd11d80`（合并后；本次 push 1 次）。
- `main`：`33305706178acea72886f67eda303481e00bd067`（未推未动）。
- `fix/merge-colab-batch-z-20261219`：已删除（ls-remote 复核不存在）。
- `fix/merge-colab-batch-aa-20261219`：本报告支（含 `MERGE-COLAB-BATCH-AA-DONE`；本报告提交见推送输出）。

## 7. 判定（三态）

- 批 AA 合并：**PASS**（源支 `941b9d9` 合入 `beta`，无冲突，合并提交 `2c4d697`）。
- pytest cred：**PASS**（15 passed）。
- CLI 真跑冒烟：**PASS**（init/put/get/list/doctor 全 rc=0）。
- 源支删除：**PASS**（rc=0，复核已不存在）。
- 部署：**未执行**（按要求只合 beta）。

## 8. 新问题

无。
