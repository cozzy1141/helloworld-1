# MERGE-COLAB-BATCH-AB-DONE

- 仓库：`colab-lab`
- 源支：`fix/merge-colab-batch-aa-20261219@0120489`
- 目标：`beta`（合入前 `2c4d697`）
- 合并提交：`8d4a631`（`--no-ff`，父：`2c4d697`、`0120489`）
- 隔离目录：`/work/colab-merge-ab-20261219071302-16635`
- 会话目录：`/tmp/lane-merge-colab-ab/`

## 1. Gate0

| 检查 | 结果 |
|---|---|
| 主机名 | `9ef8aa16e356`（12 位 hex，**不单独作为沙箱证明**） |
| `/work` | 存在 |
| `/work/colab-lab` 为 git 仓库 | `git rev-parse --is-inside-work-tree` → `true` |
| insteadOf | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（另有 `git@github.com:`） |
| 磁盘 | `df -h /work` → `108G` 总，`107G` 可用（>= 20G） |

判定：**PASS**。使用 broker insteadOf 通路隔离 clone，未匿名克隆私仓；凭据经 capability 通路。

## 2. 合并前核验

```text
$ git ls-remote origin refs/heads/beta refs/heads/fix/merge-colab-batch-aa-20261219
2c4d697964b5e6c253f8d10d34b472011dd11d80  refs/heads/beta
0120489cdf2d82881840296f0be714f726959dca  refs/heads/fix/merge-colab-batch-aa-20261219
```

- 源支头：`0120489`，与任务给定一致。
- 祖先/独有：`beta..src` 仅 1 个提交（`0120489`）；`src..beta` 为空；merge-base = `2c4d697`。
- 源报告冒烟节：`reports/merge-colab-batch-aa-20261219.md` 第 3 节存在；记录 pytest 15 passed、CLI init/put/get/list/doctor 全 `rc=0`，判定 PASS。
- 冲突预判：`git merge-tree --write-tree beta src` → rc=0，无冲突。

## 3. 合并后冒烟（推 beta 前，`8d4a631`）

修改模块：无代码改动（仅报告 docs）。仍真跑 pytest cred 与 CLI，不仅 unit。

```text
$ python3 -m pytest tests/test_cred.py -q
...............                                                          [100%]
15 passed in 0.97s
PYTEST_RC=0
```

CLI 真跑（会话专属临时 vault，假值，不涉真实凭据）：

```text
$ python3 -m harness cred --vault /tmp/lane-merge-colab-ab/vault-smoke/vault.json --key-file /tmp/lane-merge-colab-ab/vault-smoke/key.bin init
仓库已就绪：/tmp/lane-merge-colab-ab/vault-smoke/vault.json
密钥来源：/tmp/lane-merge-colab-ab/vault-smoke/key.bin
rc=0

$ python3 -m harness cred --vault /tmp/lane-merge-colab-ab/vault-smoke/vault.json --key-file /tmp/lane-merge-colab-ab/vault-smoke/key.bin put smoke-entry --value smoke-secret-value --meta env=smoke
已写入 smoke-entry
rc=0

$ python3 -m harness cred --vault /tmp/lane-merge-colab-ab/vault-smoke/vault.json --key-file /tmp/lane-merge-colab-ab/vault-smoke/key.bin get smoke-entry --mask
{
  "value": "smoke-secret-value"
}
rc=0

$ python3 -m harness cred --vault /tmp/lane-merge-colab-ab/vault-smoke/vault.json --key-file /tmp/lane-merge-colab-ab/vault-smoke/key.bin list
smoke-entry              2026-12-19T07:13:55Z  {"env": "smoke"}
rc=0

$ python3 -m harness cred --vault /tmp/lane-merge-colab-ab/vault-smoke/vault.json --key-file /tmp/lane-merge-colab-ab/vault-smoke/key.bin doctor
[ok   ] config_dir         /tmp/lane-merge-colab-ab/vault-smoke 权限 0o700
[ok   ] master_key         /tmp/lane-merge-colab-ab/vault-smoke/key.bin 权限 0o600
[ok   ] vault              /tmp/lane-merge-colab-ab/vault-smoke/vault.json 权限 0o600
[info ] kdf                {"algo": "keyfile", "key_id": "68784364259c4563"}
[ok   ] entry:smoke-entry  解密通过
rc=0
```

冒烟判定：**PASS**（pytest 15 passed；CLI init/put/get/list/doctor 全 rc=0；非仅 unit）。

## 4. 推送 beta（仅 1 次）与源支清理

```text
$ git push origin beta
   2c4d697..8d4a631  beta -> beta
PUSH_BETA_RC=0

$ git ls-remote origin refs/heads/beta
8d4a631df6d6d40a9daa69d604fde73b62d3a1cb  refs/heads/beta

$ git push origin --delete fix/merge-colab-batch-aa-20261219
 - [deleted]         fix/merge-colab-batch-aa-20261219
DELETE_RC=0

$ git ls-remote origin refs/heads/fix/merge-colab-batch-aa-20261219
（空）
LSREMOTE_SRC_RC=0
```

- 未推送 `main`（remote main 保持 `3330570`）。
- 未部署。

## 5. 结算

- 批 AB 合并：**PASS**（`0120489` 合入 `beta`，无冲突，合并提交 `8d4a631`）。
- pytest cred：**PASS**（15 passed）。
- CLI 真跑冒烟：**PASS**（init/put/get/list/doctor 全 rc=0）。
- 源支删除：**PASS**（rc=0，复核不存在）。
- beta 推送：**PASS**（仅 1 次，`2c4d697..8d4a631`）。
- 部署：**未执行**。

## 6. 新问题

无。
