phase: green

写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。

row_id: decouple-1-pr336-wire
change_kind: code (unit/regression)
then_hash: 34809407b8cdb5b21b42518402dcb2691f94cc8d243966950d4b09570161e5ab
example_mapping: red_cards=0
evidence_spec: {component: relay, surface: db, keyword: caller_wiring}
true_row_keywords: [caller_wiring, clamp=100]

任务: decouple-1 PR336 caller 接线 green 段复核。等价移植已在 PR38
(cozzy1141/helloworld-1, base feature-bridge, head b1ae267fc37d8456dc00321f90baafc483dbe2e2,
mergeable clean 未合) 落地: a2aacp kit.FirstNonEmpty, channelhealth/sched
kit.ContainsString, 删 firstNonEmpty/containsString 重复 helper, appendAliasIfNew 去重。
rgb 已齐: red 53294008982 fail -> green 53295202735 ok -> blue/full 53297392145 ok=true
mutation=100 property=pass diff_pct=100。green 段禁改测: 核冻结 guard/mutation 测
(internal/kit/decouple_guard_test.go, kit_mutation_test.go 等) 与实现一致,
复跑相关包测全绿即 verdict=绿; 发现不一致只报缺口不改 Then/测。
真行 UNKNOWN: PR38 合 feature-bridge + 部署 (revision 含 b1ae267) 后 evidence db
caller_wiring 持久行 + clamp=100 复读 L2+L3 才 done, 本段不假填。

scenarios (S1-S8 全文, then_hash 锚定):
- S1 happy: Given kit helper 收口正常输入, 生产 caller 已接线 | When a2aacp/channelhealth/sched 主路径调用 kit.FirstNonEmpty/ContainsString | Then 期望输出不变, guard TestDecoupleKitWiredCallers pass, CI ok=true
- S2 boundary: Given 空/空白字符串, 空/nil 切片, clamp 临界+-1 与交换 bounds | When kit helper 主路径 | Then 不崩+明确结果 (kit_mutation_test 精确断言, 空白不 trim)
- S3 error: Given 重复 exact helper 残留或 caller 未 import kit | When guard 测扫描 4 生产文件 | Then TestDecoupleExactDuplicatesRemoved/WiredCallers FAIL 拒绝 (红 run 53294008982 实证), 无副作用
- S4 wiring: Given 生产 caller/入口 cmd/bridge caller_wiring.go kit.ClampInt/FirstNonEmpty 探针 + a2aacp/channelhealth/sched caller | When 真入口 wiring-check 与 Decide/affinity/mergeSameMachine 调用 | Then caller 命中 kit, 冒烟 rc0, 输出含 caller_wiring=ok clamp=100
- S5 regression: Given 旧行为/base ab83e2b 未接线 | When 原复现路径 guard+mutation 测 | Then red fail -> green/blue ok, full new_fail=[]
- S6 behavior: Given dash/keeper 状态面打开 (部署后) | When 查看 relay/组件状态字 | Then 截图可指认 caller_wiring 状态字 (caller_wiring=ok clamp=100), snapshot/页面文本断言判, 截图为辅; 未部署前 UNKNOWN 不冒充
- S7 lifecycle: Given kit helper 注册态: kit.go 单一真相, caller 注册=import kit | When 移除/恢复 helper 或 caller 接线 | Then 四问: 谁注册=生产 caller import kit (guard 锁定 4 文件); 谁移除=删 import/恢复重复 helper 即 guard 红; 移除后呈现=CI 红+真行 UNKNOWN 非 Error 误报; 恢复路径=恢复 kit 调用删重复 helper, guard 转绿后重部署复读 evidence 行
- S8 presentation: Given 预期无数据/未部署空态 | When 打开 dash/keeper 呈现面 | Then 中性 UNKNOWN/空态文案, 禁 Error 红字; 真故障 (部署后 caller_wiring 缺失) 才红

bdd-trace: bindings S1-S8 对 guard/mutation 测逐条, bound=8 total=8 (CI bdd-trace.json 为准, 无则如实注 0/0 不假填)。
rerun-marker: decouple1-green-2126-20270102
