phase: blue
# decouple-6-policy blue段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
then_hash: d03d89d7315792b1a58ad77e9a8087054d778e22b06a7e92b243480d82c2c536
example_mapping: {"rules": ["digest未在跑真行FAIL不得kw命中假done"], "examples": ["a2170a75 vs a13892b4 -> FAIL"], "open_questions": []}
红卡=0。
scenarios全文: S1 happy digest一致双running->True; S2 boundary 空digest->False不崩;
S3 error a2170a75 vs a13892b4->FAIL部署digest未在跑 successor含ssh;
S4 wiring 与keeper _tr_judge digest[:19]口径一致; S5 regression kw命中+ancestry但digest未在跑不得PASS;
S6 behavior keeper一行可指认digest_running=False; S7 lifecycle 新登记覆盖旧digest;
S8 presentation 页面无Error红字。
任务: 冻结测 scripts/session_actions/decouple_policy/test_decouple_policy.py
sha256 b0ef13c313a9bc5aa7bdff11a2bbd9f953a6e28ca236f5b55e57fdfca894151f 禁改。
只重构 scripts/session_actions/decouple_policy/decouple_policy.py 更优实现
(删冗余/合并重复返回构造), 行为不变。跑
python3 -m unittest discover -s scripts/session_actions/decouple_policy 全绿后回复。
真实部署修复仍blocked: 持ssh部署窗把登记digest sha256:a2170a75部署新端
8.221.108.244后keeper复验, 本段禁SSH不假填真行。
