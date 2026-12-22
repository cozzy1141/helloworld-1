# Relay supply r4：bringup_backoff 单切面核查（2026-12-23）

- Lane：`fix/relay-supply-r4-20261223`
- 分支：`fix/relay-supply-r4-20261223`（只推该 fix 分支）
- 基线：`origin/main` @ `7fd7cee`
- 代码 checkpoint：`229fef4`（`fix(rotation): active serving lease wins over stale failed lease in bringup backoff`）
- Marker：`RELAY-SUPPLY-R4-DONE`
- 状态：**已结算待合**（merge 后才算完成；本 lane 未合并，未推 main/beta）

## Gate0（正面条件）

| 条件 | 证据 | 结论 |
| --- | --- | --- |
| 落租约宿主 | 租约 `lease-cred-colab-lab-20261216`；`hostname=bce490755c2d`，`/work` 可写 | PASS（12 位 hex 只作一项，不单独证明沙箱） |
| `/work/colab-lab` 是 git 仓 | `git rev-parse --show-toplevel` → `/work/colab-lab` | PASS |
| remote 经 insteadOf 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`url.https://code.stickland.top/.../github/.insteadof` 覆盖 `https://github.com/`、`git@github.com:`（另有 cnb 两条） | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 106G | PASS（≥20G） |
| 隔离目录 | 独立 clone `/work/colab-relayr4`（lane 专属，未用共享 checkout 写入） | PASS |
| 会话专属 /tmp | `/tmp/relay-supply-r4-62aad8ae`（`TMPDIR`） | PASS |
| 凭据 | capability broker 下发；日志/报告不打印 token | PASS |

`/work/colab-lab` 只用于读 remote / git config 证据；写入全部在隔离 clone。

## 本路范围：只核一个切面

补台闭环三个切面里，本路只核 **`bringup_backoff`**；账号 cooldown、水位告警未改，留待其他 lane。

## 发现与最小修复

同一账号可能同时出现一条 ACTIVE serving 租约和一条历史 FAILED 租约。`_update_bringup_backoff`
原来按 `leases` 列表顺序逐条处理：

- ACTIVE 在前：先清 `_backoff`，随后旧 FAILED 又被计数并重新设置 until；
- FAILED 在前：先计数，随后 ACTIVE 清零。

即最终退避取决于列表顺序，与文档承诺的“成功 READY 立刻清零 bring-up / 死亡两套退避”
不一致。修复：

- 先算出本 tick `ready_slugs`（ACTIVE 且 role ∈ `SERVING_ROLES`）；
- FAILED/LOST 侧遇到 `ready_slugs` 直接跳过，**不写入** `backoff_counted`；
  账号真的不再 serving 后，该 failed 租约仍会在后续 tick 被正常计数。

先失败夹具（修复前，仅回退 `harness/rotation_controller.py` 到 `HEAD^`）：

```text
$ TMPDIR=/tmp/relay-supply-r4-62aad8ae PYTHONPATH=.:harness python3 -m pytest -q \
    tests/test_bringup_backoff_counted_20261220.py::BringupBackoffCounted20261220Test::test_active_serving_lease_wins_regardless_of_lease_order
>               self.assertNotIn("L-failed", ctl._backoff_counted)
E               AssertionError: 'L-failed' unexpectedly found in {'L-failed'}
SUBFAILED(order=['L-active', 'L-failed']) ...
SUBFAILED(order=['L-failed', 'L-active']) ...
2 failed, 1 passed in 0.55s
rc=1
```

## 测试（相关面）

```text
$ TMPDIR=/tmp/relay-supply-r4-62aad8ae PYTHONPATH=.:harness python3 -m pytest -q \
    tests/test_bringup_backoff_counted_20261220.py
6 passed, 2 subtests passed in 1.30s
rc=0

$ TMPDIR=/tmp/relay-supply-r4-62aad8ae PYTHONPATH=.:harness python3 -m pytest -q \
    tests/test_rotation_controller.py tests/test_rotation_dual_lease.py \
    tests/test_colab_supply_thin2_20261221.py tests/test_pool_scaleout_optimizations.py
266 passed in 19.08s
rc=0
```

## 冒烟节

- 模块/路径：`harness/rotation_controller.py::_update_bringup_backoff`，经真实
  `RotationController.tick`（真实临时 `rotation.json`、leases 快照落盘，不是只跑 unit/build）。
- 说明：轮转控制器没有独立 CLI；本切面的可执行入口是既有 smoke 脚本，直接真跑控制器。
- 确切命令：

```bash
TMPDIR=/tmp/relay-supply-r4-62aad8ae PYTHONPATH=.:harness \
  python3 tests/smoke_bringup_backoff_counted_20261220.py
```

- 结果原文（脱敏；无 token/凭据），rc=0：

```text
SMOKE_OK
{"backoff_counted_in": 216, "backoff_counted_out": 200, "cozzy1147_failures_after_two_ticks": 5495, "cozzy1147_until_delta_from_now": 900.0, "create_accounts": ["cozzy1148"], "leases": 200, "plan_actions": ["UnassignLease", "UnassignLease", "Alert", "CreateLease"], "plan_reason": "warm ready, active healthy + min_serving top-up", "pool_state": {"accounts": 9, "backoff_accounts": 5, "gap": 2, "max_serving": 8, "min_serving": 4, "serviceable": 2, "starting": 0, "starting_stalled": 0, "top_up": "pool", "top_up_blocked": null, "top_up_blocked_detail": null, "unreachable": 0, "warm_present": true, "warm_valid": true}}
```

## 登记面清单

| 面 | 结果 |
| --- | --- |
| registry | **无**。没有新增 provider/account/port/pool/zone 注册，`harness/__main__.py` 的 `TOOLS` 不变。 |
| env | **无**。没有新增或修改环境变量。 |
| 双写面 | **无**。`rotation.json` 的 `bringup_backoff` / `backoff_counted` / `death_backoff` 仍只由 `RotationController` 写。 |
| 冲突面 | **无新增**。不改 account map、proxy control、relay 策略；只改同一函数内的处理顺序/跳过条件。 |
| schema | **不变**。字段名、类型、持久化位置均未改；无需迁移。 |

## 新问题

- **无新增未修问题。** 本路发现的顺序依赖缺口已在同支修复，并有失败夹具锁定。
- 观察（非新问题）：轮转控制器没有独立 CLI，冒烟只能走 smoke 脚本入口；生产
  `rotation.json` / leases 不在本执行端，线上退避值与台数保持 UNKNOWN，不伪造 PASS。

## 结算

只推 `fix/relay-supply-r4-20261223`；未直推 main/beta；未删分支；未做控制面构建/部署/重启；
未整读大文件或 reports；未用 `--no-filter`/`--unshallow`/`--find-object`；凭据只走 capability broker。

- 推送后 `ls-remote --heads origin fix/relay-supply-r4-20261223` 自核分支头；最终 head 见 lane_notify done 的 commit 字段。
- Marker：`RELAY-SUPPLY-R4-DONE`
- **已结算待合**：需要 keeper 合并后才算完成。

RELAY-SUPPLY-R4-DONE
