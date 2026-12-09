# Kaggle 注册名测试对齐合入报告 (merge lane)
- 远端(写死): https://github.com/stickland1101/colab-lab.git
- 候选: fix/kaggle-register-name-test-20261209 @ b6437cdeee28b7502c12ae23e12b07a42f2479a9
- 合入分支: merge/kaggle-register-name-test-20261209
- 背景: step6 独立复验 conv4310 PASS (verify/kaggle-register-name-test-step6-20261209 @2d515bd852c06f11ed8b5989953fae65fa247cab, V3 symdiff 恰为目标 stale 红消失); 候选仅测试期望常量对齐, bootstrap.py 未改

## Gate0
- `mkdir -p ~/.config/git`; credstage 源存在者: /work/gitcred-stage/.git-credentials -> cp ~/.config/git/credentials; chmod 600 (600 verified)
- `git ls-remote https://github.com/stickland1101/colab-lab.git main` rc=0, 输出 6fa7a1f6bb92adec0b1fdff94763184338b60b82 refs/heads/main

## 1. Premise / 候选头核实
- premise (实测 origin/main): 6fa7a1f6bb92adec0b1fdff94763184338b60b82 (与续跑预期 6fa7a1f 一致, 无漂移; 原派发 3fc4470 后 main 增 MS 合入报告 docs 提交)
- 候选头实测: b6437cdeee28b7502c12ae23e12b07a42f2479a9 (未变)
- 候选 diff vs merge-base 73e37c8: 仅 tests/test_kaggle_bootstrap_register_wiring.py EXPECTED_REGISTER_NAME kaggle-probe->kaggle + 其报告 reports/kaggle-register-name-test-20261209.md; bootstrap.py 未改

## 2. 附带核实: MS bootstrap 752fd7e 祖先
- 待本块后补实证原文 (git merge-base --is-ancestor 752fd7e origin/main)

## 3. 合入与双边全量 (计划)
- 合入分支 merge 候选 (ort); 冲突则 BLOCKED 不强解
- 双边同命令 detached: python3 -m pytest -q -p no:cacheprovider -n 4 (nohup+rcfile 轮询)
- 判据: symdiff (comm -3) 恰为 test_dataset_claim_wires_probe_name_and_claim_lease 在 merged 侧消失、无新增红

## 4. 终局
- 待双边结果; 通过后 FF 合入 main 并推送 (push 前 fetch, 漂移则 rebase 重验, 禁 force)

## 5. 续跑复核 Gate0 / rebase / merge (骨架既有记载 + 本回合复核/合入实测)
- 区分说明: 本文 Gate0/premise/候选头/752fd7e 祖先结论骨架作者 (d679261) 已记载; 本回合仅以新 ls-remote/rebase 复核确认同一结论 (非重复计数), merge ort 与 merged 头 629c934 为本回合实际执行 (骨架时尚未 merge)
- Gate0: `mkdir -p ~/.config/git`; 三源首中 `/work/gitcred-stage/.git-credentials` -> cp `~/.config/git/credentials`; chmod 600; `git ls-remote https://github.com/stickland1101/colab-lab.git main` 输出 `6fa7a1f6bb92adec0b1fdff94763184338b60b82 refs/heads/main`, rc=0
- clone 到 `/work/colab-lab`; 切 `merge/kaggle-register-name-test-20261209` 头 `d6792615c7d1da62dda5a38ea428aa8dafe59a23` (预期一致, 未重建骨架)
- premise 实测 `origin/main=6fa7a1f6bb92adec0b1fdff94763184338b60b82` (预期 6fa7a1f); 候选实测 `b6437cdeee28b7502c12ae23e12b07a42f2479a9` (未变)
- `git merge-base --is-ancestor 752fd7e origin/main` rc=0; `752fd7e=752fd7e2d52b52de45f67d30dd259200e2b27b3a fix(modelscope): chmod vendored bin targets and note follow-up` (main 祖先实证)
- rebase: `git rebase origin/main` 输出 `Current branch merge/kaggle-register-name-test-20261209 is up to date.`, rc=0, 无冲突 (骨架父即 premise 6fa7a1f)
- merge (ort): `git merge --no-ff -s ort origin/fix/kaggle-register-name-test-20261209`, merge_rc=0; merged 头 `629c93432a42f79df476688918898ab136a81fba`, 合并树 `baecfd9b2f013d85f8d70b13247f02c80ba6a7ab`
- 合入 diff vs premise: 仅 `tests/test_kaggle_bootstrap_register_wiring.py` (EXPECTED_REGISTER_NAME kaggle-probe->kaggle) + 候选报告 + 本合入报告骨架; `kaggle/bootstrap.py` 无 diff (未改)

## 6. 双边全量 detached 启动 attempt1 (checkpoint, 已被 §7 取代)
- 启动时刻 UTC: 2026-12-09T14:58:19Z; hostname: `90f8b6b6f976`
- 命令 (两边相同): `python3 -m pytest -q -p no:cacheprovider -n 4`
- premise 工作区: `/work/kaggle-merge-bilateral/premise` @ `6fa7a1f6bb92adec0b1fdff94763184338b60b82`; 日志 `/work/kaggle-merge-bilateral/logs/premise.log`; rcfile `/work/kaggle-merge-bilateral/logs/premise.rc`; nohup pid 11203
- merged 工作区: `/work/kaggle-merge-bilateral/merged` @ `629c93432a42f79df476688918898ab136a81fba`; 日志 `/work/kaggle-merge-bilateral/logs/merged.log`; rcfile `/work/kaggle-merge-bilateral/logs/merged.rc`; nohup pid 11206
- 启动记录落盘: `/work/kaggle-merge-bilateral/logs/start.txt`; 本块 push 后在本回合内轮询 rcfile 直到两边完成

## 7. 续跑复核: attempt1 script-error 与 attempt2 重跑启动
- 续跑 Gate0 复核 (2026-12-09T15:23Z): 三源首中 `/work/gitcred-stage/.git-credentials` -> `~/.config/git/credentials` chmod 600; `git ls-remote https://github.com/stickland1101/colab-lab.git main merge/... fix/...` rc=0, 输出 main=`6fa7a1f6bb92adec0b1fdff94763184338b60b82`, merge=`bfcf81994f1a4036605a30a24b51de2afcd6b9d3`, candidate=`b6437cdeee28b7502c12ae23e12b07a42f2479a9` (与骨架记载一致, 未重做 rebase/merge, 合并头仍 629c934)
- attempt1 结果: 两边 rcfile 均为 `4`, 日志原文 `python -m pytest: error: unrecognized arguments: -n` (执行环境缺 pytest-xdist, script-error, 非测试红; 日志已存 `logs/attempt1/`, 无测试运行)
- 环境修复: `python3 -m pip install pytest-xdist` rc=0, 装 `pytest-xdist-3.8.0` + `execnet-2.1.2`; `import xdist` = 3.8.0, pytest 9.2.0
- attempt2 启动时刻 UTC: 2026-12-09T15:23:30Z; 同命令 `python3 -m pytest -q -p no:cacheprovider -n 4`; premise 工作区 `/work/kaggle-merge-bilateral/premise` @6fa7a1f pid 21271, merged 工作区 `/work/kaggle-merge-bilateral/merged` @629c934 (tree baecfd9) pid 21274; 日志/rcfile 路径同 §6, 启动记录追加至 `logs/start.txt`
- 本节 push 后在本回合内轮询 rcfile 直到两边完成, 再按 §3 判据做 comm -3 与红分类

## 8. 续跑 attempt3: Gate0 复核 + premise 侧完成 (checkpoint)
- 会话迁移两轮磁盘重置 (clone/日志丢失), 本节起每完成一侧即分块 push 报告至合入分支防丢失; 三头以 ls-remote 复核: main=`6fa7a1f6bb92adec0b1fdff94763184338b60b82`, candidate=`b6437cdeee28b7502c12ae23e12b07a42f2479a9`, merge=`ef52a870ce0914eeacf7f75c8a8d577cb63a11eb`, rc=0
- 凭据: `/work/gitcred-stage/.git-credentials` -> `~/.config/git/credentials` chmod 600 (值不打印)
- 合入结构复核: merge 提交 `629c934` parents=`d6792615c7d1da62dda5a38ea428aa8dafe59a23`(premise 之子) + `b6437cdee...`(候选); premise 与候选均为 HEAD 祖先; `git diff --name-status premise..HEAD` 仅 `A reports/kaggle-register-name-test-20261209.md`, `A reports/kaggle-register-name-test-merge-20261209.md`, `M tests/test_kaggle_bootstrap_register_wiring.py` (无非测试代码 diff)
- 环境: `pip install pytest-xdist` rc=0, xdist 3.8.0, nproc=2
- premise 侧 (顺序第一, 单侧运行): worktree detached @6fa7a1f, 启动 2026-12-09T16:16:27Z, 命令 `timeout 2400 python3 -m pytest -q -p no:cacheprovider -n auto --junitxml=premise.xml`
- premise 结果: rc=1, `26 failed, 1537 passed, 8 skipped, 2 warnings, 66 subtests passed in 406.26s`
- premise FAILED 集含目标 stale 红: `FAILED tests/test_kaggle_bootstrap_register_wiring.py::test_dataset_claim_wires_probe_name_and_claim_lease`
- merged 侧已于 premise rc 落盘后单独启动 (2026-12-09T16:23:45Z, 同命令, worktree @ef52a87), 本节 push 后轮询其 rc/junitxml 再做 symdiff
## 9. 双边全量结果 (顺序执行, attempt3)
- 执行序: premise 侧先跑完并 rc 落盘后才启动 merged 侧 (单侧, 未并行); 两侧同命令 `python3 -m pytest -q -p no:cacheprovider -n auto --junitxml=<side>.xml`, 外层 `timeout 2400`, exited rc 写 rcfile
- premise @`6fa7a1f6bb92adec0b1fdff94763184338b60b82`: rc=1, `26 failed, 1537 passed, 8 skipped, 2 warnings, 66 subtests passed in 406.26s`; junitxml tests=1637 failures=26 errors=0 skipped=8
- merged @`ef52a870ce0914eeacf7f75c8a8d577cb63a11eb`: rc=1, `25 failed, 1538 passed, 8 skipped, 2 warnings, 66 subtests passed in 416.48s`; junitxml tests=1637 failures=25 errors=0 skipped=8
- 两侧 rc 均为 1 系共有红所致; passed 差恰 +1 (merged), failed 差恰 -1, skipped/subtests 一致
- 同 blob 隔离重跑目标节点 (证非 flaky): premise 工作区 `1 failed in 0.15s`, merged 工作区 `1 passed in 0.08s`, 节点 `tests/test_kaggle_bootstrap_register_wiring.py::test_dataset_claim_wires_probe_name_and_claim_lease`

### symdiff 逐字 (comm -3 premise_failed.txt merged_failed.txt)
```
FAILED tests/test_kaggle_bootstrap_register_wiring.py::test_dataset_claim_wires_probe_name_and_claim_lease
```
- `comm -23` (premise-only): 同上唯一一条; `comm -13` (merged-only): 空; `comm -12` 共有: 25 条
- 判据: symdiff 恰为目标 stale 注册名红在 merged 侧消失, 无新增红, 其余 25 红两侧一致 (环境类, 分类见候选报告 §4 同集) -> PASS

## 10. premise FAILED 集逐字 (26, 排序后, junitxml failures=26 一致)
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
FAILED tests/test_env_report.py::CollectHostTest::test_keys_present
FAILED tests/test_env_report.py::CollectHostTest::test_runtime_quirks_keys
FAILED tests/test_kaggle_bootstrap_register_wiring.py::test_dataset_claim_wires_probe_name_and_claim_lease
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
```

## 11. merged FAILED 集逐字 (25, 排序后, junitxml failures=25 一致)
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
```

## 12. FF 合入与终局
- FF 前提复核: `git fetch origin main merge/...` 后 remote main 仍为 `6fa7a1f6bb92adec0b1fdff94763184338b60b82` (无漂移), 且为合入头祖先 (`merge-base --is-ancestor` rc=0), FF 可达
- FF 推送: `git push origin HEAD:refs/heads/main` 输出 `6fa7a1f..f0a9d67 HEAD -> main`, rc=0 (合入头含 ef52a87 原合入头 + §8 checkpoint 文档提交 f0a9d67, 测试树不变)
- FF 后 ls-remote 核对: main 与 merge/kaggle-register-name-test-20261209 同为 `f0a9d67b9d5899a9ae05574ec3398b4bc8b3bf97` (main == 合入头)
- 本报告 §9-§12 分块 (每块 <=40 行) 逐块 commit 并 push 到 main: §9=22b73a8, §10=5140f33, §11=0c77741, 本节为终局块; main 最终头以推送后 ls-remote 为准
- diff 终核: premise..合入头仅测试文件期望常量对齐 (`EXPECTED_REGISTER_NAME kaggle-probe->kaggle`) + 两报告, 无生产代码 diff; bootstrap.py/relay/backends 未改
- Verdict: PASS — 双边顺序全量 symdiff (comm -3) 恰为目标 stale 红 premise-only 一条 (merged-only 空, 共有 25 环境红一致), 同 blob 隔离重跑证非 flaky (premise 1 failed / merged 1 passed); 已 FF 合入 main 并逐块推送本报告终局
KAGGLE-REGISTER-NAME-TEST-MERGE-DONE
