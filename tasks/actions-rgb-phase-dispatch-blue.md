phase: blue
# actions-rgb-phase-dispatch blue段真行
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表五类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios五类,diff_pct>=80,
mutation>=90,property,true_row_keywords} (R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
then_hash: ec9350fc96eb5cbe50f29b7a0db3d66d8ca21a6d6dabf33864db01515f0998e6
场景表:
| S1 | happy | phase任务书齐 | push触发 | envelope phase段done |
| S2 | boundary | phase缺失/不一致 | runner校验 | blocked |
| S3 | error | 任务书缺块 | runner校验 | blocked点名 |
| S4 | wiring | keeper包+workflow | 派发 | phase传runner |
| S5 | regression | smoke旧行为 | 执行 | 不变 |

任务: 冻结测 scripts/session_actions/phase_demo/test_add.py 一字不改。
只重构 scripts/session_actions/phase_demo/add.py 更优实现: 加类型标注与 docstring,
行为不变。写完运行 python3 -m unittest discover -s scripts/session_actions/phase_demo 预期全绿。
不要改其他文件。
