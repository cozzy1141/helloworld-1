phase: red
# loginflow-dash-embed red段 (owner 2b7949d3, 2027-01-02)
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=api 必需类 单元/集成/契约/回归 (+E2E, S6/S7/S8)
then_hash: cb084ab7d56692e39c78035ae140eeda6ca0632df8d08b5df77299dccce8942f
scenario_count=8 bdd-trace: 由CI产出 trace_bound/trace_total 不手填; 每条测注释标 S<n>
example_mapping: {"rules":["三格式任一+双域必需","cookie只存vault密文dash/daemon只持ref","失败分步且cookie不回显不进日志","过期显失效不假活/空态禁Error红字"],"examples":["JSON/Netscape/Cookie头有效粘贴->邮箱+quota+auth_state+canary","缺meta域->报错说清缺什么不落库","401过期->validate步报错无明文残留"],"open_questions":[]}
红卡=0, 可进红。

背景(实读 2027-01-02 16:31 CST): 已有分支 feat/loginflow-20270102 head
ad32d51a (red ddc262b0 then_hash=bc8d08a2 旧锚 / green 8e8635ed / blue
ad32d51a), 无PR。行拆分后 then_hash 已重锚 cb084ab7 (scenarios canonical
JSON sha256 复算一致)。本红段不是重写实现: 在该分支上审计既有测
(internal/loginflow/loginflow_test.go, internal/dash/loginflow_test.go,
internal/credbroker/loginflow_kind_test.go) 对 S1-S8 的覆盖, 只补缺口红测,
禁改实现、禁改既有测的Then。重点疑似缺口: S7 lifecycle(删除后vault/daemon
无残留/轮换重粘贴恢复/过期auth_state失效)、S8 presentation(空态中性文案
禁Error红字/真失败才红带步骤)、S4 明文迁移后擦除、S1/S6 quota+auth_state
呈现与脱敏邮箱、S3 cookie不进日志断言。
任务: 新增/补齐 *_test.go 红测(假cookie只用明显假值, 真cookie明文绝不落盘/
日志/断言快照), 每测注释 S<n> 与 then_hash 前缀 cb084ab7; 跑
go test ./internal/loginflow/... ./internal/dash/... ./internal/credbroker/...
预期: 缺口测失败(红), 既有测不回归; 在回复列冻结清单+失败名单+每S覆盖映射。
若审计发现 S1-S8 已全覆盖且全绿, 如实报 no_gap 并列映射, 不要造假红。
true_row_keywords: loginflow_account_added, loginflow_canary_ok, cookie_vault_stored

scenarios全文:
| S1 | happy | 用户粘贴有效cookie(JSON/Netscape/Cookie头任一,muse.ai+meta.com双域) | dash单框粘贴点登录并添加 | 自动识别格式派生邮箱,账号列表出现邮箱+quota+auth_state,canary通过 |
| S2 | boundary | 缺meta域/多余域cookie/格式边界 | 提交添加 | 域名过滤正确;缺必需域报错说清缺什么不落库 |
| S3 | error | 格式不对/cookie过期/校验失败 | 提交添加 | 失败分步报错(格式/缺域/过期/校验),cookie不回显不进日志 |
| S4 | wiring | broker vault新kind policy绑daemon;daemon注入路径 | 添加后daemon取账号跑canary | cookie只存vault密文,dash/daemon只持ref,/data/accounts.json明文消除或只存ref,已有明文迁移后擦除 |
| S5 | regression | GitHub Actions单字段添加与dash登录门 | 回归操作两区块 | 既有添加/登录/healthz不回归,Google OAuth内嵌被拦现实在页面写清不假装内嵌登录 |
| S6 | behavior | 用户打开dash账号区块 | 粘贴cookie点添加 | 截图可指认:单粘贴框、脱敏邮箱/quota/canary状态,无cookie明文 |
| S7 | lifecycle | cookie过期/撤销/轮换/账号删除 | 逐项操作观察 | 四问齐:谁加/谁删/删后vault与daemon无残留/轮换重粘贴恢复;过期显auth_state失效不假活 |
| S8 | presentation | 无账号/未校验 | 打开账号区块 | 中性空态禁Error红字;真校验失败才红带步骤 |
