# storage session-git 结构性修复（2026-12-24，本地路，与远程 8581 竞速）

基线：本地副本 tmp-cred12-integrate/bridge（session_git_snapshot.go sha256 前缀 4f2c91b1a4c5，与 tmp-diskfix-v3 同版），复制到 tmp-storage-session-git 独立实现。flag 默认值未改；retention 认 v3 引用不在本路（集成队列 retention payload）。

## 改动（cmd/acp-remote/session_git_snapshot.go）
1. `.bridge-preserve` 递归排除：`isSelfPreserveSnapshotPath`（含 `.git` 段防御）接入 classifySnapshotPath（reason=self_preserve，tracked diff 与 untracked 内容同排）；抓取层 untracked 清单直接跳过 preserve 项并聚合一条 skipped，避免递归项占满 512 清单上限。
2. v3 指纹未变零写入：latest 引用已指向同一 canonical 对象且对象在盘时，本周期不写对象/引用/历史、不跑 prune，ProjectedWriteBytes=0。
3. 全局 CAS：对象从 `<sid>/objects/` 移到 `<session-git>/objects/`；canonical payload 清零 At+Trace+SID，跨 session 同内容一份对象，reader 从引用恢复 SID/Trace/At，旧会话目录对象双兼容读。writer 不删全局对象（防误删他人引用），孤儿回收归 retention 全量扫引用；legacy 会话目录孤儿仍由 pruneSnapshotObjects 回收。
4. flag canary 代码自检 `snapshotDedupZstdCanaryCheck()`：default_off / preserve_excluded / reader_roundtrip / restore_decode / zero_write_unchanged / object_reclaim 六项可执行检查。启用序：自检全绿 → shadow 一窗看 SESSION-GIT-DEDUP-SHADOW → 翻 on（认领方执行，本路不翻）。

## 验收
- 夹具 `session_git_storage_test.go` 四测：preserve 排除（真 git 仓抓取）、v3 两周期零新文件+mtime 不变、跨 session CAS 一份对象+双读回、canary 自检全绿且默认 off。
- fail-first：实现前跑 TestStorage 红（canary 函数未定义 build failed）。
- 既有 dedup 测试对象路径随格式改到全局 objects/（session_git_dedup_zstd_test.go 一行）。
- 冒烟：session-git 相关既有测试同跑（结果见 REPORT.md）。

## 新问题/风险
- 零写入周期 latest mtime/At 不刷新：活跃判定若靠 latest mtime 会误判陈旧，翻 flag 前须核 keeper/dash 口径（canary 只证落盘语义）。
- 全局 CAS 孤儿对象在 retention 认 v3 前只增不减（仅内容变化时新增、已去重）；retention payload 合入后须扫全部引用再删。
- canonical 清零 Trace/SID 改变对象 hash：已 shadow/on 的旧对象不复用，读端双兼容不受影响。
