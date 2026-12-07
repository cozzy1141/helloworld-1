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

## R1 rebase --onto 预演（新基准 32bf479）

- 锚点：`main=32bf479aee297aa14716da1a7df56f193f5ae87e`；特征尖 `feat/colab-parallel-pool-20261207=6f2d1952cf3f3c2fe132f4850132f5e180f0f360`；merge-base `aad9398c76d533cfe4dbb7fe60bfff38a0cc7933`。
- 命令：`git rebase --onto 32bf479 aad9398 cand/pool-replay3`（从特征尖新建候选分支）；`rc=0`；证据行：`Rebasing (1/4)…(4/4)` → `Successfully rebased and updated refs/heads/cand/pool-replay3.`
- 冲突数：`git diff --name-only --diff-filter=U | wc -l` = **0**；人工合并数 = **0**；无手工编辑、无 skip。
- 候选尖：`1f68a09a512c2955aeaba846eda55088dfa83c09`；重放 4 提交 `c617c8d` → `955e7fd` → `0ce1b47` → `1f68a09`（原 `a3f9f4e` → `0126b07` → `9d52120` → `6f2d195`）。
- 三交付文件 blob（特征尖 = 候选，逐字一致）：`harness/parallel_pool.py` `3d4dcb7db9ff5c53577d55cebeca47c318dbfaf0` MATCH；`reports/colab-parallel-pool-20261207.md` `16704a57238bf964b2807bd3f49321a1e80f3358` MATCH；`tests/test_parallel_pool.py` `07dd1eb77c3a507ad41705580e9460f7e3913bcd` MATCH。
- 候选 vs main：`git diff --stat` = 3 files / +669 / -0，与特征 vs merge-base 完全一致，无语义改写。

## R3 漂移复核（新基准 32bf479）

- F2/F4 范围 `e86ffc4eb7cbcb527842634aac33f452a4ec6ce6..660e7f2cb7222355a33dd0b222ff2dd30cd32c36` 7 文件：`harness/kaggle_lease.py`、`kaggle/bootstrap.py`、`reports/kaggle-f2-20261207.md`、`reports/kaggle-f4-20261207.md`、`tests/test_claim.py`、`tests/test_kaggle_f4_input_listing.py`、`tests/test_kaggle_lease.py`。
- bootstrap (a) 修复范围 `02bed7d3..32bf479` 2 文件：`harness/executor_lease.py`、`tests/test_executor_lease.py`。
- 并行池范围 `aad9398..6f2d195` 3 文件：`harness/parallel_pool.py`、`reports/colab-parallel-pool-20261207.md`、`tests/test_parallel_pool.py`。
- `comm -12`：F2/F4 ∩ 并行池 = **0 行**；bootstrap (a) ∩ 并行池 = **0 行** → 零重叠，无须文件级处置；F2/F4 7/7 与 bootstrap(a) 2/2 blob 在候选树上与 main 同源，未被回退。
- `git merge-tree --write-tree 32bf479 1f68a09`：`rc=0`，tree=`818983638d1dcc236f44c2eaffc71e45e42ef4bc`，`<<<<<<<` 计数 0，stderr 0 字节。
- `git merge-tree --write-tree 32bf479 6f2d195`：`rc=0`，tree 同值，冲突标记 0；候选与特征尖可合入性一致。
