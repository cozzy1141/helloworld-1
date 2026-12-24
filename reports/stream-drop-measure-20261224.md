STREAM-DROP-MEASURE-DONE

# STREAM-DROP 真损失量测（PLAN §1.1 spawn 根治 C 路，2026-12-24）

本地实现，未 SSH 控制面、未派 session、未 push/merge（主协调统一合 beta）。
副本：`cp -a ~/workspace/tmp-capsfix/bridge ~/workspace/tmp-spawn11-c/bridge`；
`GOCACHE/GOPATH/GOTMPDIR` 均在 `~/workspace/tmp-spawn11-c/` 下
（gocache/gopath 以硬链接从 tmp-capsfix 种子，避免冷编译；go1.27.5，
`GOPROXY=off GOFLAGS=-p=2`）。

## 缺口与改法

审计结论：根因修复大部已落地（FIN+分类、keepalive、drain），残余是量测
缺口——`StreamDropStats` 只有 total/by_class/log_suppressed/last_at，
无法按 backend 归因、无 bytes_down，良性排空 RST 与真截断同计数。

最小改（分类/抑制语义零改动；fencing/caps/zstd/dash 文件零触碰）：

- `internal/relay/relay.go`
  - `StreamDropStats` 加 `ByBackend map[string]uint64 json:"by_backend,omitempty"`、
    `BytesDown uint64 json:"bytes_down"`（不带 omitempty：字段缺失=旧端
    未升级，0=新端实测为零）。
  - Server 加 `streamDropBackends sync.Map`、`streamDropBytesDown atomic.Uint64`；
    快照抽 `counterMapSnapshot` 供 by_class/by_backend 共用。
  - `noteStreamDrop(class, backend string, downBytes int64)`；三调用点
    （DoneReason 分支、st.Done 分支、half-open-timeout）传现成 `name` 与
    下行 `n`（执行端->控制面 copyBuf 返回值）。
  - 语义：`bytes_down` 是被杀流 drop 前**已下行**字节之和，不是丢失字节
    （未送达量 relay 无从得知）。合看 by_class/by_backend：大 bytes_down
    的 remote-rst 多为排空收尾，小 bytes_down 的 tunnel-closed/
    half-open-timeout 才是真截断。per-backend 只拆计数、不拆字节。
- `internal/relayctl/relayctl.go`：同形镜像两字段（JSON 形状一致）。
- `cmd/bridge/relaygroups.go`（任务书未列、登记面必需）：relay->relayctl
  是手工拷贝，不补 `ByBackend: copyUint64Map(sd.ByBackend)` /
  `BytesDown: sd.BytesDown` 两行，relay-status.json 与 dash 仍拿不到
  新字段（只有 /v1/stats 有）。这是全仓唯一的 StreamDropStats 拷贝点
  （grep ByClass 核实）。
- 测试调用点随签名更新：`relay_stream_drop_class_test.go`（主断言）、
  `relay_backtest1433_test.go`、`relay_closefin_test.go`（各一处传
  `"agent", 0`）；`relayctl_test.go` 往返加 by_backend/bytes_down 断言。

## 登记面

| 面 | 路径 | 新字段 |
|---|---|---|
| relay `/v1/stats` | `StatsView.StreamDrops`（relay.go handleStats） | by_backend、bytes_down |
| relay-status.json | cmd/bridge/relaygroups.go 手工拷贝 -> relayctl.StreamDropStats | 同上 |
| dash | `internal/dash/relay.go:56` 指针透传，未改 | 自动携带（relayctl 结构序列化） |

兼容：旧 relayctl/dash 读新 status 文件时未知字段被忽略，无害；新端读
旧 status 文件时 bytes_down 缺失在 Go 结构里落 0、dash 再透出为 0，
「缺失 vs 实测零」的区分只在 relay 原始 /v1/stats 与 status 文件原文
层成立（BytesDown 按任务书为 uint64 非指针）。

## fail-first 红（断言先行，日志 ~/workspace/tmp-spawn11-c/red.log）

先扩 `TestStreamDropStatsSnapshotAndStatsEndpoint`：原始 JSON 断言
`stream_drops` 含 by_backend 与 bytes_down、by_backend={agent:2,
colab-g:1} 分开计数、bytes_down=390（100+250+40）。实现前跑：

```
go test ./internal/relay/ -run 'TestStreamDropStatsSnapshotAndStatsEndpoint' -count=1 -v
relay_stream_drop_class_test.go:182: stream_drops 缺 by_backend:
  {..."stream_drops":{"total":3,"by_class":{"remote-rst":2,"tunnel-closed":1},
   "log_suppressed":1,"last_at":1798106924},...}
--- FAIL: TestStreamDropStatsSnapshotAndStatsEndpoint (0.09s)
rc=1
```

断言红（非编译红）：旧 JSON 确无 by_backend/bytes_down。实现后仅把
noteStreamDrop 调用点补上 backend/bytes 参数，断言未改。

## 绿 / 冒烟（日志 green.log、green2.log）

```
go test ./internal/relay/ -run 'TestStreamDrop' -count=1 -v   # smoke_rc=0
  11/11 PASS（含 ClassMapping、FINCapability、LocalOverflowNeverSuppressed、
  StatsSnapshotAndStatsEndpoint、NormalCompletionIsGracefulClose、
  TunnelClosedPerStream、HalfOpenUpWaitTimeout、NilErrRateLimited、
  RealErrNeverSuppressed、PerBackendIndependent、ConcurrentNoLostCount）
  ok internal/relay 0.992s
go vet ./internal/relay/ ./internal/relayctl/                 # vet_rc=0
go vet ./cmd/bridge/                                          # vet_cmd_rc=0
go test ./internal/relay/ ./internal/relayctl/ -count=1        # full_rc=0
  ok internal/relay 14.222s
  ok internal/relayctl 5.324s
```

注：首轮 vet 因多路并发把 /tmp tmpfs（512M）打满报
`no space left on device`（环境失败、非代码），改
`GOTMPDIR=~/workspace/tmp-spawn11-c/gotmp` 重跑三处 vet 均 rc=0。

与基线副本 diff 恰 7 个文件（+本报告）：
cmd/bridge/relaygroups.go、internal/relay/relay.go、
internal/relay/relay_stream_drop_class_test.go、
internal/relay/relay_backtest1433_test.go、
internal/relay/relay_closefin_test.go、internal/relayctl/relayctl.go、
internal/relayctl/relayctl_test.go。gofmt 已跑。

## PLAN 两行（合并后可标注）

- [x] STREAM-DROP 量测代码已合：stream_drops.by_backend + bytes_down
  进 /v1/stats、relay-status.json、dash 透传（本报告 STREAM-DROP-MEASURE-DONE）。
- [ ] 残余：旧端（未升级 relay 二进制）不透出 by_backend/bytes_down，
  随滚动升级收敛；判读时 bytes_down 缺失=旧端、勿当 0，升级后以
  by_class×by_backend×bytes_down 分辨良性排空 RST 与真截断。
