phase: blue
# evidence-events-table blue段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 集成/验收/回归
then_hash: 51176df0954844b4a10893e3f7b65e6d538421ff6d58e24a1efe58d555b0b01e
true_row_keywords: evidence_event_written, flag_audit_written, evidence_events_migrated
bdd-trace: S1..S8 见 green 任务书全文, 禁改 Then/禁改测。
红卡=0。
绿判回收: run 53285839777 artifact 18461836797 verdict=绿,
patch 37679B 12 文件 (bridgedb evidence_events/migration/store,
dash evidence/actions/password/page, stateowner, cmd dash),
无 phase 违规。蓝以该 patch 为基线。
任务(蓝:重构更优实现,测不变全绿): 删冗余/合并重复写路径/
简化证据写入单入口, 或明示无蓝理由; 禁改 *_test.go。
跑相关包 go test+vet, 21 冻结测全绿既有不回归;
推 feat 分支开 PR 到 feature-bridge, 回复列 PR/head/ci ok。
scenarios: S1 happy同事务三词 / S2 boundary幂等 / S3 error全回滚 /
S4 wiring五入口 / S5 regression存量不丢 / S6 behavior徽标 /
S7 lifecycle四问 / S8 presentation中性空态 (全文见 green 任务书)
