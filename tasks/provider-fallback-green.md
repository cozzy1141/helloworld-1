phase: green
# provider-fallback green段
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
bdd-trace: S1..S8 见文末, 禁改 Then/禁改测。红卡=0。
红判回收: run 53296015956 artifact 18465600419 verdict=红。
任务(绿:最小实现使红测转绿): 实现 ProviderEvidence/
ProviderAttempt/ProviderBadge/BuildProviderBadge/
ProviderEnvelopeEntry/ProviderBlocked 等红测引用符号,
channelhealth Decide 落 DB 持久面 + dash provider 徽标 +
Actions preflight envelope provider 字段; 全挂 no_dispatch+alert
blocked_reason=provider_all_down; -1214 禁入链, STABLE_MODEL
绑定不改写。跑相关测全绿既有不回归, 回复列失败清零+PR/head。
scenarios: S1 happy主provider / S2 boundary单次transient不切过期UNKNOWN /
S3 error全挂no_dispatch / S4 wiring ticker->Decide->DB->dash->keeper /
S5 regression绑定-1214付费抑制 / S6 behavior徽标fallback字样 /
S7 lifecycle注册移除恢复 / S8 presentation中性空态禁Error
(全文见派发包/调查文档 provider-fallback-investigate-20270102.md)
