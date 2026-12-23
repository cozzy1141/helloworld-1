# Colab 补台切面 R6 核查：bringup_backoff / cooldown / 水位告警（2026-12-23）

- Lane：`fix/colab-supply-r6-20261223`
- Repo：`colab-lab`；基线 `origin/beta` @ `b703e63`
- 分支：`fix/colab-supply-r6-20261223`（只推该 fix 分支；未推 main/beta）
- 隔离目录：`/work/colab-supplyr6`（lane 专属后缀；共享 checkout 只读）
- 会话 TMPDIR：`/tmp/colab-supplyr6.liNGw4`
- 代码 checkpoint：`671d67d`（`fix(rotation): tolerate corrupt account cooldown fields`）
- Marker：`COLAB-SUPPLY-R6-DONE`
- 状态：**已结算待合**（merge 后才算完成；本 lane 未合并）

## Gate0（正面条件）

| 条件 | 证据 | 结论 |
| --- | --- | --- |
| 落租约宿主 | `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216`；`hostname=85b9a96b6098`；`workspace_info`：control_host `hcss-ecs-47d5`，remote_root `/work/colab-lab` | PASS（12 位 hex 只作一项，不单独证明沙箱） |
| `/work/colab-lab` 是 git 仓 | `git rev-parse --show-toplevel` → `/work/colab-lab`；`--is-inside-work-tree` → `true` | PASS |
| remote 经 insteadOf 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`url.*.insteadof` 共 4 条（`/tmp/.gitconfig` 覆盖 github/cnb） | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 104G | PASS（≥20G） |
| 隔离目录 / 会话 /tmp | 独立 shallow clone `/work/colab-supplyr6`；`TMPDIR=/tmp/colab-supplyr6.liNGw4` | PASS |
| 凭据 | capability broker 下发（`workspace-provision` capability `state=fresh`）；日志/报告不打印 token | PASS |

`/work/colab-lab` 只用于读 remote / git config / `rev-parse` 证据；所有写入在隔离 clone。

## 本路范围

只核 Colab 补台三切面：`bringup_backoff`、账号 `cooldown`、水位告警；checkpoint 只核“前置拆小”现状。
不碰 relay-status 写入方、account map、proxy control、relay 策略。bridge 侧供给修复由 in-flight 的
relay-supply-r5 负责，本 lane 不双修。

## 发现与结论

### 1. `bringup_backoff`：PASS

- 代码：`harness/rotation_controller.py::_update_bringup_backoff`。
- 口径：按账号退避 1m→2m→4m→8m→15m；同一 lease id 只计一次（`_backoff_counted`）；确认死亡走
  120s `DEATH_BACKOFF_S`，不叠加 bring-up 失败；READY serving 清零；裁剪不驱逐 live lease id。
- r4 的顺序修复已在 beta：`ready_slugs` 跳过 FAILED/LOST 侧，且
  `test_active_serving_lease_wins_regardless_of_lease_order` 存在并通过。
- 结论：PASS（代码面 + 相关测试 + 真跑 tick 冒烟）。

### 2. 账号 `cooldown`：FAIL → 修复后 PASS

- 代码：`_clear_account_cooldown`（READY 时复用 `scheduler.on_success` 清零并 `store.update` 写回）；
  `_account_views` 同时读 `cooldown_until` / `consecutive_failures`。
- **修复前失败**：state 文件里 `cooldown_until="soon"`、`consecutive_failures="many"` 时，
  `float()` 直接抛 `ValueError`，整个 rotation tick 中断（不是“只告警不拖 tick”）。
  先失败夹具（回退 controller 到 `HEAD^`）：

```text
$ TMPDIR=/tmp/colab-supplyr6.liNGw4 PYTHONPATH=.:harness python3 -m pytest -q \
    tests/test_colab_supply_thin2_20261221.py::CooldownProofTest::test_corrupt_cooldown_fields_do_not_crash_tick
>       cooldown = float(getattr(acc, "cooldown_until", 0.0) or 0.0)
E       ValueError: could not convert string to float: 'soon'
1 failed in 1.48s
rc=1
```

- **最小修复**：新增 `_account_number()` 容错读取（坏值回退 default 并返回 `ok=False`）；
  `_clear_account_cooldown` 对坏字段也走 `on_success` + `update` 清写（READY 是可用实证），
  `_account_views` 用同一容错读取。字段名、类型、持久化位置不变。
- 回归测试：新增 `test_corrupt_cooldown_fields_do_not_crash_tick`；修复后通过。
- 结论：PASS（修复后），不改变正常 cooldown 语义。

### 3. 水位告警：标准路径 PASS；边界归属仍有开放低危

- 代码：`_observe_supply_watermark` → `harness/supply_watermark.py`；`relay_agents` 是主指标，
  缺失/过期/坏类型为 unknown（None）而不是 0；`agents: []` 且 group 指名后端才是测到的 0；
  `<2` 立即、`<3` 持续 600s 告警，恢复才关闭。
- 冒烟：missing agents 保持 unknown，无 alert/action；thin real rows（relay_agents=1）触发
  `SUPPLY-POOL_AGENTS_LOW-COLAB-OPEN` 并 `CreateLease` warm。见冒烟节。
- **开放低危（本 lane 不修）**：`agents` 为 list 时，非 dict/str 行被计入台数。探针：

```text
groups=[{"agents":[{"backend":"colab-a"},123,"kaggle-x"]}]
→ observed={"colab":2,"kaggle":1}（实际有效行只有 2 条，123 不是 agent 行）
groups=[{"agents":1,"members":["colab-a","kaggle-x"]}]
→ observed={"colab":1,"kaggle":0}（kaggle 没分到 agent，却被标成 observed=0）
```

- 影响：可能高估供给（掩盖变薄）或对未分配池误报 0。建议等 bridge 侧 r5 的归属口径落地后，
  再对齐 Python mirror 的“坏行 → unknown”语义；本 lane 不双修。

### 4. checkpoint 前置拆小：UNKNOWN（已知未实现，不是本 lane 新问题）

- `harness/supply_policy.py::idle_releases` / `warm_cancellations` 已有 in-flight / 未 checkpoint
  会话护栏纯函数，但 colab-lab 内没有生产调用方（只有测试/导出）。
- `docs/SESSION-PERSISTENCE-2026-11-23.md` §6 明确：周期性 checkpoint 仍是待办；
  `docs/LEASE-ROTATION.md` Phase 2（pi checkpoint + 冷恢复）未实现。
- 结论：UNKNOWN。本 lane 不改 checkpoint 流程，也不把纯函数护栏当成已接线。

## 测试（相关面）

```text
$ TMPDIR=/tmp/colab-supplyr6.liNGw4 PYTHONPATH=.:harness python3 -m pytest -q \
    tests/test_rotation.py tests/test_rotation_controller.py tests/test_rotation_dual_lease.py \
    tests/test_colab_supply_thin2_20261221.py tests/test_pool_scaleout_optimizations.py \
    tests/test_supply_policy.py tests/test_supply_watermark_alert_20261223.py \
    tests/test_lease_supply_refill_closure_20261223.py tests/test_bringup_backoff_counted_20261220.py \
    tests/test_colab_migration_cooldown_20261218.py
458 passed, 10 subtests passed in 8.55s
rc=0
```

## 冒烟节

- 模块/路径：`harness/rotation_controller.py` 的真实 tick + `harness/supply_watermark.py` /
  `harness/supply_policy.py`；四个既有 smoke 脚本都真跑控制器（临时 `rotation.json`、leases 快照落盘），
  不是只跑 unit/build。
- 确切命令与脱敏结果（无 token/凭据）：

```bash
TMPDIR=/tmp/colab-supplyr6.liNGw4 python3 tests/smoke_supply_watermark_alert_20261223.py
# rc=0 SMOKE_OK
# missing_agents: relay_agents=null, relay_observed=false, alerts=[], actions=[]
# thin_real_rows: relay_agents=1, alert=SUPPLY-POOL_AGENTS_LOW-COLAB-OPEN, create=warm:cozzy1141

TMPDIR=/tmp/colab-supplyr6.liNGw4 python3 tests/smoke_lease_supply_refill_closure_20261223.py
# rc=0 SMOKE_OK
# failure_backoff: bringup_backoff={"a":{"failures":1,"until":4000060.0}}, create_calls=1
# water_level_refill: create=[["c","colab-g","pool"]], pool_state={gap:1,min_serving:2,serviceable:1,top_up:"pool",unreachable:1}

TMPDIR=/tmp/colab-supplyr6.liNGw4 python3 tests/smoke_bringup_backoff_counted_20261220.py
# rc=0 SMOKE_OK
# backoff_counted 216→200（不驱逐 live id）, cozzy1147 failures=5495 未被重复 +1,
# cozzy1147 until_delta_from_now=900.0, create_accounts=["cozzy1148"]

TMPDIR=/tmp/colab-supplyr6.liNGw4 python3 tests/smoke_colab_supply_thin2_20261221.py
# rc=0 SMOKE_OK
# actions=["CreateLease"], policy={backend:19004,relay:18881}, policy_seen_at_create={colab-c:true}
# pool_state: serviceable=2, min_serving=4, gap=2, stagger_bypass="below_min_serving"
# primary_cooldown_until=0.0
```

## 登记面清单

| 面 | 结果 |
| --- | --- |
| registry | **无**。没有新增 provider/account/port/pool/zone 注册；`harness/__main__.py` 的 `TOOLS` 不变。 |
| env | **无**。没有新增或修改环境变量。 |
| 双写面 | **无**。`supply_watermark` 仍只由 `RotationController` 写入 `rotation.json`；账号 cooldown 仍只由 scheduler `StateStore` 写，本修复只清写既有字段。 |
| 冲突面 | **无新增**。只改 `rotation_controller.py` 的 cooldown 数值读取和一个回归测试；不碰 relay-status 写入、account map、proxy control、relay 策略，不与 bridge 侧 r5 重叠。 |
| schema | **不变**。字段名/类型/持久化位置均未改；坏字段被写回合法数值，无需迁移。 |

## 新问题

1. **已修（本 lane）**：账号 `cooldown_until` / `consecutive_failures` 坏字段会让 rotation tick 抛
   `ValueError`。
   - 现象：corrupt state + READY lease → `_clear_account_cooldown` 崩溃。
   - 证据：上面的失败夹具原文。
   - 影响：一个坏字段停掉整个补台轮转。
   - 建议/处置：容错读取 + READY 清写；已加回归测试。
2. **开放低危（未修）**：水位归属把 `agents` list 的非 dict/str 行计入台数；`agents < members`
   时未分到 agent 的池被标 `observed=0`。
   - 现象/证据：见 §3 探针输出。
   - 影响：可能高估供给或误报某池为 0。
   - 建议：等 bridge r5 的归属口径落地后对齐 Python mirror（坏行 → unknown），本 lane 不双修。
   - 已发 lane_notify milestone（`colab-supply-r6-20261223` seq 1）。

## 验收判定

| 项 | 判定 |
| --- | --- |
| 相关测试 | **PASS**（458 passed, 10 subtests） |
| 修改模块真跑冒烟 | **PASS**（4 个 smoke 全 rc=0） |
| bringup_backoff | **PASS** |
| 账号 cooldown | **PASS**（修复后；修复前 FAIL） |
| 水位告警标准路径 | **PASS**；边界归属有开放低危 |
| checkpoint 前置 | **UNKNOWN**（纯函数护栏未接线；Phase 2 未实现） |
| 生产 7 台 / 30 分钟恢复 | **UNKNOWN**（生产 `rotation.json` / relay-status 不在本执行端，不伪造 PASS） |

## 结算

只推 `fix/colab-supply-r6-20261223`；未直推 main/beta；未删分支；未做控制面构建/部署/重启；
未整读大文件；未用 `--no-filter` / `--unshallow` / `--find-object`；凭据只走 capability broker。
推送后 `ls-remote --heads origin fix/colab-supply-r6-20261223` 自核分支头；最终 head 见
lane_notify done 的 commit 字段。

COLAB-SUPPLY-R6-DONE
