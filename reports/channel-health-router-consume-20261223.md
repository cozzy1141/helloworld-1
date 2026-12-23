# channel-health router consumption (read-only gate)

- marker: `CHANNEL-HEALTH-ROUTER-CONSUME-DONE`
- branch: `fix/channel-health-router-consume-20261223`
- repo: `bridge`
- base: `fix/channel-health-probe-ticker-20261223` @ `24d6c38` (ticker settlement; that branch is based on `12e8121`)
- isolation: `/work/bridge-chanrouter-20261223-212411-24644` (unique suffix; no shared checkout writes)
- session tmp: `/tmp/chanrouter-20261223-212411-24644`
- status: 已结算待合（未合入 main/beta）

## 1. Gate0

| 条件 | 结果 | 证据 |
|---|---|---|
| 落租约宿主 | PASS | 会话在 `/work` 租约工作区；`hostname` 为 12 位 hex，仅辅助，不单独当沙箱证明 |
| `/work/bridge` 是 git 仓 | PASS | `git -C /work/bridge rev-parse --is-inside-work-tree` |
| remote 经 insteadOf 指向 broker | PASS | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`；`insteadOf` 覆盖 `https://github.com/`、`git@github.com:`、CNB |
| `df >= 20G` | PASS | `df -h /work` → 106G available |
| 隔离目录唯一 | PASS | 本 lane 专属目录，重新 clone，不用共享 checkout |

Clone 使用 broker remote，未匿名直连 github.com，凭据未写入日志/报告。

## 2. Fail-first

实现前：

```
go test ./internal/channelhealth -run 'Gate' -count=1
# internal/channelhealth/gate_test.go: undefined: Gate
# FAIL github.com/stickland1101/bridge/internal/channelhealth [build failed]
# rc=1

go test ./internal/router -run 'ChannelHealth|ConsumesChannel' -count=1
# FAIL TestCandidatesForConsumesChannelHealthState: open subq must be filtered
# FAIL TestChannelHealthGateSkipsProbeForDeniedBackend: expected only hy
# FAIL TestChannelHealthUnmappedPolicy: unmapped backend must default to deny
# FAIL TestChannelHealthMissingStateDenies: missing state must be fail-closed
# rc=1
```

实现后同一命令全部 `ok`，`rc=0`。

## 3. Implementation

- `internal/channelhealth/gate.go`（新）：`Gate(cfg, state, channelID, now, lookup)` 只读消费。
  - 复用 `HealthyForDecision`：missing/no_data、stale、open/half-open、config hash 变化、placeholder 未观测、binding 不可解析均拒绝并带原因。
  - 不探活、不加 state 锁、不写 state；唯一写者仍是 `ProbeAll`。
  - forbidden channel 在入口直接拒绝。
- `internal/router/router.go`：
  - `Config.ChannelHealth`（`channel_health`）可选段：`enabled`、`config_path`、`state_path`、`unmapped`（`allow|deny`，默认 deny）。
  - `probeAll` 是唯一消费点：先过 Gate；被拒后端得到合成的 unhealthy 结果并记录原因，**不进入任何传输探活**。`CandidatesFor` / `QueuedCandidatesFor` / preflight 的 `All` 都经过这一点。
  - `Enabled=false` 时行为与旧版完全一致。
- `internal/client/client.go`：`Backend.ChannelID`（`channel_id,omitempty`）显式映射 backend → channel；为空时按 channel id 做大小写不敏感名字匹配，仍无映射则按 `unmapped` 策略（默认 deny）。
- 状态来源：`state_path`，为空时用 `channelhealth.Config.EffectiveStatePath()`（复用 `BRIDGE_CHANNEL_HEALTH_STATE` / `BRIDGE_STATE_DIR`）。ticker 的 probe 同时写这份 state，因此 router 消费的是 ticker 产生的同一份真实结果；DB tick 视图仍只给 keeper/观测，避免第二套路由真相。

## 4. Tests / build / vet

```
go test ./internal/router ./internal/channelhealth ./internal/client ./internal/preflight ./internal/lanequeue -count=1
ok  github.com/stickland1101/bridge/internal/router      8.198s
ok  github.com/stickland1101/bridge/internal/channelhealth 4.046s
ok  github.com/stickland1101/bridge/internal/client       4.578s
ok  github.com/stickland1101/bridge/internal/preflight   23.424s
ok  github.com/stickland1101/bridge/internal/lanequeue   34.393s
rc=0

go vet ./internal/router ./internal/channelhealth ./internal/client ./cmd/bridge
rc=0

go build ./...
rc=0
```

## 5. Smoke（模块 / 确切命令 / 结果原文脱敏 / rc）

模块：`internal/channelhealth` + `internal/router`，经真实 `bridge` CLI（`exec -why`、`channel-health probe`、`channel-health-ticker`），本地 fake upstream，仅 127.0.0.1，无真实模型请求。

```
go build -o /tmp/chanrouter-20261223-212411-24644/bridge ./cmd/bridge
bash test/channel_health_router_smoke.sh /tmp/chanrouter-20261223-212411-24644/bridge
```

结果原文（脱敏）：

```
state subq: open/auth_disabled failures=1
trace=87200b44 backend=hy tier=resident reason=resident ready: relay 健康探活通过，slots 0/4 jobs，load1 0.00，mem_avail 0MB
order=hy
rejected=subq: resident unhealthy: relay 健康探活未通过 [code=backend_unhealthy]
ticker db rows: ticks=1 results=2
ROUTER_SMOKE_OK
rc=0
```

覆盖：真实 probe 写入 state → subq 401 打开 → `exec -why` 真实路由只留 hy（subq 被 Gate 拒绝，未探活）→ state 文件 sha256 前后不变 → ticker 真写 DB（ticks=1 results=2）。

## 6. 登记面清单

| 面 | 内容 |
|---|---|
| registry | 无新 DB migration / 无 lifecycle registry 条目；新增的是 `internal/router` 配置段与 `client.Backend` 可选字段，不改已有注册表 |
| env | 无新环境变量；复用 `BRIDGE_CHANNEL_HEALTH_STATE` / `BRIDGE_STATE_DIR`（以及既有 `BRIDGE_CHANNEL_HEALTH_CONFIG`） |
| 双写面 | 无。纯只读消费者：不写 state、不写 DB、不写 queue/model binding；唯一 state 写者仍是 `ProbeAll` |
| 冲突面 | 新文件 `internal/channelhealth/gate.go`、`gate_test.go`、`internal/router/channel_health_gate_test.go`、`test/channel_health_router_smoke.sh`；改动 `internal/router/router.go`、`internal/client/client.go`。8073/wiring-r2 只有报告、无代码，不冲突 |
| schema | 无 DB schema 变更。`backends.json` 仅新增可选键 `backends[].channel_id` 与顶层 `channel_health`（缺省零行为变化） |

## 7. 新问题

无。

## 8. Push / merge

- 只推 `fix/channel-health-router-consume-20261223`；不推 main/beta，不删分支。
- Head 自核：`git ls-remote --heads origin fix/channel-health-router-consume-20261223`（值见 lane done 通知）。
- 合并后才算完成；本结算为已结算待合。
