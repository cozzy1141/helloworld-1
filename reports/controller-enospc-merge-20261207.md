# 控制器 ENOSPC 韧性硬化合入报告（main 合入刀）

- 任务：colab-lab 控制器 ENOSPC 韧性硬化合入；本仓当前唯一 main 写者；只合入、不部署，GHCR 车由监督接力。
- 派发：仅走 pi-remote（本执行端 PI_CODING_AGENT=true、PI_PROVIDER=gptload、PI_REASONING_LEVEL=off）；落点后端 = pi-remote，原因 = 唯一 main 写者串行合入、禁止跨后端子派发与竞态写入。
- 显式远端：https://github.com/stickland1101/colab-lab.git（未从租约文件推断）。
- 工作目录：题面 /home/collin/colab-lab 初始不可见，本执行端新建干净 clone 至该路径后作业；隔离 worktree 位于 /home/collin/colab-lab-m2-worktrees/{premise,merged}。
- 前提 main：a7833ecd60c99b6e43f7f16821721e755b4d8156（session-backup gzip 合入后头；ls-remote 实测一致，无漂移）。
- 候选：fix/controller-enospc-20261207 @ 909f226e4ad5af44d9ce09c412cb8c420b6f581b。
- 复验：verify/controller-enospc-step6-20261207 @ f1edd8fb0570f7f33f035b120a4e30ac1dc4eafd，报告裁决 PASS（V1-V5、symdiff=0、试合 rc=0）；候选基座 aad9398 落后前提 main，结论不自动平移，M1/M2 按前提 main 重做。

## Seg0 Gate0（凭据与远端头）
- Gate0：mkdir -p ~/.config/git → cp /work/credstage/.git-credentials ~/.config/git/credentials → chmod 600（mode 600）；全局 helper 为 store --file ~/.config/git/.git-credentials（同一凭据，0600）；未打印任何凭据值。
- git ls-remote <显式远端> rc=0，逐字回读原文：
  a7833ecd60c99b6e43f7f16821721e755b4d8156	refs/heads/main
  909f226e4ad5af44d9ce09c412cb8c420b6f581b	refs/heads/fix/controller-enospc-20261207
  f1edd8fb0570f7f33f035b120a4e30ac1dc4eafd	refs/heads/verify/controller-enospc-step6-20261207
- 三头与题面逐字一致；merge/controller-enospc-20261207 推送前不存在。Gate0 PASS。

## Seg1 M1（试合入 + 合入树五件语义核对）
- 合入分支：merge/controller-enospc-20261207 自前提 main a7833ec 切出；`git merge --no-ff --no-edit origin/fix/controller-enospc-20261207` → merge_rc=0，`Merge made by the 'ort' strategy.`。
- 冲突：`git diff --name-only --diff-filter=U` → 空（count=0）；唯一重叠文件 harness/kaggle_lease.py 由 ort 自动合并，无需手工处置。
- 双侧语义保留（合并树 vs 第一父 a7833ec 的 diff 仅 9 文件，均为候选引入面）：
  - main 侧 kaggle_lease 挂载修复标记全部在位：DEFAULT_UNIQUE_NONCE_DATASET、nonce_dataset_unique、nonce_dataset_slug_suffix/nonce_dataset_slug、dataset_slug(slot,suffix)、output_dir.rglob("*") claim 匹配、slug_suffix 接线；executor_lease/serve_client/session_backup 等非重叠文件保持 main 原样。
  - 候选侧 disk_guard 接线在位：import disk_guard as dg、ResilientStateWriter（LeaseStore/StartBudget/publish）、atomic_write_json 委托。
- 五件语义核对（合并树实跑/审计）：
  1) 原子写 fsync 与 os.replace 两处注入 ENOSPC：旧文件逐字节不变、tmp 清理（finally: tmp.unlink()）；disk_guard.atomic_write_bytes 覆盖。
  2) ENOSPC 降级内存权威 + 退避序列精确：BACKOFF=[0.5,1,2,4]，tick 不抛、_load 取 memory 权威态、disk_status.degraded=true。
  3) 恢复后补写最新文档：poll() 探测成功把 memory 最新 doc 落盘，intervals 记录 degraded_from/recovered_at/probe_attempts。
  4) offboard/seq 无丢失无重复：provider_status 以内存态差分，降级期 offboard 仅 1 条；survival_log pending seq 幂等，恢复补写无重复。
  5) rotation 契约保留：DiskWatermarkTest::test_write_failure_is_alerted_retried_and_does_not_block_tick 双侧 rc=0；max_retries=0 保留 _atomic_write_json 注入接缝，首失败 disk_write_failed + pending_disk_writes=2，下一 tick 补写。
- 合并树定向测试：`pytest tests/test_enospc_hardening.py -q` → rc=0，5 passed；交叉 `pytest tests/test_kaggle_lease.py tests/test_claim.py + rotation 契约项` → rc=0，107 passed。
- 合入 commit：9bff3c3cefd05d20026a492eb750723830b45923（父 a7833ec + 909f226）。
- 合入分支已 push 并 ls-remote 回读：9bff3c3cefd05d20026a492eb750723830b45923 refs/heads/merge/controller-enospc-20261207（rc=0，与本地一致）。M1 PASS。

## Seg2 M2（双侧全量对账：前提 main vs 合入结果）
- 隔离 worktree：premise @ a7833ec、merged @ 9bff3c3；同机同解释器 Python 3.13.18 / pytest 8.4.2（双侧实测一致）。
- pytest 脱离运行：nohup setsid 后台执行 `python3 -m pytest tests -q`，按 30s 间隔轮询日志与 rc 文件；无真实 sleep/retry 注入、无 Skip/放宽断言。
- 双侧 rc 原文：premise_rc=1、merged_rc=1。
- 计数原文：
  premise: 25 failed, 1397 passed, 8 skipped in 429.10s (0:07:09)
  merged:  25 failed, 1402 passed, 8 skipped in 427.17s (0:07:07)
- passed 差 +5 = 候选新增 tests/test_enospc_hardening.py 的 5 例；failed/skipped 计数双侧一致。
- 失败集提取：`grep '^FAILED ' *.out | sed 's/ - .*//' | sort -u` → premise 25 行、merged 25 行。
- 对称差原文：
  `diff -u premise.failures merged.failures` → （无输出）
  `comm -23 premise.failures merged.failures` → （空）
  `comm -13 premise.failures merged.failures` → （空）
  symdiff = 0 + 0 = 0（门禁 symdiff=0 达成）。

## Seg3 M2（共同失败集原文 / 红项分类 / flake 证伪）
- 共同失败集原文（25 行，双侧逐行相同；摘自 premise.failures == merged.failures）：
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
- 红项分类（script-error vs test-failure）：22 项为 script-error —— ModuleNotFoundError: No module named mcp_server_colab_exec（缺可选依赖/执行端模块）与 test_admin_app optional-deps 断言；3 项为 script-error —— HOME=/tmp 与期望 /root 路径断言（test_config.py:78、test_env_report.py:123/135）。均属本机环境性、双侧同因，非候选引入的 test-failure。
- flake 证伪（同 blob 隔离 worktree 各 3 次复跑，无 sleep/retry/Skip）：红项 test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status → premise rc=1×3、merged rc=1×3（确定性红）；绿项 DiskWatermarkTest::test_write_failure_is_alerted_retried_and_does_not_block_tick → premise rc=0×3、merged rc=0×3（确定性绿）。红/绿均非 flake。

## Seg4 M2 定向抽查 + M3（合入）
- 定向抽查（注入点 `os.replace(dst=state)` 抛 OSError(28)，假时钟/假 sleep，无真实等待）：
  - 合入树 @ 9bff3c3：tick_error=null（tick 不崩）、tick_snapshot.status=active；sleeps_during_enospc=[0.5,1.0,2.0,4.0]（backoff_exact=true，退避推进）；memory_authoritative=true、degraded=true、pending_in_memory=true；旧文件逐字节不变、tmp_files=[]；恢复 poll_recovered=true、recovered_doc_status=active、recovered_latest=true、degraded_after_recovery=false；日志含 disk_guard_degraded errno=28 disk_full=True 与 disk_guard_recovered degraded_s=0.000 probe_attempts=1；intervals 记录完整；sleeps_total 仍 [0.5,1,2,4]（探测无额外等待）。
  - 前提侧 @ a7833ec（对照）：tick_error=OSError errno=28 str=No space left on device（按预期抛错）；sleeps=[]、memory_authoritative=false、recovered_doc_status=starting、recovered_latest=false。
- 定向抽查裁决：合入树满足「不崩 / 退避推进 / 恢复补写最新文档」，前提侧同注入抛错，对照成立。
- M3 合入：push 前 ls-remote main 仍为 a7833ec（无漂移），`git merge-base --is-ancestor a7833ec 9bff3c3` → FF_OK；`git push origin 9bff3c3...:refs/heads/main` → rc=0（a7833ec..9bff3c3 快进）。
- ls-remote 回读 main == 9bff3c3cefd05d20026a492eb750723830b45923（rc=0，与合入 commit 逐字一致）。
- 回滚点（前提 main 全 SHA）：a7833ecd60c99b6e43f7f16821721e755b4d8156。
- 证据分支保留：fix/controller-enospc-20261207、verify/controller-enospc-step6-20261207 未删除；merge/controller-enospc-20261207 保留。

## Seg5 残余风险与收尾
- 残余风险①：11:05 事故根因未完全证实 —— 仅时间相关性与截断 traceback 证据，无磁盘遥测/核心转储；本次为预防性硬化，不宣称已证实根因。
- 残余风险②：降级态仅进程内存权威，恢复前重启会丢未落盘事件（V2 实测 pending 丢失）；建议后续加持久化 pending 队列 / WAL。
- 残余风险③：非 ENOSPC 错误（EACCES/EIO 等）同样走退避降级路径；除 rotation 的 disk_write_failed 告警外，kaggle/claim/provider_status/survival_log 侧无显式 errno 分流告警，建议按 errno 分类。
- 其余已知限制：候选基座 aad9398 落后前提 main，本次已按 a7833ec 复核语义（M1 双侧标记在位、M2 全量 symdiff=0）；双侧全量 rc=1 由本机缺 mcp_server_colab_exec 与 HOME 环境导致，双侧同因。
- 纪律：未部署、未本地打包、未重启生产控制器/容器、未改网关凭据、未打印密钥/token/nonce 明文；只写合入分支与 main 的合入/报告提交；证据分支保留。
- 完成标记：CONTROLLER-ENOSPC-MERGE-DONE
