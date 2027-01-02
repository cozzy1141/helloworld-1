phase: red
# pipeline-build-digest red段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=deploy 必需类 integration/acceptance/regression
scenarios指针: task-table pipeline-build-digest S1-S8 (未入仓指针 exempt至2027-01-05)
then_hash: 7aca2886489e46e16fe1f963e6c348772e041070388e405bbd0b95cb0b9f37a0
scenario_count=8 追溯=0/8 (bdd-trace.json 由 CI 产出, 数字不手填)
example_mapping: {"rules": ["只建latest旧构建取消", "digest登记deploy-state持久面pipeline_build_digest", "同head去重no-op", "build失败停链不推部署", "digest缺失报UNKNOWN不填0"], "examples": ["trunk合并触发build登记digest+head_sha", "同head重复触发no-op句柄", "build失败原因落持久面"], "open_questions": []}
红卡=0, 可进红。

背景: 父行 pipeline-push-merge-deploy 方案C 拆段 (2027-01-02), 本段 build:
Actions GHCR latest-only 旧构建取消, digest 登记 deploy-state。
不做 SSH secret/GitHub merge queue/自托管runner/全自动enable。
红段只写测+失败名单, 禁创建/修改任何实现文件, 禁改 Then。
真行证据面红阶段定死: 持久面 deploy-state 的 pipeline_build_digest
(digest+head_sha), 禁容器 stdout。

任务: 只创建 scripts/session_actions/pipeline_build_digest/test_pipeline_build_digest.py
一个测试文件, 用 unittest, sys.path 插入本目录后
from pipeline_build_digest import decide_build, record_digest, check_anchor, render_build_status
断言口径 (Then 冻结, 绿/蓝禁改测):
- S1 decide_build(event={"head_sha":"abc","latest_only":True}, running=[{"head_sha":"old"}])
  -> {"action":"build","cancel":["old"],"tag":"latest"};
  record_digest(state={}, head_sha="abc", digest="sha256:d1")
  -> state 含 pipeline_build_digest={"head_sha":"abc","digest":"sha256:d1"} 落持久面
- S2 decide_build 同 head 已登记 digest (state 含同 head_sha) -> {"action":"noop",...} 去重不重建
- S3 record_digest(state, head_sha, digest=None, error="build failed")
  -> {"ok":False,"deploy":False} 且 state 含失败原因, 不产生可部署 digest
- S4 check_anchor(state, head_sha="abc") -> digest 与 head_sha 对锚命中 ok=True;
  head 不符 -> ok=False
- S5 旧手动 build 记录 (state 只有旧字段 manual_digest) 读入不崩, decide_build 正常判定不回归
- S6 render_build_status(state) 文本含 digest 与 head_sha 字面量 (截图可指认+文本断言)
- S7 digest 被 prune (state pipeline_build_digest 缺失但有 head 记录) ->
  check_anchor 返回 {"ok":False,"status":"UNKNOWN"} 不填 0; 重建 record_digest 后恢复 ok=True;
  四问字段 registered_by/pruned_by/recovery 在 record 中可查
- S8 render_build_status({}) -> 中性空态文本, 不含 Error 红字标记
写完运行 python3 -m unittest discover -s scripts/session_actions/pipeline_build_digest
预期失败 (pipeline_build_digest.py 不存在), 回复列冻结清单+失败名单。不要改其他文件。

scenarios全文 (runner 任务书门要求随包; 指针见上):
| S1 | happy | trunk合并事件 | 触发build | 只建latest旧构建取消,digest登记pipeline_build_digest落持久面 |
| S2 | boundary | 同head重复触发 | build判定 | 去重不重建或no-op句柄 |
| S3 | error | build失败 | 段判定 | 停链不推部署,失败原因落持久面 |
| S4 | wiring | 生产caller docker workflow->deploy-state | 真入口 | digest与head_sha对锚命中 |
| S5 | regression | 旧手动build | 回放 | 不回归 |
| S6 | behavior | dash查build状态 | 打开页面 | 截图可指认digest与head,文本断言命中 |
| S7 | lifecycle | 镜像注册/prune/恢复 | prune后触发部署再重建 | 四问齐:谁注册/谁prune/移除后报digest缺失UNKNOWN/重建恢复 |
| S8 | presentation | 无build记录预期空态 | 打开呈现面 | 中性文案禁Error红字 |

retrigger: 2027-01-02 red run cancelled by concurrency, rerun same frozen task

retrigger2: 10:33:49

retrigger3: 10:34:14

retrigger4: 10:35:01
