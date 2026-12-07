# rotation proxy target 选择修复（2026-12-08）

状态：完成（分支-only；不合 main、不部署、未重启线上 proxy）

- 分支：`fix/rotation-proxy-target-20261208`
- 基线：`main` @ `577345d08fd1dde24b9c6793bb4deb4bad8a52c1`
- 远端：`https://github.com/stickland1101/colab-lab.git`（Gate0 `ls-remote HEAD` rc=0）
- 工作目录：`/tmp/rotation-proxy-target-20261208`（独立 sparse clone）
- 完成标记：`ROTATION-PROXY-TARGET-DONE`

## 1. 根因

- 2026-12-08 06:20-06:31 CST 实查：control `colab-proxy.json` generation=8664
  target=`colab-a`（05:39 应用），19006 无执行端（503 空响应），proxy19000 从
  05:50 起 503；临时人工写 generation=8665 target=`colab-i` 后根 200 恢复。
- relay group 18881 agents=2，执行端实际连在 `colab`(19002) 与 `colab-i`(19017)，
  bridge `/v1/health` 均 200；`rotation.json` active lease 9090012ba196 status=active ok、
  warm `colab-i` ok，capacity.serviceable=2，但 proxy 视图仍 `colab-a`/8664。
- 两个叠加缺陷：
  1. `_ensure_proxy_target()` 只按 lease.status 与账号映射选 target；
     `_resolve_proxy_target()` 把实际 serve 注册名 `colab` 映射回 `colab-a`，
     即使 19006 已无执行端也不 retarget。
  2. 控制器内存 proxy 视图只在启动时读 control；人工写 8665 后仍持
     8664/`colab-a`，draining 交接时可能把坏 target 写回并 bump generation。

## 2. 改动文件

- `harness/rotation_controller.py`：
  - 新增 `read_relay_target_evidence()`：解析 relay-status 的 backend_states/agents，
    `connected` 三态（True/False/未知），过期或缺失返回 None（fail-safe）。
  - 新增 `_refresh_proxy_view_from_control()`：每 tick 同步更高 generation 的
    控制文件写入，避免覆盖人工修复。
  - 新增 `_load_target_evidence()` / `_backend_executor_verdict()`：把租约实际
    backend 补进代理上游表，relay 证据 + `/v1/health` 探活联合判活。
  - 改写 `_ensure_proxy_target()`：当前 target 明确无执行端时，按 active → warm
    顺序切到有连接执行端的 backend；target 健康且 generation 已确立时不写。
  - `proxy_upstreams()` 合并 relay 证据补名；未知 target 校验允许已写入 control
    的名字（relay 证据短暂过期不抖动）。
- `tests/test_rotation_proxy_target.py`：新增 4 个离线确定性用例（见 §3）。
- 本报告 `reports/rotation-proxy-target-20261208.md`。

## 3. 确定性测试证据

全部离线、注入 relay-status 与探活函数；无 `sleep`/`retry`/`Skip`/放宽断言。
命令：`python3 -m pytest -q -p no:randomly tests/test_rotation_proxy_target.py`

- 候选分支：`4 passed in 0.23s`（rc=0）。
- 同文件复制到同步 main 基线（跑完即删，未改基线树）：
  `3 failed, 1 passed in 0.29s`，rc=1。失败为
  `test_dead_current_target_retargets_to_warm`、
  `test_actual_backend_wins_over_mismatched_account_mapping`、
  `test_newer_manual_control_is_not_overwritten`；
  唯一通过的 `test_healthy_target_does_not_bump_generation` 正是控制组。
  证据：`/tmp/rotation-proxy-target-20261208/evidence-baseline-newtests.log`。

四个用例：
1. `test_dead_current_target_retargets_to_warm`：当前 colab-a 无执行端、
   active 租约仍 status=active；warm colab-b 有连接执行端 → control 切 colab-b，
   generation 7→8，state.proxy.target 同步，告警 `proxy_target_retarget` 一次。
2. `test_actual_backend_wins_over_mismatched_account_mapping`：primary 映射
   colab-a(19006) 但 serve 注册名 colab(19002)，relay agents 与探活都证明
   colab/colab-i 在线 → target=colab，`proxy_upstreams()[colab]=19002`。
3. `test_healthy_target_does_not_bump_generation`：target 明确健康且 generation
   已确立，连续两 tick 均无 plan actions、generation 保持 7、无 retarget 告警。
4. `test_newer_manual_control_is_not_overwritten`：内存 8664/colab-a，人工写
   8665/colab-i；本轮 draining 交接后 target 与 generation 均保持 8665。

## 4. 双边对账（候选分支 vs 同步 main 577345d）

两侧命令均为 `python3 -m pytest -q -p no:randomly -rf tests`，顺序执行，
长跑 detached + 日志轮询，无同 blob 时序 flake。原始日志：
`/tmp/rotation-proxy-target-20261208/evidence/{candidate,baseline}-full.log(.rc)`。

```text
候选 HEAD   = 4c59ec136a20ee8cc5e4766360daaf92205e65cd
基线 HEAD   = 577345d08fd1dde24b9c6793bb4deb4bad8a52c1
CANDIDATE_RC=1  BASELINE_RC=1
CANDIDATE_FAIL_COUNT=25  BASELINE_FAIL_COUNT=25
候选尾行：25 failed, 1449 passed, 8 skipped, 60 subtests passed in 407.02s (0:06:47)
基线尾行：25 failed, 1445 passed, 8 skipped, 60 subtests passed in 397.97s (0:06:37)
```

失败集对称差原文（先 `grep '^FAILED ' … | sed 's/ - .*//' | sort`，再 `comm -3`）：

```text
--- candidate-only (comm -23) ---
--- baseline-only (comm -13) ---
--- symmetric difference (comm -3) ---
--- symdiff line count ---
0
```

即对称差为空；新增失败 = 0。两侧 25 个失败同名同因（缺
`mcp_server_colab_exec` / `httpx` 可选依赖与环境相关断言），与本次改动无关。
候选多出的 4 passed 即 §3 新增用例。

### 4.1 失败集原文（两侧完全一致，`comm -3` 无输出）

```text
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

## 5. 代理 upstreams / 重启说明

- 事故时 proxy 进程 upstream 表只有 `colab-a..colab-i`（19006/19017…），
  **没有 `colab=19002`**：primary 租约 serve 注册名与 account_backends
  `primary→colab-a` 漂移。修复后 `proxy_upstreams()` 会用 relay 证据补
  `colab -> 127.0.0.1:19002`（不覆盖显式映射），控制文件可正确写 target=colab。
- 线上 colab-proxy 进程目前仍是静态 upstream 参数启动；要真正转发到
  `colab=19002`，必须把该 upstream 加入 proxy 启动参数并**重启 proxy 进程**。
  本 lane 仅改代码与测试，**未改线上参数、未重启 19000**。
- 现场临时修复保留：control generation 8665 target=`colab-i`，备份
  `colab-proxy.json.bak-20261208-0629`；19000 根 200，75s 内未回滚。
  修复后的每 tick 视图同步可避免旧内存视图再把 target 写回 `colab-a`。
- 未做 merge、未部署、未重启任何线上 proxy；以上重启动作留待审批后执行。

## 6. 结论

- Gate0 rc=0；分支已 push 到 `origin/fix/rotation-proxy-target-20261208`。
- 目标选择改为实际 backend + 执行端连通性；新增失败=0，对称差为空。
- 完成标记（报告已含双 rc 与对称差原文后才写）：

`ROTATION-PROXY-TARGET-DONE`
