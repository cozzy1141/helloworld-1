# storage db-backup 结算报告（2026-12-24，本地 successor，S1）

分支目标：`fix/storage-db-backup-20261224`，标记 `STORAGE-DB-BACKUP-DONE`（S1 本地绿，未推/未合/未部署）。
原远程 session 8583 转录 prompt-only 零增长判未落点，keeper 同轮本地接剩余面。基线 `~/workspace/tmp-capsfix/bridge` 只读副本实现。

## 取舍：zstd 全量 vs 只备权威表

选 **zstd 全量压缩**。理由：恢复=解压+integrity_check，全部表（含权威表）行数天然一致，无需维护权威表清单、无 schema 漂移风险；事件表占库 ~91% 且高度可压缩，实测压缩比已达百 M 级目标（见下）。只备权威表省得更多但恢复后事件历史全丢、且清单漏表即静默丢数据，恢复演练无法证明"没漏"。回滚开关 `BRIDGE_DB_BACKUP_COMPRESS=0` 恢复明文备份。

## 改动

1. **备份 zstd 落盘**（`internal/bridgedb/backup.go`）
   - `CreateBackup`：VACUUM INTO 明文临时 → integrity 校验 → zstd（SpeedBetterCompression, concurrency=1）压缩 → 对 `.zst` 做 round-trip 校验（解压到隐藏 scratch + integrity_check）→ 硬链接发布为 `<db>.bak-pre<rev>-<date>.zst`。keep1 不变；retention patterns 按 `.bak-pre` 包含匹配，`.zst` 与 legacy 明文同族，旧明文会被正常清理；`deploy/retention_unified.py` 同口径兼容，无需改。
   - `verifyBackupFile` 识别 `.zst`：解压校验，损坏（magic mismatch 等）→ `ErrBackupCorrupt`，prune fail-closed 不删任何文件。
   - 新增 `RestoreBackup(ctx, from, to)`：解压/复制 legacy 明文 → integrity_check → 硬链接发布，拒绝覆盖已存在目标。CLI：`bridge db restore-backup -from BACKUP -to DEST [-json]`。
   - `BackupResult` 新增 `compressed` / `uncompressed_size`（additive）。
2. **WAL 封顶入 DSN**：全部写连接加 `journal_size_limit(33554432)`（32MiB）+ `wal_autocheckpoint(1000)`：
   - `internal/bridgedb/store.go` sqliteDSN(write)
   - `internal/credevents/schema.go` sqliteDSN(write)
   - `internal/lanequeue/store.go` sqliteDSN(write)
   - `internal/taskshadow/ledger.go` ledgerDSN
   - `internal/bridgedb/backup.go` vacuumInto 源库连接（mode=rw）
   其余 sqlite 连接均为 mode=ro/immutable 只读，不写 WAL，不加。
3. **dash_snapshots 变化才写**（`internal/bridgedb/dash_snapshots.go`）
   - `rev` 改为内容 fingerprint（payload 去掉 `observed_at_ms` 与各域 `revision`——revision 是每轮无条件 +1 的采集计数器，非内容身份；内容身份=present+rows+域 fingerprint）。
   - 水位不变：心跳更新最新行 `collected_at/created_at/payload_json`，新增行数=0。supplyread 新鲜度键 `MAX(collected_at)` 被心跳保持，stale 口径不变，无需改 supplyread。
   - 水位变化：插入新行（历史保留）。legacy 行 rev=sha(全 payload) 永不匹配 fingerprint，部署后首轮多插一行后稳定。
   - 注意：sessions 心跳等真实水位变化仍会插行——断的是"无变化也 8640 行/天"的无界增长。

## 验收（冻结 Then 逐条）

- 夹具库备份→恢复演练：integrity ok、权威表 50/50、事件表 20000/20000；plain 6,860,800B → compressed 58,986B，ratio **0.009**（`TestCreateBackupZstdRestoreRoundTrip`）。CLI 冒烟真实 schema 库：1,191,936B → 19,309B，ratio 0.016，restore 后 health ok，覆盖目标被拒 rc=1。
- 新连接 `PRAGMA journal_size_limit`=33554432、`wal_autocheckpoint`=1000，四包各一测试（bridgedb/credevents/lanequeue/taskshadow `TestWriteDSNWALCaps`）；fail-first 红时为 -1（无封顶）。
- dash collect 两轮水位不变：行数 1→1、`collected_at` 心跳推进；水位变化 1→2（`TestDashSnapshotChangeOnlyWrite`）。
- 冒烟/回归：`go vet` 五包 rc=0；`go test -p 1` bridgedb 全包 ok 147.8s、supplyread ok、dashcollect ok；新增四包定向测试全绿。GOTMPDIR 指 workspace、串行 -p 1。
- 既有测试适配：`TestCreateBackupReadableAndRollbackRead`、`TestConcurrentBackupWritesSerialize` 原直接以 sqlite 打开备份文件，格式变更后改走 `RestoreBackup` 路径（语义不变：回滚可读）。

## 部署后验收判据（S5→S7）

- 下一次部署备份产出 `.bak-pre<rev>-<date>.zst`，体积百 M 级以下（对照明文 966MB），retention newest_verified=true，旧明文 .bak 被 keep1 清掉，df 回收 ~850MB 级。
- `bridge db restore-backup` 对生产 .zst 恢复到临时路径 integrity ok（不碰生产库）。
- 新进程连接 `PRAGMA journal_size_limit`=33554432；WAL 文件稳态 ≤32MiB+checkpoint 余量。
- dash_snapshots 行增速：水位不变时段新增=0（`collected_at` 仍推进、supplyread status=ok 不 stale）。
