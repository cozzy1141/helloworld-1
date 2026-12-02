# NONCE-MERGE：一次性 nonce 领取合入 main

- 日期：2026-12-03
- 分支：`nonce-claim-20261202` @ `92cf0c2` → `main`
- 合并前 `origin/main`：`93d7de8d1a8c52f9d920d57e51ad3209a4476a23`
- 合入代码 tip：`92cf0c27c049088f76773b461eb087dd305aa2ab`
- 合并方式：**fast-forward**（`93d7de8..92cf0c2`，无合并提交，历史线性可读）
- main 新头：本报告所在提交（父提交为 `92cf0c2`），推送后的精确哈希见推送输出/会话摘要
- 范围：仅合入 nonce-claim；**未部署、未重启任何容器、未改 relay/rootfix/SCHED 相关分支与文件**

## 1. 合并前核实

- `/work/colab-lab` 仓库完整（含 `.git`），无需重新克隆。
- `git fetch origin` 成功；`origin/nonce-claim-20261202` = `92cf0c2`，且 `git merge-base --is-ancestor 92cf0c2 origin/nonce-claim-20261202` 通过（远端分支确含 `92cf0c2`）。
- 合并前 `origin/main` = `93d7de8`。
- **rebase 为 no-op**：`92cf0c2^` 即 `93d7de8`，本刀分支已直接位于最新 `origin/main` 之上，无需 rebase，**无冲突**。

## 2. 改动范围（`93d7de8..92cf0c2`）

| 文件 | 变化 |
| --- | --- |
| `harness/claim.py` | 新增（nonce 签发/消费、0600 存储、flock 串行化、常数时间比对） |
| `harness/admin_app.py` | +129 行：`POST /v1/executor/claim` 路由与限流/审计 |
| `harness/executor-kaggle.json` | 新增（kaggle 隧道/执行端配置） |
| `kaggle/bootstrap.py` | 新增（nonce 领取 → 注入 serve 子进程环境，fail-closed） |
| `tests/test_claim.py` | 新增（26 项） |
| `tests/test_admin_app.py` | 路由数 48→49，公开路由集合加 `POST /v1/executor/claim` |
| `reports/nonce-claim-20261202.md` | 新增（实现与验证报告） |

未触及 `harness/rotation*.py`、`harness/executor_lease.py`、sched/backends、rootfix 相关文件。

## 3. 测试与失败集对比

测试命令（干净克隆，基线与被合入分支各跑一次全量）：

```bash
python3 -m pytest -q --tb=no -p no:cacheprovider --junitxml=<out>.xml
```

| 运行点 | 提交 | 结果 | 耗时 |
| --- | --- | --- | --- |
| 基线 `origin/main` | `93d7de8` | **25 failed, 893 passed**（共 918） | 215.36s |
| 被合入分支 | `92cf0c2` | **25 failed, 919 passed**（共 944） | 226.88s |

- 失败集按失败节点 ID 逐条比对：`diff` **为空**，25 项完全一致。
- 新增用例：`tests/test_claim.py` **26 passed**（0 failed）；944 − 918 = 26，增量即 claim 测试。
- 失败均为既有环境/依赖类（缺 `mcp_server_colab_exec`/`google_auth_oauthlib`、`test_config` 干净环境断言、`test_env_report` 主机字段断言、`test_login_*`/`test_run_remote` 环境相关），与本次合并无关。

基线/分支逐条一致（25 项）：

```
tests.test_admin_app.AdminHTTPTest::test_check_optional_deps_reports_status
tests.test_colab_auth.GetCredentialsTest::test_expired_creds_refresh_and_store
tests.test_colab_auth.GetCredentialsTest::test_expired_without_refresh_token
tests.test_colab_auth.GetCredentialsTest::test_get_account_token_no_token
tests.test_colab_auth.GetCredentialsTest::test_get_account_token_refreshes
tests.test_colab_auth.GetCredentialsTest::test_get_account_token_valid
tests.test_colab_auth.GetCredentialsTest::test_install_patches_both_modules
tests.test_colab_auth.GetCredentialsTest::test_valid_creds_no_refresh
tests.test_config.NamedAccessorsTest::test_defaults_with_clean_env
tests.test_env_report.CollectHostTest::test_keys_present
tests.test_env_report.CollectHostTest::test_runtime_quirks_keys
tests.test_login_finish.MainArgsTest::test_empty_arg_returns_2
tests.test_login_finish.MainArgsTest::test_no_args_returns_2
tests.test_login_finish.MainArgsTest::test_url_without_code_returns_2
tests.test_login_start.PkceTest::test_charset_and_length
tests.test_login_start.PkceTest::test_pair_consistent
tests.test_login_start.PkceTest::test_random_each_time
tests.test_login_start.PkceTest::test_redirect_uri
tests.test_remote_runner.RunCodeTest::test_execute_failure_still_releases
tests.test_remote_runner.RunCodeTest::test_success_releases
tests.test_run_remote.MainTest::test_main_artifact_written
tests.test_run_remote.MainTest::test_main_remote_failure_rc
tests.test_run_remote.MainTest::test_main_returns_remote_rc
tests.test_run_remote.MainTest::test_no_args_returns_2
tests.test_run_remote.MainTest::test_template_executes_locally
```

## 4. 冲突处理记录

- rebase：无操作（分支已在最新 main 之上），无冲突。
- merge：fast-forward，无冲突。
- 未强制修改任何他人文件或逻辑。

## 5. 推送前复核

- 推送前再次 `git fetch`：`gh/main` 仍为 `93d7de8`，未被他人推进；ff 合并后直接推送 main。
- 仅推送 `main`；远端 `nonce-claim-20261202` 保持 `92cf0c2` 不变。

## 6. 环境注记（操作透明）

执行端 `/work/colab-lab` 工作树存在一次陈旧快照覆盖（tracked 文件相对 HEAD 出现大量**删除**，属 workspace-sync 残留，非本刀内容；含 rotation/lease 文件）。为避免破坏该工作树与其中可能存在的他人在途改动，本次合并在该仓库的**干净本地克隆**（`/tmp/nonce-merge`）中完成，测试亦在该克隆的干净检出上运行；原工作树未做任何修改或清理。
