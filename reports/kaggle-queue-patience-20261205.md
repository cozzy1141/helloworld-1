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
