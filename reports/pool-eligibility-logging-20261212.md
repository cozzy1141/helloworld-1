# 池子资格可观测性 + 终态租约自动收敛（POOL-ELIGIBILITY-LOGGING-20261212-DONE）

Lane：`fix/pool-eligibility-logging-20261212`
基线：`main 565b3d9` → 合并前 rebase 到 `beta 0050b52`（另一 lane 已前进）
合入：`beta 4974f75`（`Merge fix/pool-eligibility-logging-20261212 into beta: ...`）
后续测试补强：`a4db4df`（日志补 `blocked_by` + 全 T4 日志断言，仍在 beta）
隔离目录：`/work/colab-lab-pool-elig-20261212`；临时目录：`/tmp/lane-pool-elig-20261212/`

## 1. 现场与代码级根因

线上症状：

- `min_serving=2` 实际服务数掉到 1，控制面连续 30 个 tick 只报
  `没有可用账号`，但 9 个账号里有 6 个看起来“空闲”。
- 同一时段 36 条 `primary` 的 `failed` 租约从未写 `unassigned`，远端
  runtime 一直存在，账号在 provider 侧仍被占着。
- 手动触发认领同样失败——认领入口与轮转共用 `pick_account` 的同一套
  资格检查，手动重试不会改变资格结论。

代码级根因（均可由本地测试锁定）：

1. **资格判定过程完全不可见**。`pick_account` 把每个账号的 `ok/reason`
   写进 `plan.candidates` / 状态文件，但从不进日志；`min_serving_unmet`
   等告警只带一句汇总，运维无法区分是冷却、退避、预算、占号还是档位。
2. **档位门控是 `_eligibility` 之后的静默丢弃**。T4 账号在候选行里仍是
   `ok=True`，随后在档位门控处被移出 `usable`；全池只剩 T4 时表现为
   “账号都空闲，但没有可用账号”，且没有任何字段记录是档位挡的。
3. **终态租约只在 900s 新鲜窗口内释放**。`rotation.plan` 对
   `FAILED/LOST` 只处理 `max(unassign_after_s, DEATH_BACKOFF_S)` 内的行，
   更老的终态行被 `continue` 跳过；`LeaseManager.stop()` 对终态只响应
   显式 `force_unassign`，TTL 监控只处理 ACTIVE。于是 900s 之后才被发现
   的失败租约永远不写 `unassigned`，远端 runtime 永久占号。

## 2. 修复内容

### 2.1 逐账号资格日志（`harness/rotation_controller.py`）

- `pick_account` 候选行补 `cooldown_until`（`harness/rotation.py`）。
- 新增 `_log_eligibility(now, plan)`，仅在同时满足以下条件时输出：
  1. `plan.candidates` 非空；
  2. 本轮没有 `CreateLease`（确实没选中账号）；
  3. 本轮有 `min_serving_unmet` / `no_account` / `no_successor` /
     `pool_replace_no_account` / `pool_no_account` 之一。
- 每个账号一行，字段为：
  `account`（账号 slug，非邮箱）、`backend`、`eligible`、
  `reason`、`blocked_by`、`remaining_s`、`starts_24h/budget_starts_24h`、
  `hours_24h/budget_hours_24h`、`failures`、`cooldown_s`、`backoff_s`、
  `death_backoff_s`、`short_claim_s`；随后一行汇总
  `stuck accounts=N blocked=M reasons=...`。
- **限频**：签名 =（账号, ok, 原因去掉数字后的类别），
  `ELIGIBILITY_LOG_WINDOW_S=900s` 内签名不变只输出一轮，并累计
  `suppressed`；账号集合或原因类别变化时立即重发。避免重演
  `kaggle-controller.log` 68M 的每 tick 刷屏。

### 2.2 档位门控可见化（`harness/rotation.py`）

- 档位门控丢弃的账号回填 `ok=False`、`reason=档位门控：T4 仅探针级，
  不接班/不扩容`、`blocked_by="tier"`，不再伪装成“空闲且可用”。
- `_pool_scale_out` 回填候选表，`pool_no_account` 也能输出逐账号明细。

> 档位语义本身不变（T4 仍不接班/不扩容）。本次只让“被谁挡住”可归因；
> 是否允许 T4 兜底属于产品策略，不在本 lane 内擅自放开。

### 2.3 终态租约自动收敛（`harness/executor_lease.py`）

新增 `LeaseManager._converge_terminal_leases(now)`，在
**启动 `restore()` 一次 + 每轮 monitor tick** 执行：

- 目标：`failed/lost`、未 `unassigned`、终态已超
  `TERMINAL_CONVERGE_AFTER_S=900s`、同账号没有 holding 租约；
- 成功：写 `unassigned=True` / `released_at` / `release_error=None`；
- 无 `endpoint`：直接记为已收敛，不发网络请求；
- 失败：`release_attempts` +1，`next_release_at = now + 300s * 2^(n-1)`
  （封顶 6h），最多 `TERMINAL_CONVERGE_MAX_ATTEMPTS=6` 次；达到上限后写
  `release_abandoned=True` + `unassigned=True`，停止重试并保留
  `release_error` 供审计；
- 同账号存在 holding 租约时**绝不 unassign**（避免拔掉按 notebook hash
  复用的新执行端）；
- `_converging` 单飞，monitor 与 restore 并发时不会重复释放；
  单条失败只记日志，不拖垮监控/启动。

存量 36 条无需手改状态文件：部署后 `restore()` 与首轮 monitor 会自动
遍历并收敛（失败也会在有限次后标记 abandoned，不再永久占号）。

## 3. 关于“6 个空闲账号被挡”的结论（明确说明）

**未能直接判定共同原因**：本 lane 无控制面 SSH，隔离目录里也没有生产
`rotation.json` / `kaggle-controller.log`，无法读取事发时的候选行。

从代码可确定：`_eligibility` 之后唯一的静默丢弃就是档位门控。因此线上
最可能的共同原因是**剩余账号被判为 T4，被“T4 不接班/不扩容”整批门控**；
若成立，本 lane 上线后的资格行会直接写
`reason=档位门控：T4 仅探针级，不接班/不扩容 blocked_by=tier`。
若实际不是档位，资格行会明确写出冷却/退避/预算/占号及其剩余秒数/计数。
**本次不宣称已定位这 6 个账号的最终原因，结论以上线后的逐账号日志为准。**

## 4. 测试与回测

新增/更新用例：

- `tests/test_rotation_controller.py`：资格行逐账号输出、900s 限频、
  能选中账号时不误报、全池 T4 时日志直接写 `blocked_by=tier`；
- `tests/test_rotation_tiers.py`：全 T4 时候选行 `ok=False` +
  `blocked_by=tier`，T3 存在时只标记被丢弃的 T4；
- `tests/test_executor_lease.py`：终态收敛成功、新鲜失败跳过、
  同账号 holding 保护、无 endpoint、退避→放弃、`restore()` 一次性收敛。

结果：

| 运行 | 结果 |
| --- | --- |
| 相关 11 个测试文件 | `543 passed, 29 subtests passed` |
| 基线（`565b3d9`，全量） | `25 failed, 1687 passed, 8 skipped` |
| 合并后 beta（`4974f75`，全量） | `25 failed, 1716 passed, 8 skipped` |
| 最终代码（`a4db4df`，全量） | `25 failed, 1718 passed, 8 skipped` |

全量 25 个失败与基线**逐条同名**，全部是环境缺依赖类
（`mcp_server_colab_exec` 缺失、`test_env_report` 主机断言等），
没有新增失败。本 lane 新增 12 个测试方法；其中控制器 4 个方法同时被
`ControllerTest` 与 `ChurnP0ControllerTest` 继承，实际收集为 16 条。
通过数 1687 → 1716 的差额同时包含本 lane 与合并前另一 lane（`0050b52`）
新增用例，不单独归因。

说明：一次组合运行中 `test_maybe_rotate_switches_before_expiry` 的
tearDown 出现过一次 `OSError: Directory not empty`；单独连跑 3 次、整文件
连跑 3 次、与 `test_rotation_controller.py` 组合连跑 2 次均通过，判定为
既有的临时目录清理竞态（旋转 bootstrap 后台线程），与本次改动无关。

## 5. 上线验收（post-deploy online acceptance）

部署 beta（admin/lease host 重启以加载 `executor_lease`）后：

1. **逐账号资格行出现**：当日志再次出现
   `min_serving_unmet` / `no_account` / `no_successor` /
   `pool_replace_no_account` / `pool_no_account` 时，必须看到
   `rotation eligibility account=<slug> backend=... eligible=false
   reason=... remaining_s=...`，以及
   `rotation eligibility stuck accounts=N blocked=M reasons=...`；
   同一签名 900s 内只出现一轮（`suppressed` 行可见）。
2. **池子恢复**：`min_serving` 回到 2（服务租约数 = 2），**或**上述
   资格行明确写出剩余阻塞项（冷却/退避/预算/占用/档位）及其
   剩余秒数/计数/账号清单。
3. **存量 36 条收敛**：租约状态里这些行出现 `unassigned=true`（成功）或
   `release_abandoned=true`（API 不可达、已停止重试），且对应账号可再次
   被 `pick_account` 选中；日志可见
   `terminal_converge_released` / `terminal_converge_abandoned`。
4. 手动触发认领**不能替代**上述验收：认领走同一套资格检查，资格行里
   写什么，手动认领就会撞什么。

## 6. 合规与收尾

- Gate0 正条件全部满足：lease host `5c6bd211c1fa`、`/work` 存在、
  staged git 凭据 `/work/gitcred-stage/.git-credentials`（store helper）。
- 未使用 lane SSH 控制面；未做 `--no-filter/--unshallow/find-object`
  之类全历史/全对象拉取；仅对 `origin beta` 做定向 fetch。
- fix 分支未被推送（`ls-remote` 无该 ref），合并后本地已删除；
  `7288a3d` 经 `git merge-base --is-ancestor` 确认是 `beta 4974f75` 的祖先。
- `beta` 已推送：`0050b52..4974f75`；`beta → main` 晋升由 supervisor 执行。

POOL-ELIGIBILITY-LOGGING-20261212-DONE
