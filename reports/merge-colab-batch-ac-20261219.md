# MERGE-COLAB-BATCH-AC-DONE

- 仓库：`colab-lab`
- 源支：`fix/merge-colab-batch-ab-20261219@fd03604`
- 目标：`beta`（合入前 `8d4a631`）
- 合并提交：`674f91b`（`--no-ff`，父：`8d4a631`、`fd03604`）
- 报告支：`fix/merge-colab-batch-ac-20261219`
- 隔离目录：`/work/colab-merge-ac-20261219071841-7168`
- 会话目录：`/tmp/lane-merge-colab-ac/`

## 1. Gate0

| 检查 | 结果 |
|---|---|
| 主机名 | `af5daafb8da4`（12 位 hex，**不单独作为沙箱证明**） |
| `/work` | 存在 |
| `/work/colab-lab` 为 git 仓库 | `git status` 正常，`HEAD=3330570`（main） |
| insteadOf | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（另有 `git@github.com:`、cnb 两条） |
| 磁盘 | `df -h /work` → `108G` 总，`107G` 可用（>= 20G） |

判定：**PASS**。全程经 broker insteadOf 通路 clone/fetch，未匿名克隆私仓。

## 2. 合并前核验

```text
$ git ls-remote origin refs/heads/beta refs/heads/fix/merge-colab-batch-ab-20261219
8d4a631df6d6d40a9daa69d604fde73b62d3a1cb  refs/heads/beta
fd03604156336ed5f5f81d34115cfe153f204845  refs/heads/fix/merge-colab-batch-ab-20261219
```

- 源支头：`fd03604`，与任务给定一致；beta 头：`8d4a631`，与任务给定一致（合并前再次复核 `HEADS_OK`）。
- 祖先/独有：`git merge-base --is-ancestor beta src` → 是（FF 可行）；`beta..src` 仅 1 个提交（`fd03604`）；merge-base = `8d4a631`。
- 源报告冒烟节：`reports/merge-colab-batch-ab-20261219.md` 第 3 节存在；记录 pytest 15 passed、CLI init/put/get/list/doctor 全 `rc=0`，判定 PASS。
- 冲突预判：`git merge-tree --write-tree beta src` → `MERGE_TREE_RC=0`，无冲突。

## 3. 合并后冒烟（推 beta 前，`674f91b`）

修改内容：仅报告 docs（`reports/merge-colab-batch-ab-20261219.md`，+112 行），无代码改动。仍真跑 pytest cred 与 CLI，不仅 unit。

```text
$ python3 -m pytest tests/test_cred.py -q
...............                                                          [100%]
15 passed in 0.62s
PYTEST_RC=0
```

CLI 真跑（会话专属临时 vault，假值，不涉真实凭据）：

```text
$ python3 -m harness cred --vault /tmp/lane-merge-colab-ac/vault-smoke/vault.json --key-file /tmp/lane-merge-colab-ac/vault-smoke/key.bin init
仓库已就绪：/tmp/lane-merge-colab-ac/vault-smoke/vault.json
密钥来源：/tmp/lane-merge-colab-ac/vault-smoke/key.bin
rc=0

$ python3 -m harness cred --vault /tmp/lane-merge-colab-ac/vault-smoke/vault.json --key-file /tmp/lane-merge-colab-ac/vault-smoke/key.bin put smoke-entry --value smoke-secret-value --meta env=smoke
已写入 smoke-entry
rc=0

$ python3 -m harness cred --vault /tmp/lane-merge-colab-ac/vault-smoke/vault.json --key-file /tmp/lane-merge-colab-ac/vault-smoke/key.bin get smoke-entry --mask
{
  "value": "smoke-secret-value"
}
rc=0

$ python3 -m harness cred --vault /tmp/lane-merge-colab-ac/vault-smoke/vault.json --key-file /tmp/lane-merge-colab-ac/vault-smoke/key.bin list
smoke-entry              2026-12-19T07:19:42Z  {"env": "smoke"}
rc=0

$ python3 -m harness cred --vault /tmp/lane-merge-colab-ac/vault-smoke/vault.json --key-file /tmp/lane-merge-colab-ac/vault-smoke/key.bin doctor
[ok   ] config_dir         /tmp/lane-merge-colab-ac/vault-smoke 权限 0o700
[ok   ] master_key         /tmp/lane-merge-colab-ac/vault-smoke/key.bin 权限 0o600
[ok   ] vault              /tmp/lane-merge-colab-ac/vault-smoke/vault.json 权限 0o600
[info ] kdf                {"algo": "keyfile", "key_id": "08fee687ed3df6f3"}
[ok   ] entry:smoke-entry  解密通过
rc=0
```

冒烟判定：**PASS**（pytest 15 passed；CLI init/put/get/list/doctor 全 rc=0；非仅 unit）。

## 4. 推送 beta（仅 1 次）与源支清理

```text
$ git push origin beta
   8d4a631..674f91b  beta -> beta
PUSH_BETA_RC=0

$ git ls-remote origin refs/heads/beta
674f91b99d80cb153af49c43911be81dcda071a0  refs/heads/beta

$ git push origin --delete fix/merge-colab-batch-ab-20261219
 - [deleted]         fix/merge-colab-batch-ab-20261219
DELETE_RC=0

$ git ls-remote origin refs/heads/fix/merge-colab-batch-ab-20261219
（空）
SRC_QUERY_RC=0
```

删除后 `ls-remote 'refs/heads/fix/merge-colab-batch-*'` 剩余清单（不含 ab）：

```text
f9159fb  refs/heads/fix/merge-colab-batch-c-20261218
2b75d76  refs/heads/fix/merge-colab-batch-d-20261218
88d4f61  refs/heads/fix/merge-colab-batch-f-20261218
f0c107a  refs/heads/fix/merge-colab-batch-i-20261219
b9f72af  refs/heads/fix/merge-colab-batch-n-20261219
```

- 未推送 `main`（remote main 保持 `3330570`）。
- 未部署。

## 5. 结算

- 批 AC 合并：**PASS**（`fd03604` 合入 `beta`，无冲突，合并提交 `674f91b`）。
- pytest cred：**PASS**（15 passed）。
- CLI 真跑冒烟：**PASS**（init/put/get/list/doctor 全 rc=0）。
- 源支删除：**PASS**（rc=0，复核不存在）。
- beta 推送：**PASS**（仅 1 次，`8d4a631..674f91b`）。
- 部署：**未执行**。

## 6. 新问题

无。
