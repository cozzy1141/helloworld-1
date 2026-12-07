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

## R2 套件对账（候选 c0694b5 vs main 660e7f2）

- 运行形态：长测试脱离运行 `nohup python3 run_suite.py > run.log 2>&1 &`（PID 95793），随后轮询日志至 `RUN_COMPLETE`；两侧各模块只跑一次，`cwd` 为各自 worktree，`PYTHONPATH=harness:tests`，普通模块 120s、`test_snt2_hazard_estimator` 单次 600s 上限（非重试）。
- 双边 rc 与计数（逐字证据行）：`SIDE main suite_rc=1 modules=66 rc_nonzero=18 ok=1123 fail=4 error=21 skipped=8 failure_set=25`；`SIDE cand suite_rc=1 modules=67 rc_nonzero=18 ok=1133 fail=4 error=21 skipped=8 failure_set=25`。双侧 suite_rc=1 同源 25 项环境失败，候选多出的 10 项全为并行池 `ok`。
- 失败集对称差逐字：`STATUS_SYMMETRIC_DIFF: (empty)`；`NEW_FAILURES_COUNT=0`；`MODULE_RC_DIFF: (empty)`；`FLAKE_CANDIDATES=0`。
- 分类（单遍根因证据核，双侧 25 行逐字一致）：script-error **21**（全部 `ModuleNotFoundError: No module named 'mcp_server_colab_exec'`）；test-failure **4**（均为基线环境 `AssertionError`：`'missing' unexpectedly found in 'missing (not installed)' : mcp_server_colab_exec`、`PosixPath('/tmp/.config/colab-lab') != PosixPath('/root/.config/colab-lab')`、`False is not true`、`True is not false`）。分类一次执行失败模块取 traceback，不用于改判状态，非 flake retry。
- Flake 证伪：失败涉及 8 个测试模块，`git rev-parse main:tests/<mod>.py` 与候选逐项比对 **8/8 同 blob**；`git diff --name-only 660e7f2 c0694b5` 仅 3 个并行池新增路径，不含任何失败测试文件。全程无 sleep、无 retry、无 skip、无放宽断言。
- 并行池自带套件（`python3 -m unittest discover -s tests -p 'test_parallel_pool.py' -v`）：特征尖 `6f2d195` rc=0 / Ran 10 / OK；候选 `c0694b5` rc=0 / Ran 10 / OK；main `660e7f2` rc=5 / Ran 0（新增能力，非失败）。

## R4 结论（仅针对新基准 660e7f2）

- 判定输入：R1 0 冲突 / 0 人工合并、三交付 blob 逐字一致；R2 新增失败 0、失败集对称差空；R3 F2/F4 与并行池零重叠、`merge-tree` rc=0。结论：**GO**（仅对 `main=660e7f2cb7222355a33dd0b222ff2dd30cd32c36` 有效）。
- 旧预演 4144（基准 `e86ffc4`）GO 作废；本 lane 不合入、不推 main、不部署，正式合入仍需用户另行裁决与授权。
- 分段 push 与回读：骨架 `253258e…`（首推自证）→ 重放后 `71658c2…`（仅 prep force-with-lease）→ R1/R3 段 `07de705…` → R2 段 `ea5451fa71afc196b00783d393e835ebc3d5dd0`；每段 push 后 `git ls-remote origin refs/heads/prep/colab-parallel-pool-20261207` 与本地 HEAD 一致。
- 终局回读：本段推送后再回读 prep 尖；`refs/heads/main` 远端仍为 `660e7f2cb7222355a33dd0b222ff2dd30cd32c36`（本 lane 未写入）。
- 凭据/秘密扫描：报告、套件日志与分类证据中凭据值/token/nonce 命中 0（唯一公共字符串为远端仓库 owner，非秘密）。
- 标记口径：`prep tip` 为重放后 prep 代码基线尖 `c0694b5ea57f142ffc52f32f9df807b2f807ea3a`；其后的报告分段提交仅为元数据，最终 branch tip 以末次 ls-remote 回读为准。
COLAB-POOL-MERGEPREP2-DONE | prep tip=c0694b5ea57f142ffc52f32f9df807b2f807ea3a | GO
