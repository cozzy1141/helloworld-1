# GITCRED-DEAD-LEASE-20261218：retired/404 租约的 gitcred 熔断与退避

- marker：`GITCRED-DEAD-LEASE-DONE`
- 分支：`fix/gitcred-dead-lease-20261218`（基于 `main` @ `aefb18c`；代码 checkpoint `592280f`）
- 隔离工作树：`/tmp/lane-gitcred-dead-95991/repo/`（exact-repo：仅 colab-lab）
- 现场：lease `94e8e5f3577f` 于 2026-12-17 23:31 retired 后，`gitcred_capability_failed`
  与 `gitcred_staging_scrub_failed` 各 116 次/80min、近 1h 各 82 次。

## 0. Gate0

- `hostname=f5d503d1d7cd`（≠ 控制面 `hcss-ecs-47d5`），`/work` 存在 → PASS。
- `insteadOf` 已由环境自动注入（`https://github.com/` → cred 代理），HOME 的
  `credential.helper` 保持原值；未读取/回显任何 token。
- `git clone https://github.com/stickland1101/colab-lab.git` 成功，HEAD `aefb18c`。

## 1. 根因（调用方文件:行）

1. `harness/rotation_controller.py:5102 _retry_blocked_staging` 每 tick 复审
   `_staging_blocked` / `_reach_blocked`，只记住 `backend → lease_id`，不核对租约
   是否已经 retired/lost。
2. 复审走 `_successor_dispatch_gate`（同文件 `:5055`）→
   `_ensure_takeover_staging` → `LeaseManager.ensure_lease_staging`
   （`harness/executor_lease.py`）→ `prepare_lane_dispatch` →
   `_inject_gitcred_capability`（`:4552` 附近）。
3. 死 kernel 对注入返回 WS404；失败路径再调
   `_scrub_gitcred_after_capability_failure` → `scrub_gitcred_staging`，第二次
   WS404。旧日志限频只按错误文本去重，scrub 失败更是每次直写 warning，于是
   同一租约 80 分钟刷出 116×2 条。

## 2. FAIL_TO_PASS（修前失败原文）

命令：`python3 -m pytest -q tests/test_gitcred_dead_lease_20261218.py`

修前：`5 failed, 1 passed`。关键断言原文：

```
GitCredDeadLeaseManagerTest.test_retired_lease_makes_no_remote_gitcred_calls
  self.assertFalse(self._inject())
E AssertionError: True is not false

GitCredDeadLeaseManagerTest.test_404_backoff_suppresses_same_kernel_then_recovers
  self.assertEqual(len(self.remote), 1)
E AssertionError: 2 != 1

RotationDeadStagingRetryTest.test_retry_blocked_staging_drops_lost_lease
  self.assertEqual(mgr.calls, [], "lost 租约不得再进 staging/gitcred 复审")
E AssertionError: Lists differ: [('ensure_lease_staging', 'L2')] != []
```

修后同一命令：`6 passed`。

## 3. 修法（单机制）

- `harness/executor_lease.py:4274 _gitcred_remote_skip`：注入/scrub 前的统一状态门。
  - 租约记录存在且状态不是 active/starting（scrub 额外允许 stopping）→
    `lease_terminal:<status>`，零远端请求；同租约只记一条 warning。
  - 同一 `(lease_id, kernel_id)` 已有 404/kernel-missing 证据 → 指数退避
    `300s → 600s → … → 1800s`（`GITCRED_DEAD_BACKOFF_*`），窗口内不再发 cell。
  - 实例键控：kernel_id 变化、同名新 lease（不同 lease_id）、租约复活
    （terminal→active）都会清掉旧记录。
- `_note_gitcred_remote_failure`（`:4351`）只在 `_kernel_missing_reason` 认出
  明确 404/kernel not found 时记退避；普通超时/断连/helper 缺失不熔断，仍走
  原 fail-closed 与日志限频。`_note_gitcred_remote_ok`（`:4394`）成功即清零。
- `scrub_gitcred_staging`（`:4647`）复用同一门：404 后退避窗口内不再重发第二次
  WS404；正常 stop 的 stopping 窗口仍会执行 scrub。
- `harness/rotation_controller.py:4141 _lease_row_for` +
  `_successor_dispatch_gate`：复审前先看租约当前行，lost/failed/stopped/expired
  直接返回 `lease_dead` 并摘掉 blocked 映射；`_retry_blocked_staging` 对
  `kind=dead` 只记一条 info，不再每 tick 告警。

活租约路径不变：状态门放行，成功行为与日志沿用原逻辑。

## 4. 边界回归

- 租约复活（terminal→active）：旧终态记录作废，立即恢复注入。
- 同租约换 kernel（`kernel-1`→`kernel-2`）：旧 404 退避不继承。
- 同名新实例（不同 lease_id）：互不压制。
- 成功一次即清零退避，下一次无需等待。

## 5. 测试结果

- 新增：`tests/test_gitcred_dead_lease_20261218.py` → `6 passed`。
- 相关既有套件（gitcred capability/cred helper/cred refresh/rotation controller）：
  `289 passed`。
- `tests/test_executor_lease.py`：`190 passed, 23 subtests passed`。
- 48 个涉及 executor/rotation/gitcred 的文件全跑：`1158 passed, 2 failed`。
  - `test_okx_sweep_lifecycle_20261211.py::test_lane_instructions_and_docs_force_clone_lane`
    在未修改的 `aefb18c` 上同样失败（已用 stash 对照；旧 lane 指引文本断言，与本次改动无关）。
  - `ExecuteHeartbeatTest::test_heartbeat_fires_after_interval_and_is_trivial`
    为套件并发下的偶发 tmp 清理竞态；单独重跑 `1 passed`。

## 6. 改动文件

- `harness/executor_lease.py`
- `harness/rotation_controller.py`
- `tests/test_gitcred_dead_lease_20261218.py`

## 7. 新问题

- 无新增问题。上述 `test_okx_sweep_lifecycle` 失败是基线既有问题，未在本次范围内扩大。
