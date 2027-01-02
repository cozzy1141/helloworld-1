phase: blue
then_hash: b990134bb66e7134b95195bf539b458638e3973c47334010fe9b5cfbd1a53307
# pipeline-gate-events-wire — 蓝阶段任务书

- 行 id: `pipeline-gate-events-wire`，phase: blue（更优实现：重构去冗余/合并简化，测一字不改全绿）
- change_kind: deploy；必需类: 集成 / 验收 / 回归（infra/deploy 免 mutation/property，改验真行）
- true_row_keywords: `["pipeline_gate_event"]`（绑定 row_id，删模板默认 envelope_schema_p03/smoke_ok）
- 术语: 称 session 不称 lane。禁 SSH，不部署、不 enable、不 merge 主干。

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

## scenarios 全文（冻结，不改 Then）

```json
[{"id":"S1","kind":"happy","evidence_layer":"L2+L3","given":"pipeline任一段完成","when":"事件回写","then":"gate_events新增行含段名/head/digest/ts,pipeline_gate_event命中持久面"},{"id":"S2","kind":"boundary","evidence_layer":"L1+L3","given":"重复事件/乱序到达","when":"回写判定","then":"幂等去重全序可复读"},{"id":"S3","kind":"error","evidence_layer":"L1+L3","given":"事件写失败","when":"段完成触发","then":"不假报段成功,探针UNKNOWN留痕"},{"id":"S4","kind":"wiring","evidence_layer":"L2+L3","given":"生产caller各段->gate_events->keeper探针","when":"真入口","then":"探针以row_id+keyword命中ancestry已部署祖先"},{"id":"S5","kind":"regression","evidence_layer":"L1+L3","given":"旧envelope收割","when":"回放","then":"不回归"},{"id":"S6","kind":"behavior","evidence_layer":"L2+L3","given":"dash查段状态","when":"打开页面","then":"截图可指认五段徽标顺序,文本断言命中"},{"id":"S7","kind":"lifecycle","evidence_layer":"L2+L3","given":"事件来源注册/移除/恢复","when":"移除一来源后观察再恢复","then":"四问齐:谁注册/谁移除/移除后历史保留无假命中/恢复继续写"},{"id":"S8","kind":"presentation","evidence_layer":"L1+L3","given":"无事件预期空态","when":"打开呈现面","then":"中性文案禁Error红字"}]
```

## then_hash（复算后动手，不一致停手 blocked）

- then_hash: `b990134bb66e7134b95195bf539b458638e3973c47334010fe9b5cfbd1a53307`
- 算法: `sha256(json.dumps(scenarios,sort_keys=True,separators=(',',':'),ensure_ascii=False).encode('utf-8'))`

## rgb 基线（取不到 artifact 即 blocked，不自创测/实现）

- red run `53275619309` verdict=红，13/13 FAILED missing gate_events_wire.py；red patch.diff sha256 `46f552ea82ce8c1cd99f29bd0f8017a54478873b48531fa7b23d4a785e32e2f1`；冻结测 `scripts/session_actions/pipeline_gate_events/test_gate_events_wire.py` blob sha256 `04e70c3b005f765768ca3b8ebf7d5e9c619841c770872de57f7d031dc7166f71`。
- green run `53283945614` verdict=绿，13/13 OK + 全量 discover 42 OK，测 blob 实现前后不变；green patch.diff sha256 `b246667638f05a063420aefe7bc44c66af5da7738ceb55cf79c2a8ef33eb3a95`，只新增实现 `scripts/session_actions/pipeline_gate_events/gate_events_wire.py`（510 行），diff_pct=97.1（329/339）。
- 蓝起点: 从 red+green 两 artifact patch 落冻结测+绿实现，逐一核 hash 与测数 13、基线 13 OK；任一不符报 blocked。

## 蓝任务（只改 gate_events_wire.py，禁改测/scenarios/Then）

更优实现，行为与公开 API 不变：
- 抽共用 DB 连接/建表/行转 dict helper，消除 register/remove/restore/get/list_event_sources 与 read_gate_events/failures 的重复样板；
- 合并 _normalize_event/_event_key/_record_failure 的重复字段拼装，事件键与失败留痕单一定义；
- render_segment_status_page/render_event_sources_page 共用转义/徽标渲染 helper，文案与顺序一字不变；
- 删冗余分支与死代码，未覆盖分支（绿段登记 134-138/158/296-297/419-420 一带）能删则删、保留须说明；
- 无蓝可做须明示 no_blue 及理由，不许为蓝而蓝改行为。

## 验证与 envelope

- `python3 -m unittest discover -s scripts/session_actions/pipeline_gate_events -v` 须 13/13 OK；全量 `python3 -m unittest discover -s scripts/session_actions` 须全绿；测 blob sha256 前后不变入回执。
- bdd-trace: S1×2 S2×2 S3×1 S4×2 S5×1 S6×1 S7×2 S8×2 测名逐条登记结果（测名见绿 transcript 名单）。
- envelope: phase=blue、change_kind=deploy、then_hash 如上、test_types 集成/验收/回归 rc、coverage.scenarios S1-S8 全、diff_pct 实测不估算、true_row_keywords=["pipeline_gate_event"]；rgb 三 run 递增（red 53275619309 / green 53283945614 / blue 本 run）。
- 蓝不宣称 done：合并+部署+生产持久面 pipeline_gate_event 真行 L2+L3+独立验收另行判定。
<!-- retrigger: session-cancel-fix-20270102 concurrency group per-sha -->
