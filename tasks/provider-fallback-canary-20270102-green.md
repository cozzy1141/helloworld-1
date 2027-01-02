phase: green
# provider-fallback canary green段 (部署真行 envelope provider 字段)
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
change_kind=resilience 必需类 integration/chaos/regression
then_hash: b5f4d1c2881c1ff62057b7c7dfab3be0485e53b76ebfabdfd67d85d1786faca8
场景表: S1 happy 主ok effective=gptload; S2 boundary cpa missing_config逐级切; S3 error 全挂blocked; S4 wiring preflight->envelope provider; S5 regression subq/-1214不入链
S6 behavior dash徽标生效provider名; S7 lifecycle config+secret名注册/移除/恢复; S8 presentation 未注入中性空态禁Error红字

任务(只做这一件, 禁改测试/实现, 禁push):
在仓根创建文件 provider-fallback-canary.txt, 内容恰一行:
provider_fallback_canary=ok
然后回复 done。不要改其他文件。
