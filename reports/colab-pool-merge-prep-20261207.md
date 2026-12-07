# Colab 并行池合入准备重演报告（基准 660e7f2 / branch-only）

- lane：colab-lab 合入准备（Colab 租约）；任务：并行池合入准备重演（基准 660e7f2）。
- 旧预演（基准 e86ffc4，4144）GO 作废；本报告结论仅对远端 main=660e7f2cb7222355a33dd0b222ff2dd30cd32c36 有效。
- 约束：不合入、不推 main、不部署、不触碰控制器/池运行态；只 push `prep/colab-parallel-pool-20261207`。
- 远端显式 URL：`https://github.com/stickland1101/colab-lab.git`（不从租约文件推断）。

## Gate0（先做；失败即 BLOCKED，不伪造）

| 项 | 实测 | 结果 |
|---|---|---|
| 凭据落盘 | `~/.config/git/credentials` 与 `~/.git-credentials` 两处；均 `chmod 600`；`git config --global credential.helper store` | PASS |
| `git ls-remote <显式URL>` | `rc=0`，stderr 空 | PASS |
| `main` 锚点 | `660e7f2cb7222355a33dd0b222ff2dd30cd32c36`（HEAD 同值），逐字一致 | PASS |
| 特征分支锚点 | 实际分支名 `feat/colab-parallel-pool-20261207`，尖 `6f2d1952cf3f3c2fe132f4850132f5e180f0f360`，逐字一致 | PASS |
| prep 分支锚点 | `prep/colab-parallel-pool-20261207`，尖 `3ae2addf1627fee052ce455dea45a9286ac89694`，逐字一致 | PASS |
| fresh clone | `git clone <显式URL> /work/colab-pool-prep2`，clone 前路径不存在；工作分支 checkout 为 prep 分支，起点 `3ae2add…` | PASS |

- 凭据值/token/nonce 明文未进入本报告、测试日志或命令回显；仅记录落盘路径与权限。
- 骨架自证：本段为第一推送段（≤40 行），提交后立即 `git ls-remote` 回读 prep 分支尖。
- 后续段落将补：R1 rebase --onto 预演、R2 双边套件对账、R3 漂移复核、R4 GO/NO-GO 与终局标记。
