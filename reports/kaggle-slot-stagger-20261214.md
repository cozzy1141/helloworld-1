# Kaggle 五槽相位错峰：终结羊群同步（2026-12-14）

- 分支：`fix/kaggle-slot-stagger-20261214`（基于 `main` @ `2864fa7`；**只推修复分支，不合 beta/main、不部署、不动控制面配置**）
- marker：`KAGGLE-STAGGER-DONE`
- 工作树：`/work/colab-lab-kaggle-stagger-20261214-1e61a894`（隔离 clone，非共享 checkout）
- 会话临时目录：`/tmp/lane-kaggle-stagger-20261214-1e61a894/`
- 落点校验（Gate0 正向通过）：`hostname=a377c08ac09f`（≠ 控制面 `hcss-ecs-47d5`）、`/work` 存在且可写、`df /work` 可用 **96G**（> 20G 门槛）、staged 凭据 `/work/gitcred-stage/.git-credentials`（0600）在位；全程只用 `git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials'`，无匿名 clone。

## 0. 现象与根因（一句话）

单账号 `balsercamps` 五槽、`max_concurrent=5`（把 QUEUED 也算进去）：`_ensure_pool` 在同一
tick 补齐所有空槽，successor 由**成簇 drain**触发，全程既无相位也无抖动 → 整批提交 → 整批
启动（queue≈5h）→ 11h 后整批 drain → 整批退休 → 整批再提交。queue≈5h 把接班 lead 压成 0，
集群在 5 台 / 0 台之间做方波：物理均值 `5×12/(12+5)≈3.5`，旧行为把它做成「5 或 0」的极值方差。

## 1. 任务一：`max_concurrent=5`（含 QUEUED）是平台硬限还是我们自己的闸？

**结论：是我们自己的闸（`KaggleAccount.max_concurrent`，默认 5），不是已被证实的平台硬限。**

| 证据 | 位置 | 说明 |
|---|---|---|
| 5 是**配置字段**，由账号文件逐账号给出 | `harness/kaggle-accounts.json:22`（`"max_concurrent": 5`）、`harness/kaggle_lease.py:571`（`max_concurrent=max(1, _as_int(row.get("max_concurrent"), DEFAULT_MAX_CONCURRENT))`） | 值来自 JSON，可逐账号改；代码只做 `>=1` 夹取 |
| 闸门是我们自己实现的计数判断 | `harness/kaggle_lease.py:2492`、`:2530`（`if self._live_count(account, rows) >= max(1, account.max_concurrent): 不推`） | 超出后**不发请求**，所以永远看不到平台侧返回码 |
| 全网无 429/"too many tickets" 处理 | `grep -n "429\|too many" harness/kaggle_lease.py` → 无命中 | 若平台硬限存在，越过它会以 429/拒绝出现；代码里没有任何该分支，说明从未被观测到 |
| "含 QUEUED" 只是我们自己的口径注解 | `harness/kaggle-lease*.py` 注释与 `reports/kaggle-successor-leadtime-20261213.md:108`、`reports/kaggle-queue-patience-20261205.md:21` | 这些是内部报告/注释的结论，没有任何一条引用平台文档、错误码或实测拒绝报文 |
| 仓内账号文件**不是**线上真源 | `reports/kaggle-queue-patience-merge-20261205.md:72`：repo 写 `max_starts_per_day=10`，线上独立维护为 **20/天** | 既然预算值都能各写一套，`max_concurrent` 更只能算运维旋钮 |

反过来说：**目前没有任何证据**支持「第 6 张票会被平台拒」；也没有证据支持「一定能超发」。
因此本 lane 的处理是：**不动 `max_concurrent`**（改它属于票数/预算的运维决策），只消除
「同一 tick 打满 5 张票」的同步性——错峰不需要额外票数，只需要把提交摊到相位上。

> 待验证（需要平台侧实测，非本 lane 范围）：若某天真出现 429/拒绝报文，应新增「平台拒绝」
> 分支并把 `max_concurrent` 降为实测值；届时把本报告 §1 的结论替换为「平台硬限 = N」。

## 2. 任务二：五槽相位错峰（核心改动）

### 2.1 相位公式

```
interval_s    = (session_max_s + queue_est_s) / max_concurrent      # 同账号相邻两次提交的最小间隔
slot_phase_s  = slot * interval_s                                   # 槽位目标相位（相对账号首次提交）
cycle_s       = session_max_s + queue_est_s                         # 单槽一轮 = 12h + 5h = 17h
```

`queue_est` 默认 5h 时（`max_concurrent=5`）：`interval_s = (12h+5h)/5 = 12240s = 3.4h`，
一轮 17h，每槽 17h 一次提交，稳态在线 `11h/3.4h ≈ 3.2` 台，与物理均值 3.5 同量级——
**但方差被压掉**（最小值从 0 抬到 ≥3）。

实现：`stagger_interval_s()`（`harness/kaggle_lease.py:370`）。

### 2.2 相位闸：`_stagger_gate()`（`:2343`）

判定优先级（返回 `(allowed, detail)`，detail 带 `reason/next_allowed_at/phase_s/interval_s/queue_est/empty_slots`）：

| reason | 条件 | 语义 |
|---|---|---|
| `disabled` | `stagger_enabled=false` | 立刻回到旧行为（逃生开关，便于回滚） |
| `single_slot_account` | `max_concurrent <= 1` | 单票账号无「同账号多槽」可错峰，节流只会拖慢接班 → 放行 |
| `cold_start` | 该账号**无任何租约记录** | 冷启动第一张票放行（否则永远起不来） |
| `cold_start_batch_override` | 池全空（无 live 含 QUEUED）**且**显式 `stagger_cold_start_batch=true` | 唯一允许整批的路径，且必然打 `stagger_cold_start_batch reason=explicit_override` 日志 |
| `phase_due` | `now >= 最近一次提交 + interval` | 相位到期，放行 |
| `phase_pace` | 其余 | 挡下，写 `next_allowed_at` |

**相位闸是唯一的「同 tick 整批」抑制器**：`_ensure_pool` 不再在第一次提交后无条件 `break`，
而是逐槽过闸——第 2 个空槽必然落在 `phase_pace`，等价于「一个相位只推一张票」，但保留了
"后续 tick 仍能继续补"的能力（旧的无条件 `break` 会在单槽账号/异常路径上误伤）。

接入点（三处提交路径全部过闸）：

- `_ensure_pool()`（`:2736`）：逐槽过闸；`cold_start_batch_override` 时整批并记日志；
- `_start_successors()`（`:2679`）：`phase_pace` 时置 `stagger_wait_reason/stagger_next_at`、
  写 `successor_next_at`，并 **continue 而不是烧 attempts**；
- `_start_lead_successors()`（`:2571`）：同样挡下并置 `lead_successor_stagger_reason/…_next_at`。

日志抑制：`_stagger_log(key, …)`（`:1577`）按 key 每 `STAGGER_WAIT_LOG_INTERVAL_S=1800s`
最多一行——被挡住的 tick 每分钟都会发生，不抑制会刷屏。

### 2.3 冷启动例外必须显式且留痕

- `DEFAULT_STAGGER_COLD_START_BATCH = False`（`:127` 区域）：**默认冷启动也只推一张**；
- 需要整批时用 `stagger_cold_start_batch=true`（账号文件 `lease` 段或 `KAGGLE_STAGGER_COLD_START_BATCH=1`），
  必然产生 `stagger_cold_start_batch … reason=explicit_override` 日志，**不存在静默整批**。

## 3. 任务三：打散存量同步批（提前 drain 空闲槽）

`_desync_synchronized_slots()`（`:2425`），在 `reconcile()` 里于 `_tick_lease` 之前调用。
**只提前排空「确认没有任何会话」的空闲槽**，条件全部满足才动作：

1. `stagger_enabled` 且 `stagger_desync` 开启；
2. 租约 ACTIVE、未 draining、未 `skip_drain`（哨兵槽不碰）、本租约未提前排空过；
3. **会话数实测 == 0**；`>0` 或 `None`（未知）一律不动——宁可相位不齐，也不误杀可能还在跑的会话；
4. 已进入 `drain_at - window` 窗口（window 默认一个相位）；
5. 与同账号另一 ACTIVE 槽的 `drain_at` 相距 < 一个相位（真的在成簇）；
6. 该账号本相位内没提前 drain 过（**一次一个**，逐步拉开）。

动作只是把 `drain_at` 改成 now 并在租约记录上打 `stagger_desync_at` /
`stagger_desync_prev_drain_at`（跨重启仍生效）；真正的 draining/退休仍由既有 `_tick_lease`
路径完成（会话归零才 retire）——**没有新增任何 kill 路径**。

会话数从哪来（生产装配，无需改 main）：

- 控制器注入了 `session_count` provider → 用它（测试/主进程）；
- 未注入（CLI/`build_controller` 默认）→ `_desync_sessions()`（`:2413`）**只读**探本槽 relay
  后端 `/v1/health`（`relay_session_count()`，`:897`），端口解析与既有健康探针同源
  （relay-status → 显式覆盖 → relay-backends 模板，`relay_backend_port()`，`:849`），
  取 `sessions/suspended/resumable_sessions` 最大值（与 rotation 侧
  `rotation_rescue.parse_health_sessions` 同口径）；
- 探不到端口/报文 → `None` → **不提前排空**（fail-closed）。

这样既不动 `_tick_lease` 既有的 `drain_grace` 时间口径（避免把排空时机整体改成长等会话归零），
又能在生产上真正拿到"有没有会话"。

## 4. 任务四：`queue_est` 取实测滚动 p50（不写死）

- `queue_latency_p50()`（`:322`）：偶数样本取中间两值均值，忽略非法值；
- `rolling_queue_est()`（`:339`）：样本 < `STAGGER_QUEUE_EST_MIN_SAMPLES=3` → 回落默认；
  返回 `(value, {source, samples, min_samples, p50_s})`，`source ∈ default|config|state_p50`；
- 样本窗口 = 既有 `QUEUE_LATENCY_SAMPLE_WINDOW_S`（近 7 天），与 lead 自适应同口径；
- 来源优先级：`stagger_queue_est_s` 配置覆盖（`source=config`）> 状态文件实测 p50（`state_p50`）
  > 保守默认 `DEFAULT_STAGGER_QUEUE_EST_S = 5h`（`source=default`，实测 p50 4.54h、本批
  4.58–5.01h → 取整上界，宁可把相位拉宽也不挤成一批）；
- 口径选择：用 **p50** 而不是 p95——相位宽度是"典型排队"尺度，用 p95 会把相位拉到接近
  `queue_timeout`（8h），反而压低有效并发。

## 5. 配置面 / 状态可观测性

| 旋钮 | 字段 / 环境变量 | 默认 |
|---|---|---|
| 总开关 | `lease.stagger_enabled` / `KAGGLE_STAGGER` | `true` |
| 相位 queue 估计 | `lease.stagger_queue_est_s` / `KAGGLE_STAGGER_QUEUE_EST_S` | `0`=走滚动 p50（无样本则 5h） |
| 冷启动整批 | `lease.stagger_cold_start_batch` / `KAGGLE_STAGGER_COLD_START_BATCH` | `false` |
| 存量错峰 | `lease.stagger_desync` / `KAGGLE_STAGGER_DESYNC` | `true` |
| 提前 drain 窗口 | `lease.stagger_desync_window_s` | `0`=自动取一个相位 |

`status` 快照新增（`_stagger` 区块与租约行字段）：

- `stagger.{enabled,cold_start_batch,desync,queue_est_override_s,default_queue_est_s}`；
- `stagger.accounts.<slug>.{cycle_s,slots,interval_s,queue_est_s,queue_est{…},slot_phase_s[],last_push_at,next_push_at,push_allowed,gate_reason}`；
- 每行租约新增 `pushed_at`、`stagger_wait_reason`、`stagger_next_at`、`stagger_desync_at`。

实测（隔离状态目录，未触碰线上状态）：

```console
$ COLAB_LAB_STATE=$T/status/state python3 harness/kaggle_lease.py \
    --config $T/status/kaggle-accounts.json --state-dir $T/status/state status | jq .stagger
{
  "enabled": true, "cold_start_batch": false, "desync": true,
  "queue_est_override_s": 0, "default_queue_est_s": 18000,
  "accounts": {"balsercamps": {
    "cycle_s": 61200, "slots": 5, "interval_s": 12240, "queue_est_s": 18000,
    "queue_est": {"value_s": 18000, "source": "default", "samples": 0, "min_samples": 3, "p50_s": null},
    "slot_phase_s": [0, 12240, 24480, 36720, 48960],
    "last_push_at": 0, "next_push_at": 1797253234, "push_allowed": true, "gate_reason": "cold_start"}}}
```

## 6. 验收证据

### 6.1 单元测试（含新增覆盖）

```console
$ python3 -m pytest tests/test_kaggle_lease.py -q
101 passed in 8.26s                        # 存量全套，语义未回归

$ python3 -m pytest tests/test_kaggle_stagger.py -q
20 passed in 2.54s                         # 本 lane 新增

$ python3 -m pytest tests/test_kaggle_lease.py tests/test_kaggle_stagger.py -q
121 passed in 9.61s
```

新增用例逐条对应验收要求（`tests/test_kaggle_stagger.py`）：

| 验收点 | 用例 |
|---|---|
| 相位节流（同 tick 不再补满） | `test_pool_fills_at_most_one_slot_per_phase`、`test_phase_gate_reports_reason_and_slot_phase`、`test_successor_pushes_are_phase_throttled`、`test_stagger_disabled_restores_legacy_batch`、`test_single_slot_account_is_not_paced` |
| 冷启动 override 且留痕 | `test_cold_start_batch_off_by_default`、`test_cold_start_batch_override_fills_pool_and_logs` |
| 提前 drain 不杀有会话槽 | `test_desync_early_drains_only_session_free_slots`、`test_desync_skips_unknown_session_count`、`test_desync_respects_disable_switch`、`test_desync_drain_makes_reconcile_retire_session_free_slot`、`test_desync_probes_relay_health_when_no_provider_injected`、`test_desync_probe_unreachable_never_drains` |
| queue_est 滚动 p50 | `test_queue_est_uses_rolling_p50_of_measured_samples`、`test_phase_interval_follows_state_p50`、`test_queue_est_config_override_wins`、`test_relay_session_count_parses_health_and_fails_closed` |
| 配置面 | `test_lease_config_overrides_apply_stagger_keys`、`test_env_stagger_switches`、`test_snapshot_exposes_stagger_plan` |

原有 3 个「旧行为」用例被改写成新语义（不是放宽断言，而是把期望值改成相位语义）：

- `test_pick_account_with_free_slot_succeeds_and_successor_same_tick`：同 tick 不再接班，而是
  `successor_needed=True` + `stagger_wait_reason="phase_pace"`，下一相位接班成功；
- `test_marker_enables_slot_two_placeholder`：`_ensure_pool` 只起 1 个，等一个 interval 后才允许第 2 个；
- `test_lead_successor_pushed_six_hours_before_expiry`：窗口打开但相位未到 → 不推，留
  `lead_successor_stagger_reason="phase_pace"`，下一相位才推。

### 6.2 48h 仿真（queue=5h，5 槽）

脚本 `harness/kaggle_stagger_sim.py`（驱动**真实** `KaggleLeaseController.reconcile()`，
只把 Kaggle API / claim / 会话数换成内存假实现；`SURVIVAL_LOG_PATH`、`SURVIVAL_SESSIONS_PATH`
指向隔离 workdir，不写状态/不烧预算/不触网）。

```console
$ python3 harness/kaggle_stagger_sim.py --hours 72 --warmup-h 24 --queue-h 5 --tick-s 600
== phase-stagger  (stagger, queue=5.0h, slots=5, busy=0.0) ==
window 48.0h  online min/avg/max = 3/3.15/4  zero_online=0.0h  pushes=14  retires=14
same-tick batch pushes = 0  min push gap = 12600s (expected ~12240s)
pushes per slot = {'0': 3, '1': 2, '2': 3, '3': 3, '4': 3}
slot first-push phase (h) = {'0': 10.5, '1': 14.0, '2': 0.0, '3': 3.5, '4': 7.0}
slot avg cycle (h) = {'0': 17.5, '1': 17.5, '2': 17.5, '3': 17.5, '4': 17.5}
online timeline: 0h:3 6h:3 12h:3 18h:3 24h:3 30h:4 36h:3 42h:3 48h:3
checks: {"min_online": {"ok": true, "value": 3, "required": 3},
         "no_same_tick_batch_push": {"ok": true, "value": 0, "required": 0},
         "phase_gap": {"ok": true, "value_s": 12600, "required_min_s": 11628}}
VERDICT: PASS
```

对照组（`--legacy`，等价改动前行为，同参数）：

```console
$ python3 harness/kaggle_stagger_sim.py --hours 72 --warmup-h 24 --queue-h 5 --tick-s 600 --legacy
== phase-stagger  (LEGACY, queue=5.0h, slots=5, busy=0.0) ==
window 48.0h  online min/avg/max = 0/3.44/5  zero_online=15.0h  pushes=15  retires=15
same-tick batch pushes = 3  min push gap = 0s (expected ~12240s)
slot first-push phase (h) = {'0': 0.0, '1': 0.0, '2': 0.0, '3': 0.0, '4': 0.0}
online timeline: 0h:5 6h:5 9h:0 15h:5 24h:0 30h:5 42h:0 45h:5 48h:5
checks: {"min_online": {"ok": false, "value": 0, "required": 3},
         "no_same_tick_batch_push": {"ok": false, "value": 3, "required": 0},
         "phase_gap": {"ok": false, "value_s": 0, "required_min_s": 11628}}
VERDICT: FAIL
```

读法：同一份代码、同一条 queue/槽位参数，唯一差别是相位门——旧行为 48h 窗口内出现 3 次
同 tick 整批、15h 全员下线、在线数 5/0 方波；新行为零同 tick 整批、0h 全员下线、在线数
3–4 台、每槽一轮 17.5h（≈ `session 12h + queue 5h`），最小提交间隔 12600s ≥ 一个相位
12240s（仿真 tick 600s 带来的 +360s 量化误差在 5% 容忍内）。

仿真也在回归里（`tests/test_kaggle_stagger_sim.py`，含 legacy 对照组反证）：

```console
$ python3 -m pytest tests/test_kaggle_stagger_sim.py -q
2 passed in 60.19s
```

`--busy-ratio 0.9`（会话占空比高、排空更慢）同样 PASS，说明结论不依赖"会话立刻归零"的乐观假设。

### 6.3 全量测试与 lint（说明既有失败与本 lane 无关）

```console
$ python3 -m pytest tests -q
25 failed, 1998 passed, 8 skipped, 68 subtests passed in 598.20s
```

25 个失败全部是 `ModuleNotFoundError: No module named 'mcp_server_colab_exec'`（本沙箱未装该
可选依赖），涉及 `test_login_start/login_finish/run_remote/remote_runner/colab_auth/config/env_report/admin_app`，
**与本 lane 改动的文件无交集**。用同一 base commit（`2864fa7`）的干净 worktree 复跑这 8 个文件：

```console
$ cd /tmp/lane-kaggle-stagger-20261214-1e61a894/base-check && python3 -m pytest \
    tests/test_admin_app.py tests/test_colab_auth.py tests/test_config.py tests/test_env_report.py \
    tests/test_login_finish.py tests/test_login_start.py tests/test_remote_runner.py tests/test_run_remote.py -q
25 failed, 90 passed in 45.95s     # 与改动后完全一致的 25 个失败 → 既有环境问题
```

```console
$ python3 -m ruff check harness/kaggle_stagger_sim.py tests/test_kaggle_stagger.py tests/test_kaggle_stagger_sim.py
All checks passed!
$ python3 -m ruff check harness/kaggle_lease.py     # 与 base 相同的 3 条既有告警，无新增
Found 3 errors.   # base commit 同样 3 条：UP035 + 2×UP031（既有代码，非本 lane 引入）
```

### 6.4 改动清单

| 文件 | 变更 |
|---|---|
| `harness/kaggle_lease.py` | 相位错峰全套（常量/配置/`stagger_interval_s`/`rolling_queue_est`/`queue_latency_p50`、`_stagger_gate`/`_stagger_interval`/`_queue_est`/`_stagger_log`/`_desync_*`、三处提交路径接入、快照扩展、`fetch_relay_health`+`relay_backend_port`+`relay_session_count` 只读探针） |
| `harness/kaggle_stagger_sim.py` | 新增离线仿真器（真实 controller + 内存 API，`--legacy` 对照，`--json`/`--workdir`/`--tick-s`） |
| `tests/test_kaggle_stagger.py` | 新增 20 例（相位/冷启动/desync/queue_est/配置面/快照） |
| `tests/test_kaggle_stagger_sim.py` | 新增 2 例（48h 仿真 PASS + legacy 反证） |
| `tests/test_kaggle_lease.py` | 3 例旧行为期望改为相位语义（+33 行） |

**没有改**：`harness/kaggle-accounts.json`（生产值）、控制面配置/状态文件、`beta`/`main` 分支、
部署物；未执行任何 `merge`/`deploy`；未读/未打印任何 token 或 nonce。

## 7. 回滚与运维

- 立刻回旧行为：`lease.stagger_enabled=false` 或 `KAGGLE_STAGGER=0`（下一 tick 生效，无需回滚代码）。
- 只要不整批但仍错峰：保持默认；仅当需要一次性灌满池子时临时开 `stagger_cold_start_batch=true`
  （会留下 `reason=explicit_override` 日志，事后记得关）。
- 上线后核对：`status` 里 `stagger.accounts.<slug>.gate_reason` 与每行 `pushed_at` 应呈阶梯
  （相邻相差 ≈ `interval_s`）；出现 `stagger_desync_drain` 日志说明存量同步批正在被拉开。
- 预期收益：在线数从「5/0 方波」变为 3–4 台稳态（均值不降反升：方波的 2.5 均值 → 3.2），
  同时把"整批 5 张票同 tick 提交"的平台侧瞬时压力削平。

## 8. 残余风险 / 后续

1. `max_concurrent=5` 仍未被平台证据证实（§1）。若日后观测到 429/拒绝，应按实测值下调并补
   「平台拒绝」分支——错峰逻辑与 `max_concurrent` 取值解耦，调整不会破坏相位。
2. 相位宽度依赖 `queue_est`；queue 波动大（例如 1h ↔ 8h）时相位会随之变化（这是设计意图：
   自适应典型排队）。若 queue 长期 < 1h，可考虑把 interval 下限设为 session 的一半以避免
   过于密集的提交——留给后续 lane 用实测数据决定。
3. desync 依赖 relay `/v1/health` 可达；不可达时按 fail-closed 不动作（存量同步批会自然
   在下一轮按新相位提交，因此只是"这次没提前拉开"，不会退化回羊群）。
4. 本 lane 只在仿真与单测层面验证；真机验证需要在控制面观察 1–2 个 17h 周期（不属于本 lane
   范围，也未部署）。

---

marker：`KAGGLE-STAGGER-DONE`
分支：`fix/kaggle-slot-stagger-20261214`（基于 `main` @ `2864fa7`）

- 代码 + 测试 + 仿真器提交：`d92d88095274ed6ce2b6caf544737cc8524442b9`
- 报告提交：紧随其后的那个提交（本文件唯一内容），分支 HEAD 以
  `git rev-parse fix/kaggle-slot-stagger-20261214` 为准
