# Relay supply thinning R2 checkpoint：8/hr 限流压住 floor 补位（2026-12-23）

- Lane：`fix/relay-supply-thinning-r2-20261223`
- Marker：`RELAY-SUPPLY-THINNING-R2-DONE`
- Repo：`colab-lab`；基线 `main` @ `7fd7cee`（隔离 clone `/work/colab-relaysupplyr2-a9469532`，会话迁移后按同一配方从 broker 重建；未用共享 checkout）
- 范围：只做 checkpoint 子路；只推本 fix 分支，不合 main/beta、不部署。
- 结论：定位一个 **colab 补台/relay 供给变薄机制**——`8/hr` 全局限流会丢掉
  `serviceable < min_serving` 的 floor 补位（thin3 报告欠账 #3，属既有欠账、
  未重复 thin2/thin3/thinning-check 已修项）。本轮修掉限流丢动作后
  `pool_state` 仍残留 `stagger_bypass*` 的发布态矛盾（红→绿夹具 + 真 controller
  tick 冒烟）；限流策略本身是否给 floor 补位开豁免需 keeper 决策，给出后续子路规格。

## 0. Gate0（正面核）

| 条件 | 实测 | 结论 |
| --- | --- | --- |
| 落租约宿主 | 当前 hostname `bad4393d9a38`（12 位 hex 不单独作为沙箱证明；`/work` 可写且 `df` 充足） | 通过 |
| `/work/colab-lab` 是 git 仓 | `git rev-parse --is-inside-work-tree` → `true`；origin=`https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git` | 通过 |
| remote 经 insteadOf 指向 broker | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof` 覆盖 `https://github.com/` 与 `git@github.com:` | 通过 |
| 磁盘 | overlay 108G，可用 105G（4% used，≥20G） | 通过 |
| 隔离 | 独立 clone `/work/colab-relaysupplyr2-a9469532`；`TMPDIR=/tmp/relay-thin-r2-a9469532` | 通过 |
| 凭据 | 只走 capability broker；报告/日志/提交不含凭据值 | 通过 |

## 1. 根因证据（可复核）

机制在 `harness/rotation.py`：

1. `_plan_impl` / `_capacity_actions`：`serviceable < min_serving` 时不被错峰挡住，
   置 `stagger_bypass="below_min_serving"` 并发 `CreateLease`（warm/pool 补位）；
2. `plan()` 末尾 `_apply_create_rate_limit(out, cfg, creates_last_hour)`：当近 1h
   创建数 `used >= max_creates_per_hour`（默认 8）时，丢掉全部非 active 的
   `CreateLease`，只把 `top_up_blocked="rate_limited"`；
3. 旧实现不清理上述 `stagger_bypass` / `stagger_bypass_detail` /
   `stagger_wait_s`，导致 `last_plan.pool_state` 同时发布“已错峰放行”与“rate_limited”，
   且 floor 缺口的 warm/pool 补位本轮确实被丢弃（只能等 active 故障接班或窗口滑出，
   期间 serviceable 停在 min_serving 以下 = 供给变薄）。

复核证据（真实调用 `rot.plan`）：

```text
$ PYTHONPATH=harness python3 -m pytest -q tests/test_relay_supply_thinning_r2_20261223.py  # 修复前
FAILED ... AssertionError: 'stagger_bypass' unexpectedly found in
{'serviceable': 1, 'min_serving': 2, 'gap': 1, 'top_up_blocked': 'rate_limited',
 'top_up_blocked_detail': '近 1h 已创建 8/8', 'stagger_wait_s': 438.0,
 'stagger_bypass': 'below_min_serving', ...}
1 failed, 1 passed
RC=1
```

既有锁定行为（第三方测试证据）：`tests/test_rotation.py::RotationPlanTest::
test_create_rate_limit_drops_warm_but_keeps_active_failover` 明确断言在
3 账号/floor=2/active=1/`creates_last_hour=8` 时 `CreateLease == []` 且出
`create_rate_limited`——证明 floor 补位当前会被 8/hr 限流压住；改限流语义需 keeper 决策。

## 2. 本轮最小修复（发布态自洽）

`harness/rotation.py::_apply_create_rate_limit`：当限流把本轮 warm/pool
`CreateLease` 全部丢掉时，同时 `pop` 掉 `stagger_bypass` /
`stagger_bypass_detail` / `stagger_wait_s`，避免发布“已放行”假象。未改
`max_creates_per_hour` 预算、未改 active 接班豁免、未改任何补位决策。

失败夹具与修复后：

```text
$ TMPDIR=/tmp/relay-thin-r2-a9469532 PYTHONPATH=.:harness python3 -m pytest -q \
    tests/test_relay_supply_thinning_r2_20261223.py
2 passed in 0.34s
RC=0
```

（同一文件含两条：限流全丢时清残留；used=7/cap=8 仍放行 1 条时保留 bypass 并在 reason 里可见。）

定向回归：

```text
$ TMPDIR=/tmp/relay-thin-r2-a9469532 PYTHONPATH=.:harness python3 -m pytest -q \
    tests/test_rotation.py tests/test_relay_supply_thinning_r2_20261223.py \
    tests/test_rotation_proxy_target.py tests/test_colab_supply_thin2_20261221.py \
    tests/test_pool_scaleout_optimizations.py
141 passed, 8 subtests passed in 1.22s
TARGET_RC=0
```

## 3. 真冒烟（真跑 RotationController.tick，非仅 unit）

模块：`harness/rotation.py`（经真 `RotationController.tick()` enabled、临时部署
目录真实落盘 rotation 状态/策略目录）。

```text
$ TMPDIR=/tmp/relay-thin-r2-a9469532 PYTHONPATH=harness \
    python3 tests/smoke_relay_supply_thinning_r2_20261223.py
SMOKE_OK
{"actions": ["Alert"], "alerts": ["create_rate_limited"], "creates": [],
 "creates_last_hour": 8, "max_creates_per_hour": 8,
 "plan_reason": "healthy, remaining=21600s + min_serving unmet 1/2（缺口 1）, 未补位原因: rate limited（近 1h 已创建 8/8）",
 "pool_state": {"accounts": 3, "backoff_accounts": 0, "gap": 1, "max_serving": 2,
   "min_serving": 2, "serviceable": 1, "starting": 0, "starting_stalled": 0,
   "top_up": "warm", "top_up_blocked": "rate_limited",
   "top_up_blocked_detail": "近 1h 已创建 8/8", "unreachable": 0,
   "warm_present": false, "warm_valid": false}}
SMOKE_RC=0
```

冒烟场景：3 账号 floor=2，仅 1 条 active（缺口 1，错峰等待 438s），租约存储
近 1h 共 8 条创建（1 active + 7 已停止历史行）→ 真触发 8/hr 限流；断言本轮
`CreateLease` 为空、`create_rate_limited` 告警、`pool_state` 无 `stagger_bypass*`
残留且 reason 为 rate limited。输出已脱敏，无凭据。

## 4. 后续子路规格（限流策略，需 keeper 决策）

- 子路名建议：`fix/colab-floor-create-ratelimit-<date>`。
- 目标：决定 `serviceable < min_serving` 的 floor 补位是否豁免
  `max_creates_per_hour`（类似 active failover 与 7496 错峰豁免）。
- 可选方案：
  A. floor 补位（warm/pool 且 serviceable<min_serving）不占 8/hr 配额，仍保持
     `create_rate_limited` 告警与 `top_up_blocked_detail` 记录；
  B. 保留总上限但为 floor 补位预留最低额度（例如 cap 满时仍允许补到 floor）；
  C. 维持硬上限，改为在 `pool_state` 发布 `rate_limit_floor_gap=true` 供运维告警。
- 必改夹具：替换/新增 `tests/test_rotation.py::test_create_rate_limit_drops_warm_but_keeps_active_failover`
  的 floor 场景预期（当前锁旧行为，直接改会失败）；补一条 controller tick 冒烟覆盖
  `creates_last_hour>=cap && serviceable<min_serving` 时按选定方案动作。
- 验收：选定方案的红→绿夹具 + 真 `RotationController.tick` 冒烟 + 定向 rotation 回归；
  只推 fix 分支，部署后回读 `capacity.creates_last_hour`、`last_plan.pool_state`
  与 relay agents/`serviceable` 持续 30min。

## 5. 登记面清单

| 面 | 位置 | 本轮结果 |
| --- | --- | --- |
| 限流决策 | `harness/rotation.py::_apply_create_rate_limit` | 未改 cap/动作决策；只清限流全丢后的 stagger 残留 |
| 池发布态 | `last_plan.pool_state` | 修复后无 `stagger_bypass*` 残留；`top_up_blocked=rate_limited`、缺口可见 |
| 夹具 | `tests/test_relay_supply_thinning_r2_20261223.py` | 修复前红、修复后绿（2 passed） |
| 冒烟 | `tests/smoke_relay_supply_thinning_r2_20261223.py` | 真 controller tick，`SMOKE_OK` / rc=0 |
| 既有锁定测试 | `tests/test_rotation.py` | 未改；其旧 floor 限流预期留给后续子路决策 |
| 线上状态 | 生产 `rotation.json`/`relay-status`/台数 | **UNKNOWN**（本执行端不可见，不伪造） |
| 8059/8.08MB 事件 | 仓库 reports/docs/tests/harness 与 `/work/.executor` | 未定位到对应报告/证据（保持 **UNKNOWN**，不编造） |
| 分支 | `origin/fix/relay-supply-thinning-r2-20261223` | 只推本 fix 支；未推 main/beta；未删分支 |

## 6. 全流程节（资源 / 缺失怎么办 / 欠账）

- 资源：隔离 clone `/work/colab-relaysupplyr2-a9469532`（会话迁移后已重建，未丢提交）、
  `TMPDIR=/tmp/relay-thin-r2-a9469532`、broker remote。checkout 缺失时按 broker +
  insteadOf 配方重新 depth-1 clone；仍不通则 `lane_notify blocked` 零写停。
- 生产只读状态不可见 → 线上相关项保持 UNKNOWN；本 lane 不部署、不重启。
- 欠账（PLAN）：① keeper 决定 8/hr 对 floor 补位的策略（见 §4）；② 合并本 fix 支到
  beta 后部署并做 30min 台数验收；③ 8059/8.08MB 原始事件证据仍需控制面/日志侧补充定位。

## 7. 新问题

- 无新增未修问题（本轮定位的限流发布态残留已在同支修复；限流策略本身作为已知欠账
  给出后续子路规格，等待 keeper 决策）。

结算状态：**已结算待合**（只推 fix 分支，merge 由 keeper/merge lane 处理）。

`RELAY-SUPPLY-THINNING-R2-DONE`
