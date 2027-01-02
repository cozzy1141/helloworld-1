phase: green
# db-hub-ci-ingest 绿段（实现 ci_ingest.py，禁改 Then）
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=api+infra 必需类 单元/集成/契约/验收/回归
then_hash: fda06f770f7e5c19d01ca4b313064ece21b8f07ce1a46a196b5ae8fa6d3eaf40
scenario_author: main-20270102 (author!=owner, 盲写step)
true_row_keywords: ci_ingest_ok, data_backpressure_429
evidence_spec: {"component": "relay", "surface": "db", "keyword": "ci_ingest_ok"}
bdd-trace: S1..S8 全文见文末, then_hash 锚整表, 绿/蓝禁改 Then。
红卡=0。红段 session 三次被并发 cancel (53275937103 等),
冻结测未入仓: 本段先按 tasks/db-hub-ci-ingest-red.md 断言口径
原样创建 scripts/session_actions/db_hub_ci_ingest/test_ci_ingest.py
(unittest, sys.path 插入本目录, from ci_ingest import
CiIngestStore, ingest, exit_gate, poll, reconcile, run_row_view,
empty_state, source_lifecycle), 运行确认失败名单 (实现缺失),
再只创建同目录 ci_ingest.py 最小实现使全绿, 禁弱化断言。
依赖 db-hub-data-api 契约未落仓: store 为内存替身接口,
生产接 data-api append/query 时以同签名适配, 不改测。

断言口径 (Then 冻结):
- S1: ingest ok, evidence=ci_ingest_ok, ci_runs[101]/blobs[s1]/
  envelopes[row]/evidence_events 含 ci_ingest_ok
- S2 幂等: 二次 duplicate, 1行, evidence 不重复
- S2 背压: max_blob_bytes=5 入10 -> rejected/data_backpressure_429/429, 三表空
- S2 长轮询: poll(cursor=7,wait_s=25) 无新行 -> ([],7); 有行 poll(0) 含101 cursor>0
- S3 缺字段: envelope缺then_hash -> rejected missing_field:* 三表空
- S3 校验和: checksum_ok=False -> trace_checksum_mismatch 三表空
- S3 锚不对: head_sha不符 -> anchor_mismatch
- S4 出口门: exit_gate -> deliverable/source=table; 空store unverified;
  then_hash=other 不符 -> unverified
- S5 对账: reconcile 以表为准 deliverable/table; table=None -> blocked/file
- S6: run_row_view badge含pass trace_link含s1
- S7: source_lifecycle(disable) 四问非空 after_removal含历史;
  enable recovery含cursor
- S8: empty_state 含暂无不含Error tone=neutral;
  empty_state(error=ingest_failed) tone=error 含ingest_failed
写完运行 python3 -m unittest discover -s scripts/session_actions/db_hub_ci_ingest
全绿后回复列文件清单+测试结果。不要改其他文件。

scenarios全文:
| S1 | happy | Actions run完成产envelope/trace,ci_probe可读 | dispatcher代写ci_runs+trace blob+envelope,ci_probe入库 | 三件同事务或可对账,evidence_events写ci_ingest_ok,出口门读表判verdict,run_id/head_sha/then_hash对锚 |
| S2 | boundary | 同run重复;blob超max_bytes;长轮询wait25s;压测六场景 | 重复/超限/长轮询触发 | 幂等去重;超限429+data_backpressure_429;长轮询25s空批cursor不变 |
| S3 | error | envelope缺字段/trace校验和不符/ci_probe读不到run/审计失败 | dispatcher代写尝试 | 错误码分型,半写回滚,缺件unverified不假done,审计fail-closed |
| S4 | wiring | 生产caller dispatcher/ci_probe/keeper出口门 | 真入口一发Actions全链入库后出口门读表 | 每环命中,keeper凭表销账或打回非文件流 |
| S5 | regression | 旧envelope文件收割流并存 | 同run文件与表双读对账 | 一致或以表为准,旧流不回归 |
| S6 | behavior | dash Actions区块已部署 | 用户打开dash看一发run | 可指认run行verdict徽标+trace链接,Playwright文本断言命中 |
| S7 | lifecycle | ci_probe/dispatcher注册态 | 停用ci_probe后恢复 | 四问齐:启动登记/keeper停用/中性空态历史保留/重登记增量补入库cursor续拉 |
| S8 | presentation | 无新ci行预期态 | 打开dash Actions区块 | 中性空态禁Error红字,入库故障才红带原因 |

<!-- retrigger 1: red harvested run 53279917399 artifact 18458367312 verdict red, 17 tests S1-S8 frozen, no phase violations; green impl only ci_ingest.py, test file as frozen -->

<!-- retrigger 2: session 53280875072 cancelled by concurrency -->
