phase: red
# pipeline-merge-queue red段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=deploy 必需类 integration/acceptance/regression
then_hash: 200bc3a079aaf50dcae5be50a75bf2cbcc8f839cad99c54f0d249e286c74ef81
scenario_author: main-20270102
executor: f8a43d32
change_kind: deploy
scenario_ref: scenarios/pipeline-merge-queue.scenarios.json
scenario_count=8 追溯=0/0 (bdd-trace.json 由 CI 产出, 数字不手填)
example_mapping: {"rules": ["同trunk串行", "毒候选踢出不堵队", "合并事件逐发落持久面"], "examples": ["两feat并发绿串行合并", "毒候选回红其余继续"], "open_questions": []}
红卡=0, 可进红。
true_row_keywords: ["pipeline_merged", "merge_queue", "gate_events"]

背景: 父行 pipeline-push-merge-deploy 方案C 子行。合并队列=同 trunk 串行
组合门+auto-merge 防并发冲突, 毒候选踢出不堵全队, land 丢班根治
(合并事件不丢)。不做 SSH secret/GitHub merge queue/自托管 runner/
全自动 enable。生产 caller 是 keeper auto_merge (本地 keeper.py 不在本仓,
feature-bridge 1259780e 树内只有 scripts/keeperlib.py 与 trunk-gate.yml;
本段在 Actions 侧冻结队列判定契约红测, 绿段实现后由 keeper 接线)。
真行证据面红阶段定死: pipeline_merged 事件逐发落持久面 (DB 行/持久日志,
禁容器 stdout), gate_events 命中, dash 队列页文本断言; 200/healthy
单独不算 PASS。

任务: 只创建 scripts/session_actions/merge_queue/test_merge_queue.py
一个测试文件, 用 unittest, sys.path 插入本目录后
from merge_queue import MergeQueue, Candidate
导入失败时不得 collection error: 用 try/except 包导入, 缺失时每个用例
以断言失败报 "merge_queue not implemented" (断言红非编译红)。
断言口径 (Then 冻结, 绿/蓝禁改测):
- S1 happy: 同 trunk 两 Candidate 并发绿入队, decide() 返回串行序
  [先到者 merge, 后到者 rebase_reverify], 两者终态事件各一条
  pipeline_merged 逐发落事件列表无丢班 (事件含 trunk/pr/head_sha)
- S2 boundary: 空队列 decide()=[] 直通; 单候选 decide()=[merge] 不等待
- S3 error: 三候选中间毒候选 (combination_red=True) -> decide 踢毒
  (action=kick, reason 非空, 毒行回红标记), 其余两候选继续串行合并
- S4 wiring: MergeQueue 接受 event_sink 回调 (keeper auto_merge 接线面),
  合并终态经 sink 发出 pipeline_merged 事件且 gate_events 记录命中
  (事件字段含 queue_id/trunk/pr/终态), sink 缺失时不崩且事件留队列内
- S5 regression: manual_merge(candidate) 旧手动路径仍可用, 产生
  pipeline_merged 事件且不改变队列内其余候选顺序
- S6 behavior: render_queue() 返回文本含队列顺序 (pr 号序) 与终态徽标
  文案 (merged/queued/kicked), 文本断言可指认, 不含 "Error"
- S7 lifecycle: disable() 后新候选入队排队不丢不假合 (decide 返回
  waiting), enable() 恢复后继续消费; register_source/unregister_source
  四问字段齐 (source/registered_by/disabled_by/resume_path)
- S8 presentation: 空队列 render_queue() 为中性空态文案 (含"空"或
  "empty"), 不含 "Error" 红字语义
禁创建/修改任何实现文件。写完运行
python3 -m unittest discover -s scripts/session_actions/merge_queue
预期断言失败 (merge_queue.py 不存在), 在回复中列冻结清单+失败名单。
不要改其他文件。用例名必须与 scenarios trace 绑定一致 (test_S1_... 至 test_S8_... 全名见 trace)。写完必须执行 git add -N scripts/session_actions/merge_queue/test_merge_queue.py 使新文件进 git diff patch (runner 只收 git diff, untracked 新文件会丢, 上轮 run 53276101415 patch 为空实证), 并在回复中贴 git diff --stat 输出。

scenarios全文 (runner 任务书门要求随包):
| S1 | happy | 同trunk两feat并发绿 | 组合门判定 | 串行合并后者rebase重验,pipeline_merged逐发落持久面无丢班 |
| S2 | boundary | 队列空/单候选 | 判定 | 直通不等待 |
| S3 | error | 毒候选组合红 | 组合门 | 踢毒候选其余继续,毒行回红带原因 |
| S4 | wiring | 生产caller keeper auto_merge | 真入口 | 合并事件回写envelope/gate_events命中 |
| S5 | regression | 旧手动merge | 回放 | 仍可用不回归 |
| S6 | behavior | dash查合并队列 | 打开页面 | 截图可指认队列顺序与终态徽标,文本断言命中 |
| S7 | lifecycle | 队列来源注册/停用/恢复 | 停用auto-merge后观察再恢复 | 四问齐:谁注册/谁停用/停用后候选排队不丢不假合/恢复后继续消费 |
| S8 | presentation | 队列空预期空态 | 打开呈现面 | 中性文案禁Error红字 |
