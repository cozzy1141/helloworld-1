# shadow 18:00 三项二值推进包（2026-12-25 06:55）

判定器 binary_judge.py：字段全过 PASS / 显式负值 FAIL / 缺字段 UNKNOWN 禁 PASS；
18:00 起 UNKNOWN→FAIL 终局。当前证据实跑 instabox UNKNOWN(缺6字段)/routing UNKNOWN(缺4字段)/dash_db FAIL(transcripts_live=0 实测负值+缺4字段) rc1。

## 1. instabox（缺口 5，判定器 e93f99d2 当前 FAIL 关闭非终局）
已有：调度 shadow 部署 PASS（bec55ff）、canary 前置包 3aa309a2、canary 机 resume 实证。
PASS 真行字段：shadow_deployed✓ / provider_merged / cred_ref=cred://cloud/instabox /
cred_probe_status=200 / session_registered（真 session 注册行）/ clone_push_ok / decision_log_row。
缺口动作：①provider 合入核账 owner 主会话/U3 最晚 12:00；②cred 录入+probe owner 主会话
截止 12:00（逾期 canary 不启动）；③派 1 路真 session 注册+clone/push owner 主会话最晚 16:00；
④decision log 真行随③；⑤18:00 落账。
FAIL 关闭：shadow 停用记账、provider 不进 routing、cred 撤销 canary key，不留第三态。

## 2. routing（缺口 3）
已有：routing/channel/temp-key 合 beta 部署、本地包 12/12、R4 对账（02:56 真行未证）。
PASS 字段：sched_dynamic_pools=["colab"] / dyn_applied_row（DYN-APPLIED 真行）/
route_decision_row / single_pool_only。
缺口：①生产 sched.json 写 dynamic_pools owner 主会话/§2.2 最晚 14:00；
②DYN-APPLIED+route decision 真行回读 owner 同上最晚 17:00；③单池外溢核随②。
FAIL 关闭：dynamic_pools 回滚为空、routing 回静态表记账，18:00 结算。

## 3. dash-db（缺口 5）
已有：transcripts 接线部署、snapshots 增长、collect cron、修复包合 beta 未部署；
现网 applied UNKNOWN（marker 缺失/ENABLE 未设）、diff FAIL、transcripts ok live=0。
PASS 字段：applied=true / diff_converged / per_pool_reconciled /
transcripts_status=ok 且 live>0 / colab_cred_db_row。
缺口：①按 spec 重建 dash（env 五项+provider-status ro 挂载，rootfix 包）owner 主会话/U1
最晚 16:30 首绿界；②diff 收敛+per-pool 对账随①；③17:00 翻 ENABLE（diff PASS+streak 后）；
④transcripts live>0 真行；⑤colab 凭证迁 DB 真行。16:30 后首绿不翻，如实 FAIL/UNKNOWN。
FAIL 关闭：ENABLE 保持关、dash 回 legacy 读路径记账，shadow 登记关闭。

## 未做
真行取证全归主会话/U1/U3（禁 SSH 本包不采）；判定器只判喂入证据，不证明生产状态。
