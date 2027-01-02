phase: blue
# db-hub-p3-blobs 蓝阶段（重构 blobs.py，测一字不改）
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
红句柄: run 53276179950; 绿句柄: run 53277243409 head 49882a536c3fb887826473b21ed24f22e8ce6129, test_blob sha256 fa86b5d4f2f086a20ee8f28d678b1bace653fd0e3f60e7f5d8694ff4ecd281e3
冻结测: scripts/db_hub_p3_blobs/test_blobs.py 已入仓, sha256 须与上一致, 禁改/禁删/禁弱化断言。

场景表（冻结，执行者不改 Then）:
| S1 | happy | patch/transcript 大对象在文件流,blobcas 8KiB 提取线 | 指针化入 blobcas,zstd 阈值对齐 8KiB 提取线整批压 | 同 patch 两处引用 ref_count=2,evidence_events 写 blob_ref_count_sweep;行内只存指针;patch只存diff+base_sha不存整文件,transcript只存尾200行/64KB+事件索引全文冷存blobcas,zstd>=8KiB整批压,增量游标revision watermark |
| S2 | boundary | 对象 8KiB 临界±1,transcript 冷存180天约1.1GB顶transcripts<=1G预算 | 提取与 retention 判 | <8KiB 不提取;retention 压 done+90天或上限触发 sweep,冷存不顶穿1G预算;超限机器触发df>70%/blobcas>1G/DB>2G/envelope日增>500,retention三层done+90天sweep,每期估算进keeper一行超预算报警,broker字节计数metrics |
| S3 | error | sweep mark 集不全/DB 不可达 | sweep 执行 | mark 集由 DB 全量生成,dry-run 先行;mark 不全拒删并点名,零误删 |
| S4 | wiring | 生产 caller keeper retention+blobcas | 真入口 sweep 一轮 | dry-run 清单与实删一致,keeper 一行显示 blobcas 体积与 sweep 数;VM hidden_files 3.0GB 一次性目录 retention 同批;VM hidden_files retention与blobcas sweep同窗对账,keeper一行估算vs预算 |
| S5 | regression | 旧文件指针/已归档 transcript | 指针化后回读 | 旧引用可解引用,ref_count 对账零差 |
| S6 | behavior | keeper 一行含 DB/存储段 | 用户看 keeper 汇报 | 一行可指认 blobcas 体积/sweep 数/超限触发状态 |
| S7 | lifecycle | blob 源注册态 | 停用 blobcas/移除源后恢复 | 四问齐:keeper 注册/主会话移除/移除后指针中性空态历史保留/恢复后 mark 全量重建再 sweep;冷存恢复路径:尾部+索引定位冷blob解压回读校验hash,retention删前ref_count=0且过90天双条件 |
| S8 | presentation | 暂无可 sweep 对象(预期)与 blobcas>1G(故障) | 打开 keeper 一行 | 预期空态中性禁Error;仅超限(blobcas>1G/df>70%)红并带数值 |

任务（蓝，更优实现）:
只重构 scripts/db_hub_p3_blobs/blobs.py（已入仓绿版）：删冗余/合并重复/简化结构，
行为不变，冻结测 10 测仍全绿；确无可重构处明示 no_blue 理由且不改文件。
先读 test_blobs.py 全文，API 签名/返回值键名/异常类型以测为准（注意 sweep 可能为
BlobCas 方法或模块级函数，以测的调用方式为准），禁改测迁就实现。
冻结 API 概要（细节以测为准）:
- EXTRACT_THRESHOLD_BYTES == 8192; should_extract(size_bytes)->bool: 8191 False、8192/8193 True。
- BlobCas: put(data, ref)->blob://<sha256> 指针; 同 data 两 ref ref_count==2;
  resolve(pointer)->bytes; release(ref) 递减; evidence_events() 含 event 含 blob_ref_count_sweep。
- patch_pointer(diff, base_sha)->dict 只含 diff/base_sha/pointer。
- transcript_tail(lines, max_lines=200, max_bytes=65536)->dict 含 tail/index/cold_pointer。
- sweep(mark, dry_run): mark None/不全 refused=True deleted=[] missing 点名零误删;
  全量 dry_run 候选=ref_count==0 不实删; 实删与 dry-run 一致。
- retention_due(done_at_days_ago, ref_count): done>=90 且 ref_count==0 才 True。
- overlimit(df_pct, blobcas_bytes, db_bytes, envelope_daily_new): >70/>1e9/>2e9/>500
  对应键 True, 等于不触发, 含 triggered。
- keeper_line(blobcas_bytes, sweep_count, overlimit_state)->str 一行; 空态中性无 Error;
  超限含 OVERLIMIT 带数值。
- lifecycle_state(enabled): 停用 presentation=neutral_empty history_retained=True;
  恢复 requires_full_mark_rebuild=True。
- cold_restore(pointer, expected_sha256)->bytes, hash 不符 ValueError。
- revision_watermark(prev, new)=max。
写完运行并贴结果:
python3 -m unittest discover -s scripts/db_hub_p3_blobs -v
预期 Ran 10 tests OK。不要改其他文件（test_blobs.py 一字不动）。
envelope 全字段: phase/then_hash/change_kind/test_types/
coverage{scenarios,diff_pct,mutation,property,true_row_keywords}/delta/successor/
run_id/head_sha/ci.ok/ci.verdict, 蓝阶段 verdict=blue（10 测全绿才标）,
successor=真行验收 blob_ref_count_sweep 生产持久面+ancestry。真行 blob_ref_count_sweep 生产持久面+ancestry 才 done,
本蓝不标 done。
