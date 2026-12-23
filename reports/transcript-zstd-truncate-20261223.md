# transcript zstd + tool_call_update truncation

- 分支：`feat/transcript-zstd-truncate-20261223`
- Marker：`TRANSCRIPT-ZSTD-TRUNCATE-20261223-DONE`
- Gate0：hostname=`98776761b9b4`（会话中途从 `feb62a9b8113` 迁移），`/work` 存在；不是 `hcss-ecs-47d5`，非 BLOCKED。
- 远端：配置的 fetch 源是 `https://github.com/stickland1101/bridge.git`（直连）；pushurl 是 cred broker。`git remote -v` 显示的 broker fetch URL 只是本机全局 `url.*.insteadOf` 的绕行展示，不是写死的 origin：
  - `git config --get remote.origin.url` → `https://github.com/stickland1101/bridge.git`
  - `git config --get remote.origin.pushurl` → `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`
  - 任务给的 pushurl 缺 owner 段（`.../github/bridge.git`），实测 receive-pack 返回 HTTP 400；补成 `.../github/stickland1101/bridge.git` 后 push 成功，ref_allow 未变。

## 前置调查（复用，不重做）

- 复用 `internal/sessionfile` 的增量骨架：`Puller` + `ReadFrom(offset)` + `/v1/fs/file?offset=`，本来就不是 rsync 滚动校验。
- codeg 转录在 `~/.local/share/codeg/acp-transcripts/<pool>/<external_id>.jsonl`，append-only JSONL，`tool_call_update` 形如 `{"k":"update","p":{"sessionUpdate":"tool_call_update",...}}`，以 `turn_end` 结算；归档为 `.jsonl.gz`。
- `cmd/acp-remote/session_sync.go` 每 20s（以及 turn_end/重连后）拉一次；`internal/lanequeue/settle.go` 用 bounded tail 做结算判断。
- 在 `docs/investigations` 与相关分支检索 8279/8336/8339：没有可复用的前置结论，因此按现有代码路径实现。

## 实现

### 1. append-only zstd 日志（`internal/transcriptz/log.go`）

不是重写整份 `.zst`，而是每次追加一个独立 zstd frame：

```text
magic "BRTZ1\n"
[u32 header len][header JSON][zstd frame]
...
```

- header 带 `seq/off/raw/zst/raw_sha256/prev`；frame hash = `sha256(header || payload)`，`prev` 串成 hash 链。
- 只追加 EOF，不 seek 回写；没有滚动校验。
- `ReadFrom(offset, max)` 支持 offset 增量解压，并逐帧校验链和原始 sha256。
- `Open` 前扫全链，遇到崩溃留下的半帧只截断尾部；完整帧被篡改则报错，不静默返回错误内容。
- `<path>.head` 记录链头，缺失时由日志重建。
- `Materialize` 原子写出可读明文；`Verify` 返回帧数、原始字节、落盘字节和压缩比。

### 2. tool_call_update 截断/去重（`internal/transcriptz/truncate.go`）

- 只处理工具记录（ACP `p/update/params.update.sessionUpdate=tool_call_update`、pi `toolResult`）。
- 超过 `MaxBytes`（默认 8 KiB）的文本字段（`text/data/output/stdout/stderr/delta/...`）替换为 head/tail + `sha256` + `artifact:<sha>` 引用；完整原文 zstd 存到 artifact 目录。
- 同一 tool 的增长输出：先验证新文本以旧文本为前缀（从 artifact 读回，不在内存保留全文），再只存后缀 delta。
- 完全重复的输出：只存 `bridge-repeat` 引用。
- 含 `-DONE`/`MARKER`/`SMOKE` 的行或文本原样保留，不截断。
- 非工具行、非法 JSON 行原样透传。

### 3. Puller 接入（`internal/sessionfile/sync.go`）

- 新增可选 `Zstd` 模式：`LocalPath+".zst"` 为权威日志，`<path>.zst.source` 记录 remote offset/stored offset/cursor，重启后从正确 offset 续拉。
- 每轮只把新增 chunk 处理后 `Append`；不重写历史。
- `KeepPlaintext` 可选地把解压后的可读视图写回 `LocalPath`，兼容仍直接读明文的消费者。
- `Reset` 在压缩日志已存在时会被拒绝，避免把重拉内容重复追加；需要换 `ZstdPath`。
- `ForPush` 在明文缺失时从压缩日志读取。

### 4. acp-remote 开关

`cmd/acp-remote/session_sync.go` 新增 opt-in：

- `BRIDGE_TRANSCRIPT_ZSTD=1` 启用压缩日志；
- `BRIDGE_TRANSCRIPT_PLAINTEXT=0` 才丢弃明文视图（默认保留，兼容旧消费者）；
- artifact 目录为会话文件同级的 `artifacts/`。

默认全关，现有部署行为不变。

## Fail-first 证据

`scripts/acceptance/transcript-zstd-truncate-20261223/run.sh` 先跑 baseline，必须非零退出：

```text
mode=baseline lanes=20 raw_bytes=915411 stored_bytes=915411 ratio=1.0000 tool_bytes=817359 tool_share=0.893
mode=baseline steady_state=0.8730 MiB/min threshold=0.1000 (sample: one simulated minute)
probe baseline: plaintext transcript surface is full-size (ratio=1.00, tool_share=0.89); expected failure
baseline rc=1 (expected non-zero)
```

这证明当前转录面是明文全量（stored/raw=1.0），且 tool_call_update 占 89.3%。实现未完成时 optimized 模式同样非零退出；实现后同一脚本转绿。

## 验收结果（同一脚本，20 路，60s 实测窗）

```text
mode=optimized lanes=20 raw_bytes=915411 stored_bytes=53071 ratio=0.0580 stored_raw=503865 tool_share=0.893 tool_in=817359 tool_out=405813
mode=optimized sample_rate=0.0506 MiB/min threshold=0.1000 (sample: one simulated minute)
mode=optimized measured_window=0.0647 MiB/min threshold=0.1000 window=1m0s raw_bytes=910151
mode=optimized settlement_readability=ok lanes=20 markers=20 smoke=1
ACCEPTANCE-GREEN
```

- 20 路稳态：样本推算 `0.0506 MiB/min`，实测窗 `0.0647 MiB/min`，均 < `0.1 MiB/min`。
- 落盘压缩比：`0.0580`（约 0.06）。
- 结算可读性：对每路 baseline 明文和 optimized 解压明文调用 `lanequeue.InspectTranscriptTail`，比较 kind/turn_end/stopReason/hasTool/textAfterTool/silent/normal，20 路全部一致。
- marker 20 条、smoke 1 条原文保留。

## 真冒烟（不是 unit/build）

```text
$ cd /tmp/bridge-tz && ./scripts/acceptance/transcript-zstd-truncate-20261223/run.sh
...
ACCEPTANCE-GREEN
rc=0
```

该命令是真实可执行程序，跑通压缩日志、截断、解压、hash 链校验和结算尾解析。辅助验证（不作为真冒烟）：

```text
$ go test ./internal/transcriptz ./internal/sessionfile -count=1
ok  github.com/stickland1101/bridge/internal/transcriptz
ok  github.com/stickland1101/bridge/internal/sessionfile
$ go test ./cmd/acp-remote -count=1
ok  github.com/stickland1101/bridge/cmd/acp-remote  133.708s
```

## 登记面清单

- **registry**：无。没有新增命令、工具或 MCP 注册项。
- **env**：有。新增 `BRIDGE_TRANSCRIPT_ZSTD`（默认关）和 `BRIDGE_TRANSCRIPT_PLAINTEXT`（默认保留明文）；只影响 acp-remote 的会话同步路径。
- **双写**：有。`<id>.jsonl.zst` 是权威日志；`<id>.jsonl` 在 `KeepPlaintext` 时为解压视图；`<id>.jsonl.zst.source` 是 offset 索引；artifact 另有 `<sha>.zst`/`<sha>.json`。压缩模式默认不写明文视图（acp-remote 默认保留）。
- **冲突**：Zstd 模式按 offset 追加，不走 `MergeJSONL` 的分叉/session-id 冲突判定；`Reset` 在已有压缩日志时被拒绝。明文模式保持原合并逻辑。
- **schema**：有。新增 `BRTZ1` frame 容器、`.head`、`.source`、artifact 元数据；都是内部格式，未改现有 JSONL 行 schema。

## 新问题

1. `BRIDGE_TRANSCRIPT_PLAINTEXT=0` 时，仍直接 `os.ReadFile(LocalPath)` 的消费者会看不到新内容；需要迁移到 `sessionfile` 的透明读取（或保持默认的明文视图）。
2. Zstd 模式没有复用 `MergeJSONL` 的分叉检测：如果远端不是 append-only 而是被重写，offset 续拉可能把尾部当成新增。建议后续在 source 索引里带远端 generation/inode 或前缀 hash，发现重写时显式重建。
3. 短实测窗里 frame header 开销占比高（每帧约 220B）；生产 20s 拉取一次可忽略，但验收窗太短会偏高，因此脚本使用 60s 窗口。
4. `Reset` 在压缩模式下不是透明操作；调用方需要换新的 `ZstdPath` 或先归档旧日志。

TRANSCRIPT-ZSTD-TRUNCATE-20261223-DONE
