phase: green
# deploy-drift-reconcile-20270102 green段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
then_hash: 8c53a8af39bdb4368cf71deba1e949f20c2a815f485cc5f595bb9aeadfeb3e6a
场景表:
| S1 | happy | deploy-state components dash/broker/relay/mcp 各自 digest+revision, 容器全 running 且 image 含对应 digest | components_ok/judge_drift | PASS, evidence 含 components=dash:ok,broker:ok,relay:ok,mcp:ok |
| S2 | boundary | 单组件 relay digest 漂移 / snapshot ts 为毫秒 / snapshot age 临界 | judge_drift/snapshot_age | UNKNOWN 点名 relay 非 FAIL; 毫秒 ts 归一新鲜; age>=300 不 PASS |
| S3 | error | snapshot ts 缺失/为0/未来大偏 / 组件容器缺失或非 running | judge_drift | UNKNOWN, evidence snapshot_age_s=UNKNOWN 不报 epoch 大数, 点名缺失组件 |
| S4 | wiring | deploy_train 更新 state / docker ps 输出解析 | components_update/parse_containers | 只更新 dash/relay(+broker 当 broker_digest 给出), 保留 mcp; 解析 pipe 与 legacy 两格式, 非 Up 非 running |
| S5 | regression | legacy 无 components 单 digest state / broker 带外重建后 refresh | components_ok/refresh_components | 无 components 返回 (None,[]); refresh 只改命名组件其余保留, 返回变更名单 |
| S6 | behavior | keeper 一行汇报 | judge_drift evidence | 一行可指认 components=dash:ok,relay:ok 与 snapshot_age_s 数值/UNKNOWN |
| S7 | lifecycle | 组件来源: deploy_train 登记 dash/relay/broker, mcp 带外登记, 组件消失 | components_update/judge_drift | 消失组件 UNKNOWN 点名不销账; refresh 恢复后 ok |
| S8 | presentation | snapshot 不可读预期无数据 | judge_drift | 中性 UNKNOWN, 禁 FAIL/Error 式判定, 不报 age 大数 |

背景: 红段 run 53277095501 冻结测 scripts/session_actions/deploy_drift/test_deploy_drift.py
sha256 352d6502b0ef75d035b30ea96827425a15eb0e9f79dedb594c8a59b986bf8c1c, 21 tests 全红
(ModuleNotFoundError deploy_drift)。冻结测已入仓, 禁改一字; 只创建
scripts/session_actions/deploy_drift/deploy_drift.py 实现六函数使测绿:
- components_ok(state, containers) -> (True/False/None, parts): 别名
  dash=bridge-dash/dash, broker=bridge-cred-broker/cred-broker/broker,
  relay=bridge-relay/relay, mcp=bridge-mcp-relay/mcp-relay/mcp;
  components 每项 digest/digest_prefix(可带 sha256:)须在容器 image 中且
  status=running 才 "name:ok" 否则 "name:BAD"; 无 components 返回 (None, [])。
- snapshot_age(snap, now_ts): ts 秒/毫秒(>1e12 除1000); 缺失/非数/<=0/
  age 不在 [-60,86400) 返回 None。
- parse_containers(out): pipe "name|image|Up ..." 与 legacy "name image status";
  Up 开头 status=running, 其余保留原文状态。
- components_update(state, sha, digest, rdigest=None, broker_digest=None):
  更新 dash/relay, broker_digest 给出时同步 broker, 其余组件保留, 返回 state。
- refresh_components(state, running) -> 变更组件名 list: 只更新命名组件,
  相同不计变更, 其余保留。
- judge_drift(state, containers, snapshot, now_ts) -> {verdict, evidence, bad}:
  全组件 ok 且 snapshot 新鲜(age<300 且含 supply)才 PASS, 否则 UNKNOWN 永不 FAIL;
  evidence 含 components=dash:ok,... 与 snapshot_age_s=<数值|UNKNOWN> 与 supply=True/False。
写完运行 python3 -m unittest discover -s scripts/session_actions/deploy_drift -v
须全绿, 回复列文件清单+测试结果。不要改其他文件, 不要提交 __pycache__。

<!-- retrigger 2 -->
