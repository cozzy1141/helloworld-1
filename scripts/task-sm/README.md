# U2 §0:25 tasks/attempts 状态迁移校验器

纯本地校验器，输入事件流 JSON（`{"events":[...],"now":秒}` 或裸列表），
输出 verdict + 违规清单，rc PASS=0 / FAIL=1 / UNKNOWN=3（空输入）。

状态集：pending/running/parked/settled/merged/deployed/done/blocked/dead_letter。
防丢弃四结构校验面：非法迁移拒绝（unrepresentable）、running 无心跳超 TTL
报 expiry_not_transitioned（expiry-must-transition）、settled 超时未 merged
且无 successor 报 freeze_no_successor（freeze-generates-successor）、终态唯一
+ attempt 序号链连续（reconciliation-must-balance）。

fail-first：red.log 实现前 rc1 → green.log 9/9 OK。

未做（owner 主会话）：bridge DB tasks/attempts schema 与事件导出接线、
successor 自动派发、kill-9 不丢不重 + 20 session 零丢演练真行。
