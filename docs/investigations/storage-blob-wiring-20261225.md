# storage blob 接线（session-git capture/restore）2026-12-25

- 范围：只做 session-git capture 写入抽 blob + 读端 Expand 双兼容。
  codeg 转录写入抽取、ACP wire have/want 不在本包，见交付 REPORT 认领单。
- flag `BRIDGE_SESSION_GIT_BLOB_CAS` 默认 off（未知值回 off）；shadow 只打
  `SESSION-GIT-BLOB-SHADOW` 账行不写 CAS 不改落盘；on 时大字符串字段
  （≥8KiB，blobcas.ExtractThreshold）抽进全局 CAS `<session-git>/blob-cas`
  （与 v3 objects/ 并列、跨 session 物理一份），快照只留
  `{"$blob":"sha256:<hex>","bytes":N}`。
- 写入两路都覆盖：dedup-zstd on 时 canonical payload 抽取后再哈希入 v3
  对象（snapshotRef 新增 `blob:true` 标记）；dedup off/shadow 时 legacy
  落盘前抽取，抽取失败回退内联。读端 latestControlPlaneSnapshot 见
  marker 即 Expand（不看 flag），旧内联/v3 无 blob 快照原样读；blob 缺失
  跳过该候选退更旧快照。restore 消费同一 gitSnapshot，无需改。
- 启用：snapshotBlobCanaryCheck 全绿 → shadow 一窗 → 翻 on。blob 孤儿
  回收归 retention 标记 + blobcas.Sweep，writer 不删。
