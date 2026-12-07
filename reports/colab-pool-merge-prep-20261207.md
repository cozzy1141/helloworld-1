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

## R2 套件对账（候选 e561e1c vs main 32bf479）

- 运行形态：每模块一次 `python3 -m pytest tests/<mod>.py -q --tb=line -p no:cacheprovider`，`cwd` 为各自 worktree，`PYTHONPATH=harness:tests`、`COLUMNS=240`，普通模块 120s、`test_snt2_hazard_estimator.py` 600s 上限；长测试 `nohup ... > log 2>&1 &` 脱离运行后轮询至 `RUN_COMPLETE`；无 sleep、无 retry、无 skip、无放宽断言。
- 双边 rc 与计数（逐字）：`SIDE main suite_rc=1 modules=66 rc_nonzero=8 ok=1430 fail=25 error=0 skipped=8 failure_set=25`；`SIDE cand suite_rc=1 modules=67 rc_nonzero=8 ok=1440 fail=25 error=0 skipped=8 failure_set=25`。候选多出的 10 项 ok 全来自 `test_parallel_pool.py`。
- 失败集对称差逐字：`STATUS_SYMMETRIC_DIFF: (empty)`；`NEW_FAILURES_COUNT=0`；`REMOVED_FAILURES_COUNT=0`。
- 模块 rc 差逐字：`MODULE_RC_DIFF: test_parallel_pool.py main=ABSENT cand=0`（仅新增文件，无既有模块状态变化）。
- 分类（pytest 状态口径，逐字）：`CLASSIFY script_error=0 test_failure=25`；无收集/初始化 ERROR 行；根因口径与此前 21/4 同源：21 条 `ModuleNotFoundError: No module named 'mcp_server_colab_exec'`，4 条断言失败（逐字消息）：`AssertionError: 'missing' unexpectedly found in 'missing (not installed)' : mcp_server_colab_exec`、`AssertionError: False is not true`、`AssertionError: PosixPath('/tmp/.config/colab-lab') != PosixPath('/root/.config/colab-lab')`、`AssertionError: True is not false`。
- Flake 证伪：`FLAKE_CANDIDATES=0 SAME_BLOB_MODULES=8`；涉及失败测试的 8 个 `tests/test_*.py` 逐项 `main=cand` 同 blob；候选 vs main 差异仅 3 个并行池新增路径，不含任何失败测试文件。
- 并行池自带套件（`python3 -m unittest discover -s tests -p 'test_parallel_pool.py' -v`）：候选 `rc=0 / Ran 10 / OK`；特征尖 `rc=0 / Ran 10 / OK`；main `rc=5 / Ran 0 / NO TESTS RAN`（新增能力，非失败）。
- 环境说明：会话迁移使旧租约本地日志丢失、远端已推送的 Gate0/R1/R3 段保留；本段在新租约重跑全套，main 计数与上轮同值；重放候选尖因 rebase 时间戳变为 `e561e1c5ad59e01ca5ad79834f06a0f5c6049661`（首轮 R1 段为 `1f68a09…`），两尖 tree/blob 相同，merge-tree tree 同为 `818983638d1dcc236f44c2eaffc71e45e42ef4bc`。
- 秘密扫描：两份套件日志与对账输出中凭据值/token/nonce 形字符串命中 0（仅记录路径、权限与哈希）。

## R4 结论（仅针对新基准 32bf479）

- 判定输入：R1 `rc=0`、0 冲突 / 0 人工合并、三交付 blob 逐字一致；R2 新增失败 0、失败集对称差空、双边 25 项环境失败同集；R3 F2/F4 与 bootstrap (a) 同并行池零重叠、`merge-tree rc=0`。结论：**GO**（仅对 `main=32bf479aee297aa14716da1a7df56f193f5ae87e` 有效）。
- 旧 GO（4144 / e86ffc4、4148 / 660e7f2）作废；本 lane 不合入、不推 main、不部署，正式合入仍需用户另行裁决与授权。
- 分段 push 与回读：seg0 `cf6228c` → seg1 `e3fa181` → seg2 `0c0d85d` → seg3（本段），每段 push 后 `git ls-remote origin refs/heads/prep/colab-parallel-pool-20261207` 与本地 HEAD 一致；远端 main 仍为 `32bf479aee297aa14716da1a7df56f193f5ae87e`。
- 凭据/秘密扫描：报告、套件日志与对账输出中凭据值/token/nonce 明文命中 0。
- 标记口径：`prep tip` 为最终重放候选代码基线尖 `e561e1c5ad59e01ca5ad79834f06a0f5c6049661`（首轮同树尖 `1f68a09…`）；其后的报告分段提交仅为元数据，最终 branch tip 以末次 ls-remote 回读为准。
COLAB-POOL-MERGEPREP3-DONE | prep tip=e561e1c5ad59e01ca5ad79834f06a0f5c6049661 | GO
