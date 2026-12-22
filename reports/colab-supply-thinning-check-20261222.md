# Colab 台数变薄核查：补台闭环 bringup_backoff / 账号 cooldown / STARTING 注册（2026-12-22）

- lane：`fix/colab-supply-thinning-check-20261222`
- marker：`COLAB-SUPPLY-THINNING-CHECK-DONE`
- repo：`colab-lab`；隔离目录 `/work/colab-supply2018`（会话专属 `TMPDIR`，未使用共享 checkout）
- 结论：三项既有闭环在 beta 上均能在代码/夹具层定位；本轮找到并修掉一个最小缺口——
  **pool 失联补位被“任意 STARTING”永久挡住（没有 bringup grace 区分）**。
  生产台数与 30min 验收不可见，保持 **UNKNOWN**；本分支已结算，等 keeper 合 beta。

## 0. Gate0（正面条件）

| 条件 | 实际值 | 结论 |
| --- | --- | --- |
| 落租约宿主 | 本执行端 `/work` 可写；`hostname=66ffdc1c36ae` | 通过（12 位 hex 只作一项，不单独当沙箱证明） |
| `/work/colab-lab` 是 git 仓 | `git rev-parse --show-toplevel` → `/work/colab-lab` | 通过 |
| remote 经 insteadOf 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；全局 `url.https://code.stickland.top/.../github/.insteadof https://github.com/`（另有 `git@github.com:`） | 通过 |
| 磁盘 | `df -h /work` → overlay 108G，可用 105G | 通过（≥20G） |
| 隔离 | 独立 clone `/work/colab-supply2018`，`TMPDIR=/tmp/colab-supply2018.*` | 通过，未碰共享 checkout |
| 分支基线 | `origin/beta` @ `55ef46a`；新建本 fix 支 | 通过 |

## 1. 补台闭环现况取证

### 1.1 `bringup_backoff`

- 代码：`harness/rotation_controller.py:2669` `_update_bringup_backoff`。
- 口径：按**账号**生效，bring-up 失败 `1m→2m→4m→8m→15m`；确认死亡另走 120s 短冷却；READY（ACTIVE 且 serving role）清两套退避。`backoff_counted` 按 lease id 只计一次，并按当前 lease 列表裁剪，避免重启后重复计数。
- 持久化：`rotation.json` 的 `bringup_backoff` / `backoff_counted` / `death_backoff`。
- 证据：`tests/test_rotation_dual_lease.py::BringupBackoffTest`、`tests/test_bringup_backoff_counted_20261220.py` 通过；未发现全局锁死路径。

### 1.2 账号 cooldown

- 代码：`harness/rotation_controller.py:2628` `_clear_account_cooldown`，由 READY 分支调用。
- 口径：scheduler 的 `cooldown_until` / `consecutive_failures` 是持久化旧状态；ACTIVE 且 role∈serving 是账号可用实证，复用 `scheduler.on_success` 清零，再 `store.update` 写回；只更新已存在账号，失败只告警不拖 tick。
- 证据：`tests/test_colab_supply_thin2_20261221.py::CooldownProofTest` 通过。

### 1.3 STARTING 注册

- 创建前注册：`harness/rotation_controller.py:2269` `_ensure_policy_before_create` 在 `:5155` `mgr.create` 之前调用；把 `<policy_dir>/<backend>.json` 的 `listen.backend` 写成映射端口。失败则拒绝拉起并告警 `relay_policy_register_failed` / `relay_policy_port_missing`。
- 证据：`tests/test_colab_supply_thin2_20261221.py::ReplenishRegistrationTest` 通过；本轮冒烟在 `manager.create` 调用瞬间断言策略文件已存在（见 §3）。
- 剩余缺口：`harness/rotation.py:2512` `_pool_replace_dead` 原来只要看到**任意** pool STARTING 就 `return []`。STARTING 超过 `bringup_grace_s` 仍未 READY 时，失联池成员会永远等一条起不来的租约，台数变薄后补位闭环断掉。

## 2. 最小修复

`harness/rotation.py::_pool_replace_dead`：

- `bringup_grace_s` 内的 STARTING 仍视为“在路上”，不重复补；
- 超过 grace 仍 STARTING 视为卡住，允许换账号补位；
- 并行额度沿用 `max_parallel_bringups`（与 `_capacity_actions` 同口径），额度满时不再叠加。

先失败夹具：`tests/test_pool_scaleout_optimizations.py::LostPoolBackfillTest::test_stalled_starting_does_not_block_backfill`
（另有 `test_stalled_starting_respects_parallel_limit` 锁并行帽；`test_backfill_waits_while_replacement_is_starting` 改成显式 fresh STARTING，保留“刚起要等”的原语义。）

修复前实测：

```
$ PYTHONPATH=.:harness python3 -m pytest -q \
    tests/test_pool_scaleout_optimizations.py::LostPoolBackfillTest::test_backfill_waits_while_replacement_is_starting \
    tests/test_pool_scaleout_optimizations.py::LostPoolBackfillTest::test_stalled_starting_does_not_block_backfill
.F
>       self.assertEqual(plan.reason, "pool replace lost")
E       AssertionError: 'warm ready, active healthy' != 'pool replace lost'
1 failed, 1 passed in 3.03s
rc=1
```

修复后同一组：`17 passed`（整个 `test_pool_scaleout_optimizations.py`）。

## 3. 测试与真冒烟（确切命令 + rc 原文）

### 3.1 相关回归

```
$ PYTHONPATH=.:harness python3 -m pytest -q tests/test_rotation.py tests/test_pool_scaleout_optimizations.py
131 passed, 8 subtests passed in 7.05s
rc=0

$ PYTHONPATH=.:harness python3 -m pytest -q \
    tests/test_rotation_controller.py tests/test_colab_supply_thin2_20261221.py \
    tests/test_bringup_backoff_counted_20261220.py tests/test_rotation_dual_lease.py
254 passed in 46.15s
rc=0
```

基线环境债（与本轮无关，未洗成全绿）：`tests/test_remote_runner.py` 2 项因缺 `mcp_server_colab_exec` 失败，在 beta 基线上同样复现。

### 3.2 修改模块真冒烟（部署形态文件 + 真 controller tick）

模块：`harness/rotation.py`（经 `RotationController.tick` 真调用）。
命令：

```
$ PYTHONPATH=.:harness python3 tests/smoke_colab_supply_thinning_check_20261222.py
SMOKE_OK
{"create": [{"account": "f", "role": "pool"}], "plan_reason": "pool replace lost", "policy": {"backend": 19007, "relay": 18881}, "policy_seen_at_create": {"colab-f": true}, "pool_state": {"accounts": 6, "backoff_accounts": 1, "gap": 0, "max_serving": 5, "min_serving": 1, "serviceable": 4, "starting": 1, "starting_stalled": 1, "top_up": null, "top_up_blocked": null, "top_up_blocked_detail": null, "unreachable": 0, "warm_present": true, "warm_valid": true}}
rc=0
```

冒烟内容：临时部署目录（rotation.json、scheduler/rotation 状态、policy 目录、proxy control/status 路径）里真跑 `RotationController.tick`；断言 `CreateLease(account=f, role=pool)`、create 瞬间 `colab-f.json` 已存在、`listen.backend=19007`、`rotation.json.last_plan` 已落盘。输出已脱敏，无凭据。

## 4. 登记面清单（逐项）

| 面 | 位置/形态 | 本轮结论 |
| --- | --- | --- |
| relay 监听策略 | `<policy_dir>/<backend>.json` 的 `listen.backend` | 冒烟实测 create 前存在，端口 19007 |
| backend/端口映射 | `account-backends.json` / `rotation.json.accounts` | 使用显式映射；未改口径 |
| `bringup_backoff` | `rotation.json.bringup_backoff` + `backoff_counted` | 既有回归通过；按账号、无全局锁 |
| 账号 cooldown | scheduler `StateStore` 的 `cooldown_until`/`consecutive_failures` | READY 清零回归通过 |
| STARTING 租约 | `bringup_grace_s` / `max_parallel_bringups` | 本轮修复 pool 补位被无 grace STARTING 挡住 |
| relay agents 证据 | `relay-status.json` → `read_relay_target_evidence` | thin3 的 per-group 证据修复在 beta；线上值 UNKNOWN |
| proxy target/targets | `colab-proxy.json` + `generation` | 本轮未改；线上值 UNKNOWN |
| 部署 revision | 线上镜像 revision | **UNKNOWN**（本执行端不可见，不把“合 beta”当“已部署”） |
| 台数/30min 验收 | relay colab、serviceable | **UNKNOWN**（生产只读状态不可见） |
| 分支 | `origin/fix/colab-supply-thinning-check-20261222` | 只推本 fix 支；未推 main/beta |

## 5. 全流程节（资源 / 不存在怎么办 / 欠账）

- 碰过：隔离 clone `/work/colab-supply2018`、会话 `TMPDIR`、本 fix 分支、`harness/rotation.py`、`tests/test_pool_scaleout_optimizations.py`、`tests/smoke_colab_supply_thinning_check_20261222.py`、本报告。
- checkout 不存在时：先查 `/work/colab-lab` remote 与 `git config --get-regexp insteadOf`，再经 broker 隔离 clone；本轮会话迁移后 clone 丢失，按同一配方重建，未动共享 checkout。
- 生产 `rotation.json` / `relay-status.json` / 租约列表不存在于本执行端：相关项如实 UNKNOWN，不伪造 PASS。
- 欠账（入 PLAN）：① keeper 把本 fix 支合入 beta；② 部署新 revision；③ 部署后回读 `pool_state`（`starting_stalled`/`backoff_accounts`/`serviceable`）与 relay agents，`active>=4 AND relay>=4` 持续 30min 才算生产 PASS。

## 6. 新问题

- 无新增未修问题。本轮发现的最小闭环缺口（pool 补位被无 grace 的 STARTING 永久挡住）已在同支修复并加失败夹具/冒烟锁定。
- 观察（非新问题）：生产只读状态不可见，台数与 30min 验收保持 UNKNOWN；整树既有 2 项 `mcp_server_colab_exec` 环境失败与本轮无关。

## 7. 护栏与结算

只推 `fix/colab-supply-thinning-check-20261222`；未直推 main/beta；未删分支；未做控制面构建/部署/重启；未整读大文件或 reports；未用 `--no-filter`/`--unshallow`/`--find-object` 全量比对；未匿名直连 github.com 私仓；凭据只走 capability broker，日志/报告/提交不含凭据值。

结算状态：**已结算待合（beta merge 由 keeper 队列）**。

`COLAB-SUPPLY-THINNING-CHECK-DONE`
