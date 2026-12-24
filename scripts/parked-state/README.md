# U2 §0:36 池塌 PARKED 状态机绿包 2026-12-25 04:10

- 切片：纯逻辑状态机 `parked.py` + `test_parked.py`（6 测，fail-first 红 ModuleNotFound rc1 → 绿 rc0，见 red.log/green.log）。
- 口径：running→parked（冻结+checkpoint）→resumed（successor epoch+1 续派）→done；parked→expired 仅显式决策，超 TTL 无决策抛 DecisionRequired 不静默终局。
- checkpoint 必填 task_id/epoch/branch/head/progress，缺字段拒绝 park 且状态不变。
- epoch fencing：同 task 已有更高 epoch successor 时旧 checkpoint 重放续派抛 FencingError（不重不丢）。
- 未做（owner 主会话，截止今日 2026-12-25 18:00）：bridge 接线（池塌检测→park、池恢复→successor 自动派发、checkpoint 落 DB）、三档 pool-kill 演练真行、TTL/决策消费者。
