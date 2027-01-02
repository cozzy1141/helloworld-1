phase: red
# pipeline-trunk-map red段: 双trunk映射接线
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=deploy 必需类 integration/acceptance/regression
scenarios指针: scenarios/pipeline-trunk-map.scenarios.json
then_hash: 121ef9671b7dcc85a982f5c5cdf753c510ccfccffc842a645734c7d035a69e8f
scenario_author: main-20270102 (author!=owner e19ee58a, 盲写step)
scenario_count=8
example_mapping: {"rules": ["映射表单一真相,未知project报UNKNOWN不默认stickland","映射指向不存在分支fail-closed"], "examples": ["bridge->cozzy1141/helloworld-1 feature-bridge","legacy->stickland1101 main"], "open_questions": []}
bdd-trace: trace_bound/trace_total 只认 CI bdd-trace.json, 不手填
true_row_keywords: ["pipeline_trunk_mapped"]
红卡=0。父行 pipeline-push-merge-deploy 方案C; 不做 SSH secret/GitHub merge queue/自托管runner/全自动enable。术语称 session 不称 lane。禁改 task-table, 禁 SSH。

任务(红段只写测+失败名单, 禁创建/修改任何实现文件):
只创建 scripts/session_actions/pipeline_trunk_map/test_trunk_map.py 一个测试文件,
用 unittest, sys.path 插入本目录后 import trunk_map (实现尚不存在, 预期红)。
测以下契约 (绿段按此实现, 测冻结后绿/蓝禁改测):
1. trunk_map.DEFAULT_TRUNK_MAP 为映射表单一真相 dict, 至少含:
   "bridge": {"repo": "cozzy1141/helloworld-1", "trunk": "feature-bridge"}
   且含一条 stickland main 映射 (repo 以 stickland1101/ 开头, trunk == "main")。
2. resolve_trunk(project, mapping=None) -> dict: 已知 project 返回含
   project/repo/trunk 且 status=="mapped" 与 event=="pipeline_trunk_mapped";
   未知 project/映射缺失返回 status=="UNKNOWN" 且 repo/trunk 为 None (不默认 stickland)。
3. validate_mapping(mapping, existing) -> dict: existing 为 {(repo,trunk)} 或
   "repo@trunk" 集合; 全部存在 ok=True codes=[]; 任一指向不存在分支
   ok=False 且 codes 含 "missing_trunk" 并点名该 project (fail-closed)。
4. route_feat(project, mapping=None): 已知返回目标 (repo,trunk) 与 resolve 一致不串仓;
   未知返回 status UNKNOWN 不给目标。
5. register_trunk(mapping, project, repo, trunk) / remove_trunk(mapping, project):
   返回新 dict 不改入参; 移除后 resolve 该 project 为 UNKNOWN (停派无残留),
   重新 register 后恢复 mapped (S7 四问: 谁注册=register_trunk 调用方/
   谁移除=remove_trunk 调用方/移除后 UNKNOWN/恢复后继续路由)。
6. render_trunk_status(mapping, heads=None) -> str: 非空时文本含每个 project 与
   其 repo/trunk, heads 给定时含各自 head 值 (S6 文本断言可指认双trunk);
   mapping 为空/None 时返回中性空态文案含 "暂无" 且不含 "Error" (S8)。
7. 回归: 旧 stickland main 路径 resolve 结果 trunk=="main" 行为不变 (S5)。
每条场景 S1-S8 至少一个 test 方法, 方法名含场景 id 小写 (如 test_s1_...)。
写完运行 python3 -m unittest discover -s scripts/session_actions/pipeline_trunk_map -v
预期失败 (trunk_map 不存在), 回复列失败名单+测试文件 sha256。不要改其他文件。

scenarios全文:
| S1 | happy | 映射表含cozzy feature-bridge与stickland main两trunk | feat绿包进组合门 | 按映射路由到对应trunk合并,不串仓不串分支,pipeline_trunk_mapped落持久面 |
| S2 | boundary | 未知project/映射缺失 | 路由判定 | 报UNKNOWN停该行不默认stickland |
| S3 | error | 映射指向不存在分支 | 合并前校验 | fail-closed报缺口不盲推 |
| S4 | wiring | 生产caller keeper auto_merge/deploy_train读映射 | 真入口跑一发 | 每环命中映射非硬编码 |
| S5 | regression | 旧stickland main路径 | 回放 | 行为不变base红candidate绿 |
| S6 | behavior | dash查trunk状态 | 打开概览 | 截图可指认双trunk各自head/digest,文本断言命中 |
| S7 | lifecycle | trunk注册/移除/恢复 | 移除一映射后观察再恢复 | 四问齐:谁注册/谁移除/移除后该project停派无残留假活/恢复后继续路由 |
| S8 | presentation | 无映射数据预期空态 | 打开呈现面 | 中性文案禁Error红字,真缺映射才红 |

重触发注: 队列已排空 (2027-01-02 17:50 CST 核 queued=0 pending=0), 重跑红段。
重触发注2: owner feae9da9 2027-01-02 18:18 CST 接管, workflow_dispatch 独立并发组跑红段, push 带 [skip ci] 防互 cancel。
<!-- retrigger: session-cancel-fix-20270102 concurrency group per-sha -->
