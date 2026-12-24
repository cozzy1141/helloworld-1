# U5 §9+CNB 切片报告 2026-12-25 03:03
## 绿包
- u5_probe.py + test_u5_probe.py (fail-first: 先红 ModuleNotFound, 后 ALL PASS rc0; 探针 rc0)
- 未改 .cnb.yml / push-queue; 禁SSH/派session遵守; 无Go未走go-gated
## CNB核时差值 (现行本地证据, 非盲改配置)
- 额度 144.78/160 核时 @2026-12-24 22:15 实查 (train-85), 至03:03已陈旧~5h, 发车决策前须复核现值
- 单班: 6个未删失样本(6,8,8,7,7,9min)中位7.5min x cpus8 = 1.0核时/班 (文档中位7min含删失≥6m17样本, 差值+0.07核时/班)
- 剩余 15.22核时 ≈ 15班 (按1.0/班); 降核8->2省75%核时(0.25/班)但墙钟 UNKNOWN 未测, 不假设线性; 降核/绑预算待用户裁决 (PLAN:148/33)
- cnb-fix 仍 held_red 三方hash不一致, 本路不覆盖
## §9三项判定
- Kaggle自启 / okx_sweep WS404 / gitcred WS404: 证据停在2026-12-17分支(5800@801d508已推未合部署等), 无现行真行 -> UNKNOWN_NEEDS_LIVE, 不勾PLAN
- successor验收: 部署后WS404 4h归零计数 + Kaggle杀控制器自启演练真行 (需SSH/session, 本切片禁, 交keeper派)
## funnel
green=1(探针包) queued=0 merged=0 deployed=0 true_rows=0
