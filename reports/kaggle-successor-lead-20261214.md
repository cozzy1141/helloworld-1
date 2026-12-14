# Kaggle successor lead time 缺口与 successor_failed 去重（2026-12-14）

- 分支：`fix/kaggle-successor-lead-20261214`（基于 `beta` @ `259b511`，以 `git ls-remote` 现场为准；只推分支，不合 beta/main、不部署）
- marker：`KAGGLE-SUCCESSOR-LEAD-20261214-DONE`
- 隔离工作树：`/work/colab-kaggle-lead-b4002ce8/`；会话临时目录：`/tmp/lane-kaggle-lead/`
- lane inbox：`~/.local/state/bridge/lane-inbox/kaggle-successor-lead-20261214/`

## 0. Gate0 与 clone 证据

- `hostname=0bc417d8a2aa`（≠ 控制面 `hcss-ecs-47d5`）。12 位 hex 主机名**不单独作为沙箱证据**；正向证据是 `/work` 存在且可写、隔离目录可创建、`df /work` 可用 **105G**（> 20G 拒绝线）。
- 全程用 staged 凭据：`git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials'`；凭据文件 0600 在位，未打印、未复制、未入库。
- clone：`git clone --filter=tree:0 --single-branch --branch beta --no-tags https://github.com/stickland1101/colab-lab /work/colab-kaggle-lead-b4002ce8`；`remote.origin.fetch=+refs/heads/beta:refs/remotes/origin/beta`，无懒取回全量比对。
- clone 时 `ls-remote`：`beta=259b5110568aa817f4b0261dec88ea927597b499`；本地 HEAD 与 `origin/beta` 一致。
- 最终 push 前复核：`origin/beta` 已前进到 `f2c9a496ae7f7ff617a57c082adc0cf38c59b614`（仅合并 `fix/colab-gitcred-envfile-20261214 @6cebd8b`，与本分支改动文件无重叠）。本分支仍以审计时基线 `259b511` 开出，留 merge lane 正常 merge/rebase；不把无关 gitcred 提交混进本分支。

## 1. 缺口审计：lead 已合 beta，本 lane 不重复实现

### 1.1 已存在的 lead 实现（beta @ 259b511）

`harness/kaggle_lease.py` 已包含 2026-12-13 的 lead 修复（commit `d63b28d`，经 merge `198cbe3` 进入 beta）：

- `SUCCESSOR_LEAD_MIN_S = DEFAULT_SUCCESSOR_LEAD_S = 6h`，配置低于 6h 被 `clamp_successor_lead_s()` 夹回 6h；
- 自适应：`lead = max(配置值, 6h 下限, 近 7 天实测 queue_latency 的 p95 + margin)`，样本 <3 时回落到配置/下限（`adaptive_successor_lead_s()`）；
- `_start_lead_successors()`：active 且 `expires-now <= lead` 时提前 push，同槽已有 live successor 去重，受 `max_concurrent`/starts 预算/每 tick 最多 1 个 push 约束；
- `_alert_lead_short()`：active、`expires-now < lead`、同槽无 starting/ready 后继且推不出去时打 `ALERT successor_lead_short`，同槽每小时一条（状态持久化）。

推导（不写死魔法数）：queue 估计直接取状态文件里近 7 天成功启动租约的 `queue_latency_s`；lead 下限 6h 对应本批观测 p95≈5h + 1h 启动余量；实测 p95=5.4h 时 `max(6h, 5.4h+15min)=6h`，即 `expires-6h` 触发。仓内 `successor_lead_margin_s=900`；若运维要求严格 `p95+1h`，把该配置设为 `3600` 即可（代码已支持，不需要改代码；本 lane 未改任何生产配置）。

### 1.2 与错峰分支的关系（不重复实现）

- `fix/kaggle-slot-stagger-20261214` @ `25c9740` 在 `origin/beta` **尚未合入**（push 时最终复核 beta=`f2c9a49`，其两个提交均为 gitcred 修复，不含 stagger；另有本地 merge `caaf19d` 未推）。
- 错峰分支不改变 lead 公式；它新增相位闸，把「同 tick 整批提交」改成每相位最多一个 push，并会对 `_start_lead_successors()` 的 push 做相位节流。
- 两者是互补关系：**lead 解决“排队 5h 需要提前 6h 推”，错峰解决“5 张票被同批 active 占满，lead 无票可推”**。因此本 lane 只做缺口部分，不复制相位/错峰逻辑；后续 merge lane 合并错峰时，需以错峰分支的 lead 相位断言为准（它会把 lead 推送推迟到下一相位，但不会丢失）。

## 2. 本 lane 的代码缺口与修复：successor_failed 对同一 lost 租约只报一次

### 2.1 问题

`rotation.plan()` 每 tick 都从租约列表里选出 `latest_failed_warm()` 并产出 `successor_failed`。lost 租约会在存储里保留约 12h，而控制器只有 `ALERT_REPEAT_WINDOW_S=900s` 的限频窗口；窗口一过，同一条已 lost 租约又会被报一次，实测 12h 内 8 次。保留 900s 窗口只能压住短时刷屏，不能表达“这条租约已经报过”。

### 2.2 修复

- `rotation.Alert` 增加可选结构化字段 `lease_id/status`（默认空，向后兼容）；`successor_failed` 产出时带上租约 id 与终态。
- `rotation_controller` 新增持久化游标 `terminal_alerts`（`kind:lease_id -> {at,status,message}`）：
  - 同一 `successor_failed` 租约首次真正落库后，后续无论过多少个 900s 窗口、控制器是否重启，都不再追加告警，只累计 `alert_suppressed` 计数；
  - 不同 lost 租约仍是不同根因，各自保留首条；
  - 900s 同因限频保留，避免同一 tick 多槽/新失败集中刷屏；
  - 游标保留 7 天、最多 512 条，状态文件不会无限增长。
- 未改生产配置、未部署、未触碰凭据。

## 3. 回测

### 3.1 新增/相关用例

| 覆盖点 | 用例 |
|---|---|
| lead 48h 时序不空窗 | `tests/test_kaggle_lease.py::test_lead_time_keeps_a_worker_active_through_48h`（queue=5.4h、lead=6h，48h 内每 tick 至少 1 个 active） |
| lead 触发时点/同槽去重/缺口告警（既有） | `test_lead_successor_pushed_six_hours_before_expiry`、`test_lead_successor_not_repeated_when_slot_already_has_starting_successor`、`test_lead_alert_fires_once_per_slot_per_hour`、`test_lead_push_respects_starts_budget` |
| 已 lost 租约只报一次（跨窗口/重启） | `tests/test_rotation_l2fix3.py::AlertIntegrityTest::test_lost_lease_successor_failed_alerted_only_once_forever` |
| plan→控制器端到端同 lost 租约不重报 | `tests/test_rotation_reachability.py::SuccessorAlertRateLimitTest::test_same_lost_warm_alerted_once_even_after_repeat_window` |

### 3.2 结果

- 相关回归（current）：`481 passed, 8 subtests passed`（`test_kaggle_lease`、`test_rotation*`、`test_rotation_controller`、`test_rotation_dual_lease`）。
- 追加相关回归（current）：`226 passed`（`test_rotation_executor_events/l2fix4/portfix/proxy_target/rescue/tiers`、`test_admin_ensure_rotation_gate`、`test_admin_lease_routes`、`test_admin_leased_pools`、`test_sentinel`、`test_parallel_pool`、`test_pool_scaleout_optimizations`）。
- 全仓对照（排除 baseline 同样挂起的 `tests/test_snt2_hazard_estimator.py`，两边同命令 `--timeout=60`）：
  - baseline `259b511`：`27 failed, 2007 passed, 8 skipped, 68 subtests passed`（18:13）
  - 本分支：`27 failed, 2010 passed, 8 skipped, 68 subtests passed`（15:39）
  - 失败集合逐条相同（27/27），无新增失败；多出的 3 passed 即本 lane 新增用例。失败均为环境缺依赖（`ModuleNotFoundError: mcp_server_colab_exec` 等），与改动文件无关。
- `tests/test_snt2_hazard_estimator.py` 在 baseline 与分支上单独运行均 >300s 不结束（pre-existing hang），因此两边一致排除；本 lane 未触碰该文件。

## 4. 明晨 06:00–06:25 到期批判断（部署由 supervisor，本 lane 不部署）

当前检查时间约 22:18（CST，2026-12-14），距 06:00–06:25 到期约 7.7h；lead 的 6h 窗口在 00:00–00:25 才打开。

**只部署本 lane（lead 机制已在 beta）仍不一定来得及**：5 个槽若此刻全部处于 live（active/starting，含 QUEUED），`max_concurrent=5` 已占满，`_start_lead_successors()` 会在 00:00 打 `ALERT successor_lead_short reason=at_max_concurrent`，**没有空闲票可提前 push**。lead 只能保证“有票时提前 6h”，不能凭空造票。

可行条件（任一）：

1. **同时部署错峰分支** `fix/kaggle-slot-stagger-20261214`：其 `_desync_synchronized_slots()` 会在无会话空闲槽上提前 drain，逐步腾票；相位闸也让后续不再整批占满。这是本问题的对口修复；本 lane 不重复实现。
2. 运维在 00:00 前把 `max_concurrent` 临时提高（如 6）或把同时在服务的 active 压到 ≤4（留 1 张 in-flight successor 票）。属于运维决策，本 lane 不改生产配置。

时间上：若 00:00–00:36 之间能真正 push（有票；00:36 是 06:00 槽按 p95 5.4h 反推的最晚 push 线），按实测 queue p95 5.4h，06:00 前可就绪；若拖到 00:36 之后才 push，最早一槽已来不及。若错峰 desync 能在 00:00 前腾出票，则 06:00–06:25 批可接上；否则明晨批仍会出现数小时空窗，不能只靠本 lane 的告警去重解决。

## 5. 结算

- 分支：`fix/kaggle-successor-lead-20261214`（分支头见 push 后 `git rev-parse`）
- 改动：`harness/rotation.py`、`harness/rotation_controller.py`、3 个测试文件、本报告
- 未合 beta/main、未部署、未跑 Kaggle kernel、未改生产配置/凭据
- marker：`KAGGLE-SUCCESSOR-LEAD-20261214-DONE`
