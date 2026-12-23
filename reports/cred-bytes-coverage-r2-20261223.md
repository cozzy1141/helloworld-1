# cred bytes coverage R2（deny/route/info-refs 全覆盖 + 归因完整率）

- Lane: `fix/cred-bytes-coverage-r2-20261223`
- Marker: `CRED-BYTES-COVERAGE-R2-DONE`
- Repo: `bridge`；Workdir: `/work/bridge`
- Base: `main` @ `880dd98`（Merge pull request #70 from stickland1101/beta）
- Checkpoint: `708d7fd1`（feat(credbroker,credevents): cover deny/route traffic bytes and attribution）；本报告随后续提交
- 状态: **已结算待合**（只推 fix 支；合并后才算完成）

## Gate0

| 条件 | 证据 | 结果 |
|---|---|---|
| 租约宿主 | `hostname` = `35c90e0118ef`（仅作线索，结合下列正面条件） | 通过 |
| `/work/bridge` 是 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | 通过 |
| `df >= 20G` | `df -h /work` → `overlay 108G ... Avail 105G` | 通过 |
| 控制面主机 / 无 `/work` | 不适用：本机有 `/work`，非零写测试环境 | 通过 |

隔离：本路按任务给定 `workdir=/work/bridge` 工作；仅新增/修改本 lane 文件，未动共享未跟踪文件 `.pi/mcp.json`。

## 前路核对与 clone 形态（实读）

`git ls-remote` 实读：

```
76c48600d7b0f312f72d4a096dee08e6716e2451	refs/heads/fix/cred-traffic-bytes-s0-20261222
5bc42bdec22c4e9084ca1c85ab3567e2cdce3759	refs/heads/fix/cred-traffic-s1-clone-tier-20261223
50e064f5aa10ad0d777b13a017d5ed5ca2b2c9f0	refs/heads/fix/cred-traffic-verify-20261222
```

- 前路 8357 的同主题支 `fix/cred-bytes-coverage-20261223` **不存在**于远端；无头可续，故从 `main` 新建本支，未重做前路未落盘的实现。
- 8001 `fix/cred-traffic-bytes-s0-20261222` @ `76c4860`：深度补全后 `git merge-base --is-ancestor 76c48600 HEAD` 成立，且 `git merge-base` = `76c48600`，即 **已合入 main**。本 lane 不重复实现 S0，只补其覆盖缺口。
- Clone 形态实读：`origin` fetch/push **均为** `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`（broker）；`url.*.insteadOf` 含 github/cnb 四条 rewrite。并非“github 直连 fetch + broker pushurl”双 URL 形态，结算以实读为准。

## 缺口清单（S0 之后）

| # | 缺口 | 证据/影响 | 本 lane 处理 |
|---|---|---|---|
| 1 | `traffic.git` 只在授权成功后注册 defer | route/auth/audit deny 无 bytes 行 | 每 exchange 一个 traffic 行，含 deny |
| 2 | push ref/policy deny 在 helper 内，traffic 行无 denial code | 行有 bytes 但 `code` 空 | counting writer 记录最后一次 Denial，traffic 行携带 code/scope |
| 3 | route 在 repo 已解析后失败仍返回 nil rt | unsupported endpoint/info-refs service 丢 repo/op 归因 | route 返回已解析的部分 rt |
| 4 | 无归因完整率报表 | 只有 by_repo/by_lane 桶 | `TrafficStats.Attribution` + CLI 输出 lane/repo 完整率 |
| 5 | deny 授权行本身无 bytes | S0 设计明确“授权行保持 byte-free” | 保持该不变量；被拒 exchange 的 bytes 落在同一 exchange 的 traffic 行，不重复计数 |

## 改动

| 面 | 位置 | 变更 |
|---|---|---|
| 数据面单点 | `internal/credbroker/gitrelay.go` | traffic 行覆盖所有 exchange（allow/deny/route error）；partial route；denial code 透传；`bytes_in`=实际消费请求体，`bytes_out`=写回 lane 的响应体 |
| 聚合 API | `internal/credevents/stats.go` | `TrafficAttribution{Lane,Repo,LanePct,RepoPct}`；`TrafficStats.Attribution`；同窗口统计非空 `lane_id`/`repo` |
| CLI | `cmd/bridge/db.go` | `db cred-traffic` 文本输出归因完整率；缺失 DB 空态同样输出 |
| 测试 | `internal/credevents/traffic_relay_test.go`（新）、`internal/credevents/query_test.go`、`internal/credbroker/gitrelay_test.go` | 真 broker HTTP 接口 + 真 SQLite sink；deny/route/info-refs 夹具；归因完整率；deny 测试助手只取授权 deny 行 |

## 登记面清单

| 面 | 是否触碰 | 结算 |
|---|---|---|
| DB schema / migration | **无** | 复用 S0 已合入的 v4 `bytes_in/bytes_out` 列与索引；未新增版本/列/表。理由：缺口在写入覆盖与聚合，不在存储结构 |
| registry / lifecycle registry | **无** | 未新增服务、端口、路由或生命周期资源；CLI 子命令已存在 |
| env / config / deploy manifest | **无** | 未新增环境变量或配置项；测试中的 upstream token 仅 `t.Setenv` 临时注入 |
| dash HTTP API | **无** | 任务允许 CLI 或 dash；CLI `bridge db cred-traffic` 已提供 per-lane/repo 查询并实跑 |

## 全流程：资源清单与不存在行为

纯代码轻表，无外部资源依赖：

| 资源 | 存在时 | 不存在/失败时 |
|---|---|---|
| `cred_events` DB | traffic/deny 行落库，CLI 聚合 | 缺失 DB：CLI 空态 `requests=0`、`missing_db=true`，不创建文件 |
| broker audit sink | 同步写 cred_events | sink 失败：授权行 fail-closed 原有语义不变；traffic 行错误不改变已发响应 |
| upstream git HTTP | 正常代理并计 bytes | upstream 不可用：502，traffic 行仍记已写响应 bytes，`result=error` |
| capability token | 填 lane/token/trace 等归因 | 未知/缺失 token：401，traffic 行保留可解析 repo，lane 留空（完整率如实下降） |
| route repo | 填 repo，聚合可归因 | 路径无法解析出 `<owner>/<repo>.git`：400，traffic 行 repo 留空 |
| `git` 二进制 | push ancestry 校验可用 | 仅影响既有 push 校验路径；本 lane 测试不新增依赖 |

## 先失败夹具（base `880dd98` 临时 worktree 实跑）

编译级（新归因 API 尚不存在）：

```
$ go test ./internal/credevents -run TestGitRelayTrafficCoversDenyAndPersistsToDB -count=1
internal/credevents/traffic_relay_test.go:139:11: stats.Attribution undefined (type TrafficStats has no field or method Attribution)
...
FAIL	github.com/stickland1101/bridge/internal/credevents [build failed]
rc=1
```

行为级（临时去掉归因断言，只保留“每 exchange 一行”断言）：

```
$ go test ./internal/credevents -run TestGitRelayTrafficCoversDenyAndPersistsToDB -count=1
--- FAIL: TestGitRelayTrafficCoversDenyAndPersistsToDB (0.07s)
    traffic_relay_test.go:131: traffic requests = 3, want 5 (one row per exchange)
FAIL
rc=1
```

3 = 两条允许的 fetch exchange + 一条已授权后失败的 push；route deny 与未知 token deny 完全没有 traffic 行，正是缺口 1。

## 验收

| 命令 | 结果 |
|---|---|
| `go build ./...` | `build_rc=0` |
| `go vet ./...` | `vet_rc=0` |
| `go test ./internal/credevents ./internal/credbroker ./cmd/bridge -count=1` | `ok credevents 3.911s`；`ok credbroker 327.944s`；`ok cmd/bridge 226.661s` |
| `go test ./internal/dash -count=1` | `ok internal/dash 58.191s` |

## 冒烟：真 broker 接口 → 真 SQLite → CLI 近 1h 查询

测试 `TestGitRelayTrafficCoversDenyAndPersistsToDB` 启动真实 `GitRelay` HTTP handler，上游为 `httptest` git-HTTP 形状服务，broker audit sink 写入真实 SQLite；发起 5 个 exchange：fetch info/refs、fetch upload-pack、未知 token push info/refs、畸形 push receive-pack、畸形 route。随后用 `TrafficStatsFor` 与 `QueryEvents` 核对落库行。

```
$ BRIDGE_TRAFFIC_SMOKE_DIR=/tmp/credbytes-r2-smoke \
  go test ./internal/credevents -run TestGitRelayTrafficCoversDenyAndPersistsToDB -count=1 -v
=== RUN   TestGitRelayTrafficCoversDenyAndPersistsToDB
--- PASS: TestGitRelayTrafficCoversDenyAndPersistsToDB (0.21s)
PASS
ok  	github.com/stickland1101/bridge/internal/credevents	0.259s
```

近 1h per-lane/repo 查询（`since-ms = now-3600000`）：

```
$ bridge db cred-traffic -db /tmp/credbytes-r2-smoke2/bridge.db -since-ms <now-1h> -json
{
  "db_path": "/tmp/credbytes-r2-smoke2/bridge.db",
  "missing_db": false,
  "ok": true,
  "traffic": {
    "since_ms": 1798025909849,
    "requests": 5,
    "bytes_in": 28,
    "bytes_out": 377,
    "attribution": {"lane": 3, "repo": 4, "lane_pct": 60, "repo_pct": 80},
    "by_repo": [
      {"key": "owner/demo.git", "requests": 4, "bytes_in": 28, "bytes_out": 247},
      {"key": "(none)", "requests": 1, "bytes_in": 0, "bytes_out": 130}
    ],
    "by_lane": [
      {"key": "(none)", "requests": 2, "bytes_in": 0, "bytes_out": 220},
      {"key": "lane-db", "requests": 3, "bytes_in": 28, "bytes_out": 157}
    ]
  }
}
json_rc=0
```

Push 维度（含被拒 exchange）：

```
$ bridge db cred-traffic -db /tmp/credbytes-r2-smoke2/bridge.db -since-ms <now-1h> -op push
db: /tmp/credbytes-r2-smoke2/bridge.db since=1798025945116 until=0
requests=2 bytes_in=7 bytes_out=190
attribution lane=1/2 (50.0%) repo=2/2 (100.0%)
by_repo owner/demo.git requests=2 bytes_in=7 bytes_out=190
by_lane lane-db requests=1 bytes_in=7 bytes_out=100
by_lane (none) requests=1 bytes_in=0 bytes_out=90
rc=0
```

按 lane+repo 精确过滤：

```
$ bridge db cred-traffic -db /tmp/credbytes-r2-smoke2/bridge.db -lane lane-db -repo owner/demo.git -json
{"since_ms":0,"requests":3,"bytes_in":28,"bytes_out":157,
 "attribution":{"lane":3,"repo":3,"lane_pct":100,"repo_pct":100},
 "by_repo":[{"key":"owner/demo.git","requests":3,"bytes_in":28,"bytes_out":157}],
 "by_lane":[{"key":"lane-db","requests":3,"bytes_in":28,"bytes_out":157}]}
```

读法：5 行中 repo 归因 4/5（唯一缺口是非法 route，无 repo 可归），lane 归因 3/5（未知 token 与非法 route 无可信 lane）。deny exchange 均有非零 `bytes_out`，且已授权后失败的 push 有非零 `bytes_in`；未知 token 的 push info/refs 在读取请求体前即被拒绝，故 `bytes_in=0` 是实际消费字节，不是漏记。

## 新问题

1. **共享 workdir 并发切换（环境）**：作业中途 `/work/bridge` 被另一会话切到 `feat/transcript-zstd-truncate-20261223`，本 lane 未提交的 tracked 修改被丢弃（未跟踪的报告/测试文件保留）。处置：按任务隔离要求新建 `/work/bridge-bytescov-r2-7c1e9a` worktree，从已推 checkpoint 恢复并重放修改，完成验证与推送；未触碰他支改动。建议并发 lane 一律使用独立 worktree。
2. 既有 dash 偶发 stale 夹具问题在本 lane 全量运行中未复现（`internal/dash` 58.191s 通过）。

## 边界

- 只推 `fix/cred-bytes-coverage-r2-20261223`；未推 main/beta，未删分支。
- 无凭据明文进入报告、日志或测试库；upstream token 为临时测试值。
- 未新增 dash endpoint、环境变量、配置或 schema 版本。
- 本 lane 尚未合并，状态为已结算待合。
