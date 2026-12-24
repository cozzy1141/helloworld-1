# U2 funnel 证据导出器

- `funnel_evidence.py`：只读 push-queue.json + uncovered-infra-ledger.json，
  每包一行三率门证据（session_id/state/merged/true_row/claimed_done/
  intake_fields/held/superseded）+ funnel 五数 + 对账。
- 状态映射（2026-12-25 真分布 81 包核定）：merged_S3/merged_pr85_skip→merged；
  queued/queued_script/evidence_green/held_red/held/held_red_superseded→settled
  （held/superseded 单列 flag）；未知状态→UNKNOWN 不猜。
- funnel 定义：green=queued+queued_script+evidence_green，queued=queued+
  queued_script，merged_beta=merged_S3+merged_pr85_skip，deployed/true_rows=0
  （队列状态不证明部署/真行，须 deploy/true-row probe 另供，禁在此编造）。
- 真跑 2026-12-25 06:10：total=81，green=14/queued=6/merged_beta=52/
  deployed=0/true_rows=0，held=5，superseded=10，unknown=0，对账 balanced。
  喂三率门（剔 superseded，71 行）：merge_rate=0.732、true_row_rate=0.0、
  false_done=0、intake=0.901，verdict PASS rc0（注：三率门阈值不含真行率，
  PASS 不等于真行闭环）。
- fail-first：red.log rc1 → green.log 8/8 rc0。
- CLI：`funnel_evidence.py --queue <push-queue.json> [--ledger <ledger.json>]
  [--out funnel-current.json]`，对账不平 rc1。

未做（owner 主会话）：deployed/true_rows 真探针喂入、keeper 每轮调用导出+
总门、ledger funnel 与队列实数对账（ledger U2 funnel green=1 与队列实数
已漂移，以队列导出为准）。
