# Bootstrap 凭据 staging 根修复合入报告（main 合入刀）

- 任务：colab-lab bootstrap 内置 git 凭据 staging 合入；本仓当前唯一 main 写者；只合入、不部署，GHCR 车由监督接力。
- 派发：只走 pi-remote（本会话 PI_CODING_AGENT=true、PI_PROVIDER=gptload、PI_MODEL=hy-4-flash、PI_REASONING_LEVEL=off）。落点后端＝pi-remote；原因＝唯一 main 写者串行合入，禁止跨后端子派发与竞态写入。
- 显式远端：https://github.com/stickland1101/colab-lab.git（未从租约文件推断）。题面工作目录 /home/collin/colab-lab 在本执行端不存在，实际作业目录 /work/colab-lab/repo；隔离 worktree 位于 /work/colab-lab/m2-credstage/{premise,merged}。
- 前提 main：242770ef88f1472d2200bd9fbc7ff01fa8abdad8（ENOSPC 硬化合入后头；ls-remote 实测一致，无漂移）。
- 候选：fix/bootstrap-credstage-20261207 @ f90aa605ba89b15d6084c22d0a87db7c98380c07。
- 独立复验：verify/bootstrap-credstage-step6-20261207 @ a53b5ae9a411b148e76dea27fa9bb07350fb1b7c，报告裁决 PASS；其前提 main 为 a7833ec，结论不自动平移，本刀按 242770e 重做 M1/M2。

## Seg0 Gate0（凭据与远端头）
- Gate0：mkdir -p ~/.config/git → cp /work/credstage/.git-credentials ~/.config/git/credentials → chmod 600（stat 实测 mode 600）；未打印任何凭据值，未搜索环境变量/服务/日志。
- git ls-remote <显式远端> rc=0，逐字回读：
  242770ef88f1472d2200bd9fbc7ff01fa8abdad8  refs/heads/main
  f90aa605ba89b15d6084c22d0a87db7c98380c07  refs/heads/fix/bootstrap-credstage-20261207
  a53b5ae9a411b148e76dea27fa9bb07350fb1b7c  refs/heads/verify/bootstrap-credstage-step6-20261207
- 三头与题面逐字一致；merge/bootstrap-credstage-20261207 推送前不存在。Gate0 PASS。
## Seg1 M1（试合入 + 合入树四件语义核对）
- 合入分支 merge/bootstrap-credstage-20261207 自前提 main 242770e 切出；`git merge --no-ff --no-edit` 候选 f90aa60 → merge_rc=0（ort 策略，无冲突）。
- 冲突处置：`git diff --name-only --diff-filter=U` → 空（count=0），无需逐文件人工处置，双侧语义原样保留。
- 合入树 vs 第一父 diff 仅 4 文件（+352 行）：harness/colab_templates.py、harness/provider_bootstrap.py、tests/test_bootstrap_credstage.py、reports/bootstrap-credstage-20261207.md；对既有两文件删除行数=0。
- main 侧语义在位：executor_lease 的 disk_guard/ResilientStateWriter 接线、kaggle_lease 的 nonce_dataset_slug_suffix/nonce_dataset_unique/output_dir.rglob("*") 挂载 claim 修复标记、session_backup_cron.sh 的 gzip -9 均保留。
- 语义① fresh HOME 自动 staging + mode 0600：真 git 探针 RESULT_JSON bytes=397、mode=0o600、dst=.../.config/git/credentials，probe_rc=0；V1 假 git 探针 home_has_config_git_before=false、dst_mode=0o600、probe_rc=0。
- 语义② helper=store + ls-remote rc0：fresh HOME 下 .gitconfig 命中 store，真 git `ls-remote <显式远端> HEAD` rc=0（自证 self_rc=0 + 独立复核 verify_ls_remote_rc=0）；假 git 探针 ls_remote_calls=1、只记 rc、SENTINEL stderr 未泄漏。
- 语义③ staging 缺失硬失败 rc3：V1 假 git 探针 error_kind=RuntimeError、staging_missing=true、dst_exists=false、ls_remote_calls=0、probe_rc=3，无静默放行；候选定向单测 test_missing_staging_fails_explicitly 同证。
- 语义④ 既有 bootstrap 无回归：候选定向 9 passed rc=0；回归子集 provider_bootstrap+kaggle_lease+claim+enospc_hardening 125 passed rc=0；bundle 校验/挂载 glob 相关既有代码零删除。
- 合入 commit：e98c07501e3ab801e950ba5d6676ec3947c6eb0b（父 242770e + f90aa60）。
- 合入分支已 push 并 ls-remote 回读：e98c07501e3ab801e950ba5d6676ec3947c6eb0b refs/heads/merge/bootstrap-credstage-20261207（rc=0，与本地一致）。M1 PASS。
## Seg2 M2（双侧全量对账：前提 main vs 合入结果）
- 隔离 worktree：premise @ 242770ef88f1472d2200bd9fbc7ff01fa8abdad8、merged @ e98c07501e3ab801e950ba5d6676ec3947c6eb0b；同机同解释器 Python 3.13.18 / pytest 8.4.2（双侧实测一致）。
- pytest 脱离运行：nohup setsid 后台 `python3 -m pytest tests -q`，按 30s 轮询 .out 日志与 .rc 文件；未注入 sleep/retry、未 Skip、未放宽断言。
- 双侧 rc 原文：premise_rc=1、merged_rc=1。
- 计数原文：
  premise: 25 failed, 1402 passed, 8 skipped in 999.33s (0:16:39)
  merged:  25 failed, 1411 passed, 8 skipped in 1012.85s (0:16:52)
- passed 差 +9 = 候选新增 tests/test_bootstrap_credstage.py 的 9 例；failed/skipped 双侧一致。
- 失败集提取：`grep '^FAILED ' *.out | sed 's/ - .*//' | sort -u` → premise 25 行、merged 25 行。
- 失败集对称差原文：`diff -u premise.failures merged.failures` → （无输出，rc=0）；`comm -23 premise.failures merged.failures` → （空，0 行）；`comm -13 premise.failures merged.failures` → （空，0 行）；symdiff=0+0=0，门禁达成。
## Seg3 M2（共同失败集原文）
- 共同失败集（25 行，双侧逐行相同；摘自 premise.failures == merged.failures，均带 FAILED 前缀）：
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
## Seg4 M2（红项分类 / flake 证伪 / 定向抽查）
- 红项分类（script-error vs test-failure）：22 项 script-error —— 21 项 ModuleNotFoundError: No module named 'mcp_server_colab_exec' + 1 项 optional-deps 断言（test_admin_app.py:811）；3 项 script-error —— HOME=/tmp 与期望 /root 路径断言（test_config.py:78、test_env_report.py:123/135）。双侧同因，非候选引入的 test-failure；本轮 test-failure=0。
- flake 证伪（同 blob 隔离 worktree 固定 3 次复跑，无 sleep/retry/Skip/放宽断言）：红项 test_config defaults rc=1×6（双侧）、红项 admin_app optional-deps rc=1×6（双侧）；绿项 test_enospc_hardening.py::test_disk_guard_enospc_degrades_keeps_old_file_and_recovers rc=0×6（双侧）、test_bootstrap_credstage.py rc=0×3（merged）。红/绿均确定性，非 flake。
- 注：首次绿项选择器沿用旧测试类 DiskWatermarkTest 导致 rc=4（node-id 不存在），已按同 blob 实际 collect 名更正重跑，rc=4 不计入测试失败。
- 定向抽查（合入树 e98c075）：真 git fresh HOME → mode=0o600、helper_store=true、self_rc=0、verify_ls_remote_rc=0、probe_rc=0；V1 present → dst_mode=0o600、helper_store=true、ls_remote_calls=1、ls_rc=0、probe_rc=0；V1 missing → error_kind=RuntimeError、dst_exists=false、ls_remote_calls=0、probe_rc=3。
- 对照（前提树 242770e）：V1 present / missing 均 has_snippet=false、bootstrap_calls_staging=false、probe_rc=2，复现缺口；合入树缺失路径 rc3 与前提 rc2 区分明确。
- 定向测试：候选 9/9 rc=0；既有路径回归子集 125 passed rc=0。M2 PASS。
## Seg5 M3（合入）+ 残余风险与收尾
- M3：push 前 ls-remote main 仍为 242770ef88f1472d2200bd9fbc7ff01fa8abdad8（无漂移）；`git merge-base --is-ancestor 242770e e98c075` → FF_OK；`git push origin e98c075...:refs/heads/main` rc=0（242770e..e98c075 快进）。
- 回读（rc=0）：e98c07501e3ab801e950ba5d6676ec3947c6eb0b refs/heads/main；merge 分支同 SHA；证据分支 fix=f90aa60、verify=a53b5ae9 均保留未删。
- 回滚点（前提 main 全 SHA）：242770ef88f1472d2200bd9fbc7ff01fa8abdad8。
- 报告分段提交：seg0..seg5 每段 append 后 push main 并 ls-remote 回读；本报告为 main 上唯一报告新增文件，未改候选报告/证据分支。
- 残余风险①：候选基座 aad9398 落后前提 main；本次已按 242770e 重做 M1/M2（合并 0 冲突、symdiff=0），复验 V5 对 a7833ec 的结论未假设平移。
- 残余风险②：generic kernel-blocking staging 默认 opt-in 关闭；若验收要求默认自愈属范围差异。
- 残余风险③：ls-remote rc!=0 只记录不抛错（沿用题面「只记 rc」），凭据失效不阻断 bootstrap；Gate0 强校验需另设门禁。
- 残余风险④：双侧全量 rc=1 源于本机缺 mcp_server_colab_exec 与 HOME=/tmp 环境断言，对称差 0；未端到端验证真实 relay sync push 时序，仅用 /work/credstage 暂存副本做 fresh HOME 真 git 自证，未打印任何凭据值。
- 纪律：未部署、未本地打包、未重启生产控制器/容器、未改网关凭据、未打印密钥/token/nonce 明文；只写合入分支与 main 的合入/报告提交。
- 完成标记：BOOTSTRAP-CREDSTAGE-MERGE-DONE
