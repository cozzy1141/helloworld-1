phase: green
# accept-bdd-scenario-20270102 green段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
scenarios指针: scenarios/accept-bdd-scenario-20270102.scenarios.json
then_hash: cae123d4223fae887c9eb389b584cbb653a2d8cfe3f515751e493311a5838c25
scenario_author: main-20270102 (author!=owner, 盲写step)
scenario_count=8 追溯=0/0 (bdd-trace.json 由 CI 产出, 数字不手填)
example_mapping: {"rules": ["未绑断言=UNKNOWN", "then_hash锚定改Then回红"], "examples": ["S8未绑UNKNOWN写缺口"], "open_questions": []}
红卡=0。
evidence_spec: {"component": "relay", "surface": "db", "keyword": "accept_bdd_scenario"}
true_row_keywords: ["accept_bdd_scenario"]

红段句柄: session run 53292561692, 冻结测
scripts/session_actions/accept_bdd/test_accept_bdd.py sha256
6d18c876d222fffc628f9c536c0a0390c139300ba1a1544ec42679980efbdc3e,
失败 ModuleNotFoundError: No module named 'accept_bdd' (预期红)。

任务: 只创建 scripts/session_actions/accept_bdd/accept_bdd.py 实现文件,
提供 accept_entry(row) 与 accept_block(entry), 使冻结测全绿。禁改测、
禁改 Then、禁改其他文件。最小实现口径 (与红段契约一致):
- accept_entry(row): 保留 id/owner/attempt/scenario_ref 指针+then_hash+
  scenario_author; 逐条 scenarios 原样 (id/kind/given/when/then) 并加
  bound 布尔; trace_bound=trace_total>0 时全绑, 否则按 row.bdd.bindings
  清单 (scenario_id 或 then_id 形态) 标绑, 两者皆无全未绑;
  unbound 列表点名未绑场景 id; 无 scenarios 不崩。
- accept_block(entry): 逐条含场景 id/kind/Given/When/Then 与逐条核证据
  指令 (PASS/FAIL/UNKNOWN+句柄); 含 then_hash 锚定与改 Then 回红;
  未绑点名且写明未绑=UNKNOWN 写缺口不 PASS 销账; S6 页面可指认物
  snapshot/Playwright 文本断言、截图单独不算; S7 lifecycle 四问
  (谁注册/谁移除/移除后呈现/恢复路径); S8 中性空态禁 Error 红字、
  真故障才红; 无场景点名缺口 UNKNOWN, 不冒充 PASS 销账;
  验收者非实现者/不改 Then 口径可见。
写完运行 python3 -m unittest discover -s scripts/session_actions/accept_bdd
须全绿, 回复列实现清单+测试结果。蓝段再重构, 本段最小实现即可。

scenarios全文 (runner P0-4 任务书门要求随包; 指针为仓内契约路径):
| S1 | happy | 蓝行有scenario_ref+then_hash | keeper tick出ACCEPT块 | 块带指针+then_hash+逐条Given/When/Then核证据指令 |
| S2 | boundary | 无指针内联scenarios或无场景 | 渲染ACCEPT块 | 内联逐条带全文;无场景点名缺口UNKNOWN |
| S3 | error | 场景未绑bdd-trace断言 | 独立验收 | 未绑=UNKNOWN写缺口不PASS销账 |
| S4 | wiring | 蓝行进tick | accept清单生成 | 条目富集指针/锚/绑定状态且主流程块同一渲染 |
| S5 | regression | 蓝行与ready行同表 | tick派发 | 蓝行不派owner/2h去重/一行段计数不变 |
| S6 | behavior | 验收者读ACCEPT块 | 核S6场景 | 页面可指认物snapshot/Playwright文本断言截图单独不算 |
| S7 | lifecycle | 涉源蓝行 | 核S7场景 | lifecycle四问谁注册/谁移除/移除后呈现/恢复路径齐 |
| S8 | presentation | 预期无数据 | 核S8场景 | 中性空态禁Error红字真故障才红 |

<!-- retrigger: 2027-01-02T20:06+08:00 provider recovered (preflight fix run 53294122071 success), green rerun attempt2 -->
