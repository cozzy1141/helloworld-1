phase: green
# plan-81f1a1a0 Actions-lease canary (动态routing切流真行收集)
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=deploy 必需类 integration/acceptance/regression
then_hash: a7ad8479573508328936c5717fb0f49b83b64e5b738f3ead209147ce600603ac
scenarios: [{"id": "S1", "kind": "happy", "given": "prod sched.json routing.dynamic_pools=[resident],部署rev含decide DYN日志", "when": "触发Actions-lease canary session并经bridge decide选路", "then": "DYN-ROUTE+DYN-APPLIED决策行落生产持久面且first_frame>0,ancestry为已部署祖先"}, {"id": "S2", "kind": "boundary", "given": "单池resident,候选含非池位与local", "when": "decide判", "then": "single-pool applied,non-pool unchanged,local never in pool"}, {"id": "S3", "kind": "error", "given": "探针UNKNOWN/畸形输入/池空", "when": "decide判", "then": "UNKNOWN only downweights fail-closed,无假applied行"}, {"id": "S4", "kind": "wiring", "given": "生产caller bridge decide真入口+Actions canary session", "when": "真入口触发", "then": "caller命中decide路径,canary run verdict可查"}, {"id": "S5", "kind": "regression", "given": "旧mutation72.22<90与无决策日志旧行为", "when": "green/blue回放+canary复验", "then": "mutation100且决策日志不再缺失"}, {"id": "S6", "kind": "behavior", "given": "用户打开dash查动态routing状态", "when": "查看页面", "then": "截图可指认dynamic_pools=resident与applied状态文案,Playwright文本断言命中"}, {"id": "S7", "kind": "lifecycle", "given": "dynamic_pools来源注册/移除/恢复", "when": "移除resident后观察再恢复", "then": "四问齐:谁注册(sched.json routing)/谁移除(运营改配置)/移除后呈现(回默认选路无残留applied)/恢复路径(重填resident热重载继续写决策行)"}, {"id": "S8", "kind": "presentation", "given": "尚无决策行=预期无数据", "when": "打开dash/keeper报告", "then": "中性文案禁Error红字,不显假DYN命中"}]
bdd-trace: S1-S8 全文如上

任务(只做这一件, 禁改测试/实现, 禁push):
在仓根创建文件 plan-81-canary.txt, 内容恰一行:
plan81_canary=ok
然后回复 done。不要改其他文件。
