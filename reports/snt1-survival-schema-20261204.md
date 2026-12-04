# SNT1 生存日志 schema + 写入器收尾报告

Marker（末行）：`SNT1-SCHEMA-DONE`
分支：`feat/snt1-survival-schema-20261204`
远端：`https://github.com/stickland1101/colab-lab.git`
基线：`fb149d8a193d82524cb031b013185a65538039f6`（本分支分叉点，等价 remote `merge/claim-max-ttl-20261204`）
现 main 头（合入前须 rebase 目标）：`1e662f9d23cd56a156bec9cab3e6bb265d5f4b92`

## 范围

三源（Kaggle / ModelScope / Colab）survival JSONL 追加写入器、事件折叠、sessions 桥接 join，
以及现有生命周期记录点的接线。调度 / drain / 预算语义保持不变；本分支不合 main、不部署、
不本地打包。实现与 15 条定向测试已在 `1b901cb` 推送；本回合仅收尾（复跑自证 + 报告终稿）。

## Schema 字段表（事件行，`harness/survival_log.py`）

每行一个 JSON 对象，字段契约见 `EVENT_FIELDS` 与 `validate_event()`：

| 字段 | 类型 | 语义 |
| --- | --- | --- |
| `ts` | float（epoch 秒） | 事件发生的墙钟时间戳 |
| `ts_iso` | str | 上述 `ts` 的 UTC ISO8601 表示（毫秒精度），便于人读 |
| `provider` | str，枚举 | 事件来源，`kaggle` / `colab` / `modelscope` 之一（`PROVIDERS`） |
| `account` | str | 账号 slug（三源各自的账号标识） |
| `lease_id` | str | 租约唯一 id；空串事件被 `append()` 直接丢弃 |
| `seq` | int，>=1 | 每租约单调递增序号，幂等键（见下） |
| `event` | str，枚举 | 事件名，见下 |
| `data` | dict | 事件负载，缺省 `{}`；不同事件带不同键 |

事件名（`EVENT_*` 常量）：`register_start`（起租）、`queued`（排队/部署中）、
`running`（平台 running）、`active`（注册完成/心跳到位）、`wake`（modelscope sleeping 唤醒）、
`alive`（存活心跳）、`draining`（主动排空）、`death`（终态 退休/丢失，`data.cause`+`data.lost`）、
`successor_start`（接班租约已起，写在旧租约上，`data.successor_id`+`data.gap_s`）。

## 幂等语义（重复事件折叠规则）

- **写入幂等键 = `(lease_id, seq)`**：`append()` 显式传入 `seq <= 已有最大 seq` 时为空操作，
  返回 `False`；未传 `seq` 时自动分配 `max+1`。打开文件时从现有行重建每租约最大 seq
  （`_repair_tail` 索引），故重开后幂等仍成立。
- **尾行截断容忍**：打开时若末尾无换行且为残缺 JSON，截掉；若为完整行仅缺换行则补换行
  （读侧容忍、写侧截断），保证追加不被半行污染。
- **逐行 `flush`+`fsync`**：每行落盘即持久化，进程崩溃不丢已写事件。
- **折叠（fold）**：同一 `lease_id` 事件按 `(seq, ts)` 排序聚合为一条生存记录；每类时间点
  只取首次出现（`register_start`/`wake`→push、`queued`、`running`、`active`→register、
  `alive` 取最大、`draining`、`death`、`successor_start`）。重复写入因幂等不会落到文件，
  折叠无需去重；若历史存在重复 seq，折叠按排序后首/最大值取定，结果确定。
- **记录入口 `record()` 绝不抛异常**：任何写入失败只返回 `False`，永不阻断租约主流程。
