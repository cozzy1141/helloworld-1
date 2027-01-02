phase: red
# provider-fallback 红阶段（provider-badge，test only）
change_kind=resilience 必需类 integration/chaos/regression（S6 徽标另加 snapshot/e2e 文本断言）
scenarios指针: task-table provider-fallback S1-S8 (未入仓指针 exempt至2027-01-05)
then_hash: c24256d29ced59acc3533ea31b77a0d4af800f5e5d73db1d2ac2ad4569903476
scenario_author: main-20270102 scenario_count=8 example_mapping红卡=0
bdd-trace: S1-S8 trace_bound/trace_total 只认 CI bdd-trace.json, 不手填
true_row_keywords: [provider-badge, provider_fallback]
唯一测文件: internal/dash/provider_badge_test.go (徽标/条目符号缺失断言红, 禁实现文件)

- 行 id: `provider-fallback`，owner=2b7949d3，attempt=4
- 本段只做 provider-badge 红测：dash 概览「生效 provider」徽标 + data_envelope `provider_fallback` 条目呈现语义。Decide 落 DB、Actions preflight、keeper 聚合为后续段，不在本红测实现范围，但 S3/S4/S5 的徽标侧断言须覆盖（全挂红字、条目来源绑定、绑定不被改写的呈现不变）。
- 调查依据: provider-fallback-investigate-20270102.md（channelhealth.Decide 唯一决策真相；dash 现无模型 provider 呈现面；channel_probe DB 面为持久证据面）。
- phase: red（只写失败测并冻结，禁写实现、禁改 Then）
- 术语: 称 session 不称 lane。

```
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
```

## scenarios 全文（冻结，执行者不改 Then）

```json
[{"evidence_layer":"L2+L3","given":"主provider探活ok,Decide selected=primary,Actions preflight首探ok","id":"S1","kind":"happy","source":"provider-fallback-investigate-20270102.md","then":"effective=primary,envelope provider.attempts仅主provider,dash徽标显主provider名无fallback标记","when":"跑一轮ticker+一发Actions pi session"},{"evidence_layer":"L1+L3","given":"主provider单次transient失败未达2次阈值/探针快照过期>5m/provider_chain为空","id":"S2","kind":"boundary","source":"provider-fallback-investigate-20270102.md","then":"不切fallback,过期报UNKNOWN不报旧effective,空链与现行单gptload行为一致","when":"Decide判定+dash/keeper聚合+Actions preflight"},{"evidence_layer":"L2+L3","given":"全链provider探活失败(auth/429/5xx/timeout混合)","id":"S3","kind":"error","source":"provider-fallback-investigate-20270102.md","then":"action=no_dispatch+alert,envelope verdict=blocked且blocked_reason=provider_all_down,keeper 2tick内提级点名不重派同形session","when":"Decide+Actions preflight+keeper聚合"},{"evidence_layer":"L2+L3","given":"生产caller真入口:ticker->Decide->DB持久事件->dash data_envelope->keeper一行段;Actions preflight->envelope provider字段->keeper收割","id":"S4","kind":"wiring","source":"provider-fallback-investigate-20270102.md","then":"每环命中,true_row_keywords在生产持久面可探非dash快照候选","when":"真入口调用全链"},{"evidence_layer":"L1+L3","given":"STABLE_MODEL绑定/-1214禁入链/volume付费抑制/缺SESSION_PI_API_KEY","id":"S5","kind":"regression","source":"provider-fallback-investigate-20270102.md","then":"绑定不被failover改写,-1214不入链,付费抑制不变,missing secret与provider_all_down可区分,base红candidate绿","when":"原复现路径回放"},{"evidence_layer":"L2+L3","given":"dash概览打开,fallback中或全挂","id":"S6","kind":"behavior","source":"provider-fallback-investigate-20270102.md","then":"可见生效provider徽标,fallback显备provider名+fallback字样,全挂红字;Playwright文本断言命中截图为辅","when":"用户打开dash.stickland.top概览"},{"evidence_layer":"L2+L3","given":"provider注册/移除/停用/恢复","id":"S7","kind":"lifecycle","source":"provider-fallback-investigate-20270102.md","then":"四问齐:谁注册(config通道+secret名)/谁移除/移除后链剔除dash无残留行/恢复2tick ok切回,逐项页面+探针证据","when":"删通道或删Actions secret后观察再重新注入"},{"evidence_layer":"L2+L3","given":"未注入channel-health config或ticker未开=预期无数据","id":"S8","kind":"presentation","source":"provider-fallback-investigate-20270102.md","then":"中性空态文案provider探针未注入禁Error红字,真全挂才红","when":"打开dash概览"}]
```

## then_hash

- then_hash: `c24256d29ced59acc3533ea31b77a0d4af800f5e5d73db1d2ac2ad4569903476`
- 算法（keeper _kt_then_hash，已复算一致）: 对 scenarios 取 [{id,kind,then.strip}] 后
  `json.dumps(canon, sort_keys=True, separators=(',',':'), ensure_ascii=False)` 的 sha256 hex。
- 改任一 Then 须回红重锚。

## 红测要求（test only）

唯一测文件 `internal/dash/provider_badge_test.go`，断言对象为尚不存在的徽标/条目符号
（如 ProviderBadge / provider_fallback data_envelope 条目构造），导入/符号缺失即红；
禁新增任何实现文件、禁改既有文件。逐条绑定 S1-S8：

- S1: 主 provider 生效 → 徽标文案含主 provider 名、无 fallback 字样，条目状态 ok。
- S2: 单次 transient 未达阈值不切；快照过期>5m → UNKNOWN 不显旧 effective；空链=单 gptload 呈现。
- S3: 全挂 → 徽标红字全挂文案，条目状态 error（与 no_data 区分）。
- S4: 条目只读 channel_probe/Decide 持久面结果构造（来源绑定断言），不另算决策。
- S5: STABLE_MODEL 绑定呈现不被 fallback 改写；-1214 不出现在徽标/链呈现。
- S6: 徽标文案为截图可指认物（生效 provider 名 / fallback 字样 / 全挂红字），文本断言命中。
- S7: provider 移除后徽标/条目无残留旧 provider 行；恢复后切回主 provider 呈现。
- S8: 未注入 config/ticker 未开 → 中性空态「provider 探针未注入」，禁 Error 红字。

## 真行证据面（红阶段定死）

- 持久面: channel_probe DB 面 + provider_fallback 决策事件（后续段落盘），关键词
  `provider-badge` / `provider_fallback`；dash 快照只作候选，页面文本断言+持久面命中才算真行。
- 红判回收: envelope verdict=红 + 失败名单逐条（测名+S 编号），then_hash 与上一致。

## successor

绿: 实现徽标+条目（禁改测）-> 蓝: 去重/合并 -> 合 feature-bridge -> 部署 ->
dash 页面断言 provider-badge + 持久面 provider_fallback L2+L3 -> 独立验收。
