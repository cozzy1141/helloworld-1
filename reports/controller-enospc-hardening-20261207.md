# 控制器 ENOSPC 韧性硬化（接续完成 · branch-only）

> 前任 conv4047 18:10 Stream-ended 重试耗尽死亡；本分支检查点完整，从 `13c2a31` 接续，不重做已完成部分。

- 分支：`fix/controller-enospc-20261207` @ `13c2a3182942a4b4d55f381daf299541bda713d6`
- 前提 main：`647e54a09af7df7083854e130689b650dfa9d42d`
- 远端（显式）：https://github.com/stickland1101/colab-lab.git
- Gate0：`git ls-remote` 双头 rc=0，main/分支头与上列逐字一致（未从租约文件推断）。凭据 `~/.config/git/credentials` 0600 + `credential.helper=store`。
- 纪律：branch-only，不合入 main、不重启控制器、不推 kernel；长测试脱离运行 + 轮询日志。

## T1 分支现状盘点（接续起点）

已完成（分支已有 7 提交，工作树干净）：

1. `9b430b0` 骨架报告 `reports/controller-enospc-20261207.md`
2. `441279f` 新增 `harness/disk_guard.py`：原子写 tmp+fsync+replace、ENOSPC/EDQUOT 指数退避、降级内存态、只读轮询恢复补写、降级区间记录；时钟/sleep 可注入。
3. `89439c9` `harness/kaggle_lease.py`：LeaseStore/StartBudget/发布走 disk_guard；reconcile 每 tick 调 `survival_log.poll_recovery()`。
4. `4095da1` `harness/claim.py`：NonceStore 写走 disk_guard；锁文件打不开时退化为无锁执行，已确认 consume 内存态不丢。
5. `c47bb6a` `harness/survival_log.py`：ENOSPC 降级 append（内存 pending + seq 索引）、只读轮询补写、`events()` 合并内存态、poll/disk_status API。
6. `a155afd` `harness/rotation_controller.py`：`_atomic_write_json` 委托 disk_guard；控制器状态写走 writer；快照含 `disk_guard` 降级状态。
7. `13c2a31` `harness/provider_status.py`：发布走 writer，降级以内存态为 prev 做事件差分（offboard 不刷屏）；`publish()` 返回 bool。

未完成（本次接续范围）：

- T2：确定性 ENOSPC 注入测试（无 sleep/retry/skip/放宽断言）；证明不崩、状态不损坏、恢复后继续 tick。
- T2b：集成收尾核对（`parent.mkdir` 等仍可能在满盘抛错处；offboard 去重断言）。
- T3：双侧全量 pytest 对账 + 同 blob flake 隔离重跑证伪。
- T4：trial merge rc=0（KA-maint 在飞，正式合入须 rebase 复核）。
- T5：报告定稿（机制 / 改动面 / 证据 / 对账原文 / 残余风险）。

## T2 集成收尾与确定性注入测试（本接续完成）

- 新增 `tests/test_enospc_hardening.py`（5 例，0.73s 全绿）：假时钟/假 sleep 注入，断言退避序列 `[0.5,1,2,4]`；无 sleep/retry/skip/放宽断言。
  1. `disk_guard` 降级期旧文件逐字节不变、tmp 清理、poll 补写 + 降级区间记录。
  2. `NonceStore` 满盘 consume 成功且二次拒绝，恢复后 `used=True` 落盘。
  3. `SurvivalEventLog` pending 事件内存幂等，恢复后按序 flush。
  4. `provider_status` 降级期 offboard 只生成一次，后续 tick 不重发；恢复后文件仅一条 offboard。
  5. `KaggleLeaseController.reconcile` 满盘 tick 不抛、状态文件保持旧版、内存态推进 ACTIVE；恢复 tick 补写且轮询继续。
- 集成收尾：`claim.NonceStore._transaction` / `provider_status.publish_status` 的 `parent.mkdir` 也纳入 ENOSPC 容错（不抛，交给 writer 降级）；同步修正 publish 文档契约。
- 局部验证：`test_enospc_hardening + test_claim + test_kaggle_lease + test_survival_log + test_provider_lifecycle` = 141 passed（29.62s）。

## T4 trial merge 与在飞合入复核

- Trial merge：`git worktree add --detach <tmp> 647e54a` + `git merge --no-edit <branch>` → **rc=0**（merge commit `65ee3b32`），无冲突；仅在临时 worktree 进行，未合入 main、未部署。
- KA-maint 在飞：`origin/merge/ka-maint-20261207` @ `8da4ea188a516699b6c58a0c0dfe71616fc98b96`（`ls-remote` 与本地引用一致）。与本分支 trial merge `--no-commit --no-ff` 同样 rc=0，无 unmerged 路径；但**正式合入仍须 rebase 后复核**。
- 须 rebase 复核的文件（同一 merge-base `aad9398` 之后的主线/在飞改动与本分支相邻）：
  - 主线独有：`harness/executor_lease.py`、`tests/test_executor_lease.py`（若 KA-maint 继续改动同文件，冲突概率最高）；
  - 主线报告：`reports/colab-keepalive-monitor-fix-20261206.md`、`reports/ka-monitor-merge-20261207.md`；
  - KA-maint 独有：`harness/admin_app.py`（读取 `RotationController`/proxy 目标）、`harness/serve_client.py`、`reports/ka-maint-mergeprep-20261207.md`、`tests/test_executor_lease.py`；
  - 本分支侧：`harness/rotation_controller.py`（快照新增 `disk_guard` 字段）、`harness/kaggle_lease.py`、`harness/provider_status.py`、`harness/survival_log.py`。
- 合入纪律：正式合入前按更新后的 main/KA-maint 头 rebase 复核上述文件与双侧全量测试。

### T4 在飞合入状态更新（执行期间观测）

- 任务前提仍固定 `647e54a`（双侧对账与 trial merge 均按该 blob）。执行期间远端 main 前进到 `f68aff00f143ea342402a7339405302ee92e66d3`，本地共享 main worktree 在 `dc74195c`（KA-maint 合入 Segment 文档 + claim dataset mount 合入），非本任务写入。
- 对新远端 main `f68aff0` 再试 merge 本分支 HEAD `ef99a63`：**rc=0、无 unmerged 路径**。正式合入仍须 rebase 到最新 main 后复核：`harness/executor_lease.py`、`tests/test_executor_lease.py`、`harness/admin_app.py`、`harness/serve_client.py` 与本分支的 `harness/rotation_controller.py` / `harness/kaggle_lease.py` / `harness/provider_status.py` / `harness/survival_log.py` 相邻接线。

## T3 双侧全量 pytest 对账（脱离运行 + 轮询日志）

- 落点：pinned main `647e54a09af7df7083854e130689b650dfa9d42d`（独立 detached worktree）vs 分支 `bd390ba`（代码 blob `ef99a63`，此后仅报告提交）。长测试 `nohup` 脱离运行，日志 `/work/colab-lab/_enospc_runs/final-{main,branch}.log`。
- 双侧 rc **原文**：`main_rc=1  25 failed, 1382 passed, 8 skipped in 1137.55s (0:18:57)`；`branch_rc=1  25 failed, 1383 passed, 8 skipped in 742.22s (0:12:22)`。
- 失败集对称差 **原文**：`diff -u final-main.failures final-branch.failures` → **（无输出，两侧各 25 条且逐行相同）**；`comm -23`/`comm -13` 均为空。
- 双侧共同失败集原文（主因为环境缺 `mcp_server_colab_exec`，非本分支改动）：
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
- Flake 证伪：同一 test blob 隔离重跑 `test_write_failure_is_alerted_retried_and_does_not_block_tick`——main 3×rc=0、修复后分支 3×rc=0、旧分支 blob `0fca1e3` 3×rc=1（确定性失败，非 flake）。首轮分支独有失败即该项，根因为 rotation 的 `_atomic_write_json` 注入接缝被 writer 绕过；已改为 `max_retries=0` + 注入接缝 + 下一 tick 只读探测补写，见 `ef99a63`。

## T5 定稿

**机制**：状态写统一走 `disk_guard.ResilientStateWriter`——tmp+fsync+`os.replace` 原子替换、失败清 tmp；ENOSPC/EDQUOT 指数退避 `0.5→1→2→4`（上限 8s，4 次）后降级内存态，不再抛错崩进程；降级期间以内存为权威、只读退避探测，恢复后补写最新文档并记录 `degraded_from/recovered_at/degraded_s/probe_attempts`。offboard 刷屏由两处抑制：`provider_status` 降级时以 writer 内存态做事件差分；`survival_log` 用 seq 索引保证 pending 事件幂等。rotation 保留既有契约：首失败即告警+pending，下一 tick 探测补写，快照回显 `disk_guard` 状态。

**改动面**：`harness/disk_guard.py`（新增）、`claim.py`、`kaggle_lease.py`、`provider_status.py`、`rotation_controller.py`、`survival_log.py`、`tests/test_enospc_hardening.py`（新增）、本报告。分支终点 `5b401f9`（`bd390ba`/`ef99a63` 为代码与对账 blob）。

**测试证据**：5 例确定性注入测试 0.73s 全绿（假时钟/假 sleep、精确断言退避序列、无真实 sleep/retry/skip）；局部 253 passed；双侧全量 rc 与失败集对称差原文见 T3（两侧各 25 条共同失败，对称差为空）；flake 同 blob 隔离重跑证伪见 T3。

**残余风险（如实标注）**：① 11:05 事故根因**未完全证实**——仅有 ENOSPC 时间相关性与 traceback 截断证据，无磁盘遥测/核心转储证明因果，本次为预防性硬化；② 降级态仅进程内存，若控制器在恢复前重启，未落盘事件仍会丢失；③ writer 对所有 `OSError` 一视同仁降级，非 ENOSPC 故障（权限/IO）可能被静默吞掉，仅 rotation 侧有 `disk_write_failed` 告警；④ 满盘持续期间探测仍会按退避产生告警日志；⑤ 双侧全量 rc=1 源于环境缺 `mcp_server_colab_exec`（两侧相同），非本分支引入；⑥ 执行期间 main 已前进，正式合入必须 rebase 并按 T4 清单复核。

**派发与落点**：本轮无跨后端派发（派发纪律：只走 pi-remote）；实际落点后端为本 pi 会话工作区 `/work/colab-lab/wt-enospc-20261207`，长测试 nohup 脱离 + 轮询日志，推送均经显式远端 origin。未合入 main、未部署、未重启控制器、未推 kernel。

CONTROLLER-ENOSPC-HARDENING-DONE
