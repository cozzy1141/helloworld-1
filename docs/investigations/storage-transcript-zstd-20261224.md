# storage transcript-zstd（8582 本地 successor，S1 未合并）

背景：acp-transcripts 1.1G/569 明文 .jsonl，增速约 733MB/日；8370 zstd
只走归档/同步路。目标：落盘格式级压缩，不依靠 retention。

## 格式决策

`<id>.jsonl.zst` = 标准 zstd 多 frame 追加写，每批一个独立 frame 并
Sync 后返回（`transcriptz.AppendWriter`）。选标准帧而非 BRTZ1 私有帧：
codeg/keeper 等仓外读端可用任何 zstd 库流式解压；BRTZ1（sessionfile
同步路）被 `transcriptz.OpenTranscript` 嗅探兼容读。frame 追加使
size/mtime 随每批写入增长，既有 bytes 增长 + mtime 新鲜 + 尾事件判活
语义不被压缩破坏；写端契约：按批 flush 成 frame，禁止攒大缓冲。

双读优先级（以 `<id>.jsonl` 基名调用）：`.jsonl.zst`（活跃新格式）>
`.jsonl`（存量明文）> `.jsonl.gz`（已结算归档，永不判活）。

## 读端清单逐个结论

| 读端 | 改动 |
|---|---|
| internal/dispatch InspectTranscript（收据/复用校验） | openTranscript 改走 transcriptz.OpenTranscript，zst 透明，Compressed=true，行数/turns/tail hash 与明文一致（测试） |
| cmd/bridge agent liveFromTranscripts/lastTranscriptKind | ParseName 认 .jsonl.zst 活跃、.gz 不判活；同 id 双格式只认 zst；尾读 TailBytes |
| internal/dash scanTranscriptSessions/transcriptTailKind | 同上；双格式明文计 Deduped 跳过 |
| internal/lanequeue settle transcriptPath 索引/InspectTranscriptTail | 索引认 zst 且 zst 优先于明文；尾读 TailBytes（max 为解压后口径） |
| internal/lanelledger findTranscript/indexTranscripts | 认 zst，rank zst>明文>gz；尾判定经 lanequeue 已兼容 |
| internal/sched zombieTranscriptPath | 先找 .jsonl.zst 再明文，gz 不参与 |
| cmd/acp-remote findTranscript | glob 顺序 zst>明文>gz；内容经 dispatch 透明读 |
| cmd/bridge transcript 归档扫描 | .jsonl.zst 计 already-compressed 跳过，不再 gz 归档 |
| internal/keepersnap collectTranscripts | 全 regular file stat 无后缀过滤，天然兼容，无改动 |
| cmd/bridge agent lastUsed | mtime-only，格式无关，无改动 |

仓外读端（keeper 脚本/codeg 本体）不在本仓：keeper 转录 bytes 双快照
判活对 .jsonl.zst 仍成立（size 增长），但尾事件解析需 keeper 侧改
zstd 解压——部署认领面，未在本包内。

## 写端缺口（诚实边界）

acp-transcripts 活跃文件由 codeg 写，不在本仓。本包提供写端原语
AppendWriter + 全部 bridge 读端兼容；codeg 写端切换（新 session 直接
写 .jsonl.zst）与存量明文迁移不在本包，属部署后认领。读端先行上线
后写端切换才安全（双读已备）。

## 大 tool-result 内容寻址 blob（设计，未实现）

设计：tool-result 超阈值（沿 transcriptz.TruncateConfig 口径）抽到
`blobs/<sha256>.zst` 内容寻址存储，转录行内留
`{"blob":"sha256:...","bytes":N}` 引用；读端按需物化。夹具验证
复用既有 truncate.go 的 artifact 抽取路径。本路不改格式，避免与
frame 落盘冲突；待写端切换后单独一包。

## 验收（冻结 Then）

- 1000 行夹具分批写 .jsonl.zst，解压逐行一致；夹具体积比
  raw=84782 stored=3145 ratio=0.037（重复文本夹具，非生产估计；
  生产估计见结构报告约 1.1G→150M）。
- 判活等价：明文/zst 同事件流，增长判定与尾 kind 与 live 结论一致，
  turn_end/usage-only/stale 均不判活。
- 尾 frame 撕裂容忍读返回完整前缀；严格读（收据）报错不掩盖损坏。
- 旧明文与 .gz 归档读端回归过（既有 gzip 透明测试 + 新增 zst 测试）。

状态 S1 本地绿，未合并、未部署、未启用；S7 判据 = 写端切换后
transcripts 稳态体积与增速实测。
