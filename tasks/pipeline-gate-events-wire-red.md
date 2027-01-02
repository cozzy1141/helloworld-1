phase: red
# pipeline-gate-events-wire 红阶段
change_kind=deploy 必需类 integration/acceptance/regression
scenarios指针: task-table pipeline-gate-events-wire S1-S8 (未入仓指针 exempt至2027-01-05)
then_hash: b990134bb66e7134b95195bf539b458638e3973c47334010fe9b5cfbd1a53307
scenario_author: keeper scenario_count=8 example_mapping红卡=0
bdd-trace: S1-S8 trace_bound/trace_total 只认 CI bdd-trace.json, 不手填
true_row_keywords: [pipeline_gate_event]
唯一测文件: scripts/session_actions/pipeline_gate_events/test_gate_events_wire.py (导入/入口缺失断言红, 禁实现文件)

- 行 id: `pipeline-gate-events-wire`
- 父行: `pipeline-push-merge-deploy`，方案 C（pipeline 各段完成事件回写 `gate_events` 持久面，keeper 探针以持久面命中判段状态；本行只做事件回写接线这一子件，不重做父行其余段）
- phase: red（本文件首行即 phase 声明；红 = 只写失败测并冻结，见下「红阶段边界」）
- change_kind: deploy
- 必需类: 集成 / 验收 / 回归（test-writing 选类矩阵 deploy 行；infra/deploy 免 mutation/property，改验真行）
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
- 复算示例（Python 3 标准库，无第三方依赖）:

```python
import json, hashlib
scenarios = json.loads(open('scenarios.json', encoding='utf-8').read())  # 上面 scenarios 全文
norm = json.dumps(scenarios, sort_keys=True, separators=(',', ':'), ensure_ascii=False)
print(hashlib.sha256(norm.encode('utf-8')).hexdigest())
# 期望: b990134bb66e7134b95195bf539b458638e3973c47334010fe9b5cfbd1a53307
```

- 任一 Then/Given/When/kind/evidence_layer 改动都会改变 then_hash；改场景须回红重锚并重走绿/蓝，不许只改实现或只改测绕过。

## 真行证据面（红阶段定死，绿/蓝/done 共用）

- 持久面二选一且必须持久：DB 表 `gate_events` 行，或持久日志文件（落盘、容器重建后仍在）。**禁容器 stdout** 作为唯一证据面（重启即丢，探针命中不算真行）。
- 特异关键词: `pipeline_gate_event`。每条事件证据必须同时带 `row_id`（task-table 行 id）与该关键词；只有关键词、无 row_id 绑定 = 泛词命中，不算真行。
- `gate_events` 行字段（红测断言面）: 段名（segment）、`head`（该段对应 commit）、`digest`（部署镜像 digest，无镜像的段写明确的空值语义，不许填假 digest）、`ts`（事件时间）、`row_id`、幂等键（见 S2）、全序序号（见 S2）。
- ancestry 登记格式（探针命中前置，缺一 cap UNKNOWN）:

```text
ancestry:
  row_id: pipeline-gate-events-wire
  commit: <事件 head，完整 sha>
  deployed_ref: <已部署 ref 名>
  deployed_digest: <已部署镜像 digest>
  is_ancestor: true        # commit 为已部署祖先的机判结果，附判定命令/工具与输出摘要
  checked_at: <ISO8601 时间>
  checker: <判定者标识，session id 或脚本名>
```

- 探针命中口径: 持久面中存在 `pipeline_gate_event` + 本行 `row_id` 的行/日志，且其 ancestry 登记 `is_ancestor=true`，才算 L2 真行；dash 快照命中只作候选，不单独 PASS。digest/快照不一致判 UNKNOWN 留蓝，不判 FAIL 回红（行特异 FAIL 除外）。

## bdd-trace（S1–S8 → 红测要求）

每条红测须在测试名或注释中标注对应 scenario id（如 `S1`），envelope `coverage.scenarios` 逐条登记；红阶段预期在 base 上失败（功能未接线），失败原因须是断言不满足/入口缺失类可判读失败，不是测本身写错（语法错、fixture 缺失类失败不算红）。

| id | kind / 证据层 | 红测要求（写什么测、断言什么） | 必需类归属 |
|---|---|---|---|
| S1 | happy / L2+L3 | 集成测：以任一段完成事件走回写入口，断言 `gate_events` 新增一行，段名/head/digest/ts 四字段非空且与输入一致，持久面可按 `pipeline_gate_event`+`row_id` 复读到该行。验收面（done 时 L2+L3）：生产持久面真行命中，红阶段先把断言与复读路径写死。 | 集成、验收 |
| S2 | boundary / L1+L3 | 集成测：同一事件重复回写 N 次只落一行（幂等键 = row_id+段名+head+digest 组合，红测中写明并断言唯一约束）；多段事件乱序到达后按全序序号复读，顺序稳定可复现（ts 相同以序号 tiebreak，禁仅靠 ts 排序）。 | 集成 |
| S3 | error / L1+L3 | 集成测：注入写失败（DB 不可用/约束冲突的替身），断言段完成不被报为成功（返回值/状态明确失败或 UNKNOWN），且失败在持久面留痕（失败记录行或持久日志，含 row_id+段名+失败原因）；探针读到该状态判 UNKNOWN，不判 PASS 也不静默吞掉。 | 集成 |
| S4 | wiring / L2+L3 | 接线测：从生产 caller 真入口触发各段完成（不许只测库函数自调用），断言事件经 caller → `gate_events` → keeper 探针全链可达，探针以 `row_id`+`pipeline_gate_event` 命中且 ancestry 登记 `is_ancestor=true`；无生产 caller 命中的库级绿测不算数（deadpkgguard 口径）。 | 集成、验收 |
| S5 | regression / L1+L3 | 回归测：回放旧 envelope 收割样本（fixture 取既有 envelope 样本并注来源），断言收割结果（候选/应用/未知/跳过/不匹配五数口径）与回放前基线一致，gate 事件回写不改变旧收割判定。 | 回归 |
| S6 | behavior / L2+L3 | 验收测（Playwright 文本断言 + snapshot，截图为辅单独不算）：打开 dash 段状态页，断言五段徽标按冻结顺序出现且文案可指认（五段段名与顺序以父行 `pipeline-push-merge-deploy` 方案 C 登记的段名表为准，红测 fixture 原样抄录并注来源文件与行号，不自创段名）；Then 只写截图可指认物，不写 DB 字段。 | 验收 |
| S7 | lifecycle / L2+L3 | 集成+验收测：注册一事件来源 → 写事件 → 移除该来源 → 观察 → 恢复 → 再写事件。四问逐条断言：谁注册（注册者标识可查）、谁移除（移除者标识可查）、移除后历史事件行保留且探针不产生假命中（已移除来源的旧事件不冒充新段成功）、恢复后继续写入且新事件正常命中。运营侧移除/停用动作本身若无页面/入口落地，不算完成。 | 集成、验收 |
| S8 | presentation / L1+L3 | snapshot/文本断言测：无事件的预期空态打开呈现面，断言出现中性空态文案（如「暂无 gate 事件」类，红测中冻结确切文案），且页面文本不含 `Error` 红字呈现；真故障（写失败/探针异常）才允许红色错误呈现，与 S3 联动断言两态可区分。 | 验收、回归 |

## 红阶段边界

- 红只写测 + 失败名单：产出红测文件与失败名单（每条失败测名、对应 scenario id、base 上失败输出摘要、预期绿后转绿的断言点），envelope 带 `then_hash`、`change_kind=deploy`、`test_types`（集成/验收/回归逐类 cmd/rc/evidence）、`coverage.true_row_keywords=["pipeline_gate_event"]`。
- **禁改实现**：不改生产代码、不接线、不改 dash、不改 keeper 探针逻辑；测需要的入口不存在时，测以明确失败呈现并在失败名单注明缺失入口，不为让测能跑而先写实现垫片。
- 红测冻结后 Then 不改；绿阶段最小实现、蓝阶段重构（测不变全绿）另行派发，本任务书不预授权绿/蓝动作。
- 验证走 GitHub Actions 签发口径（test-writing 第五节）；本地只写测与预检，本地 rc 不签发绿/蓝。
- 结算报告入分支树（任务书指定路径），报告不是证据；证据是红测文件 + base 失败输出句柄。

## 不做（范围外，出现即停手回报）

- 不做 SSH secret 相关任何事（不碰 SSH 凭据、不经 SSH 操作服务器）。
- 不做 GitHub merge queue 接入。
- 不做自托管 runner。
- 不做全自动 enable（部署后自动启用不在本行；enable 仍走认领单口径）。
- 禁 SSH、禁克隆执行（不为验证去克隆仓跑全量比对）；需要仓内事实时用已有对象/ls-remote 类只读口径，拿不到就报 UNKNOWN 并注明缺口。

## 回执要求

- 回执首行: 注明 test-writing 已读 + `change_kind=deploy` + 必需类清单（集成/验收/回归）。
- 回执带: then_hash 复算值、红测文件清单、失败名单路径、每条 S1–S8 对应测名；无句柄不算 done，UNKNOWN 明说不填 0。
