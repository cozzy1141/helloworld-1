# MS-BOOTSTRAP-WORKDIR merge lane report
- Lane: merge/ms-bootstrap-workdir-20261209
- Premise main (Gate0 ls-remote): 73e37c854c865875996e4ec11abb9c0fd750c037
- Candidate: fix/ms-bootstrap-workdir-20261209 @752fd7e2d52b52de45f67d30dd259200e2b27b3a
- Step6 verify: verify/ms-bootstrap-workdir-step6-20261209 @c8c402af83a2a2e4ff1a611171d19571b3d60bc7
- Status: skeleton checkpoint (Gate0)

## M1 合入
- Gate0 (初回合): ls-remote rc=0, premise main=73e37c854c865875996e4ec11abb9c0fd750c037.
- Gate0 (续跑复核): main 仍为 73e37c8（推送前锚）, merge 分支=3fc4470; 报告续跑时
  ls-remote main=3fc447041440708074be9ed575492ba671aa8a8c (仅本合入, 无 4319 推进).
- 证据来源注记: 双边原始日志位于前回合 /tmp, 环境重置后已不可得; 下文 M2 数字与
  symdiff 原文逐字引用本 lane 转录中的工具输出, 不另行编造.
- Skeleton checkpoint: 7da8283f997949a34692265f649d555cf3da657a (on premise 73e37c8).
- Merge commit: 3fc447041440708074be9ed575492ba671aa8a8c
  parents: 7da8283f997949a34692265f649d555cf3da657a + 752fd7e2d52b52de45f67d30dd259200e2b27b3a
- 方式: git merge --no-ff candidate (ort), rc=0, 无冲突 (逐处冲突记录: 无).
- merge-tree (premise 73e37c8 vs candidate 752fd7e): rc=0, tree fd8b3204f078585ac3c51371741323c71240f2f6.
- Merged tree (merge 分支 HEAD 3fc4470, 含 skeleton 报告): 7e2da2f6124b3acbf5f3315b7fddd7be764c260d.
- 合入文件 (merge 提交本身): harness/modelscope_lease.py, reports/ms-bootstrap-workdir-20261209.md,
  tests/test_modelscope_lease.py (599 insertions, 29 deletions).
- 候选引用: fix/ms-bootstrap-workdir-20261209 @752fd7e2d52b52de45f67d30dd259200e2b27b3a.
- Step6 复验引用: verify/ms-bootstrap-workdir-step6-20261209 @c8c402af83a2a2e4ff1a611171d19571b3d60bc7 (PASS, 前 lane).

## M2 双边全量 (detached, 后台 nohup + rcfile 轮询; 未重跑于报告续跑回合)
- 命令 (两边相同): python3 -m pytest -q -p no:cacheprovider -n 4
- Premise: detached @73e37c854c865875996e4ec11abb9c0fd750c037, tree a970a9e7f4f6dc26824f58f6495a21b8dc5fdd21
  rc=1; 26 failed, 1532 passed, 8 skipped, 66 subtests passed in 219.59s (0:03:39)
- Merged: detached @3fc447041440708074be9ed575492ba671aa8a8c, tree 7e2da2f6124b3acbf5f3315b7fddd7be764c260d
  rc=1; 26 failed, 1537 passed, 8 skipped, 2 warnings, 66 subtests passed in 344.62s (0:05:44)
- FAILED 计数: premise=26, merged=26. Passed 差 +5 (candidate 新增 modelscope 测试).
- 提取: grep -E "^FAILED " | sed 去 "FAILED " 与 " - .*" 后缀 | sort
- comm -3 premise.failed merged.failed 对称差原文 (逐字, 转录):
```
<empty>
```
- symdiff lines=0; diff premise.failed merged.failed: identical (rc=0). 期望 symdiff=0 达成.

## M2 双边共有 FAILED 集 (26, 两边同一 sorted 集; 来源: 本会话转录 pytest 输出原文)
```
tests/test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status
tests/test_colab_auth.py::GetCredentialsTest::test_expired_creds_refresh_and_store
tests/test_colab_auth.py::GetCredentialsTest::test_expired_without_refresh_token
tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_no_token
tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_refreshes
tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_valid
tests/test_colab_auth.py::GetCredentialsTest::test_install_patches_both_modules
tests/test_colab_auth.py::GetCredentialsTest::test_valid_creds_no_refresh
tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env
tests/test_env_report.py::CollectHostTest::test_keys_present
tests/test_env_report.py::CollectHostTest::test_runtime_quirks_keys
tests/test_kaggle_bootstrap_register_wiring.py::test_dataset_claim_wires_probe_name_and_claim_lease
tests/test_login_finish.py::MainArgsTest::test_empty_arg_returns_2
tests/test_login_finish.py::MainArgsTest::test_no_args_returns_2
tests/test_login_finish.py::MainArgsTest::test_url_without_code_returns_2
tests/test_login_start.py::PkceTest::test_charset_and_length
tests/test_login_start.py::PkceTest::test_pair_consistent
tests/test_login_start.py::PkceTest::test_random_each_time
tests/test_login_start.py::PkceTest::test_redirect_uri
tests/test_remote_runner.py::RunCodeTest::test_execute_failure_still_releases
tests/test_remote_runner.py::RunCodeTest::test_success_releases
tests/test_run_remote.py::MainTest::test_main_artifact_written
tests/test_run_remote.py::MainTest::test_main_remote_failure_rc
tests/test_run_remote.py::MainTest::test_main_returns_remote_rc
tests/test_run_remote.py::MainTest::test_no_args_returns_2
tests/test_run_remote.py::MainTest::test_template_executes_locally
```

## 红分类 (26 红; 依据双边实际输出分组, 与 step6 conv4283 分类一致: 21+5)
- script-error 21 (ModuleNotFoundError: No module named 'mcp_server_colab_exec',
  经 harness/colab_auth.py install() / run_remote 等导入路径):
  test_colab_auth.py 7 + test_login_finish.py 3 + test_login_start.py 4 +
  test_remote_runner.py 2 + test_run_remote.py 5 = 21.
- test-failure 5 (非上述脚本错误; 真实断言/环境检查失败):
  test_admin_app.py::test_check_optional_deps_reports_status (1),
  test_config.py::test_defaults_with_clean_env (1),
  test_env_report.py::test_keys_present / test_runtime_quirks_keys (2),
  test_kaggle_bootstrap_register_wiring.py::test_dataset_claim_wires_probe_name_and_claim_lease (1,
  含 kaggle 注册名漂移红).
- 合计 21+5=26, 与 premise/merged 双边 FAILED 计数一致; 无新增红, 无消失红 (symdiff=0).
- 残余风险: 真实 studio 睡眠窗口未验证; 合入后由 S5 overflow 真机验证覆盖, 不阻塞合入.

## 终局
- 合入结论: PASS (M1 merge rc=0; M2 双边 symdiff=0, 双 rc=1, 26F 双边一致).
- 代码合入远端 main: 3fc447041440708074be9ed575492ba671aa8a8c (FF 73e37c8..3fc4470).
- 本终局段写入前远端 main: dad6ecd61e7939928c269de09f8fcb0de7c2ea0e (其后仅本报告 docs 提交).
- 报告自检: 本文件最后一行单独为终局 marker, 且 marker 全文仅出现一次 (见文末行).
- 本 lane 未改代码 (报告续跑段), 未部署, 未改 spec.
MS-BOOTSTRAP-WORKDIR-MERGE-DONE
