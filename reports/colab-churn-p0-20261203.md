# COLAB-CHURN-P0 修复报告（2026-12-03）

status: DONE（仅分支，未合 main、未部署、未改生产配置、未重启容器）

分支：

- colab-lab: `fix/colab-churn-p0-20261203`
- bridge:    `fix/colab-churn-p0-20261203`

复现基线（改动前）：

- `python3 -m pytest tests/test_rotation.py tests/test_rotation_controller.py tests/test_executor_lease.py -q`
  → 224 passed
- `go test ./internal/sched/...` → ok

## 结论摘要

| 项 | 状态 | 关键落点 |
| --- | --- | --- |
| P0-1 短命熔断 + 指数退避 + 全局创建速率上限 | 完成 | `harness/rotation.py:94-130,280,1063`；`harness/rotation_controller.py:2112,2769,4038` |
| P0-2 预算全路径执行（pool/warm/active） | 完成 | `rotation.py:838`；`rotation_controller.py:3691` |
| P0-3 恢复只查不建 | 完成 | `harness/executor_lease.py:343,1915` |
| P0-4 workspace sync 生存门控 | 完成 | `executor_lease.py:270,1292,1509,1537` |
| P0-5 准入打分反转 | 完成 | `bridge/internal/sched/colab_pool.go:479-540` |
| 观测补齐 | 完成 | `executor_lease.py:443-465` |

## P0-1 短命熔断（colab-lab）

问题：账号死后 120s 就重新可选中，实际在“死了就换号、换号又死”之间循环，
一小时能创建十几次 runtime。

改动：

1. `rotation.py`
   - 常量：`SHORT_LIVED_S=900`、`SHORT_LIVED_BACKOFF_S=(120,600,1800,7200)`、
     `SHORT_LIVED_REST_MIN_S=7200`、`SHORT_LIVED_TRIP_COUNT=3`、
     `DEFAULT_MAX_CREATES_PER_HOUR=8`。
   - `short_lived_backoff(failures)`：第 1/2 次 120/600s，第 3 次起 1800s
     但钳到 ≥7200s（即 3 连短命后必须休整 2 小时）。
   - `is_short_lived(lifetime_s)`：寿命未知/非有限/≤0 一律按短命处理，
     保守优先。
   - `RotationConfig.max_creates_per_hour`（默认 8，0 = 关闭）。
   - `_apply_create_rate_limit()` 在 plan 末尾执行：超出 allowance 时只丢
     非 `role=active` 的 `CreateLease`（active 接班 = 故障转移，必须放行），
     追加 `Alert("create_rate_limited", ...)`；`plan()` 增加
     `creates_last_hour` 参数，原逻辑改名 `_plan_impl()`。
2. `rotation_controller.py`
   - 状态新增 `short_lived_backoff`（failures / until / last_lease /
     lifetime_s），与 `death_backoff` 同时落盘（`_write_state`）。
   - `_update_bringup_backoff()`：死亡时算寿命，短命则累加 failures 并套
     升级退避，日志
     `rotation short-lived death account=… lifetime_s=… failures=… rest_s=…`，
     并 `_record_alert("short_lived_death")`；长命死亡回到 120s 并清空短命
     计数；READY 时与 `_death_backoff` 一起清空。
   - `_creates_last_hour(now, rows)` 统计 `created ∈ [-60s, 3600s]` 的租约，
     注入 `rot.plan(...)` 与 `_capacity` 快照（`creates_last_hour` /
     `max_creates_per_hour` 也进 `snapshot()` 与配置 echo）。

测试（`tests/test_rotation.py::ChurnP0Test`、
`tests/test_rotation_controller.py::ChurnP0ControllerTest`）：

- 退避曲线 120/600/≥7200，`is_short_lived(None)=True`；
- 达上限时 warm 创建被丢且出现 `create_rate_limited`，同轮 active 接班
  仍放行；
- used=7/cap=8 仍放行 1 条（边界不误杀）；
- 控制器 3 连短命延迟 120/600/≥7200，且 `short_lived_backoff` 落盘
  failures=3；长命死亡清零计数并回到 120s；
- `_creates_last_hour` 正确忽略越界/非法 `created`。

## P0-2 预算全路径（colab-lab）

问题：预算只在一部分路径检查，pool 补位 / warm 创建可能绕开预算。

改动：

- `rotation.py::budget_exhausted_reason(usage, budget, cfg)` 统一返回
  `"预算不足：24h 启动次数已达上限"` 或
  `"预算不足（24h/7d 可服务时长不够）"`；`_eligibility()` 与
  `_granted_window()` 共用同一判定。
- `rotation_controller.py::_budget_block_reason()` + `_execute_one()` 在
  执行 `CreateLease` 前再查一次预算（防御 plan 层竞态/漏判）：拦下即
  `rotation create blocked by budget …` 日志 + `budget_blocked` 告警，
  不执行创建。

测试：

- `test_budget_exhausted_account_is_not_selected_for_pool_refill`：
  pool 成员死亡、唯一可用账号 24h 启动次数打顶 → 本轮无 `CreateLease`，
  出现 `pool_replace_no_account`，候选行 reason 含“预算”。
- `test_budget_exhausted_hours_blocks_pool_refill`：24h / 7d 时长打顶
  同样被 `budget_exhausted_reason` 拦住。
- `test_execute_create_blocked_by_budget`：直接投喂 `CreateLease` 给执行层，
  预算打顶账号不产生任何 `create` 调用，并留下 `budget_blocked` 告警
  （证明不依赖 plan 层过滤）。

## P0-3 恢复只查不建（colab-lab）

问题：进程重启后的恢复走 POST allocate，等于把“管理员重启”变成再开一条
runtime，旧 runtime 仍占着账号 slot —— churn 的直接来源。

改动（`harness/executor_lease.py`）：

- 新增 `default_allocate_existing(token, accelerator, notebook_hash, *,
  endpoint, timeout=20)`：只读 `GET /tun/m/assignments?authuser=0`
  （Bearer token，剥 `)]}'` XSSI 前缀），仅在 endpoint 与记录一致时返回
  该分配（`reused=True`），否则 `{}`；HTTP 非 200 抛
  `assign 只读查询失败：HTTP …`。
- `LeaseManager.__init__` 新增可注入 `allocate_existing`。
- `_recover()` 改为调用 `allocate_existing(endpoint=want_endpoint)`；
  无分配或 endpoint 不一致 → 直接 `lost`，不再新建；删除了恢复分支里
  因“新建出来的 endpoint”而做的 unassign。

测试（`tests/test_executor_lease.py`）：

- `test_restore_active_same_runtime_probes_and_recovers`：断言
  `allocate_calls == []`（无创建）、`allocate_existing` 收到正确
  token/account/notebook_hash/endpoint，keepalive 正常拉起。
- `test_restore_endpoint_changed_marks_lost`：endpoint 不一致 → lost，
  且 `allocate_calls == []`、`sessions == 0`、`unassigns == []`。
- 新增 `test_recover_without_existing_assignment_marks_lost_no_create`：
  assignments 里没有该 endpoint → lost，全程零创建。
- 既有 `test_restore_dead_serve_marks_lost` 等继续通过。

## P0-4 workspace sync 生存门控（colab-lab）

问题：bootstrap 完立刻上传整个工作区，租约往往几十秒后就死掉，上传纯属
浪费，还会放大启动期网络抖动。

改动（`harness/executor_lease.py`）：

- `LeaseConfig.sync_min_age_s = 900`。
- `sync_workspace()` 先取记录并过 `_sync_gate()`：仅 `role=active` 且年龄
  （`started`，缺失回退 `created`）≥ `sync_min_age_s` 才同步；否则记
  `workspace_sync_skip lease_id=… role=… reason=…` 并返回 False。
- bootstrap 只有年龄已达标才 spawn 同步；否则由 monitor 每轮
  `_maybe_deferred_workspace_sync()` 补查，租约活到门槛后自动补同步
  （`_syncing` 去重，`workspace_synced_at` 防重复上传）。
- 上传每 20 片打 `workspace_sync_progress … chunks/sent_bytes/total_b64`；
  成功后写回 `workspace_synced_at`；工作线程异常记
  `workspace_sync_failed … stage=worker`，不影响租约本身。

测试：

- `test_sync_skips_warm_and_pool_leases`（role=warm 跳过、无上传 exec）；
- `test_sync_skips_young_active_lease`（年轻 active 跳过，日志含 age=）；
- `test_sync_runs_for_old_active_lease`（started 前移 900s 后成功上传）；
- `test_sync_logs_progress_every_20_chunks`（chunks=20 进度日志）；
- 既有分片上传/失败不破坏租约测试继续通过（显式 `sync_min_age_s=0`）。

## P0-5 准入打分反转（bridge）

问题：`poolScore = free/(1+load_per_cpu)` 只看“空闲+低负载”，刚建好、
还没接过会话的新租约得分最高 → 新任务优先派给最可能被回收的 runtime。

改动（`internal/sched/colab_pool.go`、`decide.go`、`preflight.go`）：

- `Candidate.LeaseStarted`（租约 bootstrap READY 的 unix 秒；0=未知），
  `leaseCandidate()` 从租约文件 `started` 填充。
- `poolScore()` = 原公式 × `leasePreference()`：
  - 已有会话 `Sessions>0`：×1.05；
  - 年龄 ≥900s：×1.15；
  - 年龄 <900s 且无会话：×0.8（空闲新租约降权）；
  - 年龄未知：×1.0（不能让旧文件缺字段被误判成新租约）。
- 准入阈值、拒绝码、打分字典序 tie-break 全部不变；新增
  `poolScoreAt(c, inflight, now)` 便于确定性测试，`poolScore` 只是用
  `time.Now()` 包装。

测试：

- 新增 `TestPoolScorePrefersStableAndBusyLeases`：fresh idle（×0.8）<
  stable idle（×1.15）< stable busy（×1.15×1.05），未知年龄不调整。
- 更新 `TestPoolScore` 三处期望值（8/1.1×1.05≈7.64、6/1.1×1.05≈5.73、
  5/1.1×1.05≈4.77）。

## 观测补齐（colab-lab）

`_RefreshingKeepalive._run()`：

- 200 → 非 200：`lease keepalive unhealthy … status=…`（warning）；
- 连续失败到 3 次：`lease keepalive failing … failures=3`（warning，
  只打一次，避免每 30s 刷屏）；
- 恢复：`lease keepalive recovered … failures_before=…`（info）；
- 探活成功每 10 次一条 `lease_probe_ok lease_id=… account=… successes=…`。

## 验收输出

colab-lab（改动后）：

```
$ python3 -m pytest tests/test_rotation.py tests/test_rotation_controller.py \
      tests/test_rotation_l2fix3.py tests/test_executor_lease.py -q
293 passed in 22.71s
```

bridge：

```
$ export PATH=$HOME/.local/go/bin:$PATH
$ go test ./internal/sched/... ./internal/preflight/...
ok  github.com/stickland1101/bridge/internal/sched     6.957s
ok  github.com/stickland1101/bridge/internal/preflight 12.625s
```

`go test ./...` 全量：除 `internal/server` 一次超时类 flaky（session
断开时序，与本次改动无关；单独 `go test -count=1 ./internal/server/`
→ ok 59.958s）外全部 ok。该包本次未改动。

推送校验：

```
$ git ls-remote origin refs/heads/fix/colab-churn-p0-20261203
colab-lab: 功能提交 e17a6f05cb75ba6f187818853523aa404d6e4cbd（之后仅报告文档提交；tip 以 ls-remote 为准）
bridge:    ce8dd66d00a4b424665dcff559e94f2f42dfd574
```

## 未做 / 边界

1. 未合并 main、未部署、未重启容器、未改生产配置——按要求只动分支。
2. 未做线上真实 churn 观测对照（需要部署后按
   `create_rate_limited` / `short_lived_death` / `budget_blocked` /
   `workspace_sync_skip` 日志统计）。
3. P0-5 只改排序不改阈值：如果某类租约长期只有 fresh idle，仍会被派发，
   只是排在稳定租约之后。
4. `_eligibility` 对“当前 active 租约占用的账号”仍复用旧文案
   `当前 active，跳过`，行为正确但文案不精确，未在本次改动。
5. 短命退避状态在首次上线时为空，需要跑一段时间才能形成 3 连升级；
   状态文件兼容旧格式（缺 `short_lived_backoff` 按空处理）。
6. bridge `internal/server` 存在与本次无关的既有时序 flaky，未修。