# kaggle 注册名测试对齐（kaggle-register-name-test-20261209）

- 分支：`fix/kaggle-register-name-test-20261209`（禁止直推 main）
- 远端固定：`https://github.com/stickland1101/colab-lab.git`
- 实际 hostname：`3221038783fb`（pi-remote 落点）
- 基线：main@88b392f08f62c3f1dac6439c052c6fada5b4b5b5（含 27b332c「fix(kaggle): register new kernels as kaggle, not kaggle-probe」）
- 骨架推送：cce8262（reports skeleton）

## Gate0

- `mkdir -p ~/.config/git && cp /work/credstage/.git-credentials ~/.config/git/credentials && chmod 600` 已执行。
- `git ls-remote https://github.com/stickland1101/colab-lab.git HEAD` rc=0，输出 `88b392f08f62c3f1dac6439c052c6fada5b4b5b5	HEAD`。

## 1. 复现（main 隔离，原文）

基线：`88b392f08f62c3f1dac6439c052c6fada5b4b5b5`
命令：`python3 -m pytest tests/test_kaggle_bootstrap_register_wiring.py -q -p no:cacheprovider`
rc=1，结果 `1 failed, 4 passed in 0.14s`。Failure 原文（逐字）：

```
F....                                                                    [100%]
=================================== FAILURES ===================================
_____________ test_dataset_claim_wires_probe_name_and_claim_lease ______________

boot = <module 'kaggle_bootstrap_register_wiring' from '/work/bridge/colab-lab/kaggle/bootstrap.py'>
monkeypatch = <_pytest.monkeypatch.MonkeyPatch object at 0x79b0916fe520>
tmp_path = PosixPath('/tmp/pytest-of-root/pytest-4/test_dataset_claim_wires_probe0')
capsys = <_pytest.capture.CaptureFixture object at 0x79b0915e9550>

    def test_dataset_claim_wires_probe_name_and_claim_lease(boot, monkeypatch, tmp_path, capsys):
        got = _run_claim_to_argv(boot, monkeypatch, tmp_path, capsys)
        argv, env = got["argv"], got["env"]
        name = argv[argv.index("-name") + 1]
>       assert name == EXPECTED_REGISTER_NAME, (
            "dataset claim 注册名错误: got name=%r "
            "BRIDGE_LEASE_ID=%r BRIDGE_RUNTIME_ID=%r"
            % (name, env.get("BRIDGE_LEASE_ID"), env.get("BRIDGE_RUNTIME_ID"))
        )
E       AssertionError: dataset claim 注册名错误: got name='kaggle' BRIDGE_LEASE_ID='K-LEASE-1' BRIDGE_RUNTIME_ID='K-LEASE-1'
E       assert 'kaggle' == 'kaggle-probe'
E         
E         - kaggle-probe
E         + kaggle

tests/test_kaggle_bootstrap_register_wiring.py:149: AssertionError
=========================== short test summary info ============================
FAILED tests/test_kaggle_bootstrap_register_wiring.py::test_dataset_claim_wires_probe_name_and_claim_lease
1 failed, 4 passed in 0.14s
```

与派发背景一致：got name='kaggle' expected 'kaggle-probe'，lease 两 ID 均为 'K-LEASE-1'（未变）。

## 2. 修复范围（最小，实际 diff）

只改测试文件一处常量+注释，未改 `kaggle/bootstrap.py`，未改 relay/backends 配置，无 sleep/retry/Skip/放宽断言：

```diff
-# relay 18882 白名单里的 kaggle 注册名（bridge 生产策略 kaggle-probe.json，已核实）。
-EXPECTED_REGISTER_NAME = "kaggle-probe"
+# relay 18882 白名单里的 kaggle 注册名（bridge 生产策略 kaggle.json，27b332c 已改；
+# 旧探针策略同组退役，新 kernel 注册名是 kaggle 而非旧探针名）。
+EXPECTED_REGISTER_NAME = "kaggle"
```

文件：`tests/test_kaggle_bootstrap_register_wiring.py:24-26`（原 24-25）。

- 同文件「旧名应被拒绝/映射」用例核查：全文件共 5 个 test（dataset claim 主路径、env BRIDGE_NAME 优先、meta 缺失回退、无 lease_id 回退、token 不进 argv/emit），无拒绝/映射旧名的用例，无需改写。`test_explicit_env_name_overrides_claim_backend` 中的 `custom-probe` 是任意显式 env 名（证明 env 优先），与旧注册名无关，保持不变。
- 测试节点名 `test_dataset_claim_wires_probe_name_and_claim_lease` 有意保留：保住双边 failure-set 节点身份可比（main-only 红节点名在分支消失），其函数名中的 probe 为历史命名，不构成注册名断言；断言本体由 `EXPECTED_REGISTER_NAME` 驱动，已对齐。
- 分支隔离复跑：`python3 -m pytest tests/test_kaggle_bootstrap_register_wiring.py -q -p no:cacheprovider` → `5 passed in 0.10s/0.14s`，rc=0。
- 修复后 `grep -rn "kaggle-probe" tests/`（*.py）无命中。

### 测试文件外期望 kaggle-probe 注册名的测试核查（逐一）

全仓 `grep -rn "kaggle-probe"` 在 main 上命中（排除修复后已清的测试文件）：

| 文件:行 | 性质 | 处置 |
|---|---|---|
| `kaggle/bootstrap.py:67` | 注释：`kaggle-probe.json 是旧探针策略（同 relay 组 18882、19018），待新 kernel 注册为 kaggle 后退役` | 非测试期望、非行为；按任务禁止改 bootstrap.py，保持 main 原样，不列为待改 |
| `reports/kaggle-bootstrap-register-wiring-20261208.md:46,49,52,71,73,89,102,112,163` | 历史报告（27b332c 前探针语义记录） | 历史档案，非现行测试期望，不改 |
| `reports/kaggle-bootstrap-register-wiring-merge-20261208.md:157,168,169` | 历史合并报告（旧映射 `{"kaggle": "kaggle-probe"}` 与旧 emit 记录） | 历史档案，非现行测试期望，不改 |

结论：测试文件外无任何现行测试期望 kaggle-probe 注册名，无额外文件需对齐。

## 3. 语义核对（证据）

来自 main@88b392f 的 `kaggle/bootstrap.py`（27b332c，未在本分支改动）：

- 第 68 行：`DEFAULT_REGISTER_NAME = "kaggle"`
- 第 69 行：`CLAIM_BACKEND_TO_REGISTER_NAME = {"kaggle": "kaggle"}`
- 第 31 行文档示例：`__KAGGLE_REGISTER__ name=kaggle name_source=claim lease_source=claim`
- `register_name_from_claim`（240-253 行）：env `BRIDGE_NAME` 显式 > claim meta backend 经 `CLAIM_BACKEND_TO_REGISTER_NAME.get(backend, backend)` 映射 > `DEFAULT_REGISTER_NAME` fallback。故 claim backend=`kaggle` 时注册名=`kaggle`、name_source=`claim`。
- `_apply_claim`（256-275 行）：`NAME, CLAIM_NAME_SOURCE = register_name_from_claim(meta)`；dataset claim 的 `claim_lease_id` 写入 `CLAIM_LEASE_ID`（lease_source=claim）。
- `start_bridge`（900-929 行）：argv 中 `-name NAME`（即 kaggle）；`CLAIM_LEASE_ID` 存在时 `env["BRIDGE_LEASE_ID"]=env["BRIDGE_RUNTIME_ID"]=CLAIM_LEASE_ID`（claim lease 原文不变，与 main 复现原文中两 ID='K-LEASE-1' 一致）。
- emit：`emit("__KAGGLE_REGISTER__", "name=%s name_source=%s lease_source=%s" % (NAME, CLAIM_NAME_SOURCE, CLAIM_LEASE_SOURCE))` → claim 路径下 `name=kaggle name_source=claim lease_source=claim`。
- 无 token/nonce 进 argv/emit：argv 仅 `serve -connect RELAY_URL -name NAME -roots ...`（无 token/nonce）；token 只经 `env["BRIDGE_TOKEN"] = token` 注入子进程环境；nonce 只用于 `claim_config` 的 POST payload（`{"nonce": nonce, "backend": backend}` 发往 claim_url），不进 argv/emit。既有测试 `test_token_only_in_serve_env_not_argv_or_emit` 覆盖 token 不在 argv/空格连接串与 stdout、且 env 含 TOKEN，分支上通过。
- 27b332c 自身 diff 仅改上述三处（文档 emit 示例、注释、映射表值 `kaggle-probe`→`kaggle`），与本测试对齐方向一致。

## 4. 双边全量（实测，main 已漂移后 rebase）

续跑 Gate0 复核：credentials 存在（600）；`git ls-remote https://github.com/stickland1101/colab-lab.git HEAD` rc=0 → `73e37c854c865875996e4ec11abb9c0fd750c037	HEAD`（main 自 88b392f 漂移至 73e37c8，Merge branch 'colab-lab-memfix-20261203'）。
分支 rebase 到 origin/main 无冲突（`Successfully rebased`，rc=0），`EXPECTED_REGISTER_NAME = "kaggle"` 保留；`git push --force-with-lease` 后代码 tip = `22999b6eff0c4197a133e59268433ab1903a8d47`（`22999b6 test(kaggle): align register name expectation to kaggle (27b332c)`）。隔离复跑该测试文件 `5 passed` rc=0。
旧一回合 detached 进程（88b 时代脚本）在续跑期间仍占分支 worktree，已终止（kill 15291 12688），双边以本节新脚本顺序执行（先 main 后分支，同命令），无并发干扰。

命令（两边相同，detached）：`python3 -m pytest -q -p no:cacheprovider -n 4`
hostname：`3221038783fb`

- main side：HEAD=`73e37c854c865875996e4ec11abb9c0fd750c037`，结果原文 `26 failed, 1532 passed, 8 skipped, 66 subtests passed in 332.32s (0:05:32)`，rc=1（MAIN_RC=1）
- branch side：HEAD=`22999b6eff0c4197a133e59268433ab1903a8d47`，结果原文 `25 failed, 1533 passed, 8 skipped, 66 subtests passed in 211.13s (0:03:31)`，rc=1（BRANCH_RC=1；rc=1 因共有红未清，非本修复引入）

失败计数：main 26 failed / branch 25 failed（分支少 1 红）。

### main FAILED 集（26，逐字，排序后）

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

### branch FAILED 集（25，逐字，排序后）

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

### comm 对称差（逐字）

`comm -3 main_failed.txt branch_failed.txt` 输出：

```
FAILED tests/test_kaggle_bootstrap_register_wiring.py::test_dataset_claim_wires_probe_name_and_claim_lease
```

`comm -23`（main-only）：同上唯一一条。`comm -13`（branch-only）：空（无输出）。`comm -12` 共有：25 条。

即 symdiff 恰为 `test_dataset_claim_wires_probe_name_and_claim_lease` 的 main-only 红消失，无新增红。

### 共有 25 红分类（两边一致）

按文件分组（main 73e37c8 时点；main 漂移后构成与 88b 时点派发预估不同，以实测为准）：test_colab_auth 7、test_login_finish 3、test_login_start 4、test_run_remote 5、test_remote_runner 2、test_env_report 2、test_admin_app 1、test_config 1，合计 25。pytest summary 中多条带截断 `ModuleNotFound.../- M...` 后缀（环境/模块缺失类 script-error），其余为无后缀/Assertion 截断的 test-failure 类；两边逐条同一节点、同一归类，无一侧特有。

## 5. 抗迁移

骨架 cce8262 已推；复现+修复分块 7312888；续跑 rebase 后 force-with-lease tip 22999b6；本节为双边全量终局分块，随本报告提交推送。两轮 detached 均未使用 sleep/retry/Skip 修 flaky（轮询用 sleep 45 查 rc/日志为规程要求，非测试内重试）。

## 6. 终局

Verdict：PASS。PASS 条件满足——symdiff（comm -3）恰为 `test_dataset_claim_wires_probe_name_and_claim_lease` 一条 main-only 红在分支消失（branch-only 为空），其余 25 条共有红两边一致（分类见 §4），无新增红；双边 rc 均为 1 系共有红所致，与本修复无关。最小修复仅改期望常量（见 §2），未改 `kaggle/bootstrap.py`，未改 relay/backends，未直推 main。

- 代码 tip（rebase 后）：`22999b6eff0c4197a133e59268433ab1903a8d47`
- 分支 tip：本报告终局提交为代码 tip 的后继提交（精确 sha 以分支 HEAD/ls-remote 为准，推送后在任务输出中记录）；基线 main=`73e37c854c865875996e4ec11abb9c0fd750c037`
- 分支：`fix/kaggle-register-name-test-20261209`，远端固定 `https://github.com/stickland1101/colab-lab.git`，hostname=`3221038783fb`

KAGGLE-REGISTER-NAME-TEST-DONE
