# kaggle 错峰 × 提前接班 合并 lane 修复报告（KAGGLE-STAGGER-SUCCESSOR-FIX-DONE）

- 分支：`fix/kaggle-stagger-successor-integration-20261214`（自 beta `f2c9a49`）
- 合并：`--no-ff` stagger `25c9740`（KAGGLE-STAGGER-DONE）+ successor `e096331`
- 合并 lane 实证来源：4947 targeted `155 passed 1 failed`
- 未部署生产；只动 beta / main 引用。

## 1. 复现

合并后（修复前）在隔离 clone 上跑 `tests/test_kaggle_lease.py`：

```
1 failed, 101 passed
FAILED tests/test_kaggle_lease.py::test_lead_time_keeps_a_worker_active_through_48h
E  assert 0 >= 1   # “任何 tick 都必须至少有一个 active（lead 覆盖 queue）”
```

与 4947 的实测一致：stagger、successor 单支都绿，合起来这一格必挂。

## 2. 根因（一句话）

`_stagger_gate` 的相位间隔 `(session_max + queue_est) / max_concurrent` 在低并发账号上
**比 successor 的 lead 窗口还宽**（2 票：17h/2 = 8.5h > lead 6h），于是「前代进入
`expires-6h` lead 窗口、此刻该推 successor」的那一 tick 正好落在 `phase_pace` 里，push 被
推迟到 `last_push + interval`；再叠一个 queue（实测 5.4h）→ 后继 ready ≈ 13.9h > 前代到期
12h → 该 tick `active = 0`。**错峰门把接班提前量吃掉了。**

## 3. 修复机制（一句话）

给 `_stagger_gate` 加「覆盖优先于相位」的仲裁：前代临近到期时相位门不得阻挡 successor 提交，
并且可选补槽不抢相位——`expiry_override`（等到下一相位会让后继晚于
`expires - queue_est - margin` 就立刻放行）＋ `lead_reserved`（`_ensure_pool` 的可选补槽
把本相位让给即将到期前代的 lead 推送），于是相位间隔在 steady state 仍然成立。

`harness/kaggle_lease.py`：

| 变更 | 作用 |
| --- | --- |
| `_stagger_coverage_deadline()` | 最晚提交时刻 = `expires - queue_est - margin`（queue_est 用相位门自己的 p50 口径，margin 复用 `successor_lead_margin_s`） |
| `_stagger_expiry_override_detail()` | 仲裁：强制推送「等相位会丢覆盖」→ `expiry_override`；可选推送「强制推送的最晚时刻落在本相位内」→ `lead_reserved` |
| `_stagger_gate(..., expiry_override=, discretionary=)` | 仲裁在 `phase_due` **之前**生效（补槽一旦推出去相位就被占掉）；`expiry_override` 缺失/关闭 → 纯相位语义 |
| `_lead_urgent_expiry()` | 该账号最早一个「需提前接班且无后继」的 active 的 `expires_at`；`lookahead_s=interval` 让补槽看到「本相位内会进 lead 窗口」的前代 |
| `_start_lead_successors` 传 `expiry_override=expires` | 破相必须留痕：`lead_successor_expiry_override{expires_at, lead_deadline_at, deferred_until_at, ready_if_deferred_at, queue_est_s}` + `stagger_expiry_override` 日志 |
| `_ensure_pool` 传 `discretionary=True` + lookahead | 可选补槽让路，`reason=lead_reserved` 写 `stagger_wait` 日志 |
| `snapshot()` | `accounts[*]` 暴露 `lead_expiry_at / lead_deadline_at / expiry_override_at`，`stagger.expiry_override` 开关态；扫描看到的 `push_allowed/gate_reason` 与实际行为一致 |
| 新开关 `stagger_expiry_override`（默认 True） | 账号文件顶层/`lease` 节、`KAGGLE_STAGGER_EXPIRY_OVERRIDE` 环境变量可关；关掉即回到 stagger 单支的「相位优先」旧语义，便于回滚对照 |

为什么不能只「一见 lead 窗口就放行」：5 槽 steady state 里相位 3.4h、lead 6h，多个前代同时在
窗口内；无条件放行会让 successor 与补槽挤进同一相位（实测 `min_push_gap` 掉到 6000s，
`online_min` 2）。所以破相只在**会丢覆盖**时发生，其余靠「强制推送优先占相位、可选补槽让路」
保住相位间隔——两者同时成立（见下）。

## 4. 测试

修复前（合并树，未改测试）：

```
tests/test_kaggle_lease.py   1 failed, 101 passed
```

修复后 targeted 组合（9 个文件，含 test_kaggle_lease 全文件、stagger、stagger_sim 及
successor 侧 rotation / executor_lease / evidence_persist / gitcred / loader）：

```
379 passed, 23 subtests passed in 260.79s
  tests/test_kaggle_lease.py                         103 passed   （含 48h sim 与新增 2 例）
  tests/test_kaggle_stagger.py + test_kaggle_stagger_sim.py  22 passed
  其余 successor/rotation/executor 侧                 254 passed
```

全仓 `pytest tests`（修复树 vs beta `f2c9a49` 基线，两个隔离树各跑一遍）：

| 树 | 结果 |
| --- | --- |
| 修复树 | `2055 passed, 8 skipped, 26 failed`（+27 个新测来自 stagger / successor 两支） |
| beta `f2c9a49` | `2028 passed, 8 skipped, 26 failed` |

两边的失败 node id 26 个里 25 个完全相同（`ModuleNotFoundError` 等本机缺依赖，与本次改动无关）；
唯一差异是 `tests/test_executor_lease.py` 的**两个不同**顺序偶发例（修复树
`test_maybe_rotate_switches_before_expiry`、beta `test_bootstrap_spawns_workspace_sync`），
各自单独跑该文件在两边都是 `167 passed, 23 subtests passed`。**无新增失败。**

48h sim（`test_lead_time_keeps_a_worker_active_through_48h`）：`min_active >= 1` 恢复，
`len(api.pushed) >= 4` 仍成立；72h 五槽 sim：`min_push_gap = 12600s >= 0.95 * 12240s`、
`ticks_with_batch_push = 0`、`online_min = 3`（与 stagger 单支验收同口径）。

### 测试改动（唯一一处，附论证）

`tests/test_kaggle_lease.py::test_lead_successor_pushed_six_hours_before_expiry`（successor
分支带入）原先断言「相位 8.5h > lead 6h，所以进窗口那一 tick 被 `phase_pace` 挡下、
推到下一相位**不是丢失**」。该前提**只看推送时刻**（8.5h < 到期 12h），漏掉 queue：
8.5h + 5h(queue) = 13.5h > 到期 12h，后继在前代退休后仍在排队，正是
`test_lead_time_keeps_a_worker_active_through_48h` 实测到的 `min_active = 0`。两句断言
（“不是丢失” vs “任何 tick 至少一个 active”）在同一组参数下互相矛盾，且后者是设计口径
（`reports/kaggle-successor-lead-20261214.md`：lead = queue p95 + margin，push 后要在前代
到期前 ready）。故按设计改写该例：断言窗口首 tick 即 push、`reason=expiry_override`、
审计字段完整；另新增
`test_lead_successor_keeps_phase_when_queue_has_slack`（`stagger_queue_est_s=1h` 有富余时
相位仍是闸门 + 关掉 `stagger_expiry_override` 回到旧语义），防止把「破相」写成无条件。

## 5. 与 4947 交付的关系

- 4947 定位的 `harness/kaggle_lease.py:2343 _stagger_gate` 需要 expiry override：已实现，
  且不止 override——补槽让路（`lead_reserved`）是为了不把破相变成常态。
- 明晨 06:00–06:25 五台到期、lead 窗口约今晚 00:00 的时间点：本修复保证
  「lead 窗口一到就推 successor」（不再等一个 3.4h 相位），queue 落在窗口内即可接上。

## 6. 回滚

1. `KAGGLE_STAGGER_EXPIRY_OVERRIDE=0`（或账号文件 `stagger_expiry_override: false`）→ 逐槽相位优先的旧 stagger 行为，无需回滚代码；
2. `KAGGLE_STAGGER=0` → 完全回到未错峰的老行为。
