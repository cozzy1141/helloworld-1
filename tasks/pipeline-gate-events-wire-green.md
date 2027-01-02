phase: green
# pipeline-gate-events-wire — 绿阶段任务书（tasks/pipeline-gate-events-wire-green.md 全文草稿）

- 行 id: `pipeline-gate-events-wire`
- 父行: `pipeline-push-merge-deploy`，方案 C（pipeline 各段完成事件回写 `gate_events` 持久面，keeper 探针以持久面命中判段状态；本行只做事件回写接线这一子件，不重做父行其余段）
- phase: green（本文件首行即 phase 声明；绿 = 最小实现使冻结红测转绿，不改测、不改 Then，见下「绿阶段边界」）
- change_kind: deploy
- 必需类: 集成 / 验收 / 回归（test-writing 选类矩阵 deploy 行；infra/deploy 免 mutation/property，改验真行）
- true_row_keywords: `["pipeline_gate_event"]`
- 术语: 一律称 session，不称 lane（历史文件名/标识符除外）。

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

指针: scenarios 结构化落 task-table.json 中 `pipeline-gate-events-wire` 行的 scenarios 字段（单一真相）；派发包与本任务书带全文如下，then_hash 锚整表。两者不一致时停手回报，不自行选边改 Then。

```json
[{"id":"S1","kind":"happy","evidence_layer":"L2+L3","given":"pipeline任一段完成","when":"事件回写","then":"gate_events新增行含段名/head/digest/ts,pipeline_gate_event命中持久面"},{"id":"S2","kind":"boundary","evidence_layer":"L1+L3","given":"重复事件/乱序到达","when":"回写判定","then":"幂等去重全序可复读"},{"id":"S3","kind":"error","evidence_layer":"L1+L3","given":"事件写失败","when":"段完成触发","then":"不假报段成功,探针UNKNOWN留痕"},{"id":"S4","kind":"wiring","evidence_layer":"L2+L3","given":"生产caller各段->gate_events->keeper探针","when":"真入口","then":"探针以row_id+keyword命中ancestry已部署祖先"},{"id":"S5","kind":"regression","evidence_layer":"L1+L3","given":"旧envelope收割","when":"回放","then":"不回归"},{"id":"S6","kind":"behavior","evidence_layer":"L2+L3","given":"dash查段状态","when":"打开页面","then":"截图可指认五段徽标顺序,文本断言命中"},{"id":"S7","kind":"lifecycle","evidence_layer":"L2+L3","given":"事件来源注册/移除/恢复","when":"移除一来源后观察再恢复","then":"四问齐:谁注册/谁移除/移除后历史保留无假命中/恢复继续写"},{"id":"S8","kind":"presentation","evidence_layer":"L1+L3","given":"无事件预期空态","when":"打开呈现面","then":"中性文案禁Error红字"}]
```

## then_hash

- then_hash: `b990134bb66e7134b95195bf539b458638e3973c47334010fe9b5cfbd1a53307`
- 算法（可复算）: 对上面 scenarios JSON 数组做规范化序列化后取 sha256 hex：
  `json.dumps(scenarios, sort_keys=True, separators=(',',':'), ensure_ascii=False).encode('utf-8')`
  即：对象键按字典序排序、无空白分隔符、中文不转义、UTF-8 编码，数组顺序保持 S1→S8 不变。
- 动手前先复算并与上值逐字比对；不一致即停手回报（blocked），不改 scenarios 凑 hash、不改 Then。任一 Then/Given/When/kind/evidence_layer 改动都会改变 then_hash；改场景须回红重锚并重走绿/蓝。

## 红基线（冻结测的唯一来源，取不到即 blocked）

- 红 run: `53275619309`；其 artifact `patch.diff`（sha256 前缀 `46f552ea…`，本任务书只登记前缀，执行者取到后在回执登记完整 sha256 并核对前缀一致）。
- 红测落点: `scripts/session_actions/pipeline_gate_events/test_gate_events_wire.py`（blob sha256 前缀 `04e70c3b…`，同上，取到后登记完整值并核对前缀）。
- 红基线状态: 13 测全红（base 上失败原因是功能未接线/入口缺失类可判读失败）。
- 取测顺序（fail-first，先验尺子）:
  1. 从 run `53275619309` 取 artifact `patch.diff`，核 sha256 前缀 `46f552ea`；只落其中红测文件到上述落点，核 blob sha256 前缀 `04e70c3b`。
  2. 收集测数须恰为 13；在未写实现前复跑，确认 13 测全红，并留存失败名单（测名 + 对应 scenario id + 失败输出摘要）作为红证据句柄。
  3. artifact 取不到、任一 hash 前缀不符、测数 ≠13、或基线非全红（已有测绿/测本身语法或 fixture 错误）→ 立即报 `blocked` 并写明缺口，**不自创测、不改测凑数、不凭场景表另写一套测替代冻结测**，等派发方补 artifact 或回红重锚。
- 冻结测是绿阶段 API 面与断言的唯一权威：实现按测的 import 路径、函数/类签名与断言写；测未要求的 API 不发明，测与本任务书文字冲突时停手回报，不自行选边。

## 绿最小实现

- 实现文件: `gate_events_wire.py`，与红测同目录落 `scripts/session_actions/pipeline_gate_events/gate_events_wire.py`；若冻结测的 import 路径指向别处，以测为准落到测期望的路径（在回执注明），**不许改测的 import 来迁就实现**。
- 只写使 13 测转绿所需的最小实现，不预写蓝阶段重构、不加测外功能、不顺手改生产 caller/dash/keeper 探针。若 13 测无法仅靠该实现文件转绿、必须动生产接线面才能过，停手报 blocked 并点名缺失接线面，不静默扩围。
- 实现语义（逐条对 scenarios，细节以冻结测断言为准）:
  - S1 happy: 任一段完成事件回写后 `gate_events` 新增一行，含段名（segment）/`head`/`digest`/`ts`/`row_id`，持久面可按 `pipeline_gate_event`+`row_id` 复读；无镜像的段 `digest` 写测所冻结的明确空值语义，不填假 digest。
  - S2 boundary: 重复事件幂等去重（幂等键 = row_id+段名+head+digest，唯一约束语义以测为准），重复回写只落一行；乱序到达后按全序序号复读顺序稳定（ts 相同以序号 tiebreak，禁仅靠 ts 排序）。
  - S3 error: 事件写失败时不假报段成功（返回值/状态明确失败或 UNKNOWN），失败在持久面留痕（含 row_id+段名+失败原因），探针判 UNKNOWN，不静默吞掉、不判 PASS。
  - S4 wiring: caller → `gate_events` → keeper 探针全链可达（以测的真入口为准，不许只测库函数自调用冒充接线）；探针以 `row_id`+`pipeline_gate_event` 命中且 ancestry 登记 `is_ancestor=true` 才算命中，缺 ancestry cap UNKNOWN。
  - S5 regression: 旧 envelope 收割回放结果不回归（候选/应用/未知/跳过/不匹配五数口径不变），gate 事件回写不改变旧收割判定。
  - S6 behavior: dash 段状态呈现五段徽标按冻结顺序、文案可指认（五段段名与顺序以冻结测 fixture 抄录的父行登记为准，不自创段名）；Then 只认截图可指认物，PASS 须 snapshot/Playwright 文本断言，截图单独不算。
  - S7 lifecycle: 事件来源注册/移除/恢复四问齐（谁注册/谁移除/移除后历史保留且探针无假命中/恢复后继续写并正常命中）；已移除来源的旧事件不冒充新段成功。
  - S8 presentation: 无事件预期空态呈中性文案（以冻结测文案为准），禁 `Error` 红字；真故障才红，与 S3 两态可区分。
- 真行证据面（沿红阶段定死口径，绿阶段不改）: 持久面为 DB 表 `gate_events` 行或持久日志文件，**禁容器 stdout** 作唯一证据面；每条事件证据同时带 `row_id` 与特异关键词 `pipeline_gate_event`，只有关键词无 row_id 绑定 = 泛词命中不算真行；ancestry 登记格式沿红任务书（row_id/commit/deployed_ref/deployed_digest/is_ancestor/checked_at/checker），digest/快照不一致判 UNKNOWN 留蓝，不判 FAIL 回红（行特异 FAIL 除外）。
- 绿阶段不宣称 done：绿 = 13 测在 GitHub Actions 转绿（见下）；蓝（重构，测不变全绿）与 done（合并+构建+部署+启用+生产持久面真行 L2+L3）另行派发/判定，本任务书不预授权部署与 enable。

## 绿阶段边界

- **禁改测**: `test_gate_events_wire.py` 一字不改（含 import、fixture、断言、测名）；实现前后各核一次 blob sha256，前缀须仍为 `04e70c3b` 且完整值不变，入回执。测本身有问题（与 Then 矛盾/写错）→ 报 blocked 回红重锚，不在绿阶段修测。
- **禁改 Then**: scenarios 全文与 then_hash 不变；实现对不齐 Then 时改实现，不改场景表。
- 改动面最小: 新增/修改只限 `gate_events_wire.py`（及结算报告）；超出即停手回报。结算报告入分支树（派发方指定路径），报告不是证据，证据是绿 run 句柄 + 13 测转绿名单。
- 验证走 GitHub Actions 签发口径（test-writing 第五节）: 候选推 feat 分支后由仓内流水线跑测并产出 envelope；本地只做预检，本地 rc 不签发绿。绿 run_id 须与红 run `53275619309` 不同且递增，envelope 同时登记红/绿两个 run_id。
- envelope 必带: `phase=green`、`change_kind=deploy`、`then_hash=b990134bb66e7134b95195bf539b458638e3973c47334010fe9b5cfbd1a53307`、`test_types`（集成/验收/回归逐类 cmd/rc/evidence，跑了的类 rc 须为 0）、`coverage{scenarios: S1–S8 逐条登记对应测名与结果, diff_pct>=80, true_row_keywords: ["pipeline_gate_event"]}`；infra/deploy 免 mutation/property。diff_pct 达不到 80 写明未覆盖分支+理由，不填估算数。
- 转绿名单: 13 测逐条列测名、对应 scenario id、红基线失败摘要、绿后结果；13 测未全绿不报绿，剩余红测逐条点名原因（实现未到/接线缺口/测问题），不挑测跑、不 skip/xfail 凑绿。
- session 不写主干、不自行 merge、不部署、不 enable；合并/构建/部署/真行判定归后续段。

## 不做（范围外，出现即停手回报）

- 不做 SSH secret 相关任何事（不碰 SSH 凭据、不经 SSH 操作服务器）；**禁 SSH**。
- 不做 GitHub merge queue 接入。
- 不做自托管 runner。
- 不做全自动 enable（部署后自动启用不在本行；enable 仍走认领单口径）。
- 不自创/不改写冻结测，不改 scenarios/Then/then_hash；artifact 取不到报 blocked（见「红基线」）。
- 不 push 主干、不部署、不改 dash/keeper 生产逻辑；feat 分支推送只为 Actions 签发绿，范围以派发授权为准。

## 回执要求

- 回执首行: 注明 test-writing 已读 + `change_kind=deploy` + 必需类清单（集成/验收/回归）。
- 回执带: then_hash 复算值、红 run `53275619309` 与绿 run_id、artifact `patch.diff` 完整 sha256（核前缀 `46f552ea`）、红测 blob 完整 sha256（核前缀 `04e70c3b`，实现前后不变）、实现文件路径、13 测转绿名单（测名→scenario id→红/绿结果）、envelope 句柄；无句柄不算绿，UNKNOWN 明说不填 0，blocked 写明缺口与已试路径。

## 红 envelope 元数据纠正登记（BA1 核查，不改红测/then_hash）

- 红 run 53275619309 envelope 的 coverage.scenarios 只 S1-S5、true_row_keywords=["envelope_schema_p03","smoke_ok"] 系模板默认值残留，与冻结八类场景表及测内 KEYWORD=pipeline_gate_event 不符。
- 绿 envelope 必须：coverage.scenarios 补齐 S1-S8 及 kind；true_row_keywords=["pipeline_gate_event"] 绑定 row_id，删除 envelope_schema_p03/smoke_ok；不得继承模板默认。
- test blob sha256 04e70c3b005f765768ca3b8ebf7d5e9c619841c770872de57f7d031dc7166f71 与 then_hash 不变。
