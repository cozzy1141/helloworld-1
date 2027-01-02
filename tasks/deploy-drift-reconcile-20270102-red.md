phase: red
# deploy-drift-reconcile-20270102 red段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
scenarios指针: scenarios/deploy-drift-reconcile-20270102.scenarios.json
then_hash: aaff96226608812255bb627226b79cc99967b8e52162e2ab1fd03ee966c2e1f7
scenario_author: main-20270102 (author!=owner 71218240, 盲写step)
scenario_count=8 追溯=0/0 (bdd-trace.json 由 CI 产出, 数字不手填)
example_mapping: {"rules": ["per-component比对", "dash命中不算生产面"], "examples": ["relay漂移UNKNOWN点名"], "open_questions": []}
红卡=0, 可进红。

背景: 对账改造已本地落地 keeper.py (per-component deploy-state
dash/broker rev89609e4 relay rev37218a5 mcp rev54f1545), 本地测
test_deploy_reconcile_20270102.py 11/11, 缺口清单 reconcile-gaps-20270102.md
sha 157c75b6。keeper 2027-01-02 16:36 tick: reconcile 段在场 15 行,
accept 含误回红恢复三行。本段在 Actions 侧冻结同口径红测, scenarios
S1-S8 本轮补齐 (原缺口 S1-S7)。

任务: 只创建 scripts/session_actions/deploy_reconcile/test_deploy_reconcile.py
一个测试文件, 用 unittest, sys.path 插入本目录后
from deploy_reconcile import judge_components, snapshot_age, label_hits, update_components
断言口径 (Then 冻结, 绿/蓝禁改测):
- judge_components(registered, running): 四组件 digest 一致 ->
  {"verdict": "ok", "evidence": "components=dash:ok,broker:ok,relay:ok,mcp:ok"};
  relay 漂移 -> verdict="UNKNOWN" 且 bad 含 "relay" (留蓝点名, 不 FAIL);
  组件容器消失 -> UNKNOWN 点名该组件; 无 components 登记 -> 回退 legacy 单 digest 比对
- snapshot_age(ts, now): ts 秒级 -> now-ts; ts 毫秒级 -> 归一后秒差;
  ts 缺失/None/空 -> "UNKNOWN" (不填 epoch 大数)
- label_hits(hits): kw: 前缀标生产持久面, ci:/tree: 标 CI/仓树,
  dash 日志命中只作候选: 仅 dash 命中时 verdict 不得 PASS, hits_prod=[]
- update_components(state, deployed): deploy_train 成功只更新 dash/relay,
  broker/mcp 登记保留不变
禁创建/修改任何实现文件。写完运行
python3 -m unittest discover -s scripts/session_actions/deploy_reconcile
预期失败 (deploy_reconcile.py 不存在), 在回复中列冻结清单+失败名单。不要改其他文件。

scenarios全文 (runner P0-4 任务书门要求随包; 指针为仓内契约路径):
| S1 | happy | deploy-state components四组件登记,在跑digest一致 | 探针按组件比对 | evidence含components=dash:ok,broker:ok,relay:ok,mcp:ok |
| S2 | boundary | snapshot ts为毫秒/缺失/401空 | 计算snapshot_age_s | 毫秒归一,缺失记UNKNOWN不填epoch大数 |
| S3 | error | 单组件digest漂移或容器消失 | 探针判定 | UNKNOWN留蓝点名该组件,不回红owner |
| S4 | wiring | keeper tick真入口+deploy_train成功 | 真入口跑一轮 | 只更新dash/relay组件保留broker/mcp,ancestry用relay revision |
| S5 | regression | dash日志命中关键词但生产持久面0命中 | 探针判定 | dash命中只作候选UNKNOWN,hits_prod为空不PASS |
| S6 | behavior | owner看keeper一行 | 阅读一行 | 可指认components比对与snapshot_age非epoch |
| S7 | lifecycle | 组件移除/停用(mcp skew单独claim) | 运营决策移除组件 | 四问齐:谁注册/谁移除/移除后呈现UNKNOWN点名/恢复路径重部对账 |
| S8 | presentation | 预期无数据组件 | 打开呈现面 | 中性UNKNOWN文案禁Error红字,真故障才红 |

<!-- rerun: prior session run cancelled by concurrency supersede -->
