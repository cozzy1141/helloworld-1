# U2 §0:21 SLA/shadow 登记门

- `sla_shadow_gate.py` 纯判定：merged 待部署 >2h warn / >6h escalate；settled/merged >24h 强制三选一决策（deploy/abandon/extend，须 owner）；shadow 过 exit_date 无二值 verdict 出 expiry 决策项，extend-once 第二次拒绝并收窄 cutover/rollback；缺字段/缺 owner UNKNOWN 不静默。rc 0/2/1/3。
- 输入：stdin JSON `{tasks:[{task_id,state,state_since_ts,owner}], shadows:[{name,exit_date,exit_criteria,expiry_action,verdict,extend_count}], now}`，输出动作清单 JSON。
- fail-first：red.log rc1 → green.log 14/14 OK rc0。
- 未做（owner 主会话）：bridge DB 任务/shadow 登记行导出接线、owner tick 自动 reap 过期 claim、决策项落 task 表。
