phase: red
# dash-actions-single-field red段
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
example_mapping: {"rules": ["S6 ui/infra/deploy,S7 infra/deploy/涉源,S8 ui"], "examples": ["只填token派生owner/仓/feature-agent-*"], "open_questions": []}
红卡=0, 可进红。
scenarios全文:
| S1 | happy | 用户有有效GitHub token,仓含feature-agent-pi+session workflow | dash只填token点添加账号 | 账号列表出现派生owner/仓/feature-agent-*且可派发测试,token只存cred:// ref不回显 |
| S2 | boundary | 高级选项覆盖repo/branch/并发;并发未填 | 展开高级选项提交/不展开提交 | 覆盖值生效;未填并发=0不限;高级默认折叠 |
| S3 | error | token 401/无agent仓/无agent分支 | 提交添加 | 不落库,错误说清哪一步缺什么,输入框清空 |
| S4 | wiring | broker admin socket kind=github-actions policy repos+refs;dash账号store | 添加后派发测试 | token经broker入vault,dash只存ref;dispatcher轮询按session workflow过滤同head双run选session run回收envelope |
| S5 | regression | 已有cozzy1141账号id861fffad与旧多字段路径 | 重复添加同owner/旧路径回归 | 重复添加rotate更新token不409堵死;已有账号派发不回归 |
| S6 | behavior | 用户打开dash Actions区块 | 只填token点添加再点派发测试 | 截图可指认:单字段表单、账号卡片、派发后verdict=done显示在dash(S9销账) |
| S7 | lifecycle | 账号添加/rotate/停用/删除 | 逐项操作后观察列表与派发 | 四问齐:谁加(单字段表单)/谁删/删后列表无残留且不可派发/重加恢复;rotate不产生重复账号 |
| S8 | presentation | 无账号或探活未完成 | 打开Actions区块 | 中性空态禁Error红字;真失败才红且带步骤说明 |

背景: bridge主干在本仓feature-bridge分支; 已有候选分支
feat/dash-actions-token1-20270102, 其前两提交为红测:
f8651286 test(dash-actions) S1-S8, 29812333 test(actionsdispatch) S9同head选session run;
后续提交为绿/蓝实现(本段禁碰实现)。
注意 then_hash 口径漂移: 任务行锚 c7dfab4f, 红测提交信息写 d56ed88e,
测试文件注释写 1b90d9e3 —— 在回复中如实点名三者, 不许改测对齐。

任务(只验红, 禁改任何实现/测试文件, 禁push):
1. git fetch origin feature-bridge feat/dash-actions-token1-20270102 (浅克隆先 --unshallow 或 fetch 指定分支)
2. 列红测冻结清单: 两红提交新增/修改的测试文件路径+各自sha256+测试函数名清单, 逐条映射S1-S8(S9归S4)。
3. 红回放: 以 feature-bridge 为base建临时worktree, 只checkout两红提交的测试文件到对应路径,
   跑 go test ./internal/dash/ ./internal/actionsdispatch/ 2>&1 | tail -60,
   预期失败(实现缺失/编译或断言红); 记录失败名单(包+首个错误行), rc如实。
4. 若某场景无对应测试函数, 点名缺口(尤其S6 snapshot/E2E文本断言、S7四问、S8空态), 不许补写实现,
   缺口即本段交付的一部分。
回复列: 冻结清单+映射表+失败名单+缺口。不要改其他文件。
