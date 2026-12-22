# dash 读侧无 session registry 不得显示 ok/sessions=0（7828 #1）

- Repo: `bridge`
- Branch: `fix/dash-readside-registry-empty-20261222`
- Baseline: `7b63ea2`
- Fix commit: `244be97` (`fix(dash): surface no_data when read-side has no session registry`)
- Marker: `DASH-READSIDE-EMPTY-DONE`
- Verdict: PASS（代码修复 + 真 HTTP 模块 smoke；UNKNOWN 显式暴露，不等同于 PASS 的旧展示已消除）

## Gate0

| 检查项 | 结果 |
|---|---|
| hostname | `6dfac419b1f4`（不是 control-plane `hcss-ecs-47d5`） |
| `/work` | 存在，目标 `/work/bridge` 为 git 仓库 |
| remote | `origin https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git` |
| insteadOf | `https://github.com/` / `git@github.com:` → `https://code.stickland.top/v1/cred/v1/git/git/github/`；cnb.cool 同类改写存在 |
| df | `/work` 108G total / 104G avail（开始时 106G avail） |
| 凭据 | 全程经 capability broker；报告/日志/提交未写入任何凭据值 |

共享 `/work/bridge` 工作树在会话中被其他 lane 切回 `main`，本 lane 的实际写入全部在独立 worktree `/work/bridge-dash-readside-empty-20261222-6dfa` 完成，未在 `/work/bridge` 直接落改动。

## 问题与根因

7828 #1：只开读侧 `components`（无 session registry、无卡片上报 sessions）时，online 池仍显示 `sessions_status=ok`、`sessions=0`；missing 被伪装成 0。

根因：`internal/dash/overview.go` 的 `aggregateOverviewWith` 只在 `p.Online == 0` 时把无 registry 的池标成 `no_data`。当卡片 online=1、`Sessions==0` 且没有任何真实会话数观测时，落入 `ok/0`。`Backend` 只有数值 `Sessions`，无法区分“显式上报 0”和“字段缺失/未观测”。

## 修复内容

以“来源可证明的 observed”贯穿读侧，不靠猜 0：

- `internal/client/client.go`：`Health.SessionsObserved bool json:"-"`；解码后检查原始 JSON 是否存在非 `null` 的 `sessions` 键（显式 0 也算 observed，缺失/`null` 不算）。
- `internal/dash/dash.go`：`Backend.SessionsObserved bool json:"sessions_observed,omitempty"`；旧卡片构建/local lease 计数标记 observed。
- `internal/dash/executors.go`、`probe_tier.go`：新探活、缓存画像、跨轮沿用卡片都传递 `SessionsObserved`。
- `internal/dash/unified_sources.go`：`backendFromComponent` 识别 metadata 中真实数字字段 `sessions`，或 `free_sessions` 且 `max_sessions>0`。
- `internal/dash/provider_status.go`、`colab_provider_merge.go`：`ProviderSessions.ActiveKnown()` 标明 provider-status 是否上报过 active；registry fallback 有真实计数才标 observed。
- `internal/dash/overview.go`：按池累计 `observedByPool`；新增判定 `!registryKnown && p.Online > 0 && p.Sessions == 0 && !observedByPool[i] && p.SessionsStatus == ok` → `Incomplete=true`、`SessionsStatus=no_data`、`SessionsAgeS=nil`、`SessionsError` 明确写“会话数未知”；保留显式 0、stale、missing provider-status、transcript-only registry 既有契约。
- 测试：新增 `internal/dash/readside_registry_empty_test.go`（真 `GET /api/state?full=1`）、`internal/client/health_sessions_observed_test.go`（present-zero/present-count/missing/null）；`internal/dash/overview_test.go` 中显式 `Sessions:0` 的卡片标 `SessionsObserved:true`（显式 0 仍为已观测）。

## 验收证据

### 1) 失败测试先红后绿

修复前（真实 `GET /api/state?full=1` 断言失败）：

```
pool colab without registry/reported sessions must not be ok: {Pool:colab Online:1 ... Sessions:0 SessionsStatus:ok SessionsAgeS:0x... Incomplete:false}
```

修复后：

```
$ go test ./internal/dash -run '^TestReadSidePoolWithoutRegistryAndReportedSessionsIsNoData$' -count=1 -v
=== RUN   TestReadSidePoolWithoutRegistryAndReportedSessionsIsNoData
--- PASS: TestReadSidePoolWithoutRegistryAndReportedSessionsIsNoData (0.11s)
PASS
ok  	github.com/stickland1101/bridge/internal/dash	0.124s
dash_test_rc=0

$ go test ./internal/client -run '^TestHealthSessionsObservedPresence$' -count=1 -v
=== RUN   TestHealthSessionsObservedPresence
--- PASS: TestHealthSessionsObservedPresence (0.01s)
    --- PASS: TestHealthSessionsObservedPresence/present-zero (0.01s)
    --- PASS: TestHealthSessionsObservedPresence/present-count (0.00s)
    --- PASS: TestHealthSessionsObservedPresence/missing (0.00s)
    --- PASS: TestHealthSessionsObservedPresence/null (0.00s)
PASS
ok  	github.com/stickland1101/bridge/internal/client	0.014s
client_test_rc=0
```

全包回归（修复提交时）：

```
$ go test ./internal/client ./internal/dash -count=1
ok  	github.com/stickland1101/bridge/internal/client	6.836s
ok  	github.com/stickland1101/bridge/internal/dash	36.990s
rc=0
```

### 2) 全树构建 / vet

```
$ go build ./...
build_rc=0
$ go vet ./...
vet_rc=0
```

### 3) 模块 smoke（真实启动 `bridge dash` + 真 HTTP 请求）

隔离目录：`/tmp/dash-readside-empty-20261222-6dfa`（独立 HOME/XDG，缺失 events/transcripts/lease 文件；两个 provider-status 文件新鲜但 `backends:[]`；components 表导入两个 online 卡且 metadata 无 sessions；端口 `127.0.0.1:18765`）。

```
$ cd /work/bridge-dash-readside-empty-20261222-6dfa
$ go build -o /tmp/dash-readside-empty-20261222-6dfa/bridge ./cmd/bridge   # rc=0

$ HOME=/tmp/dash-readside-empty-20261222-6dfa/home XDG_CONFIG_HOME=/tmp/dash-readside-empty-20261222-6dfa/home/.config XDG_STATE_HOME=/tmp/dash-readside-empty-20261222-6dfa/home/.local/state XDG_DATA_HOME=/tmp/dash-readside-empty-20261222-6dfa/home/.local/share BRIDGE_DB_MODE=legacy /tmp/dash-readside-empty-20261222-6dfa/bridge db import-dash -db /tmp/dash-readside-empty-20261222-6dfa/bridge.db -backends /tmp/dash-readside-empty-20261222-6dfa/backends.json -json
import_rc=0   # components: 2

$ HOME=/tmp/dash-readside-empty-20261222-6dfa/home XDG_CONFIG_HOME=/tmp/dash-readside-empty-20261222-6dfa/home/.config XDG_STATE_HOME=/tmp/dash-readside-empty-20261222-6dfa/home/.local/state XDG_DATA_HOME=/tmp/dash-readside-empty-20261222-6dfa/home/.local/share BRIDGE_DB_MODE=legacy BRIDGE_DB_READ=components /tmp/dash-readside-empty-20261222-6dfa/bridge dash -listen 127.0.0.1:18765 -interval 1 -history 5 -procs 0 -probe-tiers off -state "" -queue-state "" -config /tmp/dash-readside-empty-20261222-6dfa/backends.json -admin-file "" -audit-file /tmp/dash-readside-empty-20261222-6dfa/audit.jsonl -logs-file /tmp/dash-readside-empty-20261222-6dfa/logs.json -events-file /tmp/dash-readside-empty-20261222-6dfa/missing-events.jsonl -placement "" -sched /tmp/dash-readside-empty-20261222-6dfa/sched-policy.json -leases /tmp/dash-readside-empty-20261222-6dfa/leases.json -colab-lease /tmp/dash-readside-empty-20261222-6dfa/colab-lease.json -kaggle-lease /tmp/dash-readside-empty-20261222-6dfa/kaggle-lease.json -modelscope-lease /tmp/dash-readside-empty-20261222-6dfa/modelscope-lease.json -modelscope-cn-lease /tmp/dash-readside-empty-20261222-6dfa/modelscope-cn-lease.json -modelscope-ai-lease /tmp/dash-readside-empty-20261222-6dfa/modelscope-ai-lease.json -lease-params "" -colab-control /tmp/dash-readside-empty-20261222-6dfa/colab-control.json -colab-health /tmp/dash-readside-empty-20261222-6dfa/colab-health.json -tasks "" -tasks-n 5 -exec-queue "" -lane-queue "" -bridge-db /tmp/dash-readside-empty-20261222-6dfa/bridge.db -executor-telemetry-db "" -lane-ledger-db "" -bridge-db-socket "" -collect-interval 0 -relay-control "" -relay-status "" -executors "" -executor-dead "" -proxy-status "" -provider-status-dir /tmp/dash-readside-empty-20261222-6dfa/provider-status -agents=false -agents-manifest /tmp/dash-readside-empty-20261222-6dfa/agents.json -agent-ops /tmp/dash-readside-empty-20261222-6dfa/agent-ops.json -agent-status /tmp/dash-readside-empty-20261222-6dfa/agent-status.json -executor-config /tmp/dash-readside-empty-20261222-6dfa/executor-config -snapshot-disk "" -snapshot-meminfo "" -snapshot-state-dir /tmp/dash-readside-empty-20261222-6dfa/state -snapshot-transcripts /tmp/dash-readside-empty-20261222-6dfa/missing-transcripts -snapshot-inbox /tmp/dash-readside-empty-20261222-6dfa/lane-inbox -device-state /tmp/dash-readside-empty-20261222-6dfa/devices.json -enroll-store /tmp/dash-readside-empty-20261222-6dfa/enroll.json -executor-policy-dir /tmp/dash-readside-empty-20261222-6dfa/executors -legacy-sqlite-reads
dash_ready_with_both_cards=1

$ curl -sS -w '\nHTTP_STATUS=%{http_code}\n' 'http://127.0.0.1:18765/api/state?full=1'
curl_rc=0
```

原始状态输出摘录（`state3.raw`，HTTP 200）：

```
HTTP_STATUS=200
overview.sessions_status=no_data
overview.incomplete=True
pool=colab online=1 sessions=0 sessions_status=no_data incomplete=True sessions_error=live session registry 不可用且 Colab 无卡片上报真实会话数，会话数未知
pool=kaggle online=1 sessions=0 sessions_status=no_data incomplete=True sessions_error=live session registry 不可用且 Kaggle 无卡片上报真实会话数，会话数未知
pool=local online=0 sessions=0 sessions_status=ok incomplete=False sessions_error=None
pool=device online=0 sessions=0 sessions_status=ok incomplete=False sessions_error=None
backends=[{"name": "colab-a", "ok": true, "online": null, "sessions": 0, "sessions_observed": null, "max_sessions": 4}, {"name": "kaggle-a", "ok": true, "online": null, "sessions": 0, "sessions_observed": null, "max_sessions": 4}]
session_registry=null
```

说明：`sessions_observed: null` 是提取脚本对缺省字段的显示；实际响应因 `omitempty` 不含该键（false/未观测）。dash 日志中 `db-read-shadow applied=false`，未启用 shadow 写入。

## 注册面清单（逐项）

| 面 | 项 | 读/写 | 结论 |
|---|---|---|---|
| registry | session 事件 registry（`SessionEventsPath` / unified `sessions`+`events`） | 只读 | 未配置/缺失时 `known=false`，不会被当作 0；本场景保持缺失 |
| registry | 磁盘转录 registry（`TranscriptsDir` / `-snapshot-transcripts`） | 只读 | 目录缺失时 `SessionRegistry=null`；目录存在且为空时仍按既有 transcript-only 观测语义处理 |
| registry | provider-status（`ProviderStatusDir` 下 `colab.json`/`kaggle.json`） | 只读 | 新鲜但 `backends:[]` 只证明 provider 状态源存在，不伪造会话数；无 active 上报时 `ActiveKnown()=false` |
| registry | 卡片上报的 sessions 来源 | 只读 | `Health.sessions` 键存在（含显式 0）/ provider-status active / components metadata `sessions` 或 `free_sessions`+max / local lease 计数才置 `SessionsObserved=true` |
| env | `BRIDGE_DB_READ=components` | 读侧 allowlist | 只启用 components 域读取；不启用 writer、不扩大读取域 |
| env | `BRIDGE_DB_MODE=legacy` | 兼容模式 | 仅 smoke/import 使用；未改语义 |
| env | 新环境变量 | — | 无新增 |
| schema | `bridgedb` 表/列 | — | 无迁移、无新表/新列；未改变持久化格式 |
| schema/API | `client.Health.SessionsObserved` | 内存字段 `json:"-"` | 不落库、不出现在健康 JSON 契约 |
| schema/API | `dash.Backend.SessionsObserved` | API `json:"sessions_observed,omitempty"` | true 时显式给出；false 省略，保持旧 payload 兼容 |
| 写入面 | dual-write / shadow 应用 | — | 无任何新增写入；无 dual-write；shadow 保持 `applied=false` |

## 冲突检查 / 无双写 / 无 shadow

- 远端检查：`git ls-remote --heads origin 'refs/heads/*7828*' 'refs/heads/*7841*'` 无输出；无 7828/7841 分支冲突。
- 相关既有 dash 分支：`fix/dash-collect-incomplete-20261222`（`5784f49`），与本 lane 基线 `7b63ea2` 为浅历史无共同祖先，本次只改 `internal/client`、`internal/dash` 读侧逻辑，未合并该分支，不覆盖其写侧/collector 成果。
- 与 merge batch 无交集：未创建/修改 merge branch，未触碰 main，未部署；仅推本 lane 分支。
- 无 dual-write：修复只读路径，没有新增 DB 写入路径；测试 setup 的 `bridgedb.Open`/`SyncDashComponents` 与 smoke 的 `db import-dash` 都是测试夹具/显式 CLI，不是运行期双写。
- 无 shadow：`db-read-shadow` 仍为只读比较且 `applied=false`；未把 shadow 结果作为展示来源。

## 全流程

### 触碰资源

- 源码：`internal/client/client.go`、`internal/dash/dash.go`、`internal/dash/executors.go`、`internal/dash/overview.go`、`internal/dash/overview_test.go`、`internal/dash/probe_tier.go`、`internal/dash/provider_status.go`、`internal/dash/colab_provider_merge.go`、`internal/dash/unified_sources.go`
- 新增测试：`internal/dash/readside_registry_empty_test.go`、`internal/client/health_sessions_observed_test.go`
- 报告：`reports/dash-readside-registry-empty-20261222.md`
- 工作树：`/work/bridge-dash-readside-empty-20261222-6dfa`（独立 worktree）
- smoke 临时目录：`/tmp/dash-readside-empty-20261222-6dfa`（隔离 HOME/DB/provider-status/transcripts）
- 远端分支：`fix/dash-readside-registry-empty-20261222`（仅本分支；未改 main、未部署）

### 资源缺失时 fallback

- session registry 缺失（events 文件/DB 行缺失或 transcripts 目录缺失）：`SessionRegistry=null`/`!registryKnown` → 无卡片真实上报时池 `no_data` + `incomplete=true` + 明确 `sessions_error`，不显示 `ok/0`。
- provider-status 文件缺失或过期：沿用既有 missing/stale 显式 `no_data`/`stale` 语义，不按 0。
- 卡片无 sessions 字段：`SessionsObserved=false`，不会被当成显式 0；显式上报 `sessions:0` 仍为真实 0（`ok`）。
- 读侧 DB 不可读/未观测：沿用 unified data envelope 的 `no_data`/`error` 分类，不伪装 0。
- 本 lane 共享树被切分支：不原地恢复，使用独立 worktree + 已提交补丁；已推送远端分支可恢复。

### 未付债务（写入 PLAN）

- PLAN：共享 `/work/bridge` 工作树缺乏 lane 隔离/锁，已被其他 lane 切分支冲掉未提交改动；应把“每 lane 独立 worktree”或写前锁作为默认流程约束。
- PLAN：为兼容旧 API，池级与卡片级 `sessions` 数值字段仍为 0，未知态靠 `sessions_status=no_data`/`incomplete`/`sessions_error` 表达；后续如需彻底消除误读，可评估 API 版本化把未知数值改为 nullable/omitempty。
- PLAN：单测中 `db-read-shadow` 对缺少 `source_observations` 表的旧/最小测试 DB 打 SQL error 日志（`applied=false`），与本次修复无关但噪音大；建议单独收敛 shadow 日志/表缺失降级。

## 新问题

- 共享工作树冲突：会话中其他 lane 在 `/work/bridge` 执行了 `git switch fix/acp-envpairs-test-isolation-20261222` 后切回 `main`，冲掉了本 lane 在共享树中的未提交改动；现场同时有 `/work/wt-branch-naming-sla-20261222` 的 `go test` 进程。已通过独立 worktree `/work/bridge-dash-readside-empty-20261222-6dfa` 完成并提交 `244be97`，无代码丢失；该共享树风险已上报 lane_notify 并记入 PLAN。

## 自检

- 分支已推送；报告的远端 head 自检见推送后的 `git ls-remote` 输出（head ≠ `7b63ea2`，unique commits > 0）。
- 未合并 main、未部署。
- 全树 `go build ./...` rc=0，`go vet ./...` rc=0，真启动 + 真 HTTP smoke rc=0，UNKNOWN 已显式暴露。

DASH-READSIDE-EMPTY-DONE
