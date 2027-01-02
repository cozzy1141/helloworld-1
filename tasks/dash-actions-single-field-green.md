phase: green
# dash-actions-single-field green段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=ui 必需类 unit/snapshot/E2E/regression
then_hash: c7dfab4f003cd8847e10868832a7c177886be9757fd1727080e7811cf7db83b6
then_hash裁定: 以任务行锚 c7dfab4f 为准(scenarios canonical JSON sort_keys/无空格/ensure_ascii=False 的 sha256, 拆行文档复算 hash_ok=True); 红测提交信息 d56ed88e 与测试注释 1b90d9e3 为旧口径, 不改测对齐, envelope 如实点名。
example_mapping: {"rules": ["S6 ui/infra/deploy,S7 infra/deploy/涉源,S8 ui"], "examples": ["只填token派生owner/仓/feature-agent-*"], "open_questions": []}
红卡=0。
bdd-trace: S1 happy只填token派生+cred ref; S2 boundary高级覆盖/并发0; S3 error 401/无仓/无分支不落库; S4 wiring broker vault+选session run; S5 regression rotate不409; S6 behavior单字段表单+卡片+verdict=done显示dash; S7 lifecycle添加/rotate/停用/删除四问; S8 presentation空态禁Error红字。scenarios全文见 tasks/dash-actions-single-field-red.md 与派发包。

背景: bridge主干 feature-bridge; 候选分支 feat/dash-actions-token1-20270102
提交序: f8651286+29812333 红测冻结, 822e7ee0 绿实现(未碰测试文件),
f050030d 蓝重构(只改 actions_token.go), a1ddda4d S8断言修正, c81335e9 变异断言加强(只加断言)。
PR#8 base feature-bridge 89609e4f head c81335e9; PR full green-gate run 53273334547
ci-envelope artifact 18455729270 ok=true verdict=pass mutation=91.67 property=pass new_fail=[]。

任务(green核验签发, 禁改任何测试文件, 禁改实现, 禁push):
1. git fetch origin feature-bridge feat/dash-actions-token1-20270102
2. 核验绿提交 822e7ee0 未修改测试文件(git show --stat), 红测三文件在绿提交时与红提交一致。
3. 在候选分支 worktree 跑 go test ./internal/dash/ ./internal/actionsdispatch/ 记录 rc 与失败名单(如有)。
4. 逐条映射 S1-S8 到测试函数; 点名缺口: S6 无 snapshot/Playwright E2E(仅UI文本断言, 真行待部署), S7 无专门 lifecycle 测(rotate 由 S5 覆盖, 停用/删除靠既有回归)。
5. 回复列: 测不变核验+go test rc+S1-S8映射+缺口/豁免说明。不要改其他文件。
