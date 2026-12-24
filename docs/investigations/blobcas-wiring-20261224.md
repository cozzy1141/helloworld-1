# blob-cas 四件接线（2026-12-24，§2.3，术语 session）

blobcas 纯库已合 beta（S3）但零接线无 flag；本包按启用认领单四件接线，
shadow 默认关、flag 门控，landing != deploy != enable。

## Flag
- `BRIDGE_BLOB_CAS=off|shadow|on`（默认 off，未知值回 off）
- `BRIDGE_BLOB_CAS_ROOT=<store root>`（shadow/on 必填，缺失 fail-closed 报错；
  root 不得在 session-git 目录/worktree 内）
- `BRIDGE_BLOB_CAS_SWEEP=on` 才真删（默认 dry-run，与写开关分离）

## 四件
1. 转录：sessionfile.Puller append 前 ExtractTranscript；读端
   （续写恢复/KeepPlaintext 明文视图/ForPush）ExpandTranscript；
   ExpandZstdTranscript 先解 zstd 再展开。构造点 session_sync 按 env 注入。
2. session-git：writeGitSnapshot legacy+dedup 两路 ExtractSnapshot；
   latestControlPlaneSnapshot 读回 ExpandSnapshot（失败跳候选不误恢复）。
3. ACP/relay wire：blobcaswire.EncodePayload/ResolvePayload +
   relay.Server.EncodeBlobPayload/ResolveBlobPayload/BlobHas
   （Config.BlobCAS nil=恒内联零线变；流级协商待 canary 后续）。
4. retention：MarkFromBytes/MarkFromFiles 扫 $blob 引用 + Sweep
   （dry-run 默认、空标记真删硬拒）；CLI `bridge blobcas sweep -mark-file ...`。

读端在 mode=off+root 已配时仍可 Expand（canary 先开读端/回滚双兼容）；
有 $blob 标记但无 root 时显式报错，绝不静默透传标记。

## 启用顺序（认领单硬门）
④标记面先行或与①②同批 → Sweep dry-run 一轮真行 → 单 session canary
①读端 → 写端 on → ②③单执行端 → 真删开 SWEEP。S7 判据见认领单
enable-claims-20261224-2118.md §1（双快照 $blob 计数/manifest 增长/
restore sha 对账/dry-run 报告/增速基线）。
