# cred traffic bytes S0（fetch/push 字节埋点 + 按仓/lane 聚合）

- Lane: `fix/cred-traffic-bytes-s0-20261222`
- Marker: `CRED-TRAFFIC-BYTES-S0-DONE`
- Base: `main` @ `5460d015`（Merge pull request #63 from stickland1101/beta）
- Checkpoint: `8aec55bb`（feat(credevents,credbroker): account git fetch/push bytes at relay choke point）
- 状态: **已结算待合**（只推 fix 支；合并后才算完成）
- 远端: `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`（经 broker/insteadOf，无匿名直连 GitHub 私仓）

## Gate0

| 条件 | 证据 | 结果 |
|---|---|---|
| 租约宿主 | `hostname` = `85f8c0c22a7e`；仅作线索，结合下述正面条件 | 通过 |
| `/work/bridge` 是 git 仓 | `git rev-parse --show-toplevel` → `/work/bridge` | 通过 |
| remote 经 insteadOf 指向 broker | `origin` 为 `code.stickland.top/.../github/stickland1101/bridge.git`；`git config --get-regexp 'url\..*\.insteadof'` 含 `https://github.com/`、`git@github.com:`、`https://cnb.cool/`、`git@cnb.cool:` 四条 rewrite | 通过 |
| `df >= 20G` | `/work` overlay `108G`，可用 `106G` | 通过 |

隔离：`/work/bridge-credbytes-7fb732db`（唯一后缀）；会话 `/tmp` 子目录 `/tmp/credbytes-s0-DbRTN6`；未使用共享 checkout。会话迁移后旧隔离目录被 `.bridge-preserve` 替代，从 broker 重新 clone 并 checkout 已推 fix 支恢复，未重做实现。

## 口径与设计

- **唯一咽喉**：`internal/credbroker/gitrelay.go` 的 `GitRelay.ServeHTTP`。所有 fetch/push HTTP exchange（info/refs、upload-pack、receive-pack、错误/拒绝响应）都经过这里；在入口包一层 request body counter 和 response writer counter。
- `bytes_in`：git 客户端请求体（HTTP body，wire bytes）。
- `bytes_out`：返回给 git 客户端的响应体（HTTP body，wire bytes），即**下行基线**。
- 授权 allow/deny 行保持原样、fail-closed、写在前；传输结束后追加一行 `event=traffic.git` 携带字节与 repo/lane/op/entry/status。聚合只统计 `traffic.git`，不会把授权行重复计入。
- `DenialStats` 显式排除 `traffic.git`，拒绝分布总量与埋点前一致。

## 登记面清单

| 面 | 位置 | 变更 |
|---|---|---|
| DB schema | `internal/credevents/schema.go` | `CredSchemaVersion=4`；`cred_events` 增加 `bytes_in/bytes_out`（INTEGER NOT NULL DEFAULT 0）；索引 `(event,repo,ts)`、`(event,lane_id,ts)` |
| 事件模型 | `internal/credevents/schema.go`、`internal/credbroker/audit.go` | `Event`/`credbroker.Event` 增加 `bytes_in/bytes_out` JSON 字段 |
| 审计适配 | `internal/credevents/secret_adapter.go` | broker Event → cred_events 映射字节 |
| 数据面埋点 | `internal/credbroker/gitrelay.go` | `ServeHTTP` 单点计数；传输后写 `traffic.git` |
| 聚合查询 | `internal/credevents/stats.go` | `TrafficStatsFor`、`TrafficQuery`、`TrafficStats`、`TrafficBucket`、`EmptyTrafficStats` |
| CLI | `cmd/bridge/db.go` | 新增 `bridge db cred-traffic`（`-lane/-repo/-entry/-op/-since-ms/-until-ms/-limit/-json`） |
| 测试 | `internal/credevents/{query,store}_test.go`、`internal/credbroker/gitrelay_test.go` | v4 升级、bytes 往返/负数拒绝、repo/lane 聚合、真实 git fetch/push e2e |
| 未改 | dash HTTP API、环境变量、配置、部署清单 | 无新增 dash endpoint；CLI 与库 API 即可消费 |

## 先失败夹具

实现前：

```
$ go test ./internal/credevents -run 'TestTrafficStatsByRepoAndLane|TestEventBytesRoundTripAndValidation' -count=1
internal/credevents/query_test.go:310:49: unknown field BytesIn in struct literal of type Event
internal/credevents/query_test.go:333:28: undefined: TrafficBucket
FAIL	github.com/stickland1101/bridge/internal/credevents [build failed]
rc=1

$ go test ./internal/credbroker -run TestE2EGitTrafficBytesAudited -count=1
internal/credbroker/gitrelay_test.go:498:9: ev.BytesOut undefined (type Event has no field or method BytesOut)
FAIL	github.com/stickland1101/bridge/internal/credbroker [build failed]
rc=1
```

实现后：

```
$ go test ./internal/credevents -run 'TestTrafficStatsByRepoAndLane|TestEventBytesRoundTripAndValidation|TestOpenUpgradesV3SchemaWithBytesColumns' -count=1 -v
=== RUN   TestEventBytesRoundTripAndValidation
--- PASS: TestEventBytesRoundTripAndValidation (0.08s)
=== RUN   TestTrafficStatsByRepoAndLane
--- PASS: TestTrafficStatsByRepoAndLane (0.08s)
=== RUN   TestOpenUpgradesV3SchemaWithBytesColumns
--- PASS: TestOpenUpgradesV3SchemaWithBytesColumns (0.56s)
PASS
ok  	github.com/stickland1101/bridge/internal/credevents	0.736s
rc=0
```

## 验收

| 命令 | 结果 |
|---|---|
| `go build ./...` | `build_rc=0` |
| `go vet ./...` | `vet_rc=0` |
| `go test ./internal/credevents ./internal/credbroker ./cmd/bridge -count=1` | `ok credevents 2.112s`；`ok credbroker 137.733s`；`ok cmd/bridge 123.040s`；`rc=0` |
| `go test ./internal/dash -count=1` | `ok github.com/stickland1101/bridge/internal/dash 28.404s`；`rc=0` |

说明：一次 dash 全量运行中 `TestTwoPassiveDashboardsLeaveStateUntouched` 失败（relay_agents=Stale 导致对账降级）；单测重跑 `ok 5.098s`，随后 dash 全量重跑 `ok 28.404s`。与本 lane 改动无关，见“新问题”。

## 冒烟

### 模块 1：真实 git fetch/push 经 relay（关键路径）

确切命令：

```
go test ./internal/credbroker -run TestE2EGitTrafficBytesAudited -count=1 -v
```

结果原文：

```
=== RUN   TestE2EGitTrafficBytesAudited
--- PASS: TestE2EGitTrafficBytesAudited (1.27s)
PASS
ok  	github.com/stickland1101/bridge/internal/credbroker	1.294s
rc=0
```

该用例真实启动 `git-http-backend` 上游、真实 clone/fetch/push，并断言 `traffic.git` 行带 `owner/demo.git`、`lane-e2e`、fetch/push op、非零下行字节及 push 上行 pack 字节。

### 模块 2：`bridge db cred-traffic` CLI（真实二进制 + 真 DB）

准备：临时 Go 程序调用 `credevents.Open`/`AppendEvent` 写入 3 条 traffic 行 + 1 条 use.git 行（后者不应计入），随后删除该临时程序。

```
$ <tmp>/bridge db cred-traffic -db <tmp>/smoke.db -json
{
  "db_path": "/tmp/credbytes-s0-DbRTN6/smoke.db",
  "missing_db": false,
  "ok": true,
  "traffic": {
    "since_ms": 0,
    "requests": 3,
    "bytes_in": 450,
    "bytes_out": 1530,
    "by_repo": [
      {"key": "acme/repo", "requests": 2, "bytes_in": 150, "bytes_out": 1500},
      {"key": "acme/other", "requests": 1, "bytes_in": 300, "bytes_out": 30}
    ],
    "by_lane": [
      {"key": "lane-a", "requests": 2, "bytes_in": 150, "bytes_out": 1500},
      {"key": "lane-b", "requests": 1, "bytes_in": 300, "bytes_out": 30}
    ]
  }
}
json_rc=0
```

```
$ <tmp>/bridge db cred-traffic -db <tmp>/smoke.db -repo acme/repo -lane lane-a
db: /tmp/credbytes-s0-DbRTN6/smoke.db since=0 until=0
requests=2 bytes_in=150 bytes_out=1500
by_repo acme/repo requests=2 bytes_in=150 bytes_out=1500
by_lane lane-a requests=2 bytes_in=150 bytes_out=1500
text_rc=0
```

```
$ <tmp>/bridge db cred-traffic -db <tmp>/smoke.db -op push -json | python3 -c '...'
requests=1 bytes_in=300 bytes_out=30 by_repo=[{'key': 'acme/other', 'requests': 1, 'bytes_in': 300, 'bytes_out': 30}]
push_rc=0
```

```
$ <tmp>/bridge db cred-traffic -db <tmp>/nope.db
db: /tmp/credbytes-s0-DbRTN6/nope.db (missing: empty state, nothing created)
requests=0 bytes_in=0 bytes_out=0
missing_rc=0
```

## 流量基线与 canary 对比用法

直连 canary 前后用同一窗口、同一 repo/lane 查询：

```
bridge db cred-traffic -db <bridge.db> -repo <owner/repo.git> -lane <lane> -since-ms <before> -until-ms <after> -json
```

下行降幅 = `1 - after.bytes_out / before.bytes_out`，目标 `>= 90%`。本次只建立基线埋点与聚合，未做 canary 切换、未改直连/代理策略。

## 新问题

1. **dash 全量测试偶发（与本 lane 无关）**：`TestTwoPassiveDashboardsLeaveStateUntouched` 一次失败，现象是 `relay_agents` 源 stale 导致独立观测对账降级；单测重跑 `ok 5.098s`，dash 全量重跑 `ok 28.404s`。影响仅测试稳定性；建议全量失败时先单独重跑该用例再判定，必要时排查 relay-status 时效夹具。

## 边界

- 只推 `fix/cred-traffic-bytes-s0-20261222`；未推 main/beta，未删除任何分支。
- 未新增 dash HTTP 端点或配置项；CLI 与 `TrafficStatsFor` 为查询面。
- 凭据只经 capability broker；本报告与日志不含 token/secret。
- 本 lane 尚未合并，状态为已结算待合。
