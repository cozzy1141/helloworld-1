# ModelScope CN StudioApiError 诊断（2026-12-08）

## 段 1：后端与 Gate0（推送单元 1）

结论：Gate0 通过；诊断结论采用 pool 已收割转录，本次只重做修复与验证。

实际后端：local / pi-remote 未证实。证据：环境未设置 PI_BACKEND、PI_REMOTE；仅见 PI_SESSION_ID 等会话变量。hostname=05739eaf69cf，PWD=/tmp。若预期为 pi-remote（Colab 租约），当前会话未提供远端后端标识，故按 local 记录并说明原因。

时间：2026-12-08T13:23:40Z。

Gate0 证据：
- `mkdir -p ~/.config/git` rc=0。
- `cp /work/credstage/.git-credentials ~/.config/git/credentials` rc=0；`chmod 600` rc=0；目标 397B/600。
- `git config --global credential.helper store --file=$HOME/.config/git/credentials` 仅写路径，无凭据内容。
- staged token 仅 stat：`/work/ms-token-stage-20261208/token-staging` 39B/600；本次段 1 未读取、未复制、未打印。
- `git ls-remote https://github.com/stickland1101/colab-lab.git refs/heads/main refs/heads/diag/modelscope-studioapi-20261208` rc=0。
- `main = b11d22e0dc39e529780ea0d4085aa348193c3688`，`diag = 5891564f7359b7f73bc405d1c62215bb1b61b435`，均与预期一致。

克隆远端固定 URL 并检出 `diag/modelscope-studioapi-20261208`，HEAD=5891564f...b435。未碰 main、未合 main、未推 main、未本地打包。

STATUS: IN_PROGRESS（marker 待最终段）

## 段 2：调用链 / 平台状态 / 根因 / 修复（推送单元 4）

调用链（静态读 `harness/modelscope_lease.py`，采用 pool 转录，未重做）：`_start_cold → _start_lease → api.create → build/GitPusher.push → StudioNonceChannel.inject(api.put_secret) → api.deploy`。平台 API 依次为：`POST /openapi/v1/studios`；git push `https://modelscope.cn/studios/{o}/{r}.git`（非 OpenAPI）；`POST /openapi/v1/studios/{o}/{r}/secrets`（409 回落 `PUT` 同路径）；`POST /openapi/v1/studios/{o}/{r}/deploy`。无 `start` API。只读诊断另用 `GET /openapi/v1/studios/{o}/{r}`。

`_redact` 旧实现只留 `type(exc).__name__`，丢弃可安全记录的 `StudioApiError.code`（如 `DuplicateEntity`）与 `http_status`（如 409）；本次最小补记仅这两项，不记 message、token 或 Authorization 头。

平台只读查询（采用 pool 转录）：`GET /studios/stickland/bridge-ms-stickland` → HTTP 200，`status=stopped`，`last_modified=2026-12-03T05:13:31.000Z`；studio 存在且已停，非删除。

根因四归类：
- (a) studio 不存在/被删：否，GET 200 证明存在。
- (b) 已存在但 start/create 路径语义处理错：是。studio 已停应走 deploy；`create()` 旧逻辑只认 `AlreadyExists`，对平台实际 `DuplicateEntity` / `http_409` 抛错，deploy 前失败。红测复现同一路径。
- (c) 配额/预算/限流：NOT-TESTED 平台侧；本地预算在 try 前已 consume（stickland:1 已消耗），非本地预算耗尽。
- (d) token 权限/scope：NOT-TESTED 写权限；只读 GET 200 仅证明读路径可用，不推断写 scope。

修复 diff 摘要（`harness/modelscope_lease.py`，+19/−5）：`create()` 改复用 `_is_duplicate_entity()`，DuplicateEntity / http_409 / AlreadyExists 一律视为幂等成功并继续 deploy；`StudioApiError` 新增可选 `http_status`；`_request()` 透传 HTTP 码；新增 `_safe_error_code()` 只保留安全字符；`_start_lease` 的 `last_error` 只补记 `code=<平台 code>` 与 `http=<状态码>`。

针对性测试：新增 4 项；修复前 rc=1（`4 failed`，含 `http_status` 缺失与 409 未幂等）；修复后 rc=0（`4 passed`）。测试提交 `a15f580`；修复提交 `5858707`，推送后远端分支头 `58587076cd94f9ee9eec8f48a732ceb07445974d`。

## 段 3a：全量 bilateral rc 与 base 失败集（推送单元 5）

premise `b11d22e0dc39e529780ea0d4085aa348193c3688` vs 分支 `f5cd5f5513ddfda549c25dbf669fcbb1e73c3b8e`；两侧后台 `python3 -m pytest -q --tb=no`，日志分离，轮询至完成。

- BASE_RC=1（25 failed, 1464 passed, 8 skipped, 66 subtests passed in 672.04s）
- BRANCH_RC=1（25 failed, 1468 passed, 8 skipped, 66 subtests passed in 674.85s；多出的 4 passed 为本次新增针对性测试）

BASE FAILURES（verbatim）：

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
FAILED tests/test_run_remote.py::MainTest::test_main_remote_failure_rc - Modul...
FAILED tests/test_run_remote.py::MainTest::test_main_returns_remote_rc - Modul...
FAILED tests/test_run_remote.py::MainTest::test_no_args_returns_2 - ModuleNot...
FAILED tests/test_run_remote.py::MainTest::test_template_executes_locally - M...
```

## 段 3b：branch 失败集逐字与对称差（推送单元 6）

BRANCH FAILURES（verbatim）：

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
FAILED tests/test_run_remote.py::MainTest::test_main_remote_failure_rc - Modul...
FAILED tests/test_run_remote.py::MainTest::test_main_returns_remote_rc - Modul...
FAILED tests/test_run_remote.py::MainTest::test_no_args_returns_2 - ModuleNot...
FAILED tests/test_run_remote.py::MainTest::test_template_executes_locally - M...
```

SYMMETRIC DIFFERENCE（verbatim，base-only `<` / branch-only `>`）：

```
```

`SYMDIFF_COUNT=0`；两侧失败集逐字一致。无差异，故无需 flake 同 blob 隔离复跑证伪。双侧 rc 均为 1 来自同一批环境/可选依赖缺失，分支未新增失败。

## 段 4：tick 验证与残留风险（推送单元 7）

tick 前：`/work/ms-token-stage-20261208/token-staging` 39B/600；`cp` rc=0、`chmod 600` rc=0；目标 39B/600。仅 stat/cp/chmod，未 cat/回显/写入 argv。

tick 前预算：`status` 显示 `day=2026-12-08`、`accounts={}`、零活租约，故本后端今日额度未消耗，允许唯一一次验证。

唯一一次 tick：`python3 harness/modelscope_lease.py --claim-url https://colab.uglycat.cc/v1/executor/claim tick`；rc=0。结果 `started=0`、`leases=[]`、`budget.accounts.stickland=1`、`last_error=start_failed:StudioApiError code=git_push_failed`。无 HTTP 状态码（git 传输层不返回 HTTP 码）；平台/内部 code=`git_push_failed`。未产生 executor_claim，未产生 endpoint。

解读：初始 `DuplicateEntity/http_409` 早退已修复并跨过；本次 StudioApiError 发生在 `GitPusher.push`，即第二段阻塞。精确平台原因 NOT-TESTED（不猜测）：需用户侧核对 staging token 是否具备该 studio git 端点写/推送权限、git 端点可达性与仓库 ACL。

残留风险：
- `stickland:1` 今日额度已由本次 tick 消耗；本 lane 不再重试，不接受 --interval / run 常驻 / systemd。
- 若用户侧修复 git push 权限/可达性，需由监督另行授权新的单 tick 验证；本次报告不预判其成功。
- 双侧全量失败集一致，新增 4 项针对性测试通过；分支未引入回归。远端仅本诊断分支，未合 main、未推 main、未本地打包。

STATUS: DONE（代码可修根因已修复并推送；tick 暴露的 git push 阻塞为用户/平台侧残留风险）

MODELSCOPE-STUDIOAPI-DIAG-DONE
