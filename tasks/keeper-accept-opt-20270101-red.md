phase: red
# keeper-accept-opt-20270101 red段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表五类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios五类,diff_pct>=80,
mutation>=90,property,true_row_keywords} (R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
then_hash: 184a0e7cfef08586eb15e0f4907bdb05fc59cc7cbe31b3be49d6e212ab5e5b53
场景表:
| S1 | happy | 生产持久面kw命中+ancestry已部署祖先 | 探针判定 | PASS且来源标注=生产持久面 |
| S2 | boundary | dash-only命中/attempt<3/ACCEPT 2h内重复 | 判定+派发 | UNKNOWN候选不销账/不升级/去重 |
| S3 | error | 无spec行dash命中 | 探针判定 | 不PASS(堵假done洞) |
| S4 | wiring | 蓝行+auto_merge合并点 | keeper tick/合并 | 蓝行进accept清单不派owner; 登记ancestry+keywords幂等 |
| S5 | regression | ready行/状态迁移 | 派发+升级账 | ready仍派; 状态迁移重置升级计数 |

背景: 四件已本地落地 keeper.py sha256 7ff26f86 (本地keeper代码不在本仓),
本地红测 test_acceptance_opt_20270101.py 首跑4 fail+6 error后11/11绿,
then_hash即该测文件sha256。本段在Actions侧冻结同口径红测。

任务: 只创建 scripts/session_actions/accept_opt/test_accept_opt.py 一个测试文件,
用 unittest, sys.path插入本目录后 from accept_opt import judge_source, accept_list, escalation_list, register_probe。
断言口径(Then冻结, 绿/蓝禁改测):
- judge_source(hits_prod=['accept'], hits_dash=[], ancestry_ok=True) -> verdict=PASS, source=生产持久面
- judge_source(hits_prod=[], hits_dash=['accept'], ancestry_ok=True) -> verdict=UNKNOWN, source=dash候选
- judge_source(hits_prod=[], hits_dash=['accept'], ancestry_ok=False, has_spec=False) -> verdict!=PASS
- accept_list(rows含蓝行与ready行) 只收蓝行, ready行不在accept内
- escalation_list(attempt>=3且同progress_key连3轮) 收该行; attempt<3不收; 状态迁移后不收
- register_probe(row, merge_sha, keywords) 写true_row_probe.ancestry=merge_sha且keywords归一合并, 重复调用幂等
禁创建/修改任何实现文件。写完运行 python3 -m unittest discover -s scripts/session_actions/accept_opt
预期失败 (accept_opt.py 不存在), 在回复中列冻结清单+失败名单。不要改其他文件。
