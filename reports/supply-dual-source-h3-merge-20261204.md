# H3 合入报告：双源 supply

日期：2026-12-04
远端：`https://github.com/stickland1101/colab-lab.git`

## Gate0 与钉头

- Gate0：`git ls-remote <显式远端> HEAD` 返回 `rc=0`。
- 凭据路径：`/work/credstage/.git-credentials`，仅核对文件字节数 `397`；未输出凭据内容。
- 合入策略：先将 feat 分支 **rebase** 到 main，再以 `merge --no-ff` 合入 main。
- 初始远端钉头均与监督提供值一致：
  - `origin/main` = `a07f78826f9f64516e6cfceab3ca8969c7be8341`
  - `origin/feat/supply-dual-source-20261203` = `fd11e83383eb3f09585ac4dfb4b57ab30f5c3f06`
  - `origin/verify/supply-dual-source-20261204` = `3365cb5435259203b632b22c00acc9281cc9c6da`
- 检查点分支：`h3-merge-20261204`。
- rebase 后分支验证头：`233c4a157215e076ed61dc2bc072e0a90ce5bb8d`。
- 最后验证检查点：`0ac35ab85d676399edf0a6ab40b17d312fe1523d`。
- 最终 main H3 合并提交：`d702cd9e8c253f6382a4bca1733109f9e15c78a4`。
- 合入前确认 `a07f78826f9f64516e6cfceab3ca8969c7be8341` 是最终 main 的祖先；main 已推送远端。

## 段1 定向复跑

命令：

```text
python -m pytest -q tests/test_supply_policy.py tests/test_kaggle_lease.py tests/test_modelscope_lease.py tests/test_rotation_dual_lease.py tests/test_rotation_l2fix3.py tests/test_rotation_l2fix4.py tests/test_rotation_portfix.py
```

结果：**230 passed in 5.28s，0 failed**。

监督预期为 227 passed；本次合入树实际为 230 passed，计数增加 3，未产生失败。

## 双侧全量 JUnit 对照

在同一环境、同一 pytest 命令下分别运行合入树与 `a07f788` 基线，并生成 JUnit XML：

| 树 | tests | passed | failed | errors |
|---|---:|---:|---:|---:|
| H3 合入树 | 1193 | 1168 | 25 | 0 |
| `a07f788` 基线 | 1151 | 1126 | 25 | 0 |

失败集对照结果：

- 合入树失败集与基线失败集完全相同（25 个）。
- `merge - baseline` 差集为空。
- `baseline - merge` 差集为空。
- 新增失败数：**0**。

两侧共同失败的测试为：

```text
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

单侧节点复跑：

```text
python -m pytest -q tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_valid
```

合入树与基线均为 `1 failed`，共同原因是当前环境缺少 `mcp_server_colab_exec`，因此属于两侧一致的环境依赖失败。

## 启用门静态复核

本合入未修改任何启用门，也未引入部署或打包动作。

- `harness/supply_policy.py:evaluate_supply` 的签名默认值为 `enabled: bool = False`；对应测试断言 `evaluate_supply.__kwdefaults__["enabled"]` 为 false，影子路径不消费预算、不改变选路。
- `harness/rotation.py:PoolConfig.enabled` 默认值为 `False`；`tests/test_rotation.py::PoolPlanTest::test_pool_disabled_by_default` 断言默认关闭。
- `harness/rotation.py:RotationConfig.enabled` 默认值为 `False`。
- `floor.include_leased_pools` 继续保持关闭口径：本次合入没有新增或修改该门；既有 H3、Kaggle、ModelScope 报告均登记其默认值为 `false`，Kaggle/魔搭储备不计入 Colab floor，也不进入一般池准入。

## 操作边界

未部署；未执行本地打包；未执行真 push Kaggle kernel。S5 统一 GHCR 车保持不变。
