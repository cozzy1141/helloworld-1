# Colab 并行池合入准备重演报告（基准 32bf479 / branch-only）

- lane：colab-lab 合入准备（Colab 租约）；任务：并行池合入准备重演（基准 32bf479，分支-only）。
- 旧预演 4144（e86ffc4）与 4148（660e7f2）的 GO 均作废；本报告结论仅对远端 main=32bf479aee297aa14716da1a7df56f193f5ae87e 有效。
- 其后 main 推进：660e7f2 → 02bed7d3（V4 合入报告补交）→ 32bf479（bootstrap (a) 修复）。
- 约束：只做 rebase 预演 + 套件对账 + GO/NO-GO 报告；不合入、不推 main、不部署；正式合入仍需用户另行裁决与授权。
- 远端显式 URL：`https://github.com/stickland1101/colab-lab.git`（不从租约文件推断）。

## Gate0（先做；失败即 BLOCKED，不伪造）

| 项 | 实测 | 结果 |
|---|---|---|
| 凭据落盘 | 任务所述 `/work/credstage` 不存在；实际阶段目录 `/work/gitcred-stage`，其唯一凭据文件复制到 `~/.config/git/credentials` 与 `~/.git-credentials` 两处，均 `chmod 600`；`git config --global credential.helper store`；两副本 sha256 与阶段源一致 | PASS |
| `git ls-remote <显式URL>` | `rc=0`，stderr 空，共 216 refs | PASS |
| `main` 锚点 | `32bf479aee297aa14716da1a7df56f193f5ae87e`，逐字一致 | PASS |
| 并行池特征分支锚点 | 实际分支 `feat/colab-parallel-pool-20261207`，ls-remote 尖 `6f2d1952cf3f3c2fe132f4850132f5e180f0f360`（与上一轮同值） | PASS |
| prep 分支锚点 | `prep/colab-parallel-pool-20261207`，ls-remote 实际尖 `f74cdfd54d5bd9db29f573f796d7157a35443526`（上一轮 `3ae2addf…`，已前进） | PASS |
| fresh clone | `git clone <显式URL> /work/colab-pool-prep3`（clone 前路径不存在），checkout prep 分支起点 `f74cdfd…` | PASS |

- 凭据值/token/nonce 明文未进入本报告、测试日志或命令回显；仅记录路径、权限与哈希。
- 骨架自证：本段为第一推送段（≤40 行），提交后 `git ls-remote` 回读 prep 尖。
- 后续段落：R1 rebase --onto 预演、R2 双边套件对账、R3 漂移复核、R4 结论与终局标记。
