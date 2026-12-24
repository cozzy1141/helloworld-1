# storage blob CAS：大 payload 抽引用消三份拷贝（2026-12-24）

标记 STORAGE-BLOB-CAS-DONE。开源 B 最大缺口（journald 字段级去重）。

## 问题
同一工具结果存三份传三遍：ACP 流、转录 JSONL、session-git 快照。transcript zstd 包只做了设计（`{"blob":"sha256:<hex>","bytes":N}` 留转录内），未实现。

## 实现（internal/blobcas，独立新包，零改既有文件）
- 全局 CAS：payload 按 sha256 命名只存一份，消费者只留 `{"$blob":"sha256:<hex>","bytes":N}` 引用（marker 带 $ 前缀防与业务字段撞名，展开要求 map 恰两键）。
- 粒度分层：<256KiB 整哈希单 chunk；≥256KiB CDC 分块 min16KiB/avg64KiB/max256KiB（desync 16/64/256 分发共识；restic ~1MiB 备份粒度对工具结果太粗）。chunk 逐个 zstd 存 `chunks/<aa>/<hash>.zst`，manifest `blobs/<aa>/<hash>.json` 列 chunk 序。插入只失效 O(1) chunk，近重复 payload 共享多数 chunk。
- 抽取阈值 8KiB：引用约 100B，抽取省 >98%；以下 manifest/chunk 文件开销+多一次读不划算，且 wire 截断 16KiB 以下本就便宜。
- 字段级抽取/还原：ExtractLine/ExpandLine（转录行）、ExtractValue/ExpandValue（session-git 快照 JSON 值）。无 marker 旧内联行双向字节原样，双兼容无迁移。
- ACP wire have/want：WireBlob{hash,bytes,data?}，对端已有只发引用；BlobPeer 接口（Has/Fetch）为执行端/relay 启用认领面，本包只给 EncodeWire/ResolveWire 纯函数。
- GC：Sweep(marked, dryRun) mark-sweep（restic prune 对应物）。**全局 CAS 启用前必须先把 Sweep 接进 retention**（从转录/快照引用标记），否则只增不减（开源 B 结论 3）。
- store 物理分离：root 由调用方给，必须在 session worktree 之外，根治 .bridge-preserve 式递归捕获。

## 接线点（启用认领，不在本包）
1. 转录写入（codeg 仓外）：写行前 ExtractLine；读端 transcriptfile Open 后 ExpandLine。与 transcript-zstd 包同读端，顺序：先解 zstd frame 再展开 marker。
2. session-git 快照：capture 后 ExtractValue、restore 前 ExpandValue；与 session-git 包 v3 CAS 并存——v3 管快照对象去重，本包管快照内大字段跨三处去重，store 可共用同一 root（chunk/manifest 命名空间独立）。
3. ACP wire：执行端发工具结果前 Put+EncodeWire，relay/控制面 ResolveWire；have 集由对端 Has 协商。
4. retention：扫引用标记 + Sweep，dry-run 先行一轮对账。

## 冲突面
- 新包零改既有文件，与 transcript/session-git 包无文件冲突；接线时同读端文件（transcriptfile、session_git_snapshot.go）需集成路合并。
- marker 格式与 transcript 设计稿 `{"blob":...}` 差 $ 前缀，集成时以本包为准统一。
