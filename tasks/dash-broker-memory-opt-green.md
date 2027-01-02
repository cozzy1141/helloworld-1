phase: green

写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。

row_id: dash-broker-memory-opt
change_kind: perf
test_types: unit, perf, regression
then_hash: 815092cf8726859039d8b031dbc7406be042818ba8c57cb3a84c92eb4919914c
scenario_author: main-20270102
scenario_ref: scenarios/dash-broker-memory-opt.scenarios.json (未入仓, exempt至2027-01-05, 全文如下)
evidence_spec: {component: dash/broker, surface: db/log, keyword: memtune_applied}
true_row_keywords: memtune_applied, caps_pruned, memory_snapshot
example_mapping: {rules: [符号面命中只作候选不PASS, 200不算PASS], examples: [hits_sym三词 UNKNOWN], open_questions: []}
red_cards: 0

任务: dash/broker内存优化四件 ①GOMEMLIMIT dash96MiB/broker64MiB+GOGC=50 env+memtune接线 ②broker caps过期吊销prune+OpenStore过滤 ③dash/broker /metrics MemorySnapshot ④增量snapshot先pprof证占比>20%才做。红段只写测+失败名单, 不改实现。冻结测覆盖 S1-S8: memtune env解析(未设/0/畸形)、caps prune临界±1s与误删防护、/metrics真实内存数、caps lifecycle四问、空态中性禁Error。

| id | kind | Given | When | Then |
|---|---|---|---|---|
| S1 | happy | dash/broker生产env设GOMEMLIMIT(dash96MiB/broker64MiB)+GOGC=50且memtune接线;caps store含已过期与有效cap | 启动dash/broker,请求/metrics,跑一轮caps prune | env生效且持久日志命中memtune_applied;dash/broker /metrics MemorySnapshot报真实内存数(非0非估算);caps_pruned命中且prune后有效cap仍可用 |
| S2 | boundary | GOMEMLIMIT未设/为0/畸形值;caps恰在过期临界(过期时刻±1s);空caps store | 启动memtune+OpenStore过滤+prune | 未设/0走默认不设限或默认限(口径冻结于红测),畸形不崩;临界cap按过期语义确定性判定不误删未过期;空store prune为no-op不报错 |
| S3 | error | 畸形GOMEMLIMIT/GOGC env;prune候选含未过期cap与已吊销审计记录 | 启动+执行prune | 畸形env不崩、回退默认并留持久日志;prune只删过期吊销项,未过期cap与审计面记录保留(误删防护),caps_pruned计数与实际删除一致 |
| S4 | wiring | 生产入口:dash/broker main真挂/metrics路由,memtune在生产启动路径真调用,caps prune/OpenStore过滤在broker生产路径 | 真入口启动并请求dash/broker /metrics、走broker cap校验 | 每环命中非dead code:memory_snapshot在metrics面可探,memtune_applied/caps_pruned在持久日志面可探,真行关键词非dash快照候选 |
| S5 | regression | 现行派发/登录/healthz路径 | 原复现路径回放+部署后冒烟 | 派发/登录/healthz不回归(base红candidate绿差分无新增失败),有效cap鉴权行为不变 |
| S6 | behavior | 部署后用户打开dash概览并触发一轮派发 | 用户真实操作dash概览/派发 | 截图可指认:概览正常渲染无卡顿空白,派发延迟无回归;PASS须snapshot断言或Playwright文本断言命中概览渲染物,截图单独不算 |
| S7 | lifecycle | caps生命周期:注册/过期/吊销/prune后呈现/恢复 | 注册cap->到期或吊销->prune->观察呈现->重新注册恢复 | 四问齐:谁注册(broker cap签发路径)/谁移除(过期吊销prune+OpenStore过滤)/移除后呈现(失效cap不可用且审计面保留,dash/metrics无残留假活)/恢复路径(重新签发即恢复可用),逐项探针证据 |
| S8 | presentation | /metrics内存面与预期无数据态(如尚无prune发生/空caps) | 打开dash概览并请求/metrics | metrics内存数为真实数不假0;预期无数据中性呈现禁Error红字,真故障才红 |


绿段: 红 run 53294364586 verdict=红, 冻结测9文件已落仓 f0a89500 (cmd/bridge, cmd/cred-broker, deploy/test_dash_broker_memory_opt.py, internal/credbroker x2, internal/dash x3, internal/memtune), sha256见red artifact test_blob_freeze。只写最小实现使冻结测全绿, 禁改任何测文件, 禁改Then。实现 memtune env解析+GOMEMLIMIT/GOGC接线、caps prune/OpenStore过滤误删防护、dash/broker /metrics MemorySnapshot真实数、空态中性。跑冻结测并在envelope报test_types unit/performance/regression rc+evidence, diff_pct实测。


重要修正: 本分支无bridge源码, 上轮green空patch假绿作废。先 git fetch origin feature-bridge 并 checkout 该分支源码到工作树(保留tasks/与冻结测9文件), 冻结测按原路径落位, 在真实dash/credbroker/memtune/cmd代码上最小实现使冻结测全绿, 禁改测。patch只含实现文件改动。跑 go test 相关包+deploy py测, envelope报rc。
rerun: 2027-01-02T20:45 base-feature-bridge
