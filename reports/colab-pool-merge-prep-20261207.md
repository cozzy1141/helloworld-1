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

## R1 rebase --onto 预演（新基准 660e7f2）

- 锚点：`main=660e7f2cb7222355a33dd0b222ff2dd30cd32c36`；特征尖 `feat/colab-parallel-pool-20261207=6f2d1952cf3f3c2fe132f4850132f5e180f0f360`；merge-base `aad9398c76d533cfe4dbb7fe60bfff38a0cc7933`。
- 命令：`git rebase --onto 660e7f2 aad9398 cand/pool-replay`（从特征尖新建候选分支；repo-local 设 `user.name=bridge-lab`/`user.email=lab@localhost`，免身份中断）。
- rc=0；证据行：`Rebasing (1/4)…(4/4)` → `Successfully rebased and updated refs/heads/cand/pool-replay`。
- 冲突数：`git diff --name-only --diff-filter=U | wc -l` = **0**；人工合并数 = **0**；无手工改文件。
- 候选尖：`c0694b5ea57f142ffc52f32f9df807b2f807ea3a`；重放 4 提交：`5c902ee` → `7eecc5d` → `95a5f39` → `c0694b5`。
- 三交付文件 blob（特征尖 = 候选，逐字一致）：
  - `harness/parallel_pool.py` `3d4dcb7db9ff5c53577d55cebeca47c318dbfaf0` MATCH
  - `reports/colab-parallel-pool-20261207.md` `16704a57238bf964b2807bd3f49321a1e80f3358` MATCH
  - `tests/test_parallel_pool.py` `07dd1eb77c3a507ad41705580e9460f7e3913bcd` MATCH
- 候选相对 main：`git diff --stat` = 3 files / +669 lines / 0 deletions，与特征相对 merge-base 一致，无语义改写。
- prep 分支处置：骨架自证段先提交 `253258e…` 并 push + `ls-remote` 回读一致；随后把两份报告提交重放到候选尖（`git rebase --onto c0694b5 b36da63 prep/...`，rc=0，未合并 0 行），仅对 prep 分支做一次 `--force-with-lease` 推送，回读 `71658c2efcaedc35cd4aded8060ee3ed033bf723`；main 未 checkout 写入、未 push、未部署。

## R3 漂移复核（F2/F4 vs 并行池）

- F2/F4 范围 `e86ffc4..660e7f2` 改动 7 文件：`harness/kaggle_lease.py`、`kaggle/bootstrap.py`、`reports/kaggle-f2-20261207.md`、`reports/kaggle-f4-20261207.md`、`tests/test_claim.py`、`tests/test_kaggle_f4_input_listing.py`、`tests/test_kaggle_lease.py`。
- 并行池范围 `aad9398..6f2d195` 改动 3 文件：`harness/parallel_pool.py`、`reports/colab-parallel-pool-20261207.md`、`tests/test_parallel_pool.py`。
- `comm -12` 交集 = **0 行** → 零重叠，无须文件级处置；F2/F4 未在候选树上被回退（候选含 main 全部 7 文件且 blob 同源）。
- `git merge-tree --write-tree 660e7f2 c0694b5`：rc=0，tree=`3c838e53f6287bbccfeb992d6abfb71681fe91ae`，`<<<<<<<` 计数 0。
- `git merge-tree --write-tree 660e7f2 6f2d195`：rc=0，tree 同值，冲突标记 0。
