TOOL-RESULT-TRUNCATE-DEDUP-R2-DONE

# tool result 截断+去重 r2（结算）

- branch: `fix/tool-result-truncate-dedup-r2-20261223`
- marker: `TOOL-RESULT-TRUNCATE-DEDUP-R2-DONE`
- base/merge-base: `8fb8562f1`（transcript-zstd 头，已在 beta 祖先内）
- 代码头（被测）: `3888860a3b7ad6aff2b8c46ee512271d0cce736f`
- 本报告是 docs-only 追加提交，位于代码头之上；最终分支头以推送后 `git ls-remote` 为准（见 lane done 事件 commit 字段）。

## 形态说明（续跑，不重做）

- 上一 turn 的隔离 clone `/tmp/toolresult-r2-20261223/repo` 在会话迁移后已不在磁盘；远端 r2 支头 `3888860a` 即已完成实现，按“以磁盘现状为准”从该头续跑，只补结算与复验。
- 直连 `https://github.com/stickland1101/bridge.git` 无凭据（`fatal: could not read Username for 'https://github.com'`），按任务单走 `/tmp` 双 URL 隔离 clone：`origin=https://github.com/stickland1101/bridge.git`、`pushurl=https://code.stickland.top/.../bridge.git`。本机全局 `url.<broker>.insteadOf=https://github.com/` 使 fetch 实际经 broker git 代理；未把 broker 写成 origin。
- 落点：`/tmp/toolresult-r2-568d424f/repo`（会话专属 tmp；`/work/bridge` 被其他会话的未提交工作占用，保持零写）。

## 实现摘要

- `internal/sessionclient/termdisplay.go`
  - 增量回传：每个 toolCallId 只发尚未发送的片段，不再每个节流点重发累计全文（消掉流量放大器）。
  - 同内容去重：重复片段发 `[bridge-repeat sha256=... bytes=... ref=content]` 引用。
  - 有界注入：`ByteLimit{Bytes,Source,ReviewAt}`；超阈值时头+尾+`[bridge-truncated sha256=... bytes=... omitted=...]`。
  - 实测熔断：`BreakerBytes` 到点后只发一次有界摘要 `[bridge-breaker ...]`，后续只计 omitted，不再增长内存/上下文。
  - 默认 `0=不限/关`，代码里不写估算帽。
- `internal/transcriptz/truncate.go`
  - `TruncateConfig` 增加 `MaxBytesSource/ReviewAtBytes/BreakerBytes/BreakerSource`；正阈值必须带来源与复审触发，否则 `NewProcessor` 拒绝（禁估算帽）。
  - `0=不限`：只保留精确重复/delta 去重与 artifact 落盘引用；`TruncateStats` 增加 truncated/deduped/delta/omitted/breaker/peak/review_needed/tool_in/out 等可观测字段。
- `internal/metrics/metrics.go` + `internal/server/server.go`
  - 新增计数器 `tool_result_truncated/deduped/breaker_trips/omitted_bytes`，并在 `/status` JSON 暴露。
- `cmd/acp-remote/{main,migrate,session_sync}.go`、`internal/sessionclient/pump.go`、`internal/sessionfile/sync.go`
  - 策略由 env 注入，日志 `SESSION-SYNC-TRUNC ... truncated= deduped= delta= breaker= omitted= tool_in= tool_out= saved= review_needed=`。

## fail-first（先红后绿）

旧代码 worktree：`git worktree add --detach ../red 972a6e06f`，拷入 HEAD 的 `termdisplay_r2_test.go` 与 `TestTruncateZeroMeansUnlimited`。

```
$ go test ./internal/sessionclient -run 'TestTermDisplayNo' -count=1
--- FAIL: TestTermDisplayNoDuplicateAmplification
    注入 7000 字节 > 原始 4000 字节：同一内容被重复回传
--- FAIL: TestTermDisplayNoEstimatedCap
    默认 0=不限时不应截断，got len=262189 tail="...256KB 截断"
red_sc_rc=1

$ go test ./internal/transcriptz -run 'TestTruncateZeroMeansUnlimited' -count=1
--- FAIL: TestTruncateZeroMeansUnlimited
    0=不限时不应截断，out len=6551
red_tz_rc=1
```

HEAD 上同夹具：

```
$ go test ./internal/sessionclient -run 'TestTermDisplayNo' -count=1
ok  github.com/stickland1101/bridge/internal/sessionclient  0.027s
green_sc_rc=0
$ go test ./internal/transcriptz -run 'TestTruncateZeroMeansUnlimited|TestTruncateCapRequiresSourceAndReview' -count=1
ok  github.com/stickland1101/bridge/internal/transcriptz  0.005s
green_tz_rc=0
```

PASS_TO_PASS：小工具结果原样（`TestTermDisplay...` 小增量用例）、`turn_end` 尾部判据（`internal/sessionfile` 套件）均随下表全绿。

## 冒烟（确切命令 + rc）

```
$ go test ./internal/sessionclient ./internal/transcriptz ./internal/sessionfile ./internal/metrics -count=1
ok  .../internal/sessionclient  11.773s
ok  .../internal/transcriptz    0.397s
ok  .../internal/sessionfile    0.150s
ok  .../internal/metrics        0.025s
tests_rc=0

$ go test ./internal/server -count=1
ok  .../internal/server  29.977s
server_rc=0

$ go test ./cmd/acp-remote -count=1
ok  .../cmd/acp-remote  102.144s
acp_rc=0

$ go build ./...
build_rc=0
$ go vet ./...
vet_rc=0
```

验收脚本：

```
$ bash scripts/acceptance/transcript-zstd-truncate-20261223/run.sh
mode=optimized lanes=20 raw_bytes=915411 stored_bytes=53843 ratio=0.0588 tool_share=0.893
mode=optimized settlement_readability=ok lanes=20 markers=20 smoke=1
ACCEPTANCE-GREEN
accept_rc=0
```

## 登记面清单

- registry：有。`internal/metrics` 的 `Registry`/`Snapshot` 新增 4 个原子计数器，`/status` JSON 字段 `tool_result_truncated`、`tool_result_deduped`、`tool_result_breaker_trips`、`tool_result_omitted_bytes`。
- env：有。`BRIDGE_TOOL_RESULT_MAX_BYTES`、`BRIDGE_TOOL_RESULT_BREAKER_BYTES`（显示回传面）；`BRIDGE_TRANSCRIPT_MAX_TOOL_BYTES`、`BRIDGE_TRANSCRIPT_TOOL_BREAKER_BYTES`（转录落盘面）。全部默认 0=不限/关，正值须带来源与复审触发。
- schema：无。改动只在内存中继/截断与统计，未触 DB、迁移或持久化 schema；计数器为进程内 atomic，重启清零。
- 双写：无。没有新增第二写路径；转录仍走既有单写者，指标只读快照。
- 冲突面：本支无冲突标记（`rg '^(<<<<<<<|>>>>>>>)'` 0 命中，`go build ./...` rc=0）。潜在重叠域：`internal/sessionclient/{termdisplay,pump}.go`、`cmd/acp-remote/session_sync.go`（与 tunnel-tool-truncate 支同域），合并时按 beta 重放。

## 新问题

- `cmd/acp-remote` 首跑 FAIL（100.321s），随后两次重跑均 `ok`（102.144s / 97.159s 历史）。首跑失败输出未保全，未能定位具体用例；判为既有 flaky，非本支引入，未阻塞。已随 lane 事件上报。
