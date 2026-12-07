# Kaggle F2 + F4 合入报告（2026-12-07）

- lane：colab-lab 合入 lane（pi-remote 派发；本 lane 未再派发子任务）。
- 实际落点：Colab 内核容器 `hostname=b1fbb535b573`；`bridge serve -name colab-h`（roots=/work,/tmp,/content）；`BRIDGE_TASK_ID=BRIDGE_TRACE_ID=42570646`。
- 实际模型/provider：`PI_MODEL=hy-4-flash`、`PI_PROVIDER=gptload`、`PI_SESSION_ID=01a250f7-bc35-74b6-b990-a8997222de0b`；不采用题面默认模型。
- 远端：`https://github.com/stickland1101/colab-lab.git`；工作树 `/work/kaggle-f2f4-merge`（显式 fresh clone，不复用 `/work/colab-lab`）。
- 纪律：只写 colab-lab main 与证据分支 `merge/kaggle-f2f4-20261207`；未部署、未改控制器运行态、未碰 Kaggle/ModelScope 池或其他仓库主头；未打印凭据/token/nonce 明文。

## Seg0 Gate0 v3（先自证，rc=0）
- 凭据：`/work/credstage/.git-credentials`（0600，397 bytes）与 `/work/credstage/rclone.conf`（0600，7438 bytes）均存在且权限正确；按既往规范用 `git -c credential.helper='store --file=/work/credstage/.git-credentials'` 注入，凭据值未输出。
- `git ls-remote` 实测 rc=0，三锚点逐字一致：
  - `refs/heads/main e86ffc4eb7cbcb527842634aac33f452a4ec6ce6`
  - `refs/heads/fix/kaggle-f2-nonce-version-20261207 5ed9a50289b09b267725b3801a714d6fc80373d1`
  - `refs/heads/fix/kaggle-f4-input-listing-20261207 7fd759b5853a57020ee2087793608ad2b2aee895`
- 补充锚点：`refs/heads/verify/kaggle-f2-step6-20261207 cd86e1de558fdf99ffa5f65c06e6bebec0fc1585`，与题面一致；仅作证据，不代替本 lane 独立重验。
- fresh clone 后 `git rev-parse HEAD` = `e86ffc4eb7cbcb527842634aac33f452a4ec6ce6`；前提 main 与回滚点：`e86ffc4eb7cbcb527842634aac33f452a4ec6ce6`。
- Gate0 结论：PASS，未触发 KAGGLE-F2F4-MERGE-BLOCKED。

## Seg1 两路串行重放（按仓库惯例 --no-ff merge commit，0 冲突）
- 合入惯例：既往 F1/bootstrap 等均用 merge commit 入 main；两候选 merge-base 均为前提 main `e86ffc4...`，且 F2 与 F4 改动文件不相交，故采用等价 merge 而非 `rebase --onto`。
- 证据分支：`merge/kaggle-f2f4-20261207`，自前提 main `e86ffc4...` 切出，全程未 force。
- F2：`git merge --no-ff 5ed9a502...` → ort rc=0，`unmerged_paths=0`；合入提交 `0d36780af206be7e397e1cedef6d1b52f46e04f5`，父提交 `e86ffc4eb7cbcb527842634aac33f452a4ec6ce6` + `5ed9a50289b09b267725b3801a714d6fc80373d1`；4 文件（`harness/kaggle_lease.py`、`tests/test_claim.py`、`tests/test_kaggle_lease.py`、`reports/kaggle-f2-20261207.md`）。
- F4：基于新主头 `0d36780a...` 再 `git merge --no-ff 7fd759b5...` → ort rc=0，`unmerged_paths=0`；合入提交 `660e7f2cb7222355a33dd0b222ff2dd30cd32c36`，父提交 `0d36780af206be7e397e1cedef6d1b52f46e04f5` + `7fd759b5853a57020ee2087793608ad2b2aee895`；3 文件（`kaggle/bootstrap.py`、`tests/test_kaggle_f4_input_listing.py`、`reports/kaggle-f4-20261207.md`）。
- 候选尖（供 FF 推 main）= `660e7f2cb7222355a33dd0b222ff2dd30cd32c36`；`git merge-base --is-ancestor e86ffc4 660e7f2` rc=0。

## Seg2 定向与全量测试（本 lane 独立重验，不平移 step6 结论）
- 环境实测：Python 3.13.18 / pytest 8.4.2 / `HOME=/tmp` / `mcp_server_colab_exec` 与 `mcp` 均不可导入 / `rclone` 不在 PATH / `/content` 存在；与 F2 交付基线同类，未做环境归一化、未跳过、未放宽断言。
- F2 定向：`python3 -m pytest tests/test_claim.py tests/test_kaggle_lease.py -q -p no:cacheprovider -rf` → rc=0，**112 passed in 17.39s**（前提 106 → 合入 112，+6 全绿）。日志 `/tmp/kaggle-f2f4-merge/f2-target.log`。
- F4 定向：`python3 -m pytest tests/test_kaggle_f4_input_listing.py -q -p no:cacheprovider -rf` → rc=0，**5 passed in 0.08s**。日志 `/tmp/kaggle-f2f4-merge/f4-target.log`。
- 全量（仅跑一次）：`nohup setsid python3 -m pytest tests -q -p no:cacheprovider -rf` 后台完整收尾，rc=1，**25 failed, 1428 passed, 8 skipped in 383.62s**；passed = F2 全量基线 1423 + F4 新增 5，failed/skipped 未变。日志 `/tmp/kaggle-f2f4-merge/full.out`。
- 失败集提取：`grep '^FAILED ' full.out | sed 's/ - .*$//' | sort -u` → 25 行；基线 25 行取自 `reports/bootstrap-sha-hardfail-merge-20261207.md` Seg3（与题面指定基线同为 25 个节点）。
- 逐项比对：`diff -u baseline.failures merged.failures` 空输出（rc=0）；`comm -13` 新增 0、`comm -23` 缺失 0；25/25 完全一致，门禁通过。

## Seg3 失败集原文与分类（25/25 与基线逐行相同）
  FAILED tests/test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status
  FAILED tests/test_colab_auth.py::GetCredentialsTest::test_expired_creds_refresh_and_store
  FAILED tests/test_colab_auth.py::GetCredentialsTest::test_expired_without_refresh_token
  FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_no_token
  FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_refreshes
  FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_valid
  FAILED tests/test_colab_auth.py::GetCredentialsTest::test_install_patches_both_modules
  FAILED tests/test_colab_auth.py::GetCredentialsTest::test_valid_creds_no_refresh
  FAILED tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env
  FAILED tests/test_env_report.py::CollectHostTest::test_keys_present
  FAILED tests/test_env_report.py::CollectHostTest::test_runtime_quirks_keys
  FAILED tests/test_login_finish.py::MainArgsTest::test_empty_arg_returns_2
  FAILED tests/test_login_finish.py::MainArgsTest::test_no_args_returns_2
  FAILED tests/test_login_finish.py::MainArgsTest::test_url_without_code_returns_2
  FAILED tests/test_login_start.py::PkceTest::test_charset_and_length
  FAILED tests/test_login_start.py::PkceTest::test_pair_consistent
  FAILED tests/test_login_start.py::PkceTest::test_random_each_time
  FAILED tests/test_login_start.py::PkceTest::test_redirect_uri
  FAILED tests/test_remote_runner.py::RunCodeTest::test_execute_failure_still_releases
  FAILED tests/test_remote_runner.py::RunCodeTest::test_success_releases
  FAILED tests/test_run_remote.py::MainTest::test_main_artifact_written
  FAILED tests/test_run_remote.py::MainTest::test_main_remote_failure_rc
  FAILED tests/test_run_remote.py::MainTest::test_main_returns_remote_rc
  FAILED tests/test_run_remote.py::MainTest::test_no_args_returns_2
  FAILED tests/test_run_remote.py::MainTest::test_template_executes_locally
- 分类：21 项 `ModuleNotFoundError: No module named 'mcp_server_colab_exec'`（含派生用例）；`test_config.py` 1 项为 `HOME=/tmp` vs `/root` 路径断言；`test_env_report.py` 2 项为 HOME/Python 3.13 vs 3.11 断言；`test_admin_app.py` 1 项为 optional-deps 状态断言。双边基线同因，非本合入引入的 test-failure。

## Seg4 M3 推 main / 回读 / 收尾
- 推前复核：`git ls-remote origin refs/heads/main` 仍为 `e86ffc4...`（无漂移）；`git merge-base --is-ancestor e86ffc4 660e7f2` rc=0。
- 证据分支先推：`660e7f2...:refs/heads/merge/kaggle-f2f4-20261207` → `[new branch]`，rc=0。
- 一次 FF 推 main（无 force）：`git push origin 660e7f2...:refs/heads/main` → `e86ffc4..660e7f2`，rc=0。
- 推后回读 rc=0：`refs/heads/main 660e7f2cb7222355a33dd0b222ff2dd30cd32c36`；`refs/heads/merge/kaggle-f2f4-20261207 660e7f2cb7222355a33dd0b222ff2dd30cd32c36`；新主头与候选尖逐字一致。随后本报告分段提交只前进证据分支，main 保持该 SHA。
- 回滚点：前提 main `e86ffc4eb7cbcb527842634aac33f452a4ec6ce6`。
- 残余风险：全量 rc=1 源自既定环境断言（缺 mcp_server_colab_exec、HOME=/tmp、Python 3.13 vs 3.11、optional-deps），失败集与基线 25/25 一致；未做真实部署/端到端验收；F2 的 15s 沉降与 F4 的挂载面证据行仅按 mock/单测覆盖。
- 报告分段：seg0 `0ecf3650…`、seg1 `666ee360…`、seg2 `00fa5b01…`、seg3 `d7fb3198…`、seg4（本段）；每段 ≤40 行，每段 push 后 `ls-remote` 回读。
- 纪律复核：未部署、未重启控制器、未调用 Kaggle/ModelScope 写 API、未改其他仓库主头；凭据值/token/nonce 明文未入报告或日志。
- 完成标记：

KAGGLE-F2F4-MERGE-DONE (main=660e7f2cb7222355a33dd0b222ff2dd30cd32c36)
