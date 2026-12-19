# MERGE-COLAB-BATCH-AE-DONE

- 仓库：`colab-lab`
- 源支：`fix/branch-cleanup-colab-4-20261219@6662360`（`6560` 批 4 报告支）
- 目标：`beta`（合入前 `9da8074`；最新远端 beta 为准）
- 合并提交：`b07a140`（`--no-ff`，父：`9da8074`、`6662360`）
- 报告支：`fix/merge-colab-batch-ae-20261219`
- 隔离目录：`/tmp/colab-merge-ae-20261219-093103-10269/repo`（唯一后缀 `20261219-093103-10269`）
- 会话目录：`/tmp/lane-merge-colab-ae-20261219-093103-10269/`

## 1. Gate0

| 检查 | 结果 |
|---|---|
| 主机名 | `5b3bb4d21b27`（12 位 hex，**不单独作为沙箱证明**） |
| `/work` | 存在（overlay，108G 总 / 107G 可用，≥ 20G） |
| 目标仓正面核实 | `git -C /work/colab-lab rev-parse --is-inside-work-tree` → `true`；`--show-toplevel` → `/work/colab-lab`，确为 git 仓 |
| remote | `origin https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`（broker，非匿名直连 GitHub） |
| insteadOf | 4 条（`/tmp/.gitconfig`）：GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:` → broker；**无需手工补** |
| credential helper | `!cred-git-helper`（capability 注入；本报告不含任何凭据值） |
| 隔离 clone | `git clone /work/colab-lab` → 隔离目录，`git remote set-url origin <broker URL>`，`git fetch origin beta <源支>`；后 `git fetch --unshallow origin` 补全祖先图（源仓为 shallow，边界 `377ac30`） |

判定：**Gate0 PASS**，未 BLOCKED，未零写退出。未匿名 clone 私仓，未读取真实密钥。首次 `ls-remote` 遇 broker 瞬时 `522`/`502`，重试后 `rc=0`。

## 2. 合并前核验

```text
$ git ls-remote origin refs/heads/beta refs/heads/fix/branch-cleanup-colab-4-20261219
9da80742e521367c8f23e019a9cb87aa86d243a8  refs/heads/beta
66623604e0982bde1179fe8b63d609cd690d143d  refs/heads/fix/branch-cleanup-colab-4-20261219
```

- 头核验：源支 `6662360`、beta `9da8074`，与任务/既有报告回读一致。
- 祖先/独有：`merge-base(beta, src)` = `1205839`；beta 不是源支祖先。`beta..src` 独有 `6662360`、`7a70bc7`、`377ac30`；`src..beta` 独有 `9da8074`、`77eb207`。
- 变更面：`git diff --stat $(merge-base) src` → 仅 `reports/branch-cleanup-colab-4-20261219.md`，+286 行（纯报告）。
- 源报告冒烟节：第 6 节为“纯报告，仅新增报告文件，无模块冒烟；未用 unit/build 冒充冒烟”。
- 冲突预判：`git merge-tree --write-tree beta src` → `MERGE_TREE_RC=0`（无冲突）。
- `6544 merge-colab-AD`：远端无 `merge-colab-AD` 分支，beta 头未含其合并；按“若已推 beta 以最新 beta 为准”，本轮以最新 beta `9da8074` 为基线，无冲突跳过。

## 3. 合并后冒烟（推 beta 前，`b07a140`）

修改内容：仅报告 docs（`reports/branch-cleanup-colab-4-20261219.md`，+286 行），无代码改动。仍真跑 pytest cred 与 CLI，不仅 unit。

```text
$ python3 -m pytest tests/test_cred.py -q
...............                                                          [100%]
15 passed in 0.77s
PYTEST_RC=0
```

CLI 真跑（会话专属临时 vault，假值，不涉真实凭据）：

```text
$ python3 -m harness cred --vault /tmp/lane-merge-colab-ae-20261219-093103-10269/vault-smoke/vault.json --key-file /tmp/lane-merge-colab-ae-20261219-093103-10269/vault-smoke/key.bin init
仓库已就绪：/tmp/lane-merge-colab-ae-20261219-093103-10269/vault-smoke/vault.json
密钥来源：/tmp/lane-merge-colab-ae-20261219-093103-10269/vault-smoke/key.bin
rc=0

$ python3 -m harness cred --vault ... put smoke-entry --value smoke-secret-value --meta env=smoke
已写入 smoke-entry
rc=0

$ python3 -m harness cred --vault ... get smoke-entry --mask
{
  "value": "smoke-secret-value"
}
rc=0

$ python3 -m harness cred --vault ... list
smoke-entry              2026-12-19T09:33:51Z  {"env": "smoke"}
rc=0

$ python3 -m harness cred --vault ... doctor
[ok   ] config_dir         /tmp/lane-merge-colab-ae-20261219-093103-10269/vault-smoke 权限 0o700
[ok   ] master_key         /tmp/lane-merge-colab-ae-20261219-093103-10269/vault-smoke/key.bin 权限 0o600
[ok   ] vault              /tmp/lane-merge-colab-ae-20261219-093103-10269/vault-smoke/vault.json 权限 0o600
[info ] kdf                {"algo": "keyfile", "key_id": "71898d673bdc32df"}
[ok   ] entry:smoke-entry  解密通过
rc=0
```

冒烟判定：**PASS**（pytest 15 passed；CLI init/put/get/list/doctor 全 rc=0；非仅 unit）。

## 4. 推送 beta（仅 1 次）与源支清理

```text
$ git push origin beta
   9da8074..b07a140  beta -> beta
PUSH_BETA_RC=0

$ git ls-remote origin refs/heads/beta refs/heads/main
b07a140ab626b9022e86cb7d68d35365b716ade8  refs/heads/beta
68c2311991d4a78b4e60a92421d28ec08063b21e  refs/heads/main
READBACK_RC=0

$ git push origin --delete fix/branch-cleanup-colab-4-20261219
 - [deleted]         fix/branch-cleanup-colab-4-20261219
DELETE_RC=0

$ git ls-remote origin refs/heads/fix/branch-cleanup-colab-4-20261219
（空）
SRC_QUERY_RC=0
```

- 源支删除复核：**已删**（查询为空）。
- 未推送 `main`（remote main 保持 `68c2311`）。
- 未部署。

## 5. 结算

- 批 AE 合并：**PASS**（`6662360` 合入 `beta`，无冲突，合并提交 `b07a140`）。
- pytest cred：**PASS**（15 passed）。
- CLI 真跑冒烟：**PASS**（init/put/get/list/doctor 全 rc=0）。
- beta 推送：**PASS**（仅 1 次，`9da8074..b07a140`）。
- 源支删除：**PASS**（rc=0，复核不存在）。
- 部署：**未执行**。
- 本结算只代表本轮已结算待合，不代表整批或整体分支清理完成。

## 6. 新问题

无阻断性新问题。观察（非阻断）：broker 偶发瞬时 `522`/`502`，重试即恢复；`6544 merge-colab-AD` 分支仍未在远端出现，后续以最新 beta 为准继续。
