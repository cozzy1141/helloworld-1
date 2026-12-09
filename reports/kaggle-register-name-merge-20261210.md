# Kaggle 注册名合入报告 (merge lane, 20261210)

- 远端(写死): https://github.com/stickland1101/colab-lab.git
- 候选: fix/kaggle-register-name-20261210 @5579fed61de7f912e63620dd7c70009fbda0aadb
- 合入分支: merge/kaggle-register-name-20261210 @21ae586f412b68a61cb21b47ccf72d9997012832
- step6 verify: verify/kaggle-register-name-step6-20261210 @abf0d3897c49940912093015d55b7dbe5cc8f1be (任务述 PASS)
- 合入前 main (premise): beba86471a811c7d4e9c63a2e9ef31defa68fb17
- 本租约: hostname `dca504b7430a`, pwd `/tmp`; 租约重置后本地重建, 先前本地未推 merge 已丢失

## 1. Gate0
- `mkdir -p ~/.config/git`; `cp /work/credstage/.git-credentials ~/.config/git/credentials`; `chmod 600` (600 verified; sha256 c543bdee29e637e8678be2cad1aeaced20fc586b3a47c711f051d926ea49466d 与源一致)
- `git ls-remote https://github.com/stickland1101/colab-lab.git main fix/kaggle-register-name-20261210 fix/kaggle-register-name-test-20261209 verify/kaggle-register-name-step6-20261210` 输出:
```
5579fed61de7f912e63620dd7c70009fbda0aadb refs/heads/fix/kaggle-register-name-20261210
b6437cdeee28b7502c12ae23e12b07a42f2479a9 refs/heads/fix/kaggle-register-name-test-20261209
beba86471a811c7d4e9c63a2e9ef31defa68fb17 refs/heads/main
abf0d3897c49940912093015d55b7dbe5cc8f1be refs/heads/verify/kaggle-register-name-step6-20261210
```
- ls-remote rc=0; main 实读 beba86471a811c7d4e9c63a2e9ef31defa68fb17 与预期一致, 无漂移
- test 对齐分支 @b6437cdeee28b7502c12ae23e12b07a42f2479a9: `git merge-base --is-ancestor <test> origin/main` rc=0, 已在 premise main 内
- 本次对该分支 `git merge` 输出 `Already up to date.` rc=0, 无重复合入; 远端只用固定 URL, 未从租约文件推断

## 2. Merge (本地先行, 双边通过后才推 main)
- clone 至 `/work/kagreg-merge-20261210/repo`; `checkout -b merge/kaggle-register-name-20261210 origin/main`
- `git merge-base origin/main candidate` = beba86471a811c7d4e9c63a2e9ef31defa68fb17 (premise main, candidate 为其直继 8 commits)
- `git merge-tree origin/main candidate` rc=0, 输出 tree `9b1413b051beb0d1bdef2b141cf00d839bc42627`
- `git merge --no-ff -s ort origin/fix/kaggle-register-name-20261210` rc=0; merge commit `21ae586f412b68a61cb21b47ccf72d9997012832`
- merge parents: beba86471a811c7d4e9c63a2e9ef31defa68fb17 + 5579fed61de7f912e63620dd7c70009fbda0aadb; tree `9b1413b051beb0d1bdef2b141cf00d839bc42627` (= candidate tree)
- 合入 diff vs premise: 10 files, 500 insertions(+), 11 deletions(-):
  `harness/kaggle_lease.py`, `harness/relay-backends/kaggle-balsercamps{,-2,-3,-4,-5}.json` (5),
  `kaggle/bootstrap.py`, `reports/kaggle-register-name-fix-20261210.md`, `tests/test_kaggle_bootstrap_register_wiring.py`, `tests/test_kaggle_lease.py`
- 约束: 未本地打包 Docker (无 docker build/package 执行); 本地 merge 未推前远端 main 不变

## 3. 双边全量 (detached + 本回合内轮询到完成)
- 编排: `/work/kagreg-merge-20261210/logs/run_full.sh`, `nohup setsid ... &` detached pid 54101, 启动 2026-12-09T20:23:06Z; 回合内轮询 progress.log/rc 至 ALLDONE, 无后台遗留
- 两边同命令 (顺序单侧, premise 先完才启 merged): `python3 -m pytest tests/ -q`
- premise worktree detached @beba86471a811c7d4e9c63a2e9ef31defa68fb17; merged worktree detached @21ae586f412b68a61cb21b47ccf72d9997012832 (tree 9b1413b0)
- progress.log 逐字:
```
START premise 2026-12-09T20:23:06+00:00
DONE premise rc=1 2026-12-09T20:29:37+00:00
START merged 2026-12-09T20:29:37+00:00
DONE merged rc=1 2026-12-09T20:36:06+00:00
ALLDONE 2026-12-09T20:36:06+00:00
```
- premise: rc=1, `25 failed, 1538 passed, 8 skipped, 2 warnings, 66 subtests passed in 387.30s`
- merged: rc=1, `25 failed, 1544 passed, 8 skipped, 2 warnings, 66 subtests passed in 385.54s`
- 双边 rc 原文: premise_rc=1, merged_rc=1; passed 差 +6 为 candidate 新增定向例, skipped/subtests 一致

## 4. symdiff 与分类 (判据原文)
失败集提取: `grep -E '^FAILED ' <side>.log | sed 's/^FAILED //' | sort > <side>-failed.txt` (两侧各 25)
```
$ comm -3 premise-failed.txt merged-failed.txt
(空输出)
comm_rc=0
$ comm -23 premise-failed.txt merged-failed.txt
(空输出)
$ comm -13 premise-failed.txt merged-failed.txt
(空输出)
$ diff premise-failed.txt merged-failed.txt && echo IDENTICAL
IDENTICAL
```
- comm -12 共有 25 条; symdiff 为空 => 满足合入判据, BLOCKED 条件 (symdiff 非空且非 flake) 不触发
### 分类: script-error vs test-failure
- script-error 21 项 (两侧恒等): `ModuleNotFoundError: No module named 'mcp_server_colab_exec'` (premise 日志 E 行 14+7=21), 本租约环境缺该模块, 非候选引入
- 环境类 test-failure 4 项 (两侧恒等, 非分支引入): `test_config::test_defaults_with_clean_env` (HOME=/tmp 与 Path.home 不符)、`test_env_report` 2 项 (`test_keys_present`, `test_runtime_quirks_keys`)、`test_admin_app::test_check_optional_deps_reports_status`
- 零分支引入 test-failure; 无不对称红项 => 无 flake 嫌疑, 不触发同 blob 隔离复跑

## 5. premise FAILED 集逐字 (25, 排序)
```
FAILED tests/test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_expired_creds_refresh_and_store
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_expired_without_refresh_token
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_no_token
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_refreshes
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_valid
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_install_patches_both_modules
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_valid_creds_no_refresh
FAILED tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env
FAILED tests/test_env_report.py::CollectHostTest::test_keys_present - Asserti...
FAILED tests/test_env_report.py::CollectHostTest::test_runtime_quirks_keys - ...
FAILED tests/test_login_finish.py::MainArgsTest::test_empty_arg_returns_2 - M...
FAILED tests/test_login_finish.py::MainArgsTest::test_no_args_returns_2 - Mod...
FAILED tests/test_login_finish.py::MainArgsTest::test_url_without_code_returns_2
FAILED tests/test_login_start.py::PkceTest::test_charset_and_length - ModuleN...
FAILED tests/test_login_start.py::PkceTest::test_pair_consistent - ModuleNotF...
FAILED tests/test_login_start.py::PkceTest::test_random_each_time - ModuleNot...
FAILED tests/test_login_start.py::PkceTest::test_redirect_uri - ModuleNotFoun...
FAILED tests/test_remote_runner.py::RunCodeTest::test_execute_failure_still_releases
FAILED tests/test_remote_runner.py::RunCodeTest::test_success_releases - Modu...
FAILED tests/test_run_remote.py::MainTest::test_main_artifact_written - Modul...
FAILED tests/test_run_remote.py::MainTest::test_main_remote_failure_rc - Modu...
FAILED tests/test_run_remote.py::MainTest::test_main_returns_remote_rc - Modu...
FAILED tests/test_run_remote.py::MainTest::test_no_args_returns_2 - ModuleNot...
FAILED tests/test_run_remote.py::MainTest::test_template_executes_locally - M...
```

## 6. merged FAILED 集逐字 (25, 排序, 与 premise 恒等)
```
FAILED tests/test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_expired_creds_refresh_and_store
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_expired_without_refresh_token
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_no_token
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_refreshes
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_valid
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_install_patches_both_modules
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_valid_creds_no_refresh
FAILED tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env
FAILED tests/test_env_report.py::CollectHostTest::test_keys_present - Asserti...
FAILED tests/test_env_report.py::CollectHostTest::test_runtime_quirks_keys - ...
FAILED tests/test_login_finish.py::MainArgsTest::test_empty_arg_returns_2 - M...
FAILED tests/test_login_finish.py::MainArgsTest::test_no_args_returns_2 - Mod...
FAILED tests/test_login_finish.py::MainArgsTest::test_url_without_code_returns_2
FAILED tests/test_login_start.py::PkceTest::test_charset_and_length - ModuleN...
FAILED tests/test_login_start.py::PkceTest::test_pair_consistent - ModuleNotF...
FAILED tests/test_login_start.py::PkceTest::test_random_each_time - ModuleNot...
FAILED tests/test_login_start.py::PkceTest::test_redirect_uri - ModuleNotFoun...
FAILED tests/test_remote_runner.py::RunCodeTest::test_execute_failure_still_releases
FAILED tests/test_remote_runner.py::RunCodeTest::test_success_releases - Modu...
FAILED tests/test_run_remote.py::MainTest::test_main_artifact_written - Modul...
FAILED tests/test_run_remote.py::MainTest::test_main_remote_failure_rc - Modu...
FAILED tests/test_run_remote.py::MainTest::test_main_returns_remote_rc - Modu...
FAILED tests/test_run_remote.py::MainTest::test_no_args_returns_2 - ModuleNot...
FAILED tests/test_run_remote.py::MainTest::test_template_executes_locally - M...
```

## 7. FF 推 main 与终局
- FF 前复核: remote main 仍为 7f5737ebc01937bb6c8c3a96c7b1993edd1ea49d 之后无漂移 (fetch 实读), 且 premise beba864 为合入头祖先 (ancestor rc=0)
- FF 推送 (双边通过后): `git push origin merge/kaggle-register-name-20261210` rc=0 (new branch); `git push origin merge/kaggle-register-name-20261210:refs/heads/main` 输出 `beba864..21ae586`, rc=0; 推送后 ls-remote main=merge/=21ae586f412b68a61cb21b47ccf72d9997012832
- 本报告分块逐块 push (每块 <=40 行): §1=81773d6e414bae32e267044231a84317681cc0dc (21), §2=0024609afb21e605219f090682d9fca096d91adf (11)
- §3=c382a1eb86f53352f0c233fc72f829deb192d9d5 (16), §4=510706f26efd35486f60ecaa3a3a4295813cc33e (19), §5=b402c249738c04228e07056a2ef9da27121d4f6b (29), §6=7f5737ebc01937bb6c8c3a96c7b1993edd1ea49d (29); 本节为终局块
- main 最终头 = 本终局块 push 后 ls-remote 实读 (见合入 lane 终局输出; 本节不自指其自身 SHA)
- 终核 diff: premise..merge 头仅 candidate 10 文件 (代码/模板/测试/候选报告); 本报告 chunks 为其后纯文档追加, 测试树不变
- Verdict: PASS — 双边全量 premise rc=1 (25F/1538P) vs merged rc=1 (25F/1544P), comm -3 symdiff 空、diff IDENTICAL; 红项分类 21 script-error (mcp_server_colab_exec 缺失) + 4 环境类, 零分支引入失败, 无 flake 复跑需求; 已 FF 合入 main
KAGGLE-REGISTER-NAME-MERGE-DONE

## 8. colab 串行 lane 独立复验: Gate0/merge/bilateral symdiff
- Gate0: hostname=001f05d4615e pwd=/tmp; mkdir -p ~/.config/git + cp /work/credstage/.git-credentials ~/.config/git/credentials (600); ls-remote rc=0 main=beba86471a811c7d4e9c63a2e9ef31defa68fb17 fix=5579fed61de7f912e63620dd7c70009fbda0aadb test=b6437cdeee28b7502c12ae23e12b07a42f2479a9
- Local merge: premise beba864 ancestor-of fix 5579fed; test b6437cde ancestor-of fix (and of premise) => merge fix FF beba864..5579fed, merge test "Already up to date."
- Bilateral sequential `python3 -m pytest tests/ -q -p no:cacheprovider`: premise rc=1 25F/1538P/8S; merged5579 run1 rc=1 26F/1543P (only extra teardown OSError, below)
- Merged run2 rc=1 25F/1544P/8S; symdiff(premise,merged2)=0 empty (intersection=25 premise_only=0 merged_only=0)
- Identical 25F classification: 21 script-error:ModuleNotFoundError + 4 test-failure:AssertionError, itemwise:
  - test-failure:AssertionError tests/test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status
  - script-error:ModuleNotFoundError tests/test_colab_auth.py::GetCredentialsTest::test_expired_creds_refresh_and_store
  - script-error:ModuleNotFoundError tests/test_colab_auth.py::GetCredentialsTest::test_expired_without_refresh_token
  - script-error:ModuleNotFoundError tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_no_token
  - script-error:ModuleNotFoundError tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_refreshes
  - script-error:ModuleNotFoundError tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_valid
  - script-error:ModuleNotFoundError tests/test_colab_auth.py::GetCredentialsTest::test_install_patches_both_modules
  - script-error:ModuleNotFoundError tests/test_colab_auth.py::GetCredentialsTest::test_valid_creds_no_refresh
  - test-failure:AssertionError tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env
  - test-failure:AssertionError tests/test_env_report.py::CollectHostTest::test_keys_present
  - test-failure:AssertionError tests/test_env_report.py::CollectHostTest::test_runtime_quirks_keys
  - script-error:ModuleNotFoundError tests/test_login_finish.py::MainArgsTest::test_empty_arg_returns_2
  - script-error:ModuleNotFoundError tests/test_login_finish.py::MainArgsTest::test_no_args_returns_2
  - script-error:ModuleNotFoundError tests/test_login_finish.py::MainArgsTest::test_url_without_code_returns_2
  - script-error:ModuleNotFoundError tests/test_login_start.py::PkceTest::test_charset_and_length
  - script-error:ModuleNotFoundError tests/test_login_start.py::PkceTest::test_pair_consistent
  - script-error:ModuleNotFoundError tests/test_login_start.py::PkceTest::test_random_each_time
  - script-error:ModuleNotFoundError tests/test_login_start.py::PkceTest::test_redirect_uri
  - script-error:ModuleNotFoundError tests/test_remote_runner.py::RunCodeTest::test_execute_failure_still_releases
  - script-error:ModuleNotFoundError tests/test_remote_runner.py::RunCodeTest::test_success_releases
  - script-error:ModuleNotFoundError tests/test_run_remote.py::MainTest::test_main_artifact_written
  - script-error:ModuleNotFoundError tests/test_run_remote.py::MainTest::test_main_remote_failure_rc
  - script-error:ModuleNotFoundError tests/test_run_remote.py::MainTest::test_main_returns_remote_rc
  - script-error:ModuleNotFoundError tests/test_run_remote.py::MainTest::test_no_args_returns_2
  - script-error:ModuleNotFoundError tests/test_run_remote.py::MainTest::test_template_executes_locally
- Run1-only extra: test_executor_lease LeaseManagerTest.test_maybe_rotate_switches_before_expiry tearDown OSError Errno39 Directory-not-empty (script-error flake; same failure isolated on premise 2/10, merged passes; executor_lease files unchanged beba864..5579fed)

## 9. colab lane relation-to-remote + FF push final
- Relation found on final fetch: local merged head 5579fed is ancestor of remote main 3ab935317c7448bd093a837c0de6def2e637c984 (merge-base=5579fed; remote log beba864<-5579fed<-21ae586 merge(kaggle-register-name-20261210)<-81773d6..3ab9353 docs sections1-7)
- No force used: local main FF-updated 5579fed..3ab9353 (this report file), then §8 docs commit cf67425b6692d616613d769007a72709aacd41dd pushed 3ab9353..cf67425 rc=0
- ls-remote after §8: main=cf67425b6692d616613d769007a72709aacd41dd merge/kaggle-register-name-20261210=21ae586f412b68a61cb21b47ccf72d9997012832
- Bilateral verdict: premise beba864 rc=1 25F/1538P vs merged5579 run2 rc=1 25F/1544P, symdiff empty; 21 script-error + 4 test-failure identical both sides (§8 itemwise); run1 extra OSError is both-heads teardown flake, not a test-failure diff
- Candidates in remote main: fix5579 ancestor=yes testb6437 ancestor=yes premise beba864 ancestor=yes (merge-base --is-ancestor rc=0 on 3ab9353)
- This §9 chunk pushed FF after commit; remote main new head = push-result ls-remote in lane final output (not self-referential here)
- Verdict: PASS
KAGGLE-REGISTER-NAME-COLAB-MERGE-DONE
