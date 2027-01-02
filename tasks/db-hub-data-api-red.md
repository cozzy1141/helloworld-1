phase: red
# db-hub-data-api red段 (owner b294c80a, 2027-01-02)
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=api 必需类 unit/integration/contract/regression
then_hash: 278b03650477b5731dc3c72e49f64a9145da12210ee7feb131cc807e372beab1
scenario_count=8 bdd-trace: 由CI产出 trace_bound/trace_total 不手填; 每条测注释标 S<n>
example_mapping: {"rules":["broker只验cbd_ grant不判业务门,裁决只在keeper/adjudicate","append与审计同事务,evidence_events写data_append_ok持久面","幂等键去重,冲突异内容409,超限429+Retry-After写data_backpressure_429","临界批整批受理或整批拒绝无半写,审计失败fail-closed","payload>=8KiB zstd压缩,内容寻址去重ref_count+1","错误脱敏无cbd_明文,预期空态中性禁Error红字"],"examples":["六op全集按gate-matrix裁决响应含cursor与applied","max_rows临界+1整批429已受理不丢不重","长轮询25s空批cursor不变有数据即时唤醒","越权op/row_scope外403,畸形400,SQLITE_FULL 507","同hash重复append只存一份ref_count+1","旧文件流与新API双读对账无双写分叉"],"open_questions":[]}
红卡=0, 可进红。

任务(红只写测+失败名单,禁写实现、禁改Then): 在 bridge 仓
(feature-bridge 主干)新增 data-api 契约/集成测冻结 S1-S8:
- S1 contract+integration: contracts/data-api openapi/schemas/gate-matrix
  逐字段契约测; 六op append/query/cursor/adjudicate/claim/heartbeat
  信封(schema_version+幂等键)全集, micro-batch落库审计同事务,
  evidence_events data_append_ok, zstd>=8KiB, 内容寻址去重。
- S2 integration: max_rows/max_bytes临界±1, 429+Retry-After+
  data_backpressure_429, 长轮询25s空批cursor不变/有数据唤醒,
  六压测场景(并发append/长事务/broker kill/磁盘满/WAL膨胀/背压)
  整批受理或拒绝无半写, 超限触发与字节计数metrics断言。
- S3 contract: 400/409/403/429/507分型, 脱敏无cbd_明文,
  审计失败fail-closed, 执行侧直读拒绝。
- S4 wiring: keeper claim->append->cursor->adjudicate->heartbeat
  真入口, dash只读面读data_append_ok持久行, gate-matrix每格契约测。
- S5 regression: 旧task-table/envelope流重放与新API双读对账,
  broker不判门断言。
- S6 behavior: dash DB中枢卡 Playwright文本断言(六op最近调用+
  429徽标+字节计数+预算占用), 截图为辅。
- S7 lifecycle: writer注册/停用移除/中性空态历史审计保留/
  重登记+cbd_续期恢复, retention三层断言。
- S8 presentation: 无数据/空批中性空态禁Error红字,
  真故障才红带原因与数值。
每测注释 S<n> 与 then_hash 前缀 278b0365。跑相关包测试,
预期新测失败(红,实现未建),既有测不回归;回复列冻结清单+
失败名单+每S覆盖映射。若发现已全覆盖全绿,如实报 no_gap 列映射,
不要造假红。密钥不明文,cbd_只用测试替身。
true_row_keywords: data_append_ok, data_backpressure_429

scenarios全文:
| S1 | happy | cred KindData cbd_ grant已发(分op append/read/cursor/adjudicate/claim/heartbeat,row_scope,max_rows/max_bytes),contracts/data-api openapi+schemas+gate-matrix为单一真相 | keeper经broker /v1/data以信封(schema_version+幂等键)append/query/cursor/adjudicate/claim/heartbeat全集 | 全集六op按gate-matrix裁决,broker只验grant不判业务门;写队列micro-batch落库且审计同事务,evidence_events写data_append_ok;响应含cursor与applied计数,契约与openapi/schemas逐字段一致;存储/流量:payload≥8KiB zstd压缩(<8KiB不压),micro-batch整批压,增量游标revision watermark只传变化行,内容寻址去重同hash ref_count+1只存一份 |
| S2 | boundary | 游标拉+长轮询wait25s;max_rows/max_bytes临界±1;压测六场景:并发append/长事务/broker kill/磁盘满/WAL膨胀/背压 | 逐场景压/v1/data至队列/限流上限,长轮询无新数据等满25s | 超限429+Retry-After且写data_backpressure_429,已受理不丢不重(幂等键去重);长轮询25s超时返回空批+cursor不变,有数据即时唤醒;临界批整批受理或整批拒绝无半写;超限机器触发:df>70%/blobcas>1G/DB>2G/envelope日增>500任一触发告警+停非必要写入,broker字节计数metrics(data_bytes_in/out)为流量尺,每期估算进keeper一行超预算报警 |
| S3 | error | 畸形信封/schema_version未知/幂等键冲突异内容/越权op/row_scope外行/审计写失败/SQLITE_FULL | 请求到达/v1/data | 错误码分型(400畸形/409幂等冲突/403越权/429背压/507 SQLITE_FULL)且脱敏无cbd_明文;审计失败fail-closed不落数据;执行侧零读直读拒绝 |
| S4 | wiring | 生产caller:keeper(8h续期0600)/dispatcher/dash只读面;contracts/data-api入仓 | 真入口keeper claim→append→cursor拉→adjudicate→heartbeat,dash读状态 | 每环命中非dead code,gate-matrix每格有契约测;dash读到data_append_ok持久行;keeper一行显示当期存储/流量估算vs预算,超预算报警可指认 |
| S5 | regression | 旧task-table.json/envelope文件流并存 | 重放旧流+新API同任务双读对账 | 无双写分叉,旧行为不变;broker不判门:业务裁决只在keeper/adjudicate op |
| S6 | behavior | dash已部署DB中枢卡 | 用户打开dash概览 | 可指认:卡显六op最近调用与429计数徽标,Playwright文本断言命中,截图为辅;卡显broker字节计数与存储预算占用,超预算徽标报警 |
| S7 | lifecycle | 数据源writer注册态(keeper/dispatcher) | 停用/移除writer后恢复 | 四问齐:谁注册=启动登记;谁移除=keeper停用;移除后呈现=中性空态历史审计保留;恢复=重登记+cbd_续期后继续append;retention三层:热表/done+90天sweep冷存/过期删,VM hidden_files retention同步,移除源后冷存可恢复 |
| S8 | presentation | 无数据/长轮询空批预期态 | 打开dash DB卡 | 中性空态禁Error红字,真故障(429风暴/SQLITE_FULL)才红带原因;超限(df70/blobcas1G/DB2G/日增500)才红带数值,预期空态中性 |
redispatch 2027-01-02 18:10: prior session run 53275304938 head d53a7c63 was a concurrent task, no db-hub-data-api commit; execute this red task now.

<!-- retrigger 1 owner d782b2bc: prior session cancelled by concurrency; red tests only + failure list -->

<!-- retrigger 2: session 53283430122 cancelled by concurrency -->

<!-- retrigger 3: run 53284150657 verdict red but patch.diff 0B files[] empty; must create non-empty *_test.go patch freezing S1-S8, list failure names -->

<!-- retrigger 4: session cancelled by concurrency; non-empty test patch required -->
