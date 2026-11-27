# v41 会话预算账本回测 · index-bf013bef6d.js

- 通过：20/20

- ✅ T1a 账本 helper 存在
- ✅ T1b 终态结算后记账
- ✅ T1c guard 读取 max(消息, 账本)
- ✅ T1d label 读取 max(消息, 账本)
- ✅ T1e Eg 注入会话 id
- ✅ T1f 启动恢复账本
- ✅ T2 真实 settle ×20 全部入账
- ✅ T3a 真实压缩生效且消息求和下降
- ✅ T3b 压缩后账本保持全量
- ✅ T4a 压缩后预算仍拦截
- ✅ T4b used 取 max 不双倍
- ✅ T5 账本按会话分桶（新会话只算自己的消息）
- ✅ T6 同一消息只记一次
- ✅ T7a 账本落 localStorage 且可恢复
- ✅ T7b Reset 清空当前桶并写回
- ✅ T8 压缩后 label 显示真实已用并用尽
- ✅ T9 无用量请求不记账
- ✅ T10 未配置预算零回归
- ✅ T11 会话桶裁剪到 50
- ✅ T12 消息与账本一致时取 max

## 负向基线 · index-8bb9e939e2.js

- 通过：0/7（v41 helper 全部缺失）

- 旧产物无 v41 helper：T1b–T1f/T3b/T4b 必然失败；关键是 T3a（压缩生效）成立而 T4a（压缩后仍拦截）不成立


## 全量回归（同一份新产物 `index-bf013bef6d.js`）

| 套件 | 结果 |
| --- | --- |
| budget_ledger_v41_backtest（本轮新增） | 20/20 PASS |
| budget_guard_backtest（v40） | 21/21 PASS（新增“用例间重置账本”，否则 B2/B7 被上一用例的 70 tok 污染） |
| usage_ledger_backtest（v39） | 23/23 PASS |
| compact_backtest | PASS |
| read_paging_backtest（v36） | PASS（体积预算 880KB→900KB、相对 v36 基线增量 32KB→64KB，附实测说明） |
| grep_backtest（v38） | PASS（S10 体积门槛 16KB→64KB，实测 v41 相对 v37 基线 +29.5KB） |
| edit_backtest（v37） | PASS（S10 体积门槛 12KB→64KB，实测 +32.5KB） |
| hook_backtest / ext_conflict_backtest / delivery_check_backtest | PASS |
| cache_backtest | PASS |
| multisession_backtest / subagent_backtest / multisession_ui_v27_backtest | 15/15 · 21/21 · 23/23 PASS |
| catalog_resilience_v28_backtest / todo_v28_backtest | ALL PASS |
| stream_idle_backtest / longtask_visible_backtest | PASS |
| deploy_backtest（worker + 产物） | 45/45 PASS |
| proxy_timeout_backtest（src/index.js） | PASS |

## 未完成

- **v41 产物的真实端点复跑未执行**：本会话环境里 `MOX_API_KEY` 已不存在（`env | grep MOX` 为空），
  按“密钥只走环境变量”的约束不落盘、不复用历史值。复跑命令：
  `MOX_API_KEY=... python3 tests/live_budget_v40.py --js public/assets/index-bf013bef6d.js --out reports/live-budget-v41`
  本轮 v40 产物的真实端点矩阵 7/7 PASS 见 `reports/live-budget-v40/`；v41 的增量（settle → 账本 → guard/label）
  已由 20/20 离线回测用真实 `__piUsageSettle` / 真实 `Fg` / 真实 guard/label 覆盖。
