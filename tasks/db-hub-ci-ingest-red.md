phase: red
# db-hub-ci-ingest red段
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
scenario_author: main-20270102 (author!=owner d782b2bc, 盲写step)
true_row_keywords: ci_ingest_ok, data_backpressure_429
evidence_spec: {"component": "relay", "surface": "db", "keyword": "ci_ingest_ok"}
bdd-trace: S1..S8 全文见文末, then_hash 锚整表, 绿/蓝禁改 Then。
红卡=0, 可进红。依赖 db-hub-data-api 契约未落仓: 本段只冻结
ci-ingest 侧纯逻辑契约 (store 为内存替身接口, 生产接 data-api
append/query 时绿段以同签名适配, 不改测)。

任务: 只创建 scripts/session_actions/db_hub_ci_ingest/test_ci_ingest.py
一个测试文件, 用 unittest, sys.path 插入本目录后
from ci_ingest import (CiIngestStore, ingest, exit_gate, poll,
                       reconcile, run_row_view, empty_state, source_lifecycle)
断言口径 (Then 冻结, 绿/蓝禁改测):
- S1 happy: store=CiIngestStore(); r=ingest(store,
  run={"run_id": 101, "head_sha": "abc", "then_hash": "th1",
       "row_id": "db-hub-ci-ingest", "verdict": "pass"},
  trace={"sha256": "s1", "bytes": 10, "checksum_ok": True},
  envelope={"row_id": "db-hub-ci-ingest", "run_id": 101,
            "head_sha": "abc", "then_hash": "th1"})
  -> r["status"]=="ok", r["evidence"]=="ci_ingest_ok";
  store.ci_runs 含键 101, store.blobs 含 "s1",
  store.envelopes 含 "db-hub-ci-ingest",
  store.evidence_events 含 "ci_ingest_ok" (三件同落可对账)
- S2 boundary 幂等: 同 run 二次 ingest -> status=="duplicate",
  ci_runs 仍 1 行, evidence_events 不重复追加
- S2 boundary 背压: CiIngestStore(max_blob_bytes=5) 入 bytes=10
  -> status=="rejected", r["error"]=="data_backpressure_429",
  r["http"]==429, 三表均空 (无半写)
- S2 boundary 长轮询: poll(store, cursor=7, wait_s=25)
  无新行 -> ([], 7) cursor 不变; 有新行后 poll(store, 0)
  返回含 run 101 的行且新 cursor>0
- S3 error 缺字段: envelope 缺 then_hash -> status=="rejected",
  error 以 "missing_field:" 开头, 三表均空 (半写回滚)
- S3 error 校验和: trace checksum_ok=False -> rejected,
  error=="trace_checksum_mismatch", 三表均空
- S3 error 锚不对: envelope head_sha 与 run 不符 -> rejected,
  error=="anchor_mismatch"
- S4 wiring 出口门读表: 入库成功后
  exit_gate(store, "db-hub-ci-ingest") -> verdict=="deliverable",
  source=="table"; 空 store -> verdict=="unverified" 不假 done;
  表内 envelope then_hash 与期望 then_hash="other" 不符时
  exit_gate(store, row, then_hash="other") -> "unverified"
- S5 regression 对账: reconcile(file_env={"verdict": "blocked"},
  table_env={"verdict": "deliverable"}) -> 以表为准
  {"verdict": "deliverable", "source": "table"};
  table_env=None -> {"verdict": "blocked", "source": "file"}
- S6 behavior: run_row_view({"run_id": 101, "verdict": "pass",
  "trace_sha256": "s1"}) -> badge 含 "pass", trace_link 含 "s1"
  (dash 可指认徽标+trace 链接, Playwright 文本断言口径)
- S7 lifecycle: source_lifecycle("disable") 四问齐:
  registered_by / removed_by / after_removal / recovery 均非空,
  after_removal 含 "历史" (历史 ci_runs 保留, 中性空态);
  source_lifecycle("enable") recovery 含 "cursor" (增量补入库)
- S8 presentation: empty_state() -> 文案含 "暂无" 且不含 "Error",
  tone=="neutral"; empty_state(error="ingest_failed") ->
  tone=="error" 且文案含 "ingest_failed" (故障才红带原因)
禁创建/修改任何实现文件。写完运行
python3 -m unittest discover -s scripts/session_actions/db_hub_ci_ingest
预期失败 (ci_ingest.py 不存在), 在回复中列冻结清单+失败名单。不要改其他文件。

scenarios全文:
| S1 | happy | Actions run完成产envelope/trace,ci_probe可读 | dispatcher代写ci_runs+trace blob+envelope,ci_probe入库 | 三件同事务或可对账,evidence_events写ci_ingest_ok,出口门读表判verdict,run_id/head_sha/then_hash对锚 |
| S2 | boundary | 同run重复;blob超max_bytes;长轮询wait25s;压测六场景 | 重复/超限/长轮询触发 | 幂等去重;超限429+data_backpressure_429;长轮询25s空批cursor不变 |
| S3 | error | envelope缺字段/trace校验和不符/ci_probe读不到run/审计失败 | dispatcher代写尝试 | 错误码分型,半写回滚,缺件unverified不假done,审计fail-closed |
| S4 | wiring | 生产caller dispatcher/ci_probe/keeper出口门 | 真入口一发Actions全链入库后出口门读表 | 每环命中,keeper凭表销账或打回非文件流 |
| S5 | regression | 旧envelope文件收割流并存 | 同run文件与表双读对账 | 一致或以表为准,旧流不回归 |
| S6 | behavior | dash Actions区块已部署 | 用户打开dash看一发run | 可指认run行verdict徽标+trace链接,Playwright文本断言命中 |
| S7 | lifecycle | ci_probe/dispatcher注册态 | 停用ci_probe后恢复 | 四问齐:启动登记/keeper停用/中性空态历史保留/重登记增量补入库cursor续拉 |
| S8 | presentation | 无新ci行预期态 | 打开dash Actions区块 | 中性空态禁Error红字,入库故障才红带原因 |

<!-- retrigger 1: session run cancelled by concurrency -->

<!-- retrigger 2: session 53275937103 cancelled by concurrency -->

<!-- retrigger 3: session 53276830611 cancelled by concurrency -->
