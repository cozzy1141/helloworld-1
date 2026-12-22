# Colab 台数变薄 P0 修复（thin2，2026-12-21）

- 分支：`fix/colab-supply-thin2-20261221`
- 基线：`main@9af86124c9705bd07076aa38851394d3dedfccd3`（本地隔离 clone `/work/colab-lab-supply2118`）
- 隔离临时目录：`/tmp/lane-supply2118`
- marker：`COLAB-SUPPLY-THIN2-DONE`
- 状态：**DONE（分支-only；未合 beta/main、未部署）**
- 生产最终验收：**UNKNOWN**（本沙箱不可见现网 `rotation.json` / `relay-status` / `account-backends.json`；仅按只读现网形态证据定位并做本地根因修复/冒烟）

## 0. Gate0（正向核验）

| 检查 | 结果 |
| --- | --- |
| hostname 非 `hcss-ecs-47d5` | `69d09d257a95`（12-hex 仅作辅助；另核验 `/work` 与仓库） |
| `/work` 存在且目标为 git 仓库 | 是；`/work/colab-lab` 为 git 仓库 |
| 远端经 `insteadOf` 重写到 broker (`code.stickland.top`) | 是（`https://github.com/`、`git@github.com:`） |
| 磁盘 | `/work` 与 `/tmp` 同一 overlay：可用 107G（2% used） |
| 隔离工作区 | `/work/colab-lab-supply2118`，branch `fix/colab-supply-thin2-20261221` |
| 凭据 | 仅 broker；报告/提交/日志不含任何 token 值 |

## 1. 结论摘要

现网形态（只读证据边界，不作为 PASS 证据）：Colab 池 5→3 后长期停在 3（21:03–21:25），`min_serving unmet 2/4（缺口 2）` 同时 `warm 错峰等待 438s`；main 缺 7496 错峰放行，且补台创建路径未在下发租约前把自动映射 backend 的 relay 监听策略写到 `listen.backend`，同时 controller 未把 READY 实证回写到 scheduler 账号冷却。三项叠加形成「变薄不补台 / 补台不注册 / 冷却号被无谓排除」。本分支仅做代码修复与本地真实 key-path 冒烟；生产台数与 30min 验收维持 **UNKNOWN**。

## 2. 先失败夹具（修复前实测）

新增 `tests/test_colab_supply_thin2_20261221.py`，三条 fixture 分别锁「变薄不补台」「补台不注册」「冷却不清理」。先把 `harness/rotation.py`、`harness/rotation_controller.py` 临时恢复到基线 `25ea8f3`（仅 2 个代码文件），运行：

```bash
PYTHONPATH=harness python3 tests/test_colab_supply_thin2_20261221.py
```

修复前 rc 原文：`PREFIX_RC=1`，日志 `/tmp/lane-supply2118/prefix_test.log` 关键断言：

- `test_thinning_replenishes_capacity` → `AssertionError: 'stagger' == 'stagger'`（`top_up_blocked=stagger`，2/4 缺口不补台）
- `test_replenish_registers_before_create` → `AssertionError: False is not true : relay policy must exist before manager.create launches executor`（colab-e 创建瞬间无策略文件）
- `test_ready_lease_clears_stale_cooldown` → `AssertionError: 4000600.0 != 0.0`（READY 后 scheduler cooldown 未清）
- 汇总：`Ran 3 tests ... FAILED (failures=3)`

恢复修复后同一命令 rc=0：`Ran 3 tests ... OK`。

## 3. 根因定位（只读现网形态 → 代码卡点）

### 3.1 变薄不补台（补位被错峰挡死）

- `harness/rotation.py:_capacity_actions` 在 `want_warm` 时先算 `_warm_stagger_remaining`，只要 `wait_s>0` 就 `_block("stagger", ...)` 并 `return []`，**没有判断 `serving < floor`**。
- 这正对应只读形态 `min_serving unmet 2/4（缺口 2）` + `stagger_wait_s=438s`：低于下限仍被错峰自我设限。`origin/beta` 已有 7496（`c8dfd4b`）实现「错峰只是达标后的相位优化，低于 min_serving 先补缺口」，main 缺失；本分支只吸收该最小 diff（`harness/rotation.py` + `tests/test_rotation.py` 对应新增回归），未改 beta/main。
- 修复后 `pool_state` 增加 `stagger_bypass="below_min_serving"` 与 `stagger_bypass_detail`，`reason` 追加「错峰放行（低于 min_serving 先补缺口）」，达标（4/4）时错峰仍生效。

### 3.2 补台不注册（新 backend 无 relay 监听策略）

- `rotation_controller.py:_create_with_short_retry` 直接 `mgr.create(...)`；此前只有 primary 端口迁移与端口冲突改派调用 `_ensure_relay_policy`。自动映射出的新 backend（如 `colab-e/f`，19006+）在 `harness/relay-backends/` 没有同名模板；controller 运行时若不先写 `~/.config/bridge/executors/<backend>.json` 的 `listen.backend`，执行端连上但 relay 永不监听该端口 → 探活/可达性失败 → 不计 `serviceable` → 反复补位烧 8/hr 预算与退避，形成「补台不注册」的 L5R2 同形故障。
- 修复：新增 `_relay_policy_port_for_create`、`_policy_owned_by_pending_migration`、`_ensure_policy_before_create`，在所有 `CreateLease`（含短命认领换号重试）调用 `manager.create` **之前**复用 `_ensure_relay_policy` / `relay_policy.write_backend_policy` 下发策略：
  - primary 迁移 `pending/verifying` 期间由迁移状态机独占该 backend 策略，不覆盖；
  - 手动映射端口冲突告警路径保持旧契约（只告警、不写用户手工策略）；
  - 已配置 `relay_policy_dir` 但策略下发失败时拒绝拉起未注册租约并告警 `relay_policy_register_failed` / `relay_policy_port_missing`（未配置策略目录的离线/回放保持无副作用）。

### 3.3 账号冷却（READY 后旧 cooldown 仍挡补位）

- `scheduler.on_failure` 会把 `cooldown_until = now + backoff_seconds(consecutive_failures)` 持久化到账号状态；`rotation_controller._update_bringup_backoff` 只清内存 `_backoff` / `_death_backoff`，未清 `StateStore` 账号行。运行时已成功 READY 后，下一次回收换号仍可能因旧冷却不能用该账号，缩小补位候选。
- 修复：新增 `_clear_account_cooldown`，在 ACTIVE 且 `role in SERVING_ROLES` 的 READY 证据上复用 `scheduler.on_success` 清 `cooldown_until`/`consecutive_failures`，仅更新已存在账号（`store.update` 绝不隐式插入），失败只告警不拖垮 tick。

### 3.4 bringup / successor 卡点核查（未发现全局锁死，登记边界）

- bringup 退避：`_update_bringup_backoff` 两套独立预算（从未 READY 的 bring-up 指数退避按 lease 只计一次；确认死亡短冷却 120s；READY 清两套退避）；短命计数仅对存活 ≥1800s 清零（COLAB-P0-1），`backoff_counted` 截断保护仍由既有测试锁住；`pick_account` 退避逐账号生效，不会把全池锁死。
- successor：`_successor_dispatch_gate` 要求 staging 就绪且 relay/探活证据可达；其 `unreachable` 判定与可达性/权重同源，不是独立全局开关。此前新 backend 不注册会直接表现为 successor unreachable；3.2 修复补齐注册前置。
- 仍保留的已知风险（本轮不盲改既有契约，进 PLAN 欠账）：审计 A 8/hr 限流只豁免 active 可能使 floor 补位排队；B `effective_min_serving` 随 N 截断到 N-1；C `_pool_replace_dead` 被任意 STARTING pool 成员挡轮；D unreachable ACTIVE 仍占 holding 槽位；fresh STARTING grace 会短暂挡住 parallel warm（既有回放校准锁定）。

## 4. 最小修复面

- `harness/rotation.py`：吸收 beta 7496 错峰放行 23 行（`_capacity_actions` / `_finalize_pool_reason` / `_warm_stagger_remaining` 文档）。
- `harness/rotation_controller.py`：
  - 创建前 relay 策略注册（`_relay_policy_port_for_create` / `_policy_owned_by_pending_migration` / `_ensure_policy_before_create` + `_create_with_short_retry` 接入）；
  - READY 清除持久化账号冷却（`_clear_account_cooldown` + `_update_bringup_backoff` 接入，复用 `scheduler.on_success`）。
- `tests/test_rotation.py`：吸收 beta 7496 配套回归（8 账号/floor=4/2 服务/438s 等）。
- 复用既有模块 `relay_policy.write_backend_policy`、`scheduler.on_success`，无重复策略/冷却实现。

## 5. 回归与真实冒烟

定向回归（均 `rc=0`）：

| 模块 | 结果 |
| --- | --- |
| `tests/test_rotation.py` | `Ran 113 tests ... OK` |
| `tests/test_rotation_controller.py` | `Ran 150 tests ... OK` |
| `tests/test_rotation_portfix.py` | `Ran 24 tests ... OK` |
| `tests/test_rotation_reachability.py` | `Ran 11 tests ... OK` |
| `tests/test_bringup_backoff_counted_20261220.py` | `Ran 5 tests ... OK` |
| `tests/test_supply_policy.py` | `Ran 43 tests ... OK` |
| `tests/test_scheduler.py` | `Ran 21 tests ... OK` |
| `tests/test_rotation_dual_lease.py` | `Ran 25 tests ... OK` |
| `tests/test_rotation_proxy_target.py` | `Ran 4 tests ... OK` |
| `tests/test_rotation_executor_events.py` | `Ran 27 tests ... OK` |
| `tests/test_rotation_l2fix4.py`（`PYTHONPATH=.:harness`） | `Ran 34 tests ... OK` |
| `tests/test_account_prep.py`（`PYTHONPATH=.:harness`） | `Ran 17 tests ... OK` |
| `tests/test_colab_supply_thin2_20261221.py` | `Ran 3 tests ... OK` |

真实 key-path 冒烟（模块：`tests/smoke_colab_supply_thin2_20261221.py`，真跑 `RotationController.tick()` enabled，真实写策略文件/状态文件/`StateStore` + 调用 `supply_policy.evaluate_supply` 影子出口）：

```bash
PYTHONPATH=harness python3 tests/smoke_colab_supply_thin2_20261221.py
```

rc 原文：`SMOKE_RC=0`；stdout 原文首行 `SMOKE_OK`，关键实测：

- `actions=["CreateLease"]`，`plan_reason` 含 `min_serving unmet 2/4（缺口 2）...错峰放行（低于 min_serving 先补缺口）`
- `policy={"backend": 19004, "relay": 18881}`，`policy_seen_at_create={"colab-c": true}`（create 调用瞬间 `<policy_dir>/colab-c.json` 已存在）
- `pool_state={serviceable:2, min_serving:4, gap:2, stagger_wait_s:438.0, stagger_bypass:"below_min_serving", top_up:"warm"}`
- `primary_cooldown_until=0.0`
- `shadow_outlet={"mode":"shadow","consumed":false,"rows":[{kind:"replenish",source:"colab",count:2,mode:"shadow",...}]}`

## 6. Shadow 出口登记

- **决策面主出口（已有，fanout 统一状态）**：`rotation.json` 的 `last_plan.pool_state` 新增落盘 `stagger_bypass` / `stagger_bypass_detail`（含 serviceable/min_serving/缺口/错峰剩余秒），随每 tick `_write_state` 写；告警出口 `rotation.json.alerts` 新增 `relay_policy_register_failed`、`relay_policy_port_missing`，恢复日志 `rotation relay policy ready backend=... port=...`、`rotation account cooldown cleared account=...`。
- **供给影子出口（复用，不新建）**：`harness/supply_policy.py:evaluate_supply(enabled=False)` → JSONL 默认 `default_state_dir()/supply-shadow.jsonl`（可由 `COLAB_SUPPLY_SHADOW_FILE` 覆盖），每行严格 `{ts,kind,source,account,count,reason,mode:"shadow"}`，零消费（不改 state、不占 8/hr、不建租约）。冒烟已真实调用并断言 `mode=shadow` / `consumed=false` / state 前后相等 / 字段集完整。
- 若影子文件缺失：`_append_jsonl` 自动建父目录写入；若目录不可写则该出口失败只影响影子观测，不阻塞生产 tick。若 `rotation.json.pool_state` 字段缺失：旧版本状态无此字段，升级后下一 tick 自动补齐；若生产 30min 内仍无 `stagger_bypass`/`gap` 字段，说明部署未生效或配置无 `stagger_s`，按 UNKNOWN 处理并回读 `rotation.json` 与部署提交。

## 7. 全流程资源清单与欠账（PLAN）

| 资源/路径 | 用途 | 缺失/异常时怎么办 |
| --- | --- | --- |
| `/work/colab-lab-supply2118` | 隔离分支工作区 | 缺失则重新 `cp -a /work/colab-lab` 隔离 clone，不碰共享 checkout |
| `harness/rotation.py` | 7496 错峰放行决策 | 若缺失回退，`tests/test_colab_supply_thin2_20261221.py::StaggerThinTest` 先失败；从 `origin/beta` 重新核对 `c8dfd4b` diff |
| `harness/rotation_controller.py` | 创建前策略注册 + READY 清冷却 | 若缺失，`ReplenishRegistrationTest` / `CooldownProofTest` 失败；策略目录未配置时保持离线无副作用 |
| `tests/test_colab_supply_thin2_20261221.py` / `tests/smoke_colab_supply_thin2_20261221.py` | 先失败夹具 + 真实冒烟 | 缺失则从本报告命令重建并先对基线跑出 rc=1 |
| `~/.config/bridge/executors/<backend>.json` | relay 监听策略（`listen.backend`） | 目录已配置但缺失/不可写：拒绝拉起未注册租约并告警；生产目录权限/模板缺失需运维修复，keepalive 每分 `relay_policy.py` 兜底静态安装 |
| `~/.local/state/colab-lab/rotation.json` | `last_plan.pool_state` / alerts 可观测出口 | 不可写时 tick 状态落盘告警；生产巡检直接回读 `last_plan.pool_state.serviceable/min_serving/gap/stagger_bypass` |
| scheduler `StateStore` 账号状态文件 | `cooldown_until`/`consecutive_failures` 清理 | 账号/状态文件缺失或只读：`_clear_account_cooldown` 安全跳过/只告警，不影响 tick |
| `supply-shadow.jsonl`（或 `COLAB_SUPPLY_SHADOW_FILE`） | 影子供给决策 JSONL | 自动建目录写入；不可写仅影子观测丢失，不阻塞生产 |
| 生产主机 `rotation-status` / `relay-status` / `account-backends.json` | 现网台数与注册核验 | 本沙箱不可见 → 保持 UNKNOWN；部署后需在现网运行 30min 窗口验收（`active>=4 AND relay>=4` 持续 30min），不得用本报告本地冒烟替代 |

**欠账进 PLAN（本轮不做）**：
1. **未合 beta/main、未部署**（任务约束）；生产最终验收 UNKNOWN，待授权部署后跑 `replenish_canary` 30min（rc=0 PASS / 1 FAIL / 3 UNKNOWN）并回读 `relay-status` 台数。
2. 审计 §9 A/B/C/D：8/hr 限流对 floor top-up 的豁免、`effective_min_serving` 随 N 截断、pool replace 被 STARTING 挡轮、unreachable ACTIVE 占 holding 槽位；均为既有行为，先登记避免破坏既有回放/测试契约。
3. 手动映射端口冲突时保持旧契约不自动写策略；需运维按 `port_conflict_manual` 告警修复端口/策略后再补台。
4. 未配置 `relay_policy_dir` 的离线/回放模式不做注册强制（兼容旧测试/离线）；生产部署必须确认 controller 传入策略目录（keepalive/服务配置检查）。
5. 本分支只推 `fix/colab-supply-thin2-20261221`，不推 main/beta；beta 上其他分叉提交未纳入本轮。

## 8. 新问题（本轮发现，如实登记）

- `relay_policy` 注册前置仅在 controller 显式配置 `relay_policy_dir` 时生效；若生产 unit 启动未传该参数，仍会回到「创建但未注册」路径。部署验收必须同时核对 controller 启动参数与 `relay_policy.py` 文件产出。
- 手动映射端口冲突路径为保持既有测试/契约仍只告警不写策略；意味着手动冲突 backend 仍可能创建后不监听，需依赖告警与运维处理（未在本轮强改）。
- 错峰放行仅解决「低于 min_serving」；审计 A（8/hr 限流）在极端连续创建后仍可能让 floor 补位排队，本轮保留既有语义，列为后续 PLAN 项。
- 生产只读状态不可见导致根因定位依赖既有只读快照/审计形态与本地复现，现网最终效果仍 UNKNOWN。

`COLAB-SUPPLY-THIN2-DONE`
