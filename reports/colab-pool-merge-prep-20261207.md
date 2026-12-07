# Colab 并行池合入预演报告（branch-only / 禁合入）

- 日期：2026-12-07（UTC）
- lane：colab-lab 合入准备（Colab 租约）
- 任务：4099 / COLAB-POOL-DONE 交付物 `feat/colab-parallel-pool-20261207` 的合入前预演
- 约束执行：未合入、未推 main、未部署、未触碰控制器与池运行态；仅新建/推送准备分支
- 合入建议：**GO**（无新增失败；失败集与 main 基线逐项一致）

## 0. 实际租约落点（任务书默认模型仅供参考）

| 项 | 实测 |
|---|---|
| hostname | `b1fbb535b573` |
| 后端 | Colab runtime 容器（PID1 `/sbin/docker-init -- /datalab/run.sh`，挂载 `/var/colab`） |
| OS / 内核 | `Linux b1fbb535b573 6.6.159+ #1 SMP Thu Oct 22 03:07:54 UTC 2026 x86_64` |
| Python / Node | `Python 3.13.18` / `v22.23.4` |
| GPU | `nvidia-smi` 不可用（无 GPU 暴露） |
| HOME / TMPDIR | `/tmp` / `/tmp` |
| 模型 / provider（env） | `PI_MODEL=hy-4-flash`，`PI_PROVIDER=gptload` |

## 1. Gate0 v3 实测（rc=0 后才有 clone/分支）

| 检查 | 实测 | 结果 |
|---|---|---|
| 源凭据存在且 0600 | `600 /work/credstage/.git-credentials`；`600 /work/credstage/rclone.conf` | ✅ |
| 既往规范落凭据 | `mkdir -p ~/.config/git`；复制为 `~/.config/git/.git-credentials`、`~/.config/git/credentials`、`~/.config/git/rclone.conf`，均 `chmod 600`；`git config --global credential.helper store` | ✅ |
| `git ls-remote https://github.com/stickland1101/colab-lab.git` | `RC=0`，stderr 空 | ✅ |
| 主头 `refs/heads/main` | `e86ffc4eb7cbcb527842634aac33f452a4ec6ce6`（HEAD 同值），与任务给定**逐字一致** | ✅ |
| 特征分支 `refs/heads/feat/colab-parallel-pool-20261207` | 远端存在，尖 `6f2d1952cf3f3c2fe132f4850132f5e180f0f360` | ✅ |
| fresh clone | `git clone ... /work/colab-pool-prep`，clone 前路径不存在（PATH_CLEAN），clone 后 HEAD=`e86ffc4…` | ✅ |

Gate0 结论：**PASS**，未触发 BLOCKED。上表为 Gate0 时点实测；报告提交前观测到远端 `main` 被其他 lane 推进至 `660e7f2…`（见 §4），本 lane 未重设 Gate0 基准。

## 2. rebase --onto 预演（只改候选分支，不动 main）

- 远端锚点：`main = e86ffc4eb7cbcb527842634aac33f452a4ec6ce6`
- 特征分支尖：`6f2d1952cf3f3c2fe132f4850132f5e180f0f360`
- 分叉基点（merge-base）：`aad9398c76d533cfe4dbb7fe60bfff38a0cc7933`
- 候选分支：`prep/colab-parallel-pool-20261207`（从特征分支尖创建）
- 命令：`git rebase --onto e86ffc4 aad9398 prep/colab-parallel-pool-20261207`

### 冲突清单与解法

| 轮次 | rc | 现象 | 归类 | 解法 |
|---|---|---|---|---|
| 第 1 次 | 128 | `Committer identity unknown`，停在 `Rebasing (1/4)`；`git diff --diff-filter=U` 为空 | **非代码冲突**，环境缺少 git 身份 | `git rebase --abort` 回到 `6f2d195…`；repo-local 设 `user.name=bridge-lab`、`user.email=lab@localhost`（与特征分支既有作者一致） |
| 第 2 次 | 0 | `Rebasing (1/4)…(4/4)` → `Successfully rebased` | 无冲突、无 unmerged path、无手工改文件 | 无需解冲突 |

- 冲突清单：**空**（0 个文件冲突，0 处人工合并决策）。
- rebase 后候选尖（报告提交前）：`b36da63fb290bb2fd3e6d1cd2636a378d41fde5c`
- 重放 4 个提交：`2138555` → `2e153a0` → `03a87d8` → `b36da63`。
- 保真校验：`harness/parallel_pool.py`、`tests/test_parallel_pool.py`、`reports/colab-parallel-pool-20261207.md` 在特征尖与候选上 blob SHA 完全相同；候选相对 main 的 diff 仍为 3 文件 / +669 行，与特征相对 merge-base 的 diff 一致。
- main 全程未被本 lane checkout 写入、未被 push；本地 `main` 仍为 `e86ffc4…`。Gate0 时 `origin/main=e86ffc4…`；随后远端 main 被其他 lane 推进（见 §4），候选仍锚定 Gate0 固定基准。

## 3. 测试比对

### 3.1 并行池范围套件（特征分支自带）

命令（各树根执行）：`timeout 180 python3 -m unittest discover -s tests -p 'test_parallel_pool.py' -v`

| 侧 | HEAD | rc | 通过 | 失败 | 错误 | 说明 |
|---|---|---|---|---|---|---|
| 特征分支尖 | `6f2d195…` | 0 | 10 | 0 | 0 | `Ran 10 tests … OK`（0.002s） |
| rebase 候选 | `b36da63…` | 0 | 10 | 0 | 0 | `Ran 10 tests … OK`（0.001s） |
| main 基线 | `e86ffc4…` | 5 | 0 | 0 | 0 | `Ran 0 tests … NO TESTS RAN`；main 无该套件文件（新增能力，非失败） |

失败集：候选侧空，main 侧空；**无新增失败**。

### 3.2 全量回归对照（用于失败集取证）

双侧逐模块 `python3 -m unittest <module> -v`（`cwd=tests`，`PYTHONPATH=harness:tests`，每模块 120s 上限；慢模块 `test_snt2_hazard_estimator` 另以 600s 单独复跑）。

| 侧 | 模块数 | rc≠0 模块数 | ok | fail | error | skip | 合计 |
|---|---|---|---|---|---|---|---|
| 候选（rebase 后） | 66 | 20 | 1156 | 4 | 23 | 8 | 1191 |
| main 基线 | 65 | 20 | 1146 | 4 | 23 | 8 | 1181 |

- 共有测试名 1181 项，**结果状态对称差 = 0**。
- 候选独有 10 项：全部为 `test_parallel_pool.ParallelPoolTest.*`，均 `ok`。
- main 独有 0 项。
- 20 个 rc≠0 模块中，候选与 main 的模块 rc 逐项相同；唯一差异是候选新增 `test_parallel_pool`（rc=0）。
- `test_snt2_hazard_estimator`：120s 截断时两侧同为 rc=124 且已执行项均 ok；600s 单独复跑两侧均 `Ran 9 tests … OK`、rc=0，状态一致（非新增失败）。

### 3.3 失败集逐项说明（4 fail + 23 error，双侧同名同因）

| # | 测试 | 状态 | 双侧实测根因 | 归类 |
|---|---|---|---|---|
| 1 | `test_admin_app.AdminHTTPTest.test_check_optional_deps_reports_status` | fail | `AssertionError: 'missing' unexpectedly found in 'missing (not installed)' : mcp_server_colab_exec` | 基线环境依赖缺失 |
| 2 | `test_config.NamedAccessorsTest.test_defaults_with_clean_env` | fail | `PosixPath('/tmp/.config/colab-lab') != PosixPath('/root/.config/colab-lab')`（租约 `HOME=/tmp`） | 基线环境 HOME 差异 |
| 3 | `test_env_report.CollectHostTest.test_keys_present` | fail | `AssertionError: False is not true` | 基线环境断言 |
| 4 | `test_env_report.CollectHostTest.test_runtime_quirks_keys` | fail | `AssertionError: True is not false` | 基线环境断言 |
| 5 | `test_colab_auth.GetCredentialsTest.test_expired_creds_refresh_and_store` | error | `ModuleNotFoundError: No module named 'mcp_server_colab_exec'` | 基线环境依赖缺失 |
| 6 | `test_colab_auth.GetCredentialsTest.test_expired_without_refresh_token` | error | 同上 | 基线环境依赖缺失 |
| 7 | `test_colab_auth.GetCredentialsTest.test_get_account_token_no_token` | error | 同上 | 基线环境依赖缺失 |
| 8 | `test_colab_auth.GetCredentialsTest.test_get_account_token_refreshes` | error | 同上 | 基线环境依赖缺失 |
| 9 | `test_colab_auth.GetCredentialsTest.test_get_account_token_valid` | error | 同上 | 基线环境依赖缺失 |
| 10 | `test_colab_auth.GetCredentialsTest.test_install_patches_both_modules` | error | 同上 | 基线环境依赖缺失 |
| 11 | `test_colab_auth.GetCredentialsTest.test_valid_creds_no_refresh` | error | 同上 | 基线环境依赖缺失 |
| 12 | `test_login_finish.MainArgsTest.test_empty_arg_returns_2` | error | 同上 | 基线环境依赖缺失 |
| 13 | `test_login_finish.MainArgsTest.test_no_args_returns_2` | error | 同上 | 基线环境依赖缺失 |
| 14 | `test_login_finish.MainArgsTest.test_url_without_code_returns_2` | error | 同上 | 基线环境依赖缺失 |
| 15 | `test_login_start.PkceTest.test_charset_and_length` | error | 同上 | 基线环境依赖缺失 |
| 16 | `test_login_start.PkceTest.test_pair_consistent` | error | 同上 | 基线环境依赖缺失 |
| 17 | `test_login_start.PkceTest.test_random_each_time` | error | 同上 | 基线环境依赖缺失 |
| 18 | `test_login_start.PkceTest.test_redirect_uri` | error | 同上 | 基线环境依赖缺失 |
| 19 | `test_remote_runner.RunCodeTest.test_execute_failure_still_releases` | error | 同上 | 基线环境依赖缺失 |
| 20 | `test_remote_runner.RunCodeTest.test_success_releases` | error | 同上 | 基线环境依赖缺失 |
| 21 | `test_run_remote.MainTest.test_main_artifact_written` | error | 同上 | 基线环境依赖缺失 |
| 22 | `test_run_remote.MainTest.test_main_remote_failure_rc` | error | 同上 | 基线环境依赖缺失 |
| 23 | `test_run_remote.MainTest.test_main_returns_remote_rc` | error | 同上 | 基线环境依赖缺失 |
| 24 | `test_run_remote.MainTest.test_no_args_returns_2` | error | 同上 | 基线环境依赖缺失 |
| 25 | `test_run_remote.MainTest.test_template_executes_locally` | error | 同上 | 基线环境依赖缺失 |
| 26 | `unittest.loader._FailedTest.test_rotation_l2fix3` | error | `ModuleNotFoundError: No module named 'harness'`（模块导入期基线问题） | 基线导入错误 |
| 27 | `unittest.loader._FailedTest.test_rotation_l2fix4` | error | 同上 | 基线导入错误 |

- 逐项比对结果：候选侧与 main 侧的**测试名、状态、异常根因全部一致**；差异集合为空。
- 新增失败：**0 项**（无需标红/暂缓）。

## 4. 远端 main 漂移观测与推送准备分支

### 4.1 Gate0 后 main 漂移（非本 lane 所为）

| 项 | 实测 |
|---|---|
| Gate0 时点 main | `e86ffc4eb7cbcb527842634aac33f452a4ec6ce6` |
| 报告提交前 `ls-remote` main | `660e7f2cb7222355a33dd0b222ff2dd30cd32c36` |
| 增量提交 | `5ed9a50` → `5bdb94d` → `aa55e25` → `7fd759b` → `0d36780` → `660e7f2`（kaggle F2/F4 合入） |
| 增量改动文件 | `harness/kaggle_lease.py`、`kaggle/bootstrap.py`、`tests/test_claim.py`、`tests/test_kaggle_f4_input_listing.py`、`tests/test_kaggle_lease.py`、两份 kaggle 报告；与本候选改动文件**零重叠** |
| 只读复核 | `git merge-tree --write-tree HEAD origin/main` → rc=0，无冲突；本 lane 未 fetch 后重设基准、未 checkout/write/push main（本地 `main` 仍 `e86ffc4…`） |

### 4.2 推送与回读

- 推送：`git push origin prep/colab-parallel-pool-20261207`（只推准备分支，无 `--force`，无 main 写入）。
- 回读：`git ls-remote origin refs/heads/prep/colab-parallel-pool-20261207` 与本地 `git rev-parse HEAD` 一致（以终稿标记的准备分支尖为准）。
- 报告文件随准备分支提交：`reports/colab-pool-merge-prep-20261207.md`。

## 5. 合入建议

**GO**。理由：

1. Gate0 v3 全过，主头逐字一致，特征分支尖由远端 ls-remote 固定。
2. rebase --onto 在当前 main 上 4/4 干净重放，0 冲突；内容 blob 与特征尖完全一致，无语义改写。
3. 并行池范围套件 10/10 通过；全量对照共有 1181 项状态对称差 0，候选新增 10 项全过。
4. 27 项既有失败逐项核实为双侧同名同因的基线/环境失败，新增失败 0。
5. 全流程 branch-only：无合入、无 main 推送、无部署、无控制器/池运行态变更。

漂移条件：Gate0 后远端 main 已由其他 lane 推进到 `660e7f2…`（§4.1）。本 GO 针对 Gate0 固定基准 `e86ffc4…` 的预演结论；与漂移后 main 的只读 `merge-tree` 复核亦无冲突且文件零重叠，但正式合入 lane 仍须在其授权基准上重跑 Gate0/回归，本 lane 不自行改写基准。

边界提示：交付仍是默认关闭的纯策略层（`ParallelPool.tick()` 产出意图与 control），真正接线属后续集成 lane；GO 仅针对本分支合入准备，不代表运行态启用。

COLAB-POOL-MERGEPREP-DONE
