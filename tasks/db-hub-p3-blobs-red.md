phase: red
# db-hub-p3-blobs 红阶段（只写测+失败名单，禁实现，绿蓝禁改测）
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 集成/验收/回归 (integration/acceptance/regression)
scenarios: scenarios/db-hub-p3-blobs.scenarios.json
then_hash: de95ce333cb7b3ad15137ff1cb77c1a1915448ce46336485851d30565889f2f0
true_row_keywords: ["blob_ref_count_sweep"]
bdd-trace: S1->test_same_patch_ref_count_two_and_pointer_only; S2->test_extract_threshold_8kib_boundary+test_retention_and_overlimit_triggers; S3->test_sweep_refuses_incomplete_mark_zero_delete; S4->test_keeper_line_shows_blobcas_and_sweep+test_dry_run_matches_real_delete; S5->test_legacy_pointer_dereference_refcount_reconcile; S6->test_keeper_line_shows_blobcas_and_sweep; S7->test_lifecycle_disable_neutral_and_restore_full_mark+test_cold_restore_hash_and_retention_double_condition; S8->test_presentation_empty_neutral_overlimit_red_with_numbers

场景表（冻结，执行者不改 Then）:
| S1 | happy | patch/transcript 大对象在文件流,blobcas 8KiB 提取线 | 指针化入 blobcas,zstd 阈值对齐 8KiB 提取线整批压 | 同 patch 两处引用 ref_count=2,evidence_events 写 blob_ref_count_sweep;行内只存指针;patch只存diff+base_sha不存整文件,transcript只存尾200行/64KB+事件索引全文冷存blobcas,zstd>=8KiB整批压,增量游标revision watermark |
| S2 | boundary | 对象 8KiB 临界±1,transcript 冷存180天约1.1GB顶transcripts<=1G预算 | 提取与 retention 判 | <8KiB 不提取;retention 压 done+90天或上限触发 sweep,冷存不顶穿1G预算;超限机器触发df>70%/blobcas>1G/DB>2G/envelope日增>500,retention三层done+90天sweep,每期估算进keeper一行超预算报警,broker字节计数metrics |
| S3 | error | sweep mark 集不全/DB 不可达 | sweep 执行 | mark 集由 DB 全量生成,dry-run 先行;mark 不全拒删并点名,零误删 |
| S4 | wiring | 生产 caller keeper retention+blobcas | 真入口 sweep 一轮 | dry-run 清单与实删一致,keeper 一行显示 blobcas 体积与 sweep 数;VM hidden_files 3.0GB 一次性目录 retention 同批;VM hidden_files retention与blobcas sweep同窗对账,keeper一行估算vs预算 |
| S5 | regression | 旧文件指针/已归档 transcript | 指针化后回读 | 旧引用可解引用,ref_count 对账零差 |
| S6 | behavior | keeper 一行含 DB/存储段 | 用户看 keeper 汇报 | 一行可指认 blobcas 体积/sweep 数/超限触发状态 |
| S7 | lifecycle | blob 源注册态 | 停用 blobcas/移除源后恢复 | 四问齐:keeper 注册/主会话移除/移除后指针中性空态历史保留/恢复后 mark 全量重建再 sweep;冷存恢复路径:尾部+索引定位冷blob解压回读校验hash,retention删前ref_count=0且过90天双条件 |
| S8 | presentation | 暂无可 sweep 对象(预期)与 blobcas>1G(故障) | 打开 keeper 一行 | 预期空态中性禁Error;仅超限(blobcas>1G/df>70%)红并带数值 |

任务（红，只写测）:
只创建 scripts/db_hub_p3_blobs/test_blobs.py 一个测试文件（unittest），
测同目录 blobs.py 的以下冻结 API（绿阶段照此实现，红阶段禁创建/修改任何实现文件）:
- EXTRACT_THRESHOLD_BYTES == 8192；should_extract(size_bytes)->bool：8191 False、8192 True、8193 True。
- BlobCas 类：put(data: bytes, ref: str)->str 返回指针（形如 blob://<sha256>，行内只存指针不含原文）；
  同 data 两 ref 后 ref_count(pointer)==2；resolve(pointer)->bytes 原文；release(ref) 后 ref_count 递减；
  evidence_events() 含事件 dict，event 字段含 "blob_ref_count_sweep"（sweep 后）。
- patch_pointer(diff: str, base_sha: str)->dict 只含 diff/base_sha/pointer 键，不含整文件内容键 full/content。
- transcript_tail(lines: list[str], max_lines=200, max_bytes=65536)->dict 含 tail（<=200行且编码<=64KB）、
  index（事件索引占位列表）、cold_pointer（全文冷存指针，非空）。
- sweep(mark: set[str]|None, dry_run: bool)->dict：mark 为 None 或不全（缺任一存活 ref 的指针）时
  refused=True、deleted=[]、missing 点名缺失指针、零误删；mark 全量且 dry_run=True 时 deleted 为
  ref_count==0 的候选清单但不实删；dry_run=False 实删清单与此前 dry-run 一致。
- retention_due(done_at_days_ago: int, ref_count: int)->bool：仅 done>=90 且 ref_count==0 时 True（双条件）。
- overlimit(df_pct, blobcas_bytes, db_bytes, envelope_daily_new)->dict：df>70/blobcas>1_000_000_000/
  db>2_000_000_000/envelope日增>500 任一触发对应键 True，临界等于不触发，含 triggered 总开关。
- keeper_line(blobcas_bytes, sweep_count, overlimit_state: dict)->str：一行含 blobcas 体积数值、
  sweep 数、超限状态字；无可 sweep 且未超限时中性文案不含 "Error"；超限时含红标标记 "OVERLIMIT"
  并带触发数值。
- lifecycle_state(enabled: bool)->dict：停用时 presentation="neutral_empty"、history_retained=True；
  恢复时 requires_full_mark_rebuild=True。
- cold_restore(pointer, expected_sha256)->bytes：hash 校验通过回原文，不符抛 ValueError。
- revision_watermark(prev: int, new: int)->int：只前进不回退（max）。
测试方法名须与上面 bdd-trace 一一对应（可加子断言，禁改名删测）。
sys.path 插入本目录后 from blobs import ...。写完运行:
python3 -m unittest discover -s scripts/db_hub_p3_blobs -v
预期失败（blobs.py 不存在/断言红），在回复中列完整失败名单（测试名+错误类型）。
不要改其他文件。envelope 全字段：phase/then_hash/change_kind/test_types/
coverage{scenarios,diff_pct,mutation,property,true_row_keywords}/delta/successor/
run_id/head_sha/ci.ok/ci.verdict，红阶段 verdict=red（失败名单齐），不标绿/蓝。

重跑注: 首run 53275437503 被并发cancel, retrigger 1。
