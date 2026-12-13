# Kaggle successor 提前推送 lead time（问题 #45 残余，2026-12-13）

- 分支：`fix/kaggle-successor-leadtime-20261213`（基于 `beta` @ `16554be`；只推修复分支，不合 main、不部署）
- marker：`KAGGLE-LEADTIME-20261213-DONE`
- 落点：租约宿主 `b85a6f8041df`（有 `/work`、staged 凭据 `/work/gitcred-stage`，df 可用 107G；非控制面 `hcss-ecs-47d5`、非 Kaggle 后端）
- 隔离目录：`/work/colab-kaggle-lead-20261213-35285`；会话 `/tmp/lane-kaggle-lead/`

## 问题现象（21:00 扫描）

Kaggle agents 已恢复 4，但 4 个 active 在当晚 21:57–22:51 集中到期，仅有 1 个 successor
starting；本批 `queue_latency` 实测 **4.6–5.4h**（p95 5.4h）。旧策略是**退休之后才 push**，
所以接续缺口 ≈ queue 时长，successor 到达时 active 已全部到期。

## 1. 现行 successor 推送策略（改动前，实测口径）

代码：`harness/kaggle_lease.py`。

| 项 | 现值 | 位置 / 说明 |
|---|---|---|
| successor lead time | **无（=0）** | 只有 `_retire()` 才置 `successor_needed=True`，下一 tick `_start_successors()` 才 push；不存在“到期前 N 小时提前推”的触发条件 |
| 触发条件 | 任一种退休：`queue_timeout`(8h)、`register_timeout`(30min)、`session_max`(12h)、`drained`(11h 主动排空且会话归零)、`status_error`(持续 2h/≥15 次)、`kernel_error` | `_retire` → `successor_needed` → `_start_successors` |
| 队列耐心 `queue_timeout_s` | 28800s（8h） | 排队超过才退休重推（重推会清零排队位） |
| claim TTL | 32400s（9h） | = queue 8h + register 0.5h + 余量 |
| `successor_target_s` | 300s | 只对“退休→接班”的 reactive 延迟做告警（`successor_slow`），不影响提前推 |
| 主动排空 / 会话上限 | `DRAIN_AT_S`=11h / `SESSION_MAX_S`=12h | 排空到会话归零才 retire |
| starts 预算 | 仓内默认 10/天；线上 balsercamps 实为 **20/天**（12-05 报告口径，线上账号文件独立维护） | `StartBudget`，按账号/UTC 日 |
| 并发上限 | `max_concurrent`=5（含 QUEUED）；live 数含 starting | `_pick_account`/`_holding` 逐槽检查 |

**结论**：现行有效 lead time 为 0（最坏只剩一个 tick 的 60s）；在 queue 4.6–5.4h 的平台
状态下，任何“退休才推”都必然造成数小时接续缺口。原策略下 `_ensure_pool` 还会把退休腾出的
槽位立刻用“无 predecessor 的新租约”填满，进一步掩盖接续优先级。

## 2. 改动（`harness/kaggle_lease.py`）

### 2.1 配置项：`successor_lead_s`，默认 6h，**下限硬夹 6h**

- 常量：`SUCCESSOR_LEAD_MIN_S = DEFAULT_SUCCESSOR_LEAD_S = 6*3600`（`:100-101`）。
  依据：queue p95 5.4h + 启动余量，满足“>= 6h 且 >= queue p95 + 余量”。
- `KaggleLeaseConfig` 新增 `successor_lead_s / successor_lead_min_s / successor_lead_adaptive /
  successor_lead_margin_s / successor_lead_alert_s`（`:391-397`）。
- `clamp_successor_lead_s()`（`:223`）：非数值/<=0 → 6h；配置写小（如历史 1h）→ **夹到 6h**，
  不可能退回“退休后才推”。
- 配置来源优先级：代码默认 → 账号配置文件（顶层或 `"lease"` 节）→ 环境变量
  （`KAGGLE_SUCCESSOR_LEAD_S` / `KAGGLE_SUCCESSOR_LEAD_ADAPTIVE` / `KAGGLE_SUCCESSOR_LEAD_MARGIN_S`），
  见 `load_lease_config()`（`:567`）。仓内 `harness/kaggle-accounts.json` 已显式写入默认块。
- 自适应（默认开）：`lead = max(配置值, 6h, 近 7 天 queue_latency p95 + 15min 余量)`，样本 <3 时只用配置值
  （`adaptive_successor_lead_s()` `:251`，控制器 `_effective_successor_lead_s()` `:2093`）。本批 p95=5.4h
  → 5.4h+15min < 6h → 仍用 6h；若平台排队恶化到 7h，会自动抬到 7h15m。

### 2.2 提前推送逻辑：`_start_lead_successors()`（`:2156`，在 `reconcile` 中排在退休接班之后、填池之前）

对每个 **active 且未 draining** 的租约，`expires - now <= lead` 时：

1. **同槽已有 starting/ready successor → 不重复推**（`_live_successor()` `:2054`：
   `predecessor == 本租约 id` 的 live 租约，或同 `(account, slot)` 的 **starting** 租约）；
2. 账号 live 数（含 QUEUED）已到 `max_concurrent` → 不推，打告警；
3. starts 预算剩余 <= 0 → 不推，打告警；
4. 每 tick 最多 push 1 个（`MAX_LEAD_SUCCESSOR_PUSHES_PER_TICK`），push 失败进入
   `lead_successor_next_at` 指数退避（复用 `_successor_delay`），避免创建风暴；
5. 推成功后写 `lead_successor_ref/at/slot`，如实写 survival_log `EVENT_SUCCESSOR`（`mode=lead`）。

配套去重：`_retire()`（`:1786`）现在先看同槽是否已有 live 后继；有则
`successor_needed=False`、`successor_reused=True`、`successor_ref=<已有后继>`，
**退休时不再二次 push**（省 starts、不越并发）。
`_ensure_pool()`（`:2290`）增加“live 总数 < max_concurrent”硬门，提前推的 successor 占别的槽时，
不会一边有 in-flight successor 一边把 Kaggle 并发票推到 6 张。

### 2.3 告警日志（alert 级，同槽每小时一条）

`_alert_lead_short()`（`:2123`）→ stderr 输出 `ALERT successor_lead_short account=… slot=… id=…
remaining_s=… lead_s=… reason=…`，reason ∈ `at_max_concurrent|budget_exhausted|no_free_slot|
account_disabled|push_failed|push_backoff|push_rate_limited`。

- 触发条件：active 且 `expires-now < lead` 且同槽无 starting/ready successor 且推不出去；
- 抑制：`successor_alert_at` 持久化在租约记录，窗口 `successor_lead_alert_s`=3600s；窗口内只累加
  `successor_alert_suppressed`，不重复打日志；跨窗口允许再报。控制器重启不会刷屏（状态文件持久）。

### 2.4 可观测性

`snapshot()`（`:2546`）新增 `successor_lead{effective_s,hours,configured_s,min_s,margin_s,samples,p95_s,
adaptive,source}` 与每租约 `slot / predecessor / in_lead_window / has_live_successor /
successor_alert_at`，部署后扫描/keeper 可直接核验 gate（下一批 successor 是否在 expires-6h 前 starting）。

## 3. 测试（回归）

新增 7 个用例（`tests/test_kaggle_lease.py:2000-2134`）：

| 用例 | 覆盖 |
|---|---|
| `test_successor_lead_default_is_six_hours_and_cannot_go_below` | 默认 6h；配置 1h/0/非法值都夹到 6h；10h 保留 |
| `test_successor_lead_configurable_via_accounts_file_and_env` | accounts 文件 `lease` 节、env 覆盖、仓内配置默认 6h |
| `test_adaptive_lead_uses_queue_p95_but_never_below_six_hours` | p95 5.4h → 仍 6h；p95 7h → 7h15m；样本不足只用配置 |
| `test_lead_successor_pushed_six_hours_before_expiry` | >6h 不推；进入 6h 窗口同 tick 推、predecessor/slot 正确；snapshot 字段 |
| `test_lead_successor_not_repeated_when_slot_already_has_starting_successor` | 已有 starting successor 不重复推；退休复用、不二次 push |
| `test_lead_alert_fires_once_per_slot_per_hour` | 满并发触发 ALERT；1 分钟内抑制；跨 1h 再报；suppressed 计数 |
| `test_lead_push_respects_starts_budget` | starts 预算耗尽不推 + `reason=budget_exhausted` ALERT |

结果：

- `tests/test_kaggle_lease.py`：**101 passed**（原 94 + 新 7）
- kaggle/claim/survival 相关 8 个文件：**250 passed**（37.3s）
- 全量（`--ignore=tests/test_snt2_hazard_estimator.py`）改动树 **25 failed / 1928 passed / 8 skipped**；
  beta 基线（`16554be` 单独 worktree）同环境 FAILED 集排序后 **symdiff=0**（同 25 条，均为环境缺
  `mcp_server_colab_exec` 等既有失败，与本改动无关）

## 4. 容量口径（为什么会“推不出去”，必须写清）

Kaggle 并发票 = `max_concurrent`=5，**含 QUEUED**。4 个 active + 1 successor starting 已经占满 5 张票，
此时任何“提前推”都会超并发（平台上直接不批），因此代码只会在**有空闲票**时提前推，其余时间每小时
打一条 `successor_lead_short` ALERT。稳态上“N 个在服务 + N 个排队”需要 2N 张票；queue≈5h、会话 12h
时，5 张票能持续服务的槽位约 `5×12/(12+5.4) ≈ 3.4`。**若要 gate（下一批 successor 全部在
expires-6h 前 starting）稳定成立，运营侧需要把同时在服务的 active 控制在 4 以下（留 1 张票给
in-flight successor），或提高 `max_concurrent`。** 本次不改 floor/并发/预算，只把 lead 机制与缺口告警补齐。

## 5. 部署后核验（gate）

1. 部署含本分支代码的 Kaggle lease 控制器（不改账号配置也应生效，默认 6h）。
2. `python3 -m harness.kaggle_lease status | jq .successor_lead` → `effective_s=21600`（或更高），
   `source/config` 与预期一致。
3. 观察日志出现 `lead_successor ... remaining_s≈21600`，且下一批每槽 successor 的 `started_at`（首次 RUNNING）
   落在前代 `expires_at - 6h` 之前；`status` 里 `in_lead_window=true` 的槽必须 `has_live_successor=true`。
4. 若日志持续出现 `ALERT successor_lead_short ... reason=at_max_concurrent`，说明票不够，
   按 §4 调低同时服务槽数或提高并发上限（运维决策，本 lane 不动）。

## 6. 结算

- 分支头：见本次 push 后的 `fix/kaggle-successor-leadtime-20261213`（beta @ `16554be` 之上）
- 改动文件：`harness/kaggle_lease.py`、`harness/kaggle-accounts.json`、`tests/test_kaggle_lease.py`、本报告
- 未合 main、未部署、未跑任何 Kaggle kernel、未读账号 JSON/凭据值
- marker：`KAGGLE-LEADTIME-20261213-DONE`
