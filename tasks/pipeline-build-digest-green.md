phase: green
# pipeline-build-digest green段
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
红卡=0, 可进绿。

背景: 红段 run 53285404940 artifact 18459953803 verdict=红, 冻结测
scripts/session_actions/pipeline_build_digest/test_pipeline_build_digest.py
sha256 1d1892c95ec9a8e5bc769e8e104cc95be9c785be39fba6263c34354c652a03e0
已落 feature-agent-test commit 933d8fac (绿/蓝禁改测一字), 9 tests 9 ERROR
ModuleNotFoundError pipeline_build_digest 为预期红。
父行 pipeline-push-merge-deploy 方案C build 段: Actions GHCR latest-only
旧构建取消, digest 登记 deploy-state 持久面 pipeline_build_digest
(digest+head_sha), 禁容器 stdout。不做 SSH secret/GitHub merge queue/
自托管runner/全自动enable。真行关键词: pipeline_build_digest/digest登记/latest-only。

任务: 只创建 scripts/session_actions/pipeline_build_digest/pipeline_build_digest.py
一个实现文件, 最小实现四函数, 禁创建/修改任何测试文件, 禁改 Then:
- decide_build(event, running, state=None): state 的 pipeline_build_digest
  已登记同 head_sha 且有 digest -> {"action":"noop",...} 去重不重建 (S2);
  否则 -> {"action":"build","tag":"latest","cancel":[running 中 head_sha
  不等于 event head_sha 的旧构建 head 列表]} (S1); state 只有旧字段
  manual_digest 时不崩、正常 build 判定 (S5)。
- record_digest(state, head_sha, digest, error=None): 成功时把
  state["pipeline_build_digest"]={"head_sha":head_sha,"digest":digest,
  "registered_by":<非空>,"pruned_by":<非空>,"recovery":<非空>} 落持久面,
  并在 state 另留 head 记录 (如 pipeline_build_head) 使 digest 记录被
  prune 后 head 仍可查 (S1/S7), 返回 {"ok":True,"deploy":True,...};
  digest 为空或 error 非空时返回 {"ok":False,"deploy":False,...}, 失败
  原因写入 state 持久面, 不留下可部署 digest (S3)。
- check_anchor(state, head_sha): pipeline_build_digest 的 head_sha 与
  入参一致且有 digest -> {"ok":True,...}; head 不符 -> {"ok":False,...}
  (S4); 记录缺失/被 prune -> {"ok":False,"status":"UNKNOWN","digest":None}
  不填 0 (S7); 重建 record_digest 后恢复 ok=True。
- render_build_status(state): 有记录时文本含 digest 与 head_sha 字面量
  (S6, 截图可指认+文本断言); 空 state -> 含"暂无"的中性空态文本,
  不含 Error 字样与红字标记 (S8)。
写完运行:
python3 -m unittest discover -s scripts/session_actions/pipeline_build_digest -v
预期 9/9 全绿, 在回复中列失败名单 (应为空) 与实现文件清单。不要改其他文件。

scenarios全文 (runner 任务书门要求随包; 指针见上):
| S1 | happy | trunk合并事件 | 触发build | 只建latest旧构建取消,digest登记pipeline_build_digest落持久面 |
| S2 | boundary | 同head重复触发 | build判定 | 去重不重建或no-op句柄 |
| S3 | error | build失败 | 段判定 | 停链不推部署,失败原因落持久面 |
| S4 | wiring | 生产caller docker workflow->deploy-state | 真入口 | digest与head_sha对锚命中 |
| S5 | regression | 旧手动build | 回放 | 不回归 |
| S6 | behavior | dash查build状态 | 打开页面 | 截图可指认digest与head,文本断言命中 |
| S7 | lifecycle | 镜像注册/prune/恢复 | prune后触发部署再重建 | 四问齐:谁注册/谁prune/移除后报digest缺失UNKNOWN/重建恢复 |
| S8 | presentation | 无build记录预期空态 | 打开呈现面 | 中性文案禁Error红字 |
