# 轮转兜底 rescue（last resort）— 2026-11-26

分支：`colab-lab-fallback-rescue-20261126`（从 `main` @ `2244b3c` 切出）
本地提交：`bc09af8`。**推送受阻**：Colab runtime 上没有 GitHub 凭据，
`git push -u origin colab-lab-fallback-rescue-20261126` 报
`fatal: could not read Username for 'https://github.com'`；需要带 token 的 remote
或已认证的凭据后重推（代码/测试/报告均已提交到本地分支）。
改动文件：`harness/rotation.py`、`harness/rotation_controller.py`、
`tests/test_rotation.py`、`tests/test_rotation_controller.py`、本报告。
未改动 workspace sync、Dockerfile、预算逻辑；未合 main、未部署、未重启容器。

## 1. 触发条件

在 `rotation.plan()` 的“active 临期但没有可拉起的 warm”分支里发出新 Action
`FallbackRescue(lease_id, backend)`，条件全部满足才触发：

1. `enabled=true`（`enabled=false` 时仍是 dry-run：只在 plan/状态里看到动作，不执行）；
2. 存在 holding 的 `role=active` 租约，`expires_at - now <= lead_s`（即剩余寿命不足 lead，
   包含已过期但还没断的租约）；
3. `_pick_warm()` 为空：没有任何 `STARTING` / `ACTIVE` 的 warm（`STOPPING`/`FAILED` 不算）；
4. 本轮 `pick_account()` 返回 `None`（已排除 active 账号和失败的 warm 账号），即当前这轮
   拿不到可用账号——不需要额外累计“连续失败次数”；
5. 该 lease id 不在控制器的已抢救集合里。

触发后动作与原有 `Alert("no_successor")` 一起进入 `plan.actions`，`reason` 保持
`"no successor account"`（兼容既有日志/测试）。不会产生 `StopLease`、`CreateLease`
或代理切换动作。

**阈值配置**：直接复用 `rotation.json` 的 `lead_s`（默认 3600 秒），不新增配置字段。
改 `lead_s` 会同时改变 warm 的提前拉起点和兜底抢救点。

## 2. 执行与 best-effort

控制器 `_execute_one()` 新增 `FallbackRescue` 分支 → `_rescue_lease(trigger="fallback")`：
复用 `admin_app.py` 已接好的 `pre_stop_rescue` 回调（即
`rotation_rescue.make_pre_stop_rescue` → `bridge sync pull`），把旧 runtime 的
`/work/<repo>` 工作区拉到 `<state>/rescue/<UTC 时间戳>/<repo>/`，不覆盖控制面现有目录。

安全边界：

* 回调异常 → `_record_alert("rescue_failed", ...)` 后正常返回；回调内部还有整体
  `try/except`，并自带 `DEFAULT_RESCUE_TIMEOUT_S=120s` 总超时；
* 没有回调 / 没有 backend 快照 → 沿用 `rescue_skip ... reason=no-rescue-provider|no-backend`
  格式的 INFO 日志；重复抢救 → `rescue_skip ... reason=already-rescued`；
* 实际每个仓库的拉取结果仍由 `rotation_rescue` 打 `rescue_ok` / `rescue_failed` /
  `rescue_skip` 日志；
* `_execute()` 原有的 per-action try/except 再包一层：任何异常都不会拖垮 tick，
  也不会阻塞后续轮转/Stop。

## 3. 幂等机制

状态文件 `<state>/rotation.json` 新增 `rescued_leases` 数组（lease id 列表）；
控制器启动时由 `_load_state()` 读回集合，`tick()` 把集合传给 `plan()`，
`_rescue_lease()` 在调用回调**之前**把 lease id 加入集合（失败也算抢救过，
避免每 30 秒重试一次 120 秒的昂贵操作），tick 末尾 `_write_state()` 落盘。
这是选中的方案：不依赖 rescue 目录内容，进程重启也保持幂等，实现最简单可靠。

兜底与原有 Stop 前抢救共用同一集合：如果兜底已经拉过这个租约，后来 warm 就绪、
正常 handoff 走到 `StopLease` 时会打 `rescue_skip ... reason=already-rescued` 并跳过，
保证“同一租约只抢救一次”。代价是兜底之后那一小时内的新改动不会再拉一次——
这是按“只抢救一次”的要求做的取舍。

## 4. 测试结果

命令（在 Colab runtime 的分支工作树执行）：

```
python3 -m pytest -q tests/test_rotation.py tests/test_rotation_controller.py tests/test_rotation_rescue.py
```

结果：

```
........................................................................ [ 91%]
.......                                                                  [ 100%]
79 passed in 1.31s
```

新增测试：

* `tests/test_rotation.py::RotationPlanTest::test_no_warm_no_account_near_expiry_emits_fallback_rescue`
  —— 无 warm、账号预算耗尽、剩余 3500s < lead 3600s 时 plan 发出 `FallbackRescue`
  （且传入已抢救集合后不再发）；
* `tests/test_rotation.py::RotationPlanTest::test_fallback_threshold_follows_lead_s`
  —— 复用 `lead_s` 的阈值：把 lead 调小后不再触发；
* `tests/test_rotation_controller.py::ControllerTest::test_fallback_rescue_runs_once_and_survives_restart`
  —— 第一次 tick 调用 rescue、落盘 `rescued_leases`，第二 tick 与新控制器均不重复；
* `tests/test_rotation_controller.py::ControllerTest::test_fallback_rescue_failure_only_alerts_and_keeps_active`
  —— 回调抛异常只留 `rescue_failed` 告警，租约不停、下一 tick 不重跑；
* `tests/test_rotation_controller.py::ControllerTest::test_fallback_rescue_skips_later_pre_stop_rescue_for_same_lease`
  —— 兜底后 Stop 路径不再重复抢救。

全量 `pytest tests/` 在共享 runtime 上跑到 `test_colab_proxy` 时超时（当时还有其它会话
并行跑测试），未作为本次验收依据；以上三个 rotation 相关测试文件全绿。
`python3 -m py_compile` 对四个改动文件通过。

## 5. 下次轮转怎么验证它真的跑了

假设再次出现“预算全耗尽 → `no_successor` → 旧租约临期”。默认状态目录是
`~/.local/state/colab-lab`（若设置了 `COLAB_LAB_STATE` 则以其为准）：

1. 看轮转日志（默认 `<state>/logs/rotation.jsonl`）：

   ```
   grep -E 'action=FallbackRescue|rescue_ok|rescue_failed|rescue_skip' <state>/logs/rotation.jsonl | tail -50
   ```

   应先有 `rotation action=FallbackRescue lease_id=<旧租约> backend=colab-X ...`，
   随后有同一 `lease_id` 的 `rescue_ok ... repo=<repo>`（每个仓库一行）；
   失败时是 `rescue_failed ...`，缺提供方时是 `rescue_skip ... reason=...`。
   下一轮不应再出现相同 lease 的 `action=FallbackRescue`。

2. 看状态文件 `<state>/rotation.json`：

   ```
   jq '{last_plan: .last_plan.actions, rescued_leases, action_history: .action_history[-5:]}' <state>/rotation.json
   ```

   `last_plan.actions` 在触发轮包含 `FallbackRescue`，`rescued_leases` 包含旧租约 id；
   后续 tick 不再包含该 Action。旧告警里还会有 `no_successor`。

3. 看抢救落点（`<state>/rescue/<UTC 时间戳>/<repo>/`）：

   ```
   find <state>/rescue -maxdepth 3 -type d | tail -20
   ```

   应出现一个新的 UTC 时间戳目录，里面有预期仓库的工作区；旧时间戳目录保持不变。

4. 确认没有副作用：同一时段 `action_history` 里不应有该租约的 `StopLease` /
   `CreateLease`，代理 target 不变。
