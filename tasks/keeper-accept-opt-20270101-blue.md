phase: blue
# keeper-accept-opt-20270101 blue段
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

背景: 红段 run 53141433094 冻结测 scripts/session_actions/accept_opt/test_accept_opt.py
sha256 8ae79c5b753f2d319e218ba80eb4e173c229921f994bc01a4afcdfe9b4f63dd4, 失败 ModuleNotFoundError accept_opt。
冻结测已入仓 (sha256 8ae79c5b), 禁改一字; 绿段已落地 accept_opt.py (run 53142851135 verdict=绿, 9 tests OK)。蓝段只重构 scripts/session_actions/accept_opt/accept_opt.py 更优实现 (抽 helper/去重复/命名), 测一字不动, 行为不变:
- judge_source(hits_prod, hits_dash, ancestry_ok, has_spec=True) -> dict verdict/source:
  prod命中+ancestry_ok -> PASS/生产持久面; 仅dash命中 -> UNKNOWN/dash候选; 无spec或ancestry不ok永不PASS
- accept_list(rows) 只收蓝行 (color/status 为 blue/蓝), ready 不收
- escalation_list(rows): 同 progress_key 连3轮 attempt>=3 且状态未迁移才收最后一行; attempt<3 不收; 状态变化重置
- register_probe(row, merge_sha, keywords): row.true_row_probe.ancestry=merge_sha, keywords strip/去重/与既有合并, 幂等
写完运行 python3 -m unittest discover -s scripts/session_actions/accept_opt -v 须全绿,
回复列文件清单+测试结果。不要改其他文件, 不要提交 __pycache__。

