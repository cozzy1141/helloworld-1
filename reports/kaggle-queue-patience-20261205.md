# Kaggle 队列耐心修复报告（2026-12-05）

分支：`feat/kaggle-queue-patience-20261205`（不碰 main）。骨架 6cbdd26 → 实现 b7c3062 → claim 拒绝口径 3c75864。

## 背景

Kaggle 平台 batch CPU 调度退化：kernel 准入变成随机彩票，同形状诊断 kernel 一台 40 秒启动、
其余排队数小时不动。旧时限（queue_timeout_s=7200 到期退休重推 = 每 2 小时清零排队位置；
claim nonce TTL=7200；register 按 since_push 计）都与「长排队」不相容。本 lane 把三个时限改成
与长排队相容。

## 参数变更表

| 参数 | 旧值 | 新值 | 含义 |
|---|---|---|---|
| `DEFAULT_QUEUE_TIMEOUT_S` | 7200 | **21600** | 6 小时排队耐心；到期才退休重推 |
| `DEFAULT_REGISTER_TIMEOUT_S` | 7200 | **1800** | 首次 RUNNING 后 30 分钟内必须 REGISTER |
| register 截止基准 | `pushed_at`（since_push） | **`started_at`（首次 RUNNING）**，缺失回退 pushed_at | 长排队后启动不再被误杀 |
| `DEFAULT_CLAIM_TTL_S` / `claim.MAX_TTL_S` | 7200 | **25200** | = 队列 21600 + 注册 1800 + 余量 1800 |
| claim 签发口径 | 超上限封顶 | **ttl>25200 抛 ValueError 拒绝**，25200 正常签发 | 裁决口径：25201 必须被拒 |
| `DEFAULT_MAX_CONCURRENT` | 代码默认 1（线上实际来自账号配置） | **5** | Kaggle batch CPU 并发上限 5（含 QUEUED），占满票数最大化准入 |

## 改动清单

- `harness/kaggle_lease.py`：三常量更新 + 新增 `DEFAULT_MAX_CONCURRENT=5`（dataclass 默认与
  `_account_from_doc` 回退均改用）；lease 记录新增 `started_at`（push 时为 0，首次观测到 RUNNING
  写入）；`_tick_lease` 的 register 超时改按 `started_at + register_timeout_s` 判定（缺失回退
  pushed_at），且本 tick 已 running 或仍 queued 时不判 register_timeout（queued 由 queue_timeout 统辖）；
  `public_row` 增加 `started_at` 投影。
- `harness/claim.py`：`MAX_TTL_S` 7200→25200；`issue()` 对 ttl>MAX_TTL_S 抛 ValueError（拒绝不封顶）；
  CLI help 1..25200。
- `harness/kaggle-accounts.json`：balsercamps `max_concurrent` 1→5（账号配置是线上实际取值来源，
  代码默认同时改为 5）。
- `tests/test_claim.py` / `tests/test_kaggle_lease.py`：更新并新增定向单测（见下）。
- successor/退休逻辑不变；`queue_latency_s` 仍按 push 起计，记录不变。

## 自测证据（定向单测）

`python3 -m pytest tests/test_claim.py tests/test_kaggle_lease.py -q` → **88 passed**（改动后全绿）。

- V1 排队耐心：`test_queued_5h_then_running_activates_without_register_timeout` —— 排队 5h-1min 仍
  STARTING（21600 内不退休）；第 5 小时首次 RUNNING 正常激活为 ACTIVE，`started_at` 记录首次
  RUNNING 时刻，`queue_latency_s`=5h；启动后 20 分钟 reconcile 仍 ACTIVE、无 lost_reason（不误杀）。
- V2 register 按 started_at 计：`test_register_timeout_counts_from_started_at` —— started_at 后
  20 分钟不判死，31 分钟（>1800s）仍 STARTING 判 `register_timeout`。
  `test_register_timeout_falls_back_to_pushed_at_without_started_at` —— 旧记录无 started_at 回退
  pushed_at，恰好到点未超、+1s 判 register_timeout。
- V3 claim TTL：`test_claim_ttl_probe_5400_passthrough_25200_issued_25201_rejected` —— 5400 原样、
  25200 原样签发、25201 与 99999 均抛 ValueError 被拒且不落盘（pending 数不变）。
- V4 queue 退休语义：`test_queue_timeout_at_21600_retires_queued_kernel` —— QUEUED 满 21600s 判
  `queue_timeout` 退休，`queue_latency_s`=21600；21600-1s 仍 STARTING。
- 默认值锁定：`test_timeout_defaults_queue_patience_20261205` 断言 21600/1800/25200 与
  claim_ttl >= queue + register，以及 `DEFAULT_MAX_CONCURRENT == 5`。

## 双侧对账（改动树 vs main 基线 f5260ef）

主对账（双侧一致 `--ignore=tests/test_snt2_hazard_estimator.py`，timeout 1500s）：

- feat 分支 3c75864：**25 failed / 1247 passed**（329.4s）
- main 基线 f5260ef：**25 failed / 1243 passed**（328.8s）
- 失败集逐条 sort 后 diff：**对称差 0**（25 条 FAILED 双侧完全一致；passed 差 4 = 本 lane 新增单测）

慢文件单独双侧对账（timeout 1200s）：`tests/test_snt2_hazard_estimator.py` 双侧均 **9 passed**
（feat 550.7s / main 557.2s）。

## 慢测试定性

全量套件约 89-90% 处停顿 25 分钟的问题文件为 `tests/test_snt2_hazard_estimator.py`：
其 `setUpClass` 调用 `snt2_hazard_estimator.estimate_records`（N=600 合成记录、EB 拟合），
单测得耗时约 **189s 纯 CPU 计算**——无真实 sleep、无网络超时重试、无死锁（py-spy 不可用，
以独立计时脚本定性：generate 0.0s / parse 0.0s / fit 188.7s）。双侧同构，属对称慢测试，
不影响对账结论。

## 部署后控制器重启与生效核验步骤

1. 部署含本分支代码的控制器镜像/代码，并确认账号配置 `max_concurrent=5`
   （`harness/kaggle-accounts.json` 已随分支改为 5；若线上账号配置独立维护，需同步改 5）。
2. 重启 Kaggle lease 控制器进程（使新常量生效）：`systemctl restart <kaggle-lease 控制器>`
   或等效 supervisor 重启。
3. 核验：控制器日志应出现新默认值；`python3 -m harness.claim issue --backend kaggle --ttl 25200`
   成功签发（stdout 出 nonce），`--ttl 25201` 返回 rc=2 拒绝；
   观察新 push 的 kernel 在 QUEUED 下超过 2 小时不再出现 `queue_timeout` 退休，
   首次 RUNNING 后写入 `started_at`，30 分钟内 REGISTER 正常激活；`queue_latency_s` 仍按 push 起计。

收尾标记：KAGGLE-QUEUE-PATIENCE-DONE
