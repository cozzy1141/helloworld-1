phase: blue
# pipeline-build-digest blue段 (owner b294c80a, 2027-01-02)
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=deploy 必需类 integration/acceptance/regression (免 mutation/property)
then_hash: 7aca2886489e46e16fe1f963e6c348772e041070388e405bbd0b95cb0b9f37a0
scenario_count=8 bdd-trace: 由CI产出 trace_bound/trace_total 不手填; 每条测注释标 S<n>
example_mapping: {"rules":["只建latest旧构建取消,digest登记pipeline_build_digest持久面","同head重复触发去重no-op","build失败停链不推部署原因落持久面","digest与head_sha对锚,无记录中性空态禁Error"],"examples":["trunk合并触发build登记digest","同head二次触发no-op句柄","build失败段判定停链"],"open_questions":[]}
红卡=0, 可进蓝。

任务(蓝只重构实现,测一字不改,禁改Then): 重构
scripts/session_actions/pipeline_build_digest/pipeline_build_digest.py
(decide_build/record_digest/check_anchor/render_build_status),
删冗余/合并重复判定/简化数据结构,行为不变;冻结测9个全绿
(python3 -m unittest discover -s scripts/session_actions/pipeline_build_digest -v)。
若无可重构点,明示 no_blue 并给出逐函数审查结论,不要为蓝而蓝造 churn。
回复列重构清单+测结果+每S覆盖映射。禁SSH/secret/merge queue/
自托管runner/全自动enable。
true_row_keywords: pipeline_build_digest

scenarios全文:
| S1 | happy | trunk合并事件 | 触发build | 只建latest旧构建取消,digest登记pipeline_build_digest落持久面 |
| S2 | boundary | 同head重复触发 | build判定 | 去重不重建或no-op句柄 |
| S3 | error | build失败 | 段判定 | 停链不推部署,失败原因落持久面 |
| S4 | wiring | 生产caller docker workflow->deploy-state | 真入口 | digest与head_sha对锚命中 |
| S5 | regression | 旧手动build | 回放 | 不回归 |
| S6 | behavior | dash查build状态 | 打开页面 | 截图可指认digest与head,文本断言命中 |
| S7 | lifecycle | 镜像注册/prune/恢复 | prune后触发部署再重建 | 四问齐:谁注册/谁prune/移除后报digest缺失UNKNOWN/重建恢复 |
| S8 | presentation | 无build记录预期空态 | 打开呈现面 | 中性文案禁Error红字 |
