# SPAWN-ZOMBIE-CLOSEOUT-DONE
DB 僵尸收口判定件补格（5663/5699 类，禁硬改 DB，走官方 update_conversation_status API）。
已做核实：五重判定（in_progress/updated_at停长/转录mtime停长/双快照不增长/无活连接）+dry-run机读计划+审计JSONL已在仓，本包只补真缺口。
补：1) .jsonl.gz 归档转录回退（明文全域优先，旧归档不遮蔽活明文）；2) 采样窗内 updated_at 推进/external_id 变更 skipped_changed 不收口；3) 复核 API 后最后一道 stat 防 TOCTOU 增长；4) action.next_step 机读计划（successor_needed 明示 generic cancelled 不自动 requeue，须 disposition-abandon 执行器查 prompt_ref；keep 明示活 session）。
红 rc=1（NextStep undefined）-> 绿 vet rc=0、TestCloseZombie|TestZombie 20/20 PASS。验收首轮 FAIL（gz 遮蔽明文）已修+共存测试。
S3 合 beta 回读 3 文件；S7 部署后 close-zombies dry-run 真行计划+apply 后 successor 真行。合并≠部署≠启用。
