phase: green
then_hash: 278b03650477b5731dc3c72e49f64a9145da12210ee7feb131cc807e372beab1
# tasks/db-hub-data-api-green.md — db-hub-data-api 绿段任务书

写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。

- 行 id：`db-hub-data-api`；phase：`green`（绿 = 最小实现使冻结红测转绿）。
- change_kind：`api`；必需类：单元 / 集成 / 契约 / 回归（envelope 逐类带
  `{type,cmd,rc,evidence}`，跑了的类 rc 必须为 0 并附 evidence）。
- scenario_author：`main-20270102`（author ≠ owner，盲写 step 三分离）。
- red_cards：0（红卡 >0 不进红；绿段发现新红卡回红，不在本段改场景）。
- then_hash：`278b03650477b5731dc3c72e49f64a9145da12210ee7feb131cc807e372beab1`
  （BB1 核实 = scenarios.json sha256，锚整张 S1–S8 表）。执行 session 回执须
  回读 then_hash 对账，不一致即停并报 blocked，不改 Then 凑 hash。
- 红段句柄（BB1 harvest）：red run `53282600216`（head
  `268d7cd7cfdcfa139b94b38513d40889865c7267`），artifact `18459048820` 含非空
  patch；33 测全红（30× ModuleNotFoundError: No module named 'data_api' +
  3× 契约文件未建，既有 42 测无回归）；测文件
  `scripts/session_actions/test_db_hub_data_api.py` 1135 行，git blob
  `a470b165171da85762753c6aa398bb6d6cb0782a`，sha256
  `96ac28f4ce16da2a98af11d2b514ee544a1a60b14c0f25a030ab17d3939a2f01`；
  S 映射 S1=8 S2=5 S3=7 S4=4 S5=2 S6=2 S7=2 S8=3。patch 未落任何分支，
  绿段先原样落位测文件（blob 锚定、测不变）再实现。冻结实现入口按红测：
  `scripts/session_actions/db_hub_data_api/data_api.py`（Python 模块）；
  merge feature-bridge / 部署是绿后 successor，本段不合并、不部署，
  S4 wiring 以冻结测为准、不冒充生产接线。红 artifact envelope 字段有误
  （change_kind=infra、keywords 模板残留），以本任务书 api +
  ["data_append_ok","data_backpressure_429"] 为准。
- true_row_keywords：`["data_append_ok", "data_backpressure_429"]`
  （蓝段 envelope `coverage.true_row_keywords[]` 必须含 `data_append_ok`；
  绿段只登记与埋证据面，真行 PASS 在合并→部署后由持久面命中 + ancestry 判定，
  绿段不宣称 done）。
- bdd-trace：S1–S8 全文见下「scenarios 全文」，指针 =
  task-table 行 `db-hub-data-api`.scenarios（结构化单一真相）+ 本文件全文副本；
  then_hash 锚整表。trace 绑定：每条 scenario 至少一条冻结测 / 契约断言对应
  （bound = total > 0），出口门（绿→蓝）查 trace 覆盖；S6/S8 的 bound 断言须
  status=pass 才可进蓝→done。场景变更 = 回红重锚，绿段禁改。

## 背景与链路位置

DB 中枢 data-api：cred KindData `cbd_` capability + broker `/v1/data` 全集
append / query / cursor / adjudicate / claim / heartbeat；broker 只验 grant、
传输与 schema 校验，不判业务门（业务裁决只在 keeper / adjudicate op）。
keeper 下一步链：harvest red（收红段失败清单）→ green（tests unchanged）
→ blue（重构，测不变）→ merge `feature-bridge` → deploy，部署后以
`data_append_ok` 持久真行验收，截止 2027-01-05 23:59。本任务书只做绿段
最小实现，不做蓝段重构、不合并、不部署、不宣称 done。

不做（如与父行原文冲突以父行准并回执注明）：
SSH secret 注入、GitHub merge queue、自托管 runner、全自动 enable。
执行约束：禁 SSH；API-only（经 broker `/v1/data` 与既有 API 通道，不直连
生产 DB、不碰凭据明文）；术语称 session 不称 lane。

## 绿段纪律（硬门）

1. **禁改测、禁改 Then**：冻结测文件、scenarios 全文、then_hash 一律不改；
   实现对测，不许测对实现。发现测与 Then 矛盾 / 测本身有 bug：停，回红新增
   场景（S9+）重锚，不在本段私改。
2. **红 patch 落测 fail-first**：先按红段 patch / artifact 原样落冻结测，
   在未改实现的基线上跑必需类，确认红（失败清单与红段 envelope 对账：
   失败条数 / 名单一致或差异有解释）；确认红之后才写实现。若落测即全绿、
   或失败名单与红段对不上：停并报 blocked（疑似基线漂移 / patch 错位），
   不继续实现。
3. **artifact 取不到报 blocked，不自创测**：红段 artifact / patch / envelope
   任一取不到、校验和不符、或 then_hash 对不上，直接报
   blocked 并写明缺哪件句柄；禁止自创替代测、禁止凭 scenarios 现写测冒充
   冻结测、禁止本地 rc 自签绿。
4. **绿的判定走 GitHub Actions**：候选推分支后由仓内 green-gate 流水线跑
   build/vet/test 差分 + 必需类，产出 `ci-envelope.json`；本地只做预检。
   无 CI success 且 head_sha 对齐候选 = unverified；CI 失败 = 红。
   envelope 必带 change_kind=`api`、test_types 四类、coverage
   {scenarios 八类、diff_pct≥80、mutation≥90、property、true_row_keywords}。
5. **最小实现**：只写使红测转绿所需的最小代码；不顺手重构（蓝段做）、
   不扩 scope、不新增未登记的 op / 错误码 / 配置旋钮。实现入口必须有生产
   caller（keeper / dispatcher / dash 真入口，见 S4），dead code 打回。

## 实现范围（按 scenarios Then 逐条对齐）

- 六 op 全集：append / query / cursor / adjudicate / claim / heartbeat，
  按 `contracts/data-api`（openapi + schemas + gate-matrix，单一真相入仓）
  逐字段契约；信封带 schema_version + 幂等键；`cbd_` grant 分 op
  （append/read/cursor/adjudicate/claim/heartbeat）+ row_scope +
  max_rows/max_bytes，broker 只验 grant 不判业务门。
- 写路径：写队列 micro-batch 落库，审计同事务；evidence_events 写
  `data_append_ok`；响应含 cursor 与 applied 计数。存储/流量：payload
  ≥8KiB zstd 压缩（<8KiB 不压）、micro-batch 整批压、增量游标 revision
  watermark 只传变化行、内容寻址去重（同 hash ref_count+1 只存一份）。
- 背压与长轮询：超限 429 + Retry-After 并写 `data_backpressure_429`，
  已受理不丢不重（幂等键去重）；长轮询 wait 25s 超时返回空批 + cursor
  不变，有数据即时唤醒；临界批整批受理或整批拒绝，无半写。超限机器触发
  （df>70% / blobcas>1G / DB>2G / envelope 日增>500）告警 + 停非必要写入；
  broker 字节计数 metrics（data_bytes_in/out）为流量尺。
- 错误分型脱敏 fail-closed：400 畸形 / 409 幂等冲突 / 403 越权 /
  429 背压 / 507 SQLITE_FULL；响应与日志无 `cbd_` 明文；审计写失败
  fail-closed 不落数据；执行侧零读直读拒绝。
- 接线：keeper（8h 续期 0600）/ dispatcher / dash 只读面真入口
  claim→append→cursor 拉→adjudicate→heartbeat，dash 读到 `data_append_ok`
  持久行；keeper 一行显示当期存储/流量估算 vs 预算，超预算报警可指认。
- 回归：旧 task-table.json / envelope 文件流并存双读对账，无双写分叉，
  旧行为不变；broker 不判门不回归。
- 呈现：dash DB 中枢卡显六 op 最近调用 + 429 计数徽标 + broker 字节计数
  与存储预算占用（Playwright 文本断言命中，截图为辅）；无数据 / 空批为
  中性空态禁 Error 红字，真故障（429 风暴 / SQLITE_FULL / 超限带数值）
  才红带原因。
- 生命周期：writer 注册 / 移除 / 恢复四问（谁注册=启动登记；谁移除=
  keeper 停用；移除后呈现=中性空态、历史审计保留；恢复=重登记 + `cbd_`
  续期后继续 append）；retention 三层（热表 / done+90 天 sweep 冷存 /
  过期删），VM hidden_files retention 同步，移除源后冷存可恢复。

## scenarios 全文

指针：task-table `db-hub-data-api`.scenarios（结构化落表，then_hash 锚整表）；
以下为派发包全文副本，与表不一致时停并报 blocked，不自行取舍。

| id | kind | Given | When | Then（可机判） |
|---|---|---|---|---|
| S1 | happy | cred KindData cbd_ grant已发(分op append/read/cursor/adjudicate/claim/heartbeat,row_scope,max_rows/max_bytes),contracts/data-api openapi+schemas+gate-matrix为单一真相 | keeper经broker /v1/data以信封(schema_version+幂等键)append/query/cursor/adjudicate/claim/heartbeat全集 | 全集六op按gate-matrix裁决,broker只验grant不判业务门;写队列micro-batch落库且审计同事务,evidence_events写data_append_ok;响应含cursor与applied计数,契约与openapi/schemas逐字段一致;存储/流量:payload≥8KiB zstd压缩(<8KiB不压),micro-batch整批压,增量游标revision watermark只传变化行,内容寻址去重同hash ref_count+1只存一份 |
| S2 | boundary | 游标拉+长轮询wait25s;max_rows/max_bytes临界±1;压测六场景:并发append/长事务/broker kill/磁盘满/WAL膨胀/背压 | 逐场景压/v1/data至队列/限流上限,长轮询无新数据等满25s | 超限429+Retry-After且写data_backpressure_429,已受理不丢不重(幂等键去重);长轮询25s超时返回空批+cursor不变,有数据即时唤醒;临界批整批受理或整批拒绝无半写;超限机器触发:df>70%/blobcas>1G/DB>2G/envelope日增>500任一触发告警+停非必要写入,broker字节计数metrics(data_bytes_in/out)为流量尺,每期估算进keeper一行超预算报警 |
| S3 | error | 畸形信封/schema_version未知/幂等键冲突异内容/越权op/row_scope外行/审计写失败/SQLITE_FULL | 请求到达/v1/data | 错误码分型(400畸形/409幂等冲突/403越权/429背压/507 SQLITE_FULL)且脱敏无cbd_明文;审计失败fail-closed不落数据;执行侧零读直读拒绝 |
| S4 | wiring | 生产caller:keeper(8h续期0600)/dispatcher/dash只读面;contracts/data-api入仓 | 真入口keeper claim→append→cursor拉→adjudicate→heartbeat,dash读状态 | 每环命中非dead code,gate-matrix每格有契约测;dash读到data_append_ok持久行;keeper一行显示当期存储/流量估算vs预算,超预算报警可指认 |
| S5 | regression | 旧task-table.json/envelope文件流并存 | 重放旧流+新API同任务双读对账 | 无双写分叉,旧行为不变;broker不判门:业务裁决只在keeper/adjudicate op |
| S6 | behavior | dash已部署DB中枢卡 | 用户打开dash概览 | 可指认:卡显六op最近调用与429计数徽标,Playwright文本断言命中,截图为辅;卡显broker字节计数与存储预算占用,超预算徽标报警 |
| S7 | lifecycle | 数据源writer注册态(keeper/dispatcher) | 停用/移除writer后恢复 | 四问齐:谁注册=启动登记;谁移除=keeper停用;移除后呈现=中性空态历史审计保留;恢复=重登记+cbd_续期后继续append;retention三层:热表/done+90天sweep冷存/过期删,VM hidden_files retention同步,移除源后冷存可恢复 |
| S8 | presentation | 无数据/长轮询空批预期态 | 打开dash DB卡 | 中性空态禁Error红字,真故障(429风暴/SQLITE_FULL)才红带原因;超限(df70/blobcas1G/DB2G/日增500)才红带数值,预期空态中性 |

## 回执要求

- 首行：test-writing 已读 + change_kind=`api` + 必需类（单元/集成/契约/回归）。
- 附：红 patch 落测 fail-first 证据（基线失败名单与红段 envelope 对账）、
  then_hash 回读值、CI run_id + head_sha + ci-envelope verdict、
  test_types 四类 rc/evidence、coverage（含 true_row_keywords）、
  bdd-trace 绑定表（S1–S8 → 测名 / 断言，S6 Playwright 文本断言证据）。
- 测文件零改动声明（diff 中无冻结测文件）；有改动 = 打回。
- blocked 时写明缺件句柄（artifact / patch / then_hash / 契约文件），
  不自创测、不自签绿、不宣称 done。
<!-- retrigger: session-cancel-fix-20270102 concurrency group per-sha -->

<!-- retrigger 1: red frozen test_db_hub_data_api.py patch52103B run53292458080; impl only, non-empty patch -->
