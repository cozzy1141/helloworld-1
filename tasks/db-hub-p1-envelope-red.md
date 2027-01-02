phase: red
# db-hub-p1-envelope red段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
then_hash: 071cbabb0e2406c818b05df4dc7f709625f855943b56f3b5099acfc28cf76298
scenarios指针: scenarios/db-hub-p1-envelope.scenarios.json scenario_count=8 (已随本commit入仓, 与下表逐字一致)
example_mapping: rules=['游标幂等不重计', '整包zstd跨文件字典', '畸形隔离不入表'] examples=['日增501触发告警', '重复收割不重计'] open_questions=[] 红卡=0
场景表全文 (执行者不改Then):
| id | kind | given | when | then |
|---|---|---|---|---|
| S1 | happy | envelope/handles 文件流在产 | 游标增量收割入库,整包 zstd(跨文件字典实测39x)传输 | 入库计数与文件数对账零差,evidence_events 写 envelope_cursor_harvest;游标单调推进 |
| S2 | boundary | envelope 日增临界500/501,空增量 | 收割一轮 | 日增>500 机器触发超限告警;增量流量全期<2MB/日占预算0.02%;空增量游标不回退 |
| S3 | error | envelope 畸形/重复收割/游标丢失 | 收割判读 | 畸形隔离点名不入表,重复按指纹幂等不重计,游标丢失从对账基线重建不假销账 |
| S4 | wiring | 生产 caller keeper harvest+Actions envelope artifact | 真入口收割一轮 | Actions envelope 入库并游标销账,keeper 一行 DB 段显示入库/销账数 |
| S5 | regression | 旧 envelope 文件收割路径 | 入库后重放同批 | 销账结果与旧路径一致,无重复应用 |
| S6 | behavior | keeper 一行含 DB 段 | 用户看 keeper 汇报 | 一行可指认 envelope 入库数/游标位置/对账五数 |
| S7 | lifecycle | envelope 源注册态 | 停用某 owner envelope 源后恢复 | 四问齐:keeper 注册/主会话移除/移除后中性空态历史保留/恢复后游标续收不重不漏 |
| S8 | presentation | 暂无新 envelope(预期)与日增>500(故障) | 打开 keeper 一行 | 预期无数据中性禁Error;仅超限/对账差红并带数值 |

任务: 只创建 scripts/db_hub/test_envelope_cursor.py 一个测试文件 (unittest),
测同目录 envelope_cursor.py (尚不存在) 的契约:
- harvest(files, cursor) -> {inserted, quarantined, cursor, alert, keyword}:
  files 为 envelope dict 列表 (含 fingerprint 字段者正常, 非dict/缺fingerprint者畸形);
  正常入库计数 inserted, 畸形隔离计数 quarantined 不入表其余正常;
  cursor 为已收割 fingerprint 集合/列表, 同cursor重复harvest inserted=0 (幂等不重计),
  返回 cursor 单调包含全部已收割 fingerprint 不回退, 空增量 cursor 不变;
  单批新入库 >500 alert=True, =500 alert=False; keyword="envelope_cursor_harvest"。
- reconcile(file_counts, db_counts) -> 差值 dict 含
  candidate/applied/unknown/skipped/mismatch/gate_events 六维,
  差值=file-db, 全等返回全0, 缺键按0。
- bundle_zstd(files) -> bytes 整包压缩, unbundle_zstd(data) -> 原 files 列表往返一致;
  zstd 不可用时明确 ImportError 不许假压缩; 红段只测往返+非空, 字典收益绿段实测。
sys.path 插入本目录后 from envelope_cursor import harvest, reconcile, bundle_zstd, unbundle_zstd。
禁创建/修改任何实现文件, 禁改 scenarios/ 与 tasks/。写完运行
python3 -m unittest discover -s scripts/db_hub -v
预期失败 (envelope_cursor.py 不存在), 回复列失败名单。不要改其他文件。
真行关键词: envelope_cursor_harvest
