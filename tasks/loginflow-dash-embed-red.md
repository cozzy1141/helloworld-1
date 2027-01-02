phase: red
# loginflow-dash-embed red 冻结（术语 session）

写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。

change_kind=api+ui 必需类 unit/integration/contract/snapshot/E2E/regression
scenarios指针: hidden_files/task-table-split-20270102.md#loginflow-dash-embed (未入仓 exempt至2027-01-05) then_hash=cb084ab7d56692e39c78035ae140eeda6ca0632df8d08b5df77299dccce8942f scenario_count=8 bdd-trace=0/8
example_mapping: {"rules": ["cookie不回显不进日志不进envelope","只存vault密文dash/daemon只持ref","缺必需域不落库"], "examples": ["JSON/Netscape/Cookie头三格式同结果","缺meta域报错说清"], "open_questions": []} 红卡=0

规格: LoginFlow通用provider adapter嵌入bridge dash,单粘贴框自动识别JSON/Netscape/Cookie头,域名过滤muse.ai+meta.com,派生邮箱+quota+auth_state+canary;cookie只存broker vault密文,/data/accounts.json明文消除或只存ref并迁移擦除;失败分步报错;Google OAuth内嵌被拦现实页面写清。
真行证据面(红阶段定死,持久面禁容器stdout): bridge.db账号行(email脱敏+auth_state+quota+canary状态)+持久日志 loginflow_added/auth_state=ok/canary_ok=true;cookie值永不入证据。

红只写测: scripts/session_actions/loginflow_dash_embed/test_loginflow_dash_embed.py (unittest,sys.path同目录,from loginflow_dash_embed import parse_cookie_input,add_account) + 失败名单;禁实现、禁改Then、禁真实cookie入仓(只用假值)。
失败名单预期: parse三格式/缺域拒/多余域过滤/过期分步错且不回显/vault ref无明文/删除无残留/空态中性文案 全部因实现缺失而红。
S1 happy: Given 用户粘贴有效cookie(JSON/Netscape/Cookie头任一,muse.ai+meta.com双域) When dash单框粘贴点登录并添加 Then 自动识别格式派生邮箱,账号列表出现邮箱+quota+auth_state,canary通过
S2 boundary: Given 缺meta域/多余域cookie/格式边界 When 提交添加 Then 域名过滤正确;缺必需域报错说清缺什么不落库
S3 error: Given 格式不对/cookie过期/校验失败 When 提交添加 Then 失败分步报错(格式/缺域/过期/校验),cookie不回显不进日志
S4 wiring: Given broker vault新kind policy绑daemon;daemon注入路径 When 添加后daemon取账号跑canary Then cookie只存vault密文,dash/daemon只持ref,/data/accounts.json明文消除或只存ref,已有明文迁移后擦除
S5 regression: Given GitHub Actions单字段添加与dash登录门 When 回归操作两区块 Then 既有添加/登录/healthz不回归,Google OAuth内嵌被拦现实在页面写清不假装内嵌登录
S6 behavior: Given 用户打开dash账号区块 When 粘贴cookie点添加 Then 截图可指认:单粘贴框、脱敏邮箱/quota/canary状态,无cookie明文
S7 lifecycle: Given cookie过期/撤销/轮换/账号删除 When 逐项操作观察 Then 四问齐:谁加/谁删/删后vault与daemon无残留/轮换重粘贴恢复;过期显auth_state失效不假活
S8 presentation: Given 无账号/未校验 When 打开账号区块 Then 中性空态禁Error红字;真校验失败才红带步骤
