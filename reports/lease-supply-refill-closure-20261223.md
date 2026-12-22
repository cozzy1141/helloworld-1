# 补台闭环 checkpoint：水位采样 / 补台触发 / 失败退避（2026-12-23）

- Lane：`fix/lease-supply-refill-closure-20261223`
- Marker：`LEASE-SUPPLY-REFILL-CLOSURE-DONE`
- Repo：`colab-lab`；基线 `main` @ `7fd7cee`；隔离 clone `/work/colab-refill-68e037ef`，
  会话专属 `TMPDIR=/tmp/colab-refill-68e037ef`（未用共享 checkout）。
- 范围：只做补台闭环 checkpoint；只推本 fix 分支，不合 main/beta、不部署。
- 结论：闭环三面里找到两处真实断点并最小接线：
  1. **水位采样**只看健康/探活，没看 relay agents 证据：租约 ACTIVE、端口可拨通，
     但 relay 明确没有执行端时仍算 serviceable → 池子永远“满”，不补台；
  2. **失败退避**只对“已落库的 FAILED/LOST 租约”生效：`manager.create` 抛错时
     没有租约行，下一 tick 看不到这次失败 → 每 tick 重撞同一账号。
  补台触发本身（低于 floor 发 CreateLease）由同一水位夹具正向锁定。
  生产台数与 30min 验收在本执行端不可见，保持 **UNKNOWN**。

## 0. Gate0（正面条件）

| 条件 | 实测 | 结论 |
| --- | --- | --- |
| 落租约宿主 | hostname `2d5ac45c732e`（12 位 hex 不单独作为沙箱证明）；`/work` 可写、磁盘充足 | 通过 |
| `/work/colab-lab` 是 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | 通过 |
| remote 经 insteadOf 指向 broker | origin=`https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`url.https://code.stickland.top/.../github/.insteadof` 覆盖 `https://github.com/` 与 `git@github.com:` | 通过 |
| 磁盘 | `df -h /work` → overlay 108G，可用 107G | 通过（≥20G） |
| 隔离 | 独立 clone `/work/colab-refill-68e037ef`；`TMPDIR=/tmp/colab-refill-68e037ef` | 通过 |
| 凭据 | 只走 capability broker；报告/日志/提交不含凭据值 | 通过 |

## 1. 断点与最小接线

### 1.1 水位采样：relay agents=False 未计入不可达

`harness/rotation_controller.py::unreachable_backends` 原来只有两条判据：
健康/负载快照 `unreachable`、`/v1/health` 探活失败。thin3 已把 relay
`agents` 证据修成 per-group 三态并用于后继分发门，但容量水位没消费它：
租约 ACTIVE 且端口可拨通、relay agents 明确没有该 backend 时，仍算
serviceable。台数实际已掉，rotation 却认为池子满，**补台触发不响**。

最小接线：`connected is False` 加入不可达集合（`None` 仍是未知，回落探活；
`True` 不改变行为）。`pool_state.unreachable` 因此也覆盖“relay 没注册”的口径。

### 1.2 失败退避：create 抛错没有租约行可计数

`_update_bringup_backoff` 每 tick 从租约列表学失败；`manager.create` 抛错时
没有租约行，`_execute` 只记 `action_failed` 告警，账号不进 `_backoff`。
结果是下一 tick（30s 后）继续选同一账号重撞。

最小接线：`_create_with_short_retry` 在 `manager.create` 外层捕获异常，调用新
`_note_create_failure(account, now, reason)` 写同一套 `_backoff` /
`BACKOFF_SCHEDULE_S`（1m→2m→4m→8m→15m），然后原样 re-raise（既有
`action_failed` 告警不变）。READY 租约出现时仍由 `_update_bringup_backoff`
照常清零。

### 1.3 补台触发

`_capacity_actions` 在 `serving < floor` 时发 `CreateLease` 的既有路径未改；
1.1 的夹具正向断言水位降到 1、缺口 1 后真的发出 `role=pool` 创建。

## 2. Fail-first 证据（修改前）

命令：

```
$ TMPDIR=/tmp/colab-refill-68e037ef PYTHONPATH=.:harness \
    python3 -m pytest -q tests/test_lease_supply_refill_closure_20261223.py
```

原文（节选，已脱敏）：

```text
FAILED ...::WaterLevelTest::test_relay_agents_false_lowers_water_level_and_triggers_refill
  AssertionError: 0 != 1 : relay agents=False 必须让水位降到 floor 以下并补台：warm ready, active healthy
FAILED ...::CreateFailureBackoffTest::test_backoff_blocks_next_refill_attempt
  AssertionError: 2 != 1 : 退避中的账号不得在下一 tick 立刻重撞
FAILED ...::CreateFailureBackoffTest::test_create_failure_starts_bringup_backoff
  AssertionError: unexpectedly None : create 抛错必须当场记 bring-up 退避
3 failed, 1 passed in 2.89s
RC=1
```

（第 4 条 `test_relay_unknown_does_not_lower_water_level` 修改前即通过：
agents 字段缺失是未知，不能判死。）

修改后：

```text
$ TMPDIR=/tmp/colab-refill-68e037ef PYTHONPATH=.:harness \
    python3 -m pytest -q tests/test_lease_supply_refill_closure_20261223.py
4 passed in 4.40s
RC=0
```

## 3. 相关回归

```text
$ TMPDIR=/tmp/colab-refill-68e037ef PYTHONPATH=.:harness python3 -m pytest -q \
    tests/test_lease_supply_refill_closure_20261223.py tests/test_rotation.py \
    tests/test_rotation_proxy_target.py tests/test_pool_scaleout_optimizations.py \
    tests/test_colab_supply_thin2_20261221.py tests/test_bringup_backoff_counted_20261220.py \
    tests/test_rotation_dual_lease.py
173 passed, 8 subtests passed in 16.11s
RC=0

$ TMPDIR=/tmp/colab-refill-68e037ef PYTHONPATH=.:harness python3 -m pytest -q \
    tests/test_rotation_controller.py
221 passed in 27.74s
RC=0
```

## 4. 冒烟（修改模块，真启动关键路径）

模块：`harness/rotation_controller.py`（真 `RotationController.tick()` enabled，
临时部署目录真实落盘 rotation 状态、relay-status、relay 策略目录、StateStore 形态）。

命令：

```
$ TMPDIR=/tmp/colab-refill-68e037ef PYTHONPATH=.:harness \
    python3 tests/smoke_lease_supply_refill_closure_20261223.py
```

原文（已脱敏，账号 a/b/c，无凭据）：

```text
SMOKE_OK
{"failure_backoff": {"bringup_backoff": {"a": {"failures": 1, "until": 4000060.0}}, "create_calls": 1}, "water_level_refill": {"create": [["c", "colab-g", "pool"]], "pool_state": {"gap": 1, "min_serving": 2, "serviceable": 1, "top_up": "pool", "unreachable": 1}}}
SMOKE_RC=0
```

冒烟断言：

- 第一段：relay agents 只有 colab-a、health 可达 → `serviceable=1`、
  `gap=1`、`unreachable=1`，并真的发出 1 条 pool `CreateLease`
  （后端名由运行时端口对账决定，本例 `colab-g`）。
- 第二段：`manager.create` 抛错 → `rotation.json.bringup_backoff.a.failures=1`，
  下一 tick `create_calls` 仍为 1（退避真的挡住重撞）。

## 5. 登记面清单

| 面 | 位置/形态 | 本轮结论 |
| --- | --- | --- |
| registry | 无新键 | 无（未新增账号/后端注册项） |
| env | 无新环境变量 | 无（未读任何新 env） |
| 双写面 | `_backoff` ↔ `rotation.json.bringup_backoff` | 复用既有持久化路径，未新增文件/字段；create 失败与 bring-up 失败共用同一字典和档位 |
| 冲突面 | `unreachable_backends`：健康快照 / relay agents / 探活 | 明确 `connected=False` 优先；`None` 未知仍回落探活；`True` 不放宽也不收紧 |
| schema | `rotation.json` / `last_plan.pool_state` | 无字段增删；`pool_state.unreachable` 语义扩为“含 relay 未注册”，`bringup_backoff` 复用既有结构 |
| 部署/线上状态 | 生产 `rotation.json`、relay agents、台数 | **UNKNOWN**（本执行端不可见，不伪造 PASS） |
| 分支 | `origin/fix/lease-supply-refill-closure-20261223` | 只推本 fix 支；未推 main/beta；未删分支 |

## 6. 新问题

- 无新增未修问题。两处断点均已在同支修复并由 fail-first 夹具锁定。
- 观察（非新问题）：relay-status 在真实部署里是否每个 group 都带 `agents`
  仍不可确认；缺字段按未知处理，最坏只多一次探活。生产台数与 30min 验收
  保持 UNKNOWN，需部署后在控制面回读 `pool_state` 与 relay agents。

## 7. 护栏与结算

只推 `fix/lease-supply-refill-closure-20261223`；未直推 main/beta；未删分支；
未部署/重启；未整读大文件或 reports；未用 `--no-filter`/`--unshallow`/
`--find-object` 全量比对；未匿名直连 github.com 私仓；凭据只走 capability
broker，日志/报告/提交不含凭据值。

结算状态：**已结算待合**（merge 由 keeper/merge lane 处理）。

`LEASE-SUPPLY-REFILL-CLOSURE-DONE`
