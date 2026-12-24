# evidence.line 写失败告警 — 本地绿包 (U3 §3.2, 2026-12-25)
选型: PLAN §3.2:241 evidence.line写失败无stdout告警(1448)。
历史: 5249 发现(仅 state evidence_line_ok=False); 5253 fix @f12fb4b 曾结算待集成批。
push 前主会话先核 f12fb4b ancestry: 已入 beta/main 则本包只作回归验收对仓内实现;
未入则按 evidence_line.py 规格移植 colab-lab bootstrap 写 evidence.line 处 + 单测同行。
验收: python3 test_evidence_line.py -> 4/4 OK rc0 (成功无告警/失败 stdout 告警+state False/
告警通道抛错不传播/父目录缺失告警)。fail-first: 朴素静默实现 2 failures 红。
本地绿 != 合 beta/部署/真行; 真行验收=新租约 bootstrap 日志见告警行或 evidence_line 正常行。
unicom 停用只点名, 本包无关。
