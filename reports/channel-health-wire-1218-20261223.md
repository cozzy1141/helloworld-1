# channel-health wire 1218：probe 结果接进派发决策（chat+tool 双探 / transient+permanent / half-open）

- Lane: `fix/channel-health-wire-1218-20261223`
- Marker: `CHANNEL-HEALTH-WIRE-1218-DONE`
- Repo: `bridge`
- Base: `origin/beta` @ `75851e64`
- Isolated checkout: `/work/bridge-chanhealth-wire-1218-045409-10583`（唯一后缀，非共享 `/work/bridge`）
- Session tmp: `/tmp/chanhealth-wire-1218-045409-10583`
- Status: **已结算待合**（未合入 main/beta；合并后才算完成）

---

## 0. Gate0 证据

| 条件 | 结果 | 证据 |
|---|---|---|
| 控制面主机 / `/work` 存在 | 是 | `workspace_info` → `control_host=hcss-ecs-47d5`、`remote_root=/work/bridge`；`hostname`=`b0da65189f57`（容器名，仅辅助）；`/work/bridge` 是 git 仓 |
| remote 经 broker / 现网 rewrite | 是 | clone 使用 `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`；全局 `credential.helper=!cred-git-helper`，`insteadOf` 已覆盖 github/CNB → broker，无需手动绕行 |
| `df >= 20G` | 是 | `df -h /work` → `105G` available（overlay 108G） |
| 隔离目录唯一 | 是 | `/work/bridge-chanhealth-wire-1218-045409-10583`，本 lane 专属新 clone |
| 会话专属 `/tmp` | 是 | `/tmp/chanhealth-wire-1218-045409-10583`，二进制、state、DB、日志均在其下 |
| 不触碰共享/他 lane | 是 | 未改 `/work/bridge`（`feat/cpa-ds-canary`，脏，91 文件）及其他 `/work/bridge-*`、`colab-lab-*`、`wt-*` 目录；未推 main/beta，未删源支 |

先核 8073 / 0848：

- `fix/channel-health-wiring-r2-20261223` @ `e1dda32` 只有 1 个 doc checkpoint（规格/盘点），**没有生产代码**；本 lane 直接承接实现，不重复盘点。
- `fix/channel-health-next-0848-20261223` @ `0593a267` 是 probe schedule / exec router 日志的部署接线，不是派发决策消费端接线；其改动文件为冲突面（见 §3）。

---

## 1. Fail-first

先写测试再实现。实现前运行新测试 `internal/preflight/channel_health_wire_test.go`（当时 line 233）：

```text
$ go test ./internal/preflight -run TestChooseChannelHealthWireDualProbeClassificationAndHalfOpen -count=1
--- FAIL: TestChooseChannelHealthWireDualProbeClassificationAndHalfOpen (0.08s)
    channel_health_wire_test.go:233: dispatch rejection must carry channel-health classification/error_class, got "resident unhealthy: relay 健康探活未通过"
FAIL
FAIL	github.com/stickland1101/bridge/internal/preflight	0.087s
rc=1
```

该失败证明旧接线在 router gate 拒绝后，preflight 只输出通用 `resident unhealthy`，丢失 channel-health 的 `classification` / `error_class`，且没有显式硬性预派发门。实现后同一测试转绿（§5）。

---

## 2. Implementation

本 lane 只补“probe 结果 → 派发决策”的最小真实接线，不新增第二写者、不改生产配置：

- **统一错误分类单真相源** `internal/channelhealth/types.go`
  - 新增 `ErrorClass`（`transient` / `permanent`）与 `Classification.ErrorClass()`：`auth_disabled`、`forbidden` → `permanent`；`rate_limited`、`upstream_down`、`timeout`、`malformed`、`no_data` → `transient`；`ok` → 空。
  - `internal/channelhealth/probe.go`：`ProbeChannelResult` 增加 `error_class` 并随结果写入；`failureThreshold` 由 `permanent` 派生（401/402/403 一次确认即 open，429/503 等 transient 连续 2 次才 open）。
  - `internal/channelhealth/status.go`：`ChannelHealth` 状态输出 `error_class`，与 probe 结果一致。
- **只读 gate 透传分类** `internal/channelhealth/gate.go`
  - 新增 `GateDecision{Allow, Reason, Classification, ErrorClass}` 与 `GateDetailed(...)`；仍严格只读（不探活、不拿 state 写锁、不写 state），`Gate` 保留原签名委托给它。
  - router `internal/router/router.go`：`allow/decide` 返回 `GateDecision`；`Row` 增加 `ChannelHealthDenied/Reason/Classification/ErrorClass`；`probeAll` 拒绝分支保存 decision，经 `rowFromProbe` 透传到 `All`/`AllDue`。`enforce` 仍不拨号被拒后端；`shadow` 仅记录 would-deny 并由 base 的 24h `EffectiveCutoverMS` 封顶出口自动转 enforce，**不是 shadow-only**。
- **派发决策硬门 + 真实拒绝原因** `internal/preflight/preflight.go`
  - `Choose` 在 capability/leased-runtime 池路径之前检查 `row.ChannelHealthDenied`，直接以 `channel-health: <reason> (<error_class>)` 拒绝（`[code=backend_unhealthy]`），避免被后续通用 `resident unhealthy` 文案吞掉，也避免池路径绕过。
- **测试与冒烟**
  - `internal/preflight/channel_health_wire_test.go`：fail-first 集成测试，覆盖初始 chat+tool 双探（`Requests=2`）、transient 429 第一次仍 closed 第二次 open、permanent 401 一次确认 open、cooldown 过期后双 200 half-open 恢复（`ObservedPass`）并选回 subq、half-open 仅 tool 429 保持 open（`Requests=2`、`Stage=tool`），并断言拒绝原因含 `channel-health:`、`classification`、`error_class` 且 state 未被消费者改写。
  - `test/channel_health_fake_upstream.py`：增加 `tool_rate` 模式（chat 200、tool 429）用于双探半开失败场景。
  - `test/channel_health_router_smoke.sh`：真实二进制 + 假上游断言 permanent/transient 拒绝原因、half-open 恢复、单次 transient 不踢除、tool-only 半开失败保持 open，并保留原有 shadow/过期 enforce/ticker 落库断言。

非目标：不在 router 内探活；不新增 channel-health state 写路径；不改生产 `backends.json`/timer/cron；不重复 `fix/channel-health-next-0848-20261223` 的部署接线。

---

## 3. 登记面清单

- **registry/env 登记**：**无新增**。未新增 env 变量、kill-switch、config key 或 CLI 开关；`docs/lifecycle-registry.md` 既有 6 env + 2 kill-switch（`BRIDGE_CHANNEL_HEALTH_PROBE_DISABLED`、`BRIDGE_EXEC_ROUTER_LOG` 等）不变，因此无需改 registry/校验脚本。
- **双写面**：**无新增**。channel-health state 的唯一写者仍是 `channelhealth.ProbeAll`；router `GateDetailed` / preflight `Choose` 仅只读消费；router smoke 用 `sha256sum "$STATE"` 断言 `exec` 前后 state 字节不变。
- **冲突面**：
  - `fix/channel-health-next-0848-20261223` @ `0593a267`：改动 `cmd/bridge/exec.go`、`docs/lifecycle-registry.md`、`Makefile`、`deploy/` 等部署/日志接线；与本 lane 的 `internal/*` 文件不重叠，但合入顺序需处理该支的 registry/Makefile/deploy 冲突面。
  - `fix/channel-health-wiring-r2-20261223` @ `e1dda32`：仅 1 个 doc checkpoint，无生产代码；若同合需以本 lane 实现为准。
  - 本 lane 修改面：`internal/channelhealth/{types,probe,status,gate}.go`、`internal/router/router.go`、`internal/preflight/{preflight.go,channel_health_wire_test.go}`、`test/channel_health_{fake_upstream.py,router_smoke.sh}`。
- **schema / 表登记**：**无新增**。无 DB migration、无新表/列；既有 `channel_probe_ticks` / `channel_probe_results` 由既有 ticker 写入，本次未改 schema。

---

## 4. 全流程（资源清单 + 生命周期）

1. Gate0 检查主机/`/work`/磁盘/凭据 rewrite（通过，未触发 BLOCKED，零写入共享 checkout）。
2. 用 broker URL `git clone --filter=blob:none --no-checkout --single-branch --branch beta` 建隔离 clone，切出 `fix/channel-health-wire-1218-20261223`（base `75851e64`）。
3. 先写 fail-first 测试并运行得到 §1 失败证据；随后实现 §2；本地 `gofmt`、targeted/package 测试、vet。
4. 约 30 分钟内推 checkpoint：`35bada0` 于 `2026-12-23T05:06Z` 推到本 fix 支。
5. 补强测试/冒烟（`9728d73`），构建真实二进制 `bin/bridge`，跑两份真实冒烟脚本。
6. 跑整树门 `go test ./... -count=1`（结果见 §5）。
7. 写结算报告并推最终提交到本 fix 支；`git ls-remote` 自核头；调用 `lane_notify done`（marker `CHANNEL-HEALTH-WIRE-1218-DONE`）。

资源与生命周期：

| 资源 | 生命周期 |
|---|---|
| 隔离 clone `/work/bridge-chanhealth-wire-1218-045409-10583` | 本 lane 创建并使用；保留供审阅，不触碰共享 `/work/bridge`；未推 main/beta，未删源支 |
| 会话 `/tmp/chanhealth-wire-1218-045409-10583` | 存放日志/state/DB/二进制；smoke 临时子目录由脚本清理；不写共享 `/tmp` 以外路径 |
| 真实二进制 `bin/bridge` + 假上游进程 | 假上游仅绑定 `127.0.0.1`，由 smoke 脚本 `trap` 退出时终止；无常驻服务/监听残留 |
| 生产服务 / timer / cron / 生产 DB | **不适用**：本 lane 只改代码与测试，不部署、不改生产 config/timer/cron/DB |
| 凭据 | 经现网 `cred-git-helper` + broker 使用；未写入日志/报告/仓库 |

---

## 5. 修改模块冒烟

> 仅 unit/build 不算；以下包含真实二进制 + 假上游 smoke 与整树门。

### 5.1 单元 / 集成 / vet

```text
$ go test ./internal/preflight -run TestChooseChannelHealthWireDualProbeClassificationAndHalfOpen -count=1
ok  	github.com/stickland1101/bridge/internal/preflight	0.163s
rc=0

$ go test ./internal/channelhealth ./internal/router -count=1
ok  	github.com/stickland1101/bridge/internal/channelhealth	3.517s
ok  	github.com/stickland1101/bridge/internal/router	7.893s
rc=0

$ go vet ./internal/channelhealth ./internal/router ./internal/preflight
rc=0（无输出）
```

### 5.2 真实二进制 + 假上游冒烟

构建：

```text
$ go build -o /tmp/chanhealth-wire-1218-045409-10583/bin/bridge ./cmd/bridge
rc=0
```

1) 既有 v2 probe/secret 冒烟：

```text
$ bash test/channel_health_smoke.sh /tmp/chanhealth-wire-1218-045409-10583/bin/bridge
...
=== 10. no secret/raw response body in outputs, state, events, or configs ===
SMOKE ASSERT OK: no secret or raw body leaked; all v2 smoke checks passed
rc=0
```

输出中新增可见 `error_class` 单真相源字段，例如：`"classification": "auth_disabled", "error_class": "permanent", "state": "open"` 与 `"classification": "rate_limited", "error_class": "transient", "state": "open"`。

2) router 派发决策 + shadow/enforce + ticker 真实冒烟（含新增断言）：

```text
$ bash test/channel_health_router_smoke.sh /tmp/chanhealth-wire-1218-045409-10583/bin/bridge
state subq: open/auth_disabled failures=1
rejected=subq: channel-health: open:auth_disabled (permanent) [code=backend_unhealthy]
half-open recovery subq: closed/ok requests=2
transient 429 pass1: closed/failures=1 error_class=transient
transient 429 pass2: open/failures=2 error_class=transient
rejected=subq: channel-health: open:rate_limited (transient) [code=backend_unhealthy]
half-open tool-only 429: open/stage=tool requests=2 error_class=transient
ticker db rows: ticks=1 results=2
ROUTER_SMOKE_OK
rc=0
```

### 5.3 整树门

```text
$ go test ./... -count=1
ok  	github.com/stickland1101/bridge/cmd/bridge	90.067s
ok  	github.com/stickland1101/bridge/internal/bridgedb	15.371s
ok  	github.com/stickland1101/bridge/internal/channelhealth	2.264s
ok  	github.com/stickland1101/bridge/internal/credbroker	95.374s
ok  	github.com/stickland1101/bridge/internal/preflight	23.170s
ok  	github.com/stickland1101/bridge/internal/router	7.628s
ok  	github.com/stickland1101/bridge/test/a2a	8.252s
...
FULL_TEST_RC=0
```

（整树全部包均为 `ok` 或 `[no test files]`，rc=0。注：首次与另一 lane 并发跑整树门时 `cmd/bridge` 测试二进制被外部 `signal: killed`，同刻他 lane 同名测试也退出，cgroup `oom_kill=0`；并发结束后按同一命令重跑得到上面 rc=0 结果。）

---

## 6. 新问题

无。

---

## 7. 结算

- 本 fix 分支：`fix/channel-health-wire-1218-20261223`
- 实现提交：`35bada0`（checkpoint）、`9728d73`（冒烟/测试补强）；本报告随最终提交推送
- 只推本 fix 分支；未直推 main/beta；未删除任何源分支
- 推送后以 `git ls-remote origin refs/heads/fix/channel-health-wire-1218-20261223` 自核头；`lane_notify done` 携带本报告 marker

`CHANNEL-HEALTH-WIRE-1218-DONE`
