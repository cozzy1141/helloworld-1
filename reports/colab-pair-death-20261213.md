# COLAB-PAIR-DEATH-20261213：成对租约 ~61min 同生同死

分支：`fix/colab-lease-pair-death-20261213`（基线 `origin/beta` @ `16554be`，
合并目标 `beta`）。数据快照：`colab-lease.json` `updated=1797167196`
（2026-12-13 13:06:36 本地），200 条租约、58 条终态样本。

## 1. 结论先行

1. **不是心跳没跑，也不是改造后心跳次数才变少。** 默认
   `COLAB_LEASE_EXECUTE_HEARTBEAT_INTERVAL_S=600`，61min 寿命内 5–6 次
   心跳正好是 600s 间隔的数学结果。当前证据不足以证明“心跳更密 = 更长寿”。
2. **最可能的直接原因是成对创建 → 成对回收。** 12h 内 14 条终态租约中
   12 条 <90min，最近两条都是 **61.5min**，且 77min 档位反复出现；这与
   active+warm 在同一 tick 创建、被上游按同一寿命窗口回收一致。
3. **落地改动只动“创建节奏”，不动心跳默认值：** warm 补位默认等最年轻的
   可服务租约满 `stagger_s=1800s`，池归零/active 不健康/临期时立即补位。
4. **地区偏好不强制。** 历史非美国样本只有 `ase n=3`、`euw n=1`，不足以下
   结论；现有 `3d070ea` 的“分配后按实测存活降权”已足够，本次不新增 region
   过滤。

## 2. 地区 × 寿命（按 `m-s-<region>` 前缀）

终态 = `stopped` / `failed` / `lost`，寿命 = `updated - started`。地区按
endpoint 的 `m-s-<token>` 取前 3 字母（`use1d4` → `use`）。

### 2.1 全部 58 条终态样本

| zone | n | 中位寿命 | 中位(h) | min | max | >1h | >3h |
|---|---:|---:|---:|---:|---:|---:|---:|
| use | 31 | 8181s | 2.27 | 1265s | 28830s | 26 | 12 |
| usw | 14 | 6470s | 1.80 | 1231s | 13376s | 9 | 4 |
| usc | 9 | 4695s | 1.30 | 1218s | 28817s | 7 | 2 |
| ase | 3 | 13250s | 3.68 | 4620s | 28808s | 3 | 2 |
| euw | 1 | 9403s | 2.61 | 9403s | 9403s | 1 | 0 |

### 2.2 最近 12h 启动的 14 条（现场 cohort）

| zone | n | 中位寿命 | 中位(h) | min | max | >1h | >3h |
|---|---:|---:|---:|---:|---:|---:|---:|
| use | 10 | 4623s | 1.28 | 3688s | 16089s | 10 | 2 |
| usc | 2 | 4659s | 1.29 | 4623s | 4695s | 2 | 0 |
| usw | 2 | 4666s | 1.30 | 4617s | 4716s | 2 | 0 |

最近 12h 全部 14 条：中位 **77.1min**，P25 76.8min，P75 78.4min；
12 条 <90min。对比全部历史 58 条：中位 **136.4min**。现场 cohort 明显更短，
和“最近开始成对 61–78min 死亡”一致。

### 2.3 地区偏好建议（只建议，不强制）

- 实测排序（中位）：`ase 3.68h` > `euw 2.61h` > `use 2.27h` >
  `usw 1.80h` > `usc 1.30h`。
- 但 `ase n=3`、`euw n=1`，样本量不足；且免费 Colab **分配时没有地区参数**，
  地区只能分配后从 endpoint 读到，不能主动选。
- 因此：**不新增 region 过滤/拒绝**。保留现有 `3d070ea` 的事后降权
  （US 整体按短命类，`euw4` 优先，未知地区不误伤）；等 `ase/euw` 样本
  各 ≥5 条再评估。

## 3. 心跳核查

实现：`harness/executor_lease.py`

- 开关：`COLAB_LEASE_EXECUTE_HEARTBEAT`，默认 `True`。
- 间隔：`COLAB_LEASE_EXECUTE_HEARTBEAT_INTERVAL_S`，默认 **600s**，最小 30s。
- 心跳内容：`print('lease-heartbeat')` 的 trivial `execute_code`，独立 worker
  线程、单飞、短超时；失败只记日志并推进 `last_heartbeat_at`。
- 计数：`heartbeats` / `heartbeat_failures` / `last_heartbeat_at`。

61min 寿命 ÷ 600s ≈ **6.1 次**，现场“每寿命 5–6 次”完全吻合，不能据此
推断心跳线程没工作。

### A/B 方案（可配置开关已存在，默认不盲改）

| 组 | 配置 | 样本要求 | 判定 |
|---|---|---|---|
| A（激进） | `COLAB_LEASE_EXECUTE_HEARTBEAT_INTERVAL_S=180` | ≥3 条租约 | 按寿命比较 |
| B（对照） | 默认 `600` | ≥3 条租约 | 按寿命比较 |

验收门槛：某组**连续 3 条 >3h** 视为 fixed；若两组仍 ~61–78min，则心跳不是
根因，保留 600s，转查地区/上游资源回收策略。注意：`<30s` 会被
`env_float(min=30)` 直接拒绝启动，不是静默夹取。

## 4. 创建错峰改动

### 4.1 行为

- 新配置 `stagger_s`（默认 `1800` 秒，`0` = 关闭）。
- 只约束 **warm 补位**：当 active 年轻且健康时，不立刻创建 warm，等**最年轻
  的可服务租约**（active/warm/pool）满 30min 再补。
- 立即补位的例外：
  - 可服务租约归零 → 第一条 active 立即创建，绝不等待；
  - active 不是 READY / `degraded`；
  - active 剩余寿命 ≤ `stagger_s + lead_s`；
  - 等待上限就是 `stagger_s`，不会无限期把 serviceable 压在 1。
- active 接班/failover 永远立即执行；warm 被提升为 active 后，新 warm 与
  接管者已经错开，不会重新同步成对死亡。
- 代价：冷启动/池归零后 serviceable 可能停在 1 约 30min（有上限，不是长期
  <2）；这是为了避免下一对再次同刻死亡。

### 4.2 文件

| 文件 | 改动 |
|---|---|
| `harness/rotation.py` | `DEFAULT_CREATE_STAGGER_S=1800`、`RotationConfig.stagger_s`、`_warm_stagger_remaining()`、`_capacity_actions()` warm 前错峰门、`stagger` shortfall 文案 |
| `harness/rotation_controller.py` | `load_rotation_config` 默认 1800、解析 `stagger_s` |
| `docs/LEASE-ROTATION.md` | `stagger_s` 配置、兜底规则、心跳 A/B |
| `harness/config.py` | 心跳间隔 A/B 说明（默认值不变） |
| `tests/test_rotation.py` | 7 个错峰回归测试；修正 `unittest.main()` 位置（原先在文件中部，直接跑只发现 68/108 条） |
| `tests/test_rotation_controller.py` | 默认/覆盖/`0` 关闭配置测试 |
| `tests/test_executor_lease.py` | 180s A/B 开关可通过且默认仍 600s |

## 5. 测试结果

均在本分支工作树、lease host 上执行：

```text
cd tests && python3 -m unittest test_rotation -q
Ran 108 tests ... OK

python3 tests/test_rotation.py -q
Ran 108 tests ... OK

PYTHONPATH=.:tests python3 -m unittest \
  test_rotation test_rotation_controller test_rotation_l2fix3 \
  test_rotation_l2fix4 test_rotation_tiers test_rotation_portfix \
  test_pool_scaleout_optimizations test_supply_policy \
  test_sched_region_aware_20261210 test_tier_small_sample_20261212 \
  test_budget_calibration_20261209 -q
Ran 512 tests ... OK

HOME=/root PYTHONPATH=.:tests python3 -m unittest \
  test_executor_lease test_config -q
Ran 175 tests ... OK
```

说明：直接跑 `test_config` 时本机 `HOME=/tmp` 会让
`test_defaults_with_clean_env` 期望 `/root` 失败；这是运行环境污染，
`HOME=/root` 下 175 条全绿，与本次改动无关。

## 6. 上线与回滚

- 部署后 `rotation.json` 不写 `stagger_s` 即为默认 1800s；写
  `"stagger_s": 0` 立即回滚为旧的“同 tick 补 warm”行为，不需要回滚代码。
- 观察：`pool_state.top_up_blocked == "stagger"` 与
  `pool_state.stagger_wait_s`；serviceable 是否在 30min 内回到 ≥2。
- 不在本分支合并 `main`、不做部署。

## 7. Marker

`COLAB-PAIR-DEATH-20261213-DONE`
