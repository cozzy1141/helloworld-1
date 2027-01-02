phase: blue
# pipeline-trunk-map 蓝阶段（重构 trunk_map.py，测不变）
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=deploy 必需类 integration/acceptance/regression
scenarios指针: scenarios/pipeline-trunk-map.scenarios.json (未入仓, 全文见下)
then_hash: 121ef9671b7dcc85a982f5c5cdf753c510ccfccffc842a645734c7d035a69e8f
scenario_count=8
true_row_keywords: ["pipeline_trunk_mapped"]
bdd-trace: S1->test_s1_*; S2->test_s2_*; S3->test_s3_*; S4->test_s4_*; S5->test_s5_*; S6->test_s6_*; S7->test_s7_*; S8->test_s8_*
红句柄: run 53283646257, 18 tests FAILED errors=18 ModuleNotFoundError trunk_map
冻结测: scripts/session_actions/pipeline_trunk_map/test_trunk_map.py sha256 cfb67ffc7690c9e33915c70077650b38cf4022d2f606e4dfb1f277cc0fb1d462, 禁改/禁删/禁弱化。
禁 SSH, 禁改 task-table。

scenarios全文:
| S1 | happy | 映射表含cozzy feature-bridge与stickland main两trunk | feat绿包进组合门 | 按映射路由到对应trunk合并,不串仓不串分支,pipeline_trunk_mapped落持久面 |
| S2 | boundary | 未知project/映射缺失 | 路由判定 | 报UNKNOWN停该行不默认stickland |
| S3 | error | 映射指向不存在分支 | 合并前校验 | fail-closed报缺口不盲推 |
| S4 | wiring | 生产caller keeper auto_merge/deploy_train读映射 | 真入口跑一发 | 每环命中映射非硬编码 |
| S5 | regression | 旧stickland main路径 | 回放 | 行为不变base红candidate绿 |
| S6 | behavior | dash查trunk状态 | 打开概览 | 截图可指认双trunk各自head/digest,文本断言命中 |
| S7 | lifecycle | trunk注册/移除/恢复 | 移除一映射后观察再恢复 | 四问齐:谁注册/谁移除/移除后该project停派无残留假活/恢复后继续路由 |
| S8 | presentation | 无映射数据预期空态 | 打开呈现面 | 中性文案禁Error红字,真缺映射才红 |

任务（绿，最小实现）:
只创建 scripts/session_actions/pipeline_trunk_map/trunk_map.py 一个实现文件，
使冻结测 18 测全绿。先读 test_trunk_map.py 全文，API/返回值以测为准，禁改测。
API 概要: DEFAULT_TRUNK_MAP 单一真相 (bridge->cozzy1141/helloworld-1 feature-bridge,
legacy->stickland1101/bridge main); resolve_trunk/route_feat 未知 UNKNOWN 不默认;
validate_mapping 缺失分支 fail-closed codes 含 missing_trunk 点名;
register_trunk/remove_trunk 不改入参; render_trunk_status 空态含暂无禁 Error。
写完运行 python3 -m unittest discover -s scripts/session_actions/pipeline_trunk_map -v
预期 Ran 18 tests OK。不要改其他文件。

蓝段追加（覆盖上文绿段任务）:
只重构 scripts/session_actions/pipeline_trunk_map/trunk_map.py:
- legacy 映射 repo 更正为 stickland1101/bridge（旧 trunk 真仓），trunk=main 不变；
- 去冗余：resolve/route 共用构造、register/remove 共用拷贝、validate 简化；
- 行为与冻结测契约不变，test_trunk_map.py 一字不动（sha256 cfb67ffc...）。
运行同上 unittest，预期 Ran 18 tests OK，贴行数变化。不要改其他文件，不要生成 __pycache__ 入 patch（运行加 PYTHONDONTWRITEBYTECODE=1）。
