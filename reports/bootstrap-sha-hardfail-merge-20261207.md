# bootstrap sha 失配硬失败守卫合入报告（2026-12-07）

## Seg0 Gate0 / 派发落点 / 前提与回滚点
- 派发：当前会话即 `custom:pi-remote`，运行于 Colab 后端 `colab-h`（bridge serve -name colab-h，roots=/work,/tmp,/content）；未二次派发、未本地兜底。原因：题面要求派发只走 pi-remote；本会话由 bridge 以 pi-remote 派发并在题面工作目录 `/home/collin/colab-lab` 执行。
- Gate0：`mkdir -p ~/.config/git` → `cp /work/credstage/.git-credentials ~/.config/git/credentials` → `chmod 600`，凭据值未输出；`git ls-remote` 显式远端 rc=0。
- 远端（显式给定，未从租约推断）：`https://github.com/stickland1101/colab-lab.git`。
- 实测头逐字一致：main=`6dbaa2a7368a47a56e7af1978c30aa0c18fcd397`；fix=`7a0cd65c39105b544506574fc7184affff879430`；verify=`eee11e687d612b2070900adb4fc157f3fbb9bfcd`。main 未漂移，无 BLOCKED。
- 前提 main 即上述 SHA；回滚点（前提 main 全 SHA）：`6dbaa2a7368a47a56e7af1978c30aa0c18fcd397`。
- 合入分支：`merge/bootstrap-sha-hardfail-20261207`，自前提 main 切出。
- 证据分支保留不删：fix/verify 头如上。

## Seg1 M1 试合入（前提 main 复核，0 冲突）
- 操作：`git checkout -B merge/bootstrap-sha-hardfail-20261207 6dbaa2a7368a47a56e7af1978c30aa0c18fcd397` → `git merge --no-ff origin/fix/bootstrap-sha-hardfail-20261207`；ort 自动合并 rc=0，冲突 0，合入 commit `58b25a2004b8134eea60a3724d14ea2472111298`。
- 合入分支 push rc=0；ls-remote 回读 `refs/heads/merge/bootstrap-sha-hardfail-20261207 58b25a2004b8134eea60a3724d14ea2472111298`。
- 合入树语义核对四件（按前提 main 复核，未假设复验结论自动平移）：
  - ① sha 失配：两条渲染路径均返回 `fatal-sha-mismatch expected=… actual=…`，`ensure_artifacts` 聚合成 `fail(...)` → SystemExit(1)；发生在 `install_pi`/`start_bridge`（kernel: `ensure_bridge`/`ensure_pi`）之前，initialize 前硬失败。
  - ② pin 漂移：manifest pin 改为 `f*64` 后同一 payload 触发 rc=1 且 expected/actual 精确打印，无静默放行。
  - ③ sha 一致：同 payload/同 pin 正常 `downloaded` 并安装到 dest；渲染透传 `required/class` 仍为 False/adapter，适配器 `_is_required_artifact` 判定为真，无回归。
  - ④ credstage：fresh HOME 落位 0600、显式远端 ls-remote rc=0、staging 缺失 RuntimeError→rc=3；接线在 colab 模板与 kernel-blocking main 均在位。
- 前提 main 侧其他语义在位：disk_guard/ENOSPC 接线、gzip 打包、Kaggle dataset mount 修复标记均未被候选覆盖（候选仅改 5 文件，0 冲突）。
- 定向测试：sha 6 passed rc=0；credstage 9 passed rc=0；plug provider 14 passed rc=0。

## Seg2 M2 双侧全量对账（rc / 计数 / 对称差原文）
- 隔离 worktree：premise @ `6dbaa2a7368a47a56e7af1978c30aa0c18fcd397`、merged @ `58b25a2004b8134eea60a3724d14ea2472111298`；同机同解释器 Python 3.13.18 / pytest 8.4.2（双侧实测一致）。
- 命令：`python3 -m pytest tests -q -p no:cacheprovider -rf`；`nohup setsid` 脱离运行，30s 间隔轮询 `.out` 与 `.rc`，两侧完整收尾（premise 431.59s / merged 431.58s）；未注入 sleep/retry、未 Skip、未放宽断言。
- 双侧 rc 与计数：premise rc=1，`25 failed, 1411 passed, 8 skipped`；merged rc=1，`25 failed, 1417 passed, 8 skipped`。passed +6 来自候选新增 6 个确定性用例；failed/skipped 无差异。
- 失败集提取：`grep '^FAILED ' *.out | sed 's/ - .*//' | sort -u` → premise 25 行、merged 25 行。
- 对称差原文：`comm -23 premise.failures merged.failures` → （无输出，0 行）；`comm -13 premise.failures merged.failures` → （无输出，0 行）；`diff -u premise.failures merged.failures` → （无输出，rc=0）。symdiff=0+0=0，门禁达成。
- red 项先分类再结论：见 Seg3；本段不据计数差异下结论。

## Seg3 M2 共同失败集原文 / 红项分类 / flake 证伪
- 共同失败集（25 行，双侧逐行相同；摘自 premise.failures == merged.failures）：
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
- 红项分类（script-error vs test-failure）：22 项 script-error —— 21 项 `ModuleNotFoundError: No module named 'mcp_server_colab_exec'` + 1 项 optional-deps 断言（test_admin_app.py）；3 项 script-error —— HOME=/tmp 与期望 /root 路径断言（test_config.py、test_env_report.py×2）。双侧同因，非候选引入 test-failure（候选引入 test-failure=0）。
- flake 证伪（同 blob 隔离 worktree 各 3 次复跑，无 sleep/retry/Skip/放宽断言）：红项 admin_app optional-deps → premise rc=1×3、merged rc=1×3；绿项 test_bootstrap_credstage.py → premise rc=0×3、merged rc=0×3。红/绿均确定性，非 flake。

## Seg4 M2 定向抽查（合入树 vs 前提树）
- 同一注入脚本（假 `_download`，无网络/sleep/retry）分别加载两树 `harness/colab_templates.py`：
  - 合入树 `58b25a2`：expected=`0000000000000000000000000000000000000000000000000000000000000000`、actual=`aa105c483578f815797a6e9da696da1577d89e6d120ccf674a99c3680f2d4182` → SystemExit rc=1，stdout 含 `__BRIDGE_ERROR__ artifact 安装硬失败: fake-adapter:fatal-sha-mismatch expected=… actual=…`，dest 未落盘；sha 一致时 rc=0、`downloaded`、dest 字节一致。
  - 前提树 `6dbaa2a`：同失配注入 rc=0、state=`sha-mismatch`、无错误输出但 dest 未落盘 → 静默缺口复现（对照成立）；sha 一致 rc=0。
- pin 漂移定向（候选测试 `test_kernel_blocking_pin_drift_explicit_error`）：claude-agent-acp pin 改为 `f*64` → rc=1 且 expected/actual 打印；已含在 Seg1 的 6 passed。
- credstage 四件语义无回归（合入树 fresh HOME 探针）：present → `dst_mode=0o600`、`ls_remote_rc=0`、`bytes=397`、`leaks_sentinel=false`；missing → `error_kind=RuntimeError`、`dst_exists=false`、`probe_rc=3`；真 git fresh HOME → `ls_remote_rc=0`、dst 在 fresh HOME 下、mode 0o600；前提树同探针 present/missing 结果一致。
- 渲染透传：`render_kernel_blocking` 的 ARTIFACTS 行含 `required=False`、`class='adapter'`，两个 adapter 被 `_is_required_artifact` 判真，无回归。

## Seg5 M3 合入 / 回读 / 残余风险 / 收尾
- M3：push 前 ls-remote main 仍为 `6dbaa2a7368a47a56e7af1978c30aa0c18fcd397`（无漂移）；`git merge-base --is-ancestor 6dbaa2a 58b25a2` → rc=0；`git push origin 58b25a2004b8134eea60a3724d14ea2472111298:refs/heads/main` → rc=0（6dbaa2a..58b25a2 快进）。
- 回读（rc=0）：`refs/heads/main 58b25a2004b8134eea60a3724d14ea2472111298`；合入分支同 SHA。证据分支保留：fix=`7a0cd65c39105b544506574fc7184affff879430`、verify=`eee11e687d612b2070900adb4fc157f3fbb9bfcd`。
- 回滚点（前提 main 全 SHA）：`6dbaa2a7368a47a56e7af1978c30aa0c18fcd397`。
- 报告分段提交：seg0 `e713e2ab…`、seg1 `1de547f4…`、seg2 `857c8de8…`、seg3 `68b6e7b3…`、seg4 `79287246…`、本段回读后完成；每段 ≤40 行，每段 push 后 ls-remote 回读。
- 残余风险①：候选基座 aad9398 落后前提 main；本次按 6dbaa2a 重做 M1/M2（0 冲突、symdiff=0），未平移复验 V4（其试合基线 242770e）结论。
- 残余风险②：双侧全量 rc=1 源自本机缺 mcp_server_colab_exec 与 HOME=/tmp 环境断言，25 失败双侧同因；未做真实部署端到端验收。
- 残余风险③：sha 硬失败依赖声明 sha256 与 required/class 透传；若上游 manifest 删 sha 或将 adapter 降级为可选，保护面收缩（渲染透传测试已覆盖当前 manifest）。
- 残余风险④：credstage `ls-remote` 仍只记录 rc 不阻断 bootstrap，凭据失效需 Gate0/外部门禁发现；本次未改网关凭据。
- 纪律：未部署、未本地打包、未重启生产控制器/容器、未改网关凭据、未打印密钥/token/nonce 明文；只写合入分支与 main 的合入/报告提交；GHCR 车留给监督接力。
- 完成标记：BOOTSTRAP-SHA-HARDFAIL-MERGE-DONE
