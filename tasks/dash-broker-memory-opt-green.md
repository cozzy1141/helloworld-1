phase: green
# dash-broker-memory-opt green段 (owner 2b7949d3, 2027-01-02)
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=perf 必需类 单元/性能/回归 (+集成/验收 wiring S4)
then_hash: 8b6b8d325bf496b181d609be4c43416b2ca9ca84964fca640813dbc60e9cc865
scenario_count=8 bdd-trace: 由CI产出 trace_bound/trace_total 不手填; 每条测注释标 S<n>
example_mapping: {"rules":["env优先memtune让位不双重生效","prune只删超grace终态且删前notify投影","metrics只挂dash auth内+broker admin面数据面不挂","④无pprof/bench证明>20%不做"],"examples":["dash96MiB/broker64MiB+GOGC50启动->memtune_applied+metrics读回","过期超7d cap prune后有效cap仍可用审计投影保留","未认证抓dash/metrics被拦,数据面/metrics 404"],"open_questions":[]}
红卡=0。绿段禁改既有测Then; 本行红测尚未入仓, 先按下方规格补齐S1-S8测(每测注释S<n>+then_hash前缀8b6b8d32)并确认红,再最小实现转绿, 回复列红失败名单->绿结果映射。不得只写实现无测。

背景(实读2027-01-02): 仓cozzy1141/helloworld-1 feature-bridge现头1259780e。
调查全文口径: internal/memtune已存在(Apply env优先让位,零生产调用);
internal/metrics.MemorySnapshot已存在,relay/server已挂/metrics可照抄;
caps在internal/credbroker/store.go OpenStore全量加载无过滤,审计投影
cred_capabilities+cred_events已存在,启动SyncCapabilities全量推投影。

实现规格(前三件,④只做bench证明不改造):
1. memtune接线: cmd/bridge/dash.go cmdDash第一行(flag解析前)
   memtune.Apply({MemoryLimit:"96MiB",GCPercent:50}), 抽var applyDashMemtune
   +dashMemDefaults()供测; cmd/cred-broker/main.go main第一行{"64MiB",50}
   +brokerMemDefaults()。Apply结果log一行含字面 memtune_applied 及
   limit/gc/skipped值(持久日志面)。同步改写main.go两处「不预设自设帽」
   注释为新口径(默认+env覆盖+回滚GOMEMLIMIT=off GOGC=100)。
   compose: deploy/docker/compose.control.yml dash+dash-tasks加
   GOMEMLIMIT=${BRIDGE_DASH_GOMEMLIMIT:-96MiB} GOGC=${BRIDGE_DASH_GOGC:-50},
   cred-broker加BRIDGE_CRED_BROKER_GOMEMLIMIT:-64MiB/GOGC:-50;
   deploy/docker-compose.yml broker同步。测断言compose默认值与Go Defaults相等。
2. caps prune: internal/credbroker 纯函数prunable(c,now,grace=7d):
   revoked且now>RevokedAt+grace, 或now>MaxExpiresAt+grace(MaxExpiresAt零值不删,
   ExpiresAt过期但Max未到不删)。Store.Prune(now)(int,error): 删前逐条
   notifyCapabilityLocked保证投影终态行, sink失败该条不删; 计数累计
   capsPrunedTotal, log含字面 caps_pruned 及计数。接线: broker main在
   SyncCapabilities()之后调Prune(顺序硬约束写注释,审计零缺口),
   Issue/Revoke saveLocked前顺带Prune(零新goroutine)。property测:
   prune后子集/active不变/幂等第二次删0。prune后旧token Authorize denial
   接受unknown类code(S5已裁决), 有效cap鉴权不变。
3. /metrics: dash Handler switch加/metrics后缀->handleMetrics(GET-only,
   非GET405, JSON{name:"dash",uptime_s,rev,memory:MemorySnapshot()},
   在auth+passwordGate内不免签); broker只挂AdminHandler /metrics
   {name:"cred-broker",uptime_s,caps_total,caps_pruned_total,memory},
   DataHandler不挂(测断言数据面GET /metrics 404)。Content-Type json+
   Cache-Control no-store。memory字段含字面 memory_snapshot 语义:
   响应JSON须含"memory"对象且gomemlimit_bytes/gogc_percent/rss真实数
   (读不到-1/0口径不假0), 无cgroup_path。探针间隔>=15s注释。
4. ④证明: 新增internal/dash refresh bench(BenchmarkSnapshotDeepCopy/
   StateSignature)跑benchmem, B/op基线写入回复; 不做增量改造(证明>20%
   另行立项), Refresh返回值深拷贝零风险消除可选同批但须测不回归。

验收: go test相关包全绿+vet; 回复列改动文件、测映射S1-S8、bench B/op、
true_row_keywords=[memtune_applied,caps_pruned,memory_snapshot]命中面说明。
推feat/dash-broker-memory-opt-20270102分支并开PR到feature-bridge, 回PR号/head。
禁SSH/部署(部署与真行由keeper deploy_train+独立验收另行), 不读任何凭据值。

scenarios全文:
| S1 | happy | dash/broker生产env设GOMEMLIMIT(dash96MiB/broker64MiB)+GOGC=50且memtune接线;caps store含已过期与有效cap | 启动dash/broker,请求/metrics,跑一轮caps prune | env生效且持久日志命中memtune_applied;dash/broker /metrics MemorySnapshot报真实内存数(非0非估算);caps_pruned命中且prune后有效cap仍可用 |
| S2 | boundary | GOMEMLIMIT未设/为0/畸形值;caps恰在过期临界(过期时刻±1s);空caps store | 启动memtune+OpenStore过滤+prune | 未设/0走默认,畸形不崩;临界cap确定性判定不误删未过期;空store prune no-op |
| S3 | error | 畸形GOMEMLIMIT/GOGC env;prune候选含未过期cap与已吊销审计记录 | 启动+执行prune | 畸形env不崩回退默认留持久日志;prune只删过期吊销项,未过期cap与审计面保留,caps_pruned计数与实际删除一致 |
| S4 | wiring | 生产入口dash/broker main真挂/metrics,memtune生产启动真调用,caps prune/OpenStore过滤在broker生产路径 | 真入口启动请求/metrics、走broker cap校验 | memory_snapshot在metrics面可探,memtune_applied/caps_pruned在持久日志面可探,非dead code非dash快照候选 |
| S5 | regression | 现行派发/登录/healthz路径 | 原复现路径回放+部署后冒烟 | 不回归,有效cap鉴权不变 |
| S6 | behavior | 部署后用户打开dash概览并触发一轮派发 | 真实操作dash概览/派发 | 截图可指认概览正常渲染无卡顿空白,派发延迟无回归;PASS须snapshot/Playwright文本断言,截图单独不算 |
| S7 | lifecycle | caps注册/过期/吊销/prune后呈现/恢复 | 注册->到期或吊销->prune->观察->重新注册 | 四问齐:谁注册(broker签发)/谁移除(prune+过滤)/移除后失效不可用审计保留无假活/恢复重新签发 |
| S8 | presentation | /metrics内存面与预期无数据态(尚无prune/空caps) | 打开dash概览并请求/metrics | 内存数真实不假0;预期无数据中性呈现禁Error红字,真故障才红 |

<!-- retrigger 2027-01-02 17:02 CST: prior session run cancelled by concurrent push -->
