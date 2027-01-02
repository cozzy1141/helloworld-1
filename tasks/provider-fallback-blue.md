phase: blue
# provider-fallback blue段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=resilience 必需类 集成/混沌/回归
then_hash: c24256d29ced59acc3533ea31b77a0d4af800f5e5d73db1d2ac2ad4569903476
true_row_keywords: provider_all_down
bdd-trace: S1..S8, 禁改 Then/禁改测。红卡=0。
绿判回收: run 53297637100 artifact 18465663457 verdict=绿,
patch 7274B dash provider_badge.go+page.html, 无违规。
任务(蓝:重构更优,测不变全绿): 简化徽标判定单入口/删冗余,
或明示无蓝; 跑相关测全绿, 回复列 PR/head/ci ok 或 patch。
scenarios: S1 happy / S2 boundary / S3 error全挂 / S4 wiring /
S5 regression / S6 behavior徽标 / S7 lifecycle / S8 presentation
