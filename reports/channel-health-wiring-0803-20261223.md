# channel-health wiring 0803：probe ticker → DB → keeper/router shadow（带 24h 出口）

- Lane: `fix/channel-health-wiring-0803-20261223`
- Marker: `CHANNEL-HEALTH-WIRING-0803-DONE`
- Repo: `bridge`
- Base: `fix/channel-health-router-consume-20261223` @ `faa4b0a`（含 probe ticker `61d3194`/`24d6c38`；该支基于 `12e8121`），再合入 `main` @ `493e724`
- Isolated checkout: `/work/bridge-chanhealth0803`（唯一后缀，非共享 checkout）
- Session tmp: `/tmp/chanhealth0803-1797985492`
- Status: **已结算待合**（未合入 main/beta；合并后才算完成）

---

## 0. Gate0 证据

| 条件 | 结果 | 证据 |
|---|---|---|
| 落租约宿主 | 是 | 会话在 `/work` 租约工作区。主机名是 12 位 hex（本 turn 为 `d3ab7aa25196`），仅作辅助，**不单独作为沙箱证明**。 |
| `/work/bridge` 是 git 仓 | 是 | `git -C /work/bridge rev-parse --is-inside-work-tree` → `true` |
| remote 经 insteadOf 指向 broker | 是 | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`；`git config --get-regexp 'url\..*\.insteadof'` 含 GitHub/CNB → broker |
| `df >= 20G` | 是 | `df -h /work` → `105G` available |
| 隔离目录唯一 | 是 | `/work/bridge-chanhealth0803`，本 lane 专属，重新 clone |
| 会话专属 /tmp | 是 | `/tmp/chanhealth0803-1797985492`，二进制与 smoke 临时目录都在其下 |

Clone 使用 broker remote / 本地仓 + broker remote，未匿名直连 github.com，凭据未写入日志或本报告。

先核 8073：`fix/channel-health-wiring-r2-20261223` @ `e1dda32` 只有 1 个 checkpoint 文档（242 行规格/盘点），**没有生产代码**；因此本 lane 承接实现，不重复盘点。

---

## 1. Fail-first

先写测试再实现。实现前：

```text
$ go test ./internal/router -run 'ChannelHealthShadow' -count=1
# github.com/stickland1101/bridge/internal/router [...]
internal/router/channel_health_gate_test.go:282:35: unknown field Mode in struct literal of type ChannelHealthConfig
internal/router/channel_health_gate_test.go:283:52: unknown field CutoverAtMS in struct literal of type ChannelHealthConfig
internal/router/channel_health_gate_test.go:290:20: tc.hc.EffectiveCutoverMS undefined (type ChannelHealthConfig has no field or method EffectiveCutoverMS)
FAIL github.com/stickland1101/bridge/internal/router [build failed]
rc=1
```

实现后同一组测试全绿（见 §3）。

---

## 2. Implementation

本 lane 只做接线一个切面，不新增第二写者、不改生产配置：

- `internal/router/router.go`
  - `ChannelHealthConfig` 增加 `mode`（`shadow|enforce`，空=兼容旧行为 `enforce`）与 `cutover_at_ms`。
  - `MaxShadowWindow = 24h`；`EffectiveCutoverMS(now)` 是唯一出口计算：shadow 缺省=now+24h，超过 24h 被夹到 24h，已过期则立即生效。
  - `channelHealthGate` 在 shadow 窗口内只记录 `would deny`（含 reason 与 `cutover_at_ms`），**不剔除候选**；到达 deadline 后同一 Gate 直接执行拒绝。`mode=enforce` 可立即切流。
  - 每次 `probeAll` 输出一行 shadow summary（checked / would_deny / cutover_at_ms / enforced），仍只读 state，不探活、不写 state。
- 既有 base 已提供（本 lane 未重写）：
  - `channel-health-ticker`：每 tick 真写 `channel_probe_ticks` + `channel_probe_results` 行（`mode=shadow`）。
  - keeper `snapshot` 通过 `bridgedb.ReadChannelProbeLatest` 读取最新 tick 的 shadow 视图。
  - `internal/channelhealth/gate.go`：只读 `HealthyForDecision` 消费。
- 错误分类保持单一真相源：`failureThreshold` 对 401/402 单次确认即 open/transfer，429/503 连续 2 次才 open；成功清零。既有 `failover_v2_test.go` 与 ticker 测试覆盖，本 lane 未改阈值。

非目标：不在 router 内探活；不新增 channel-health state 写路径；不改生产 `backends.json`/timer/cron。

---

## 3. Tests / build / vet

```text
$ go test ./internal/router ./internal/channelhealth ./internal/keepersnap -count=1
ok  github.com/stickland1101/bridge/internal/router        7.688s
ok  github.com/stickland1101/bridge/internal/channelhealth  1.361s
ok  github.com/stickland1101/bridge/internal/keepersnap     0.243s
rc=0

$ go test ./internal/bridgedb ./internal/client -count=1
ok  github.com/stickland1101/bridge/internal/bridgedb      19.768s
ok  github.com/stickland1101/bridge/internal/client         4.498s
rc=0

$ go vet ./internal/router
（无输出）rc=0

$ go build ./...
（无输出）rc=0
```

新增 router 测试覆盖：shadow 不剔除且记录 would-deny/出口、deadline 到期转为 enforce、24h 夹取与缺省、过期立即生效、enforce 无 shadow 出口。

---

## 4. Smoke（模块 / 确切命令 / 结果原文脱敏 / rc）

二进制：`/tmp/chanhealth0803-1797985492/bridge`；全部使用 127.0.0.1 fake upstream，无真实模型请求，dummy key 未打印。

### S1. probe ticker → DB 真行 + router shadow/cutover（真 CLI）

```text
$ go build -o /tmp/chanhealth0803-1797985492/bridge ./cmd/bridge
rc=0
$ TMPDIR=/tmp/chanhealth0803-1797985492 bash test/channel_health_router_smoke.sh /tmp/chanhealth0803-1797985492/bridge
state subq: open/auth_disabled failures=1
trace=... backend=hy tier=resident reason=resident ready: relay 健康探活通过...
order=hy
rejected=subq: resident unhealthy: relay 健康探活未通过 [code=backend_unhealthy]
trace=... backend=subq tier=resident reason=resident ready: relay 健康探活通过...
order=subq,hy
trace=... backend=hy tier=resident reason=resident ready: relay 健康探活通过...
order=hy
rejected=subq: resident unhealthy: relay 健康探活未通过 [code=backend_unhealthy]
ticker db rows: ticks=1 results=2
ROUTER_SMOKE_OK
rc=0
```

覆盖：enforce 先失败路径 → shadow 保留 subq（`order=subq,hy`）→ 过期 shadow 再次拒绝（`order=hy`）→ ticker 真写 SQLite 行（ticks=1 results=2）。

### S2. errclass 端到端（401/402 单次，429/503 两次）

```text
$ TMPDIR=/tmp/chanhealth0803-1797985492 bash test/channel_health_smoke.sh /tmp/chanhealth0803-1797985492/bridge
...
=== 10. no secret/raw response body in outputs, state, events, or configs ===
SMOKE ASSERT OK: no secret or raw body leaked; all v2 smoke checks passed
rc=0
```

脚本包含 `first probe: 401/402 open 6h; single 429/503 counts only`、`second probe: 429/503 open at failures=2`、half-open 双 200 恢复等断言。

---

## 5. 登记面清单

| 面 | 内容 |
|---|---|
| registry | 本 lane 无新 registry 条目。base 的 `channel_probe_ticker` migration 走 `bridgedb` 生成式 `init()` + `registerTimestampMigration`，已在该支登记。 |
| env | 无新环境变量。新增的是 `backends.json` 的 `channel_health.mode` / `channel_health.cutover_at_ms` 配置键；仍复用 `BRIDGE_CHANNEL_HEALTH_CONFIG`、`BRIDGE_CHANNEL_HEALTH_STATE`/`BRIDGE_STATE_DIR`、`BRIDGE_DB`。 |
| 双写面 | 无新增双写。channel-health state 文件仍由唯一写者 `ProbeAll`（带 flock）写；DB 是 append-only shadow 记录；router/keeper 只读。 |
| 冲突面 | 本 lane 改 `internal/router/router.go`、`internal/router/channel_health_gate_test.go`、`test/channel_health_router_smoke.sh`。base 支还含 `internal/channelhealth/*`、`internal/bridgedb/*`、`cmd/bridge/channelhealth_ticker.go`、`cmd/bridge/main.go`、`internal/keepersnap/keepersnap.go` 等；8073 只有报告，不冲突。 |
| schema | 本 lane 无 schema 变更。base 的 migration `20261222192632_channel_probe_ticker` 只新增 `channel_probe_ticks` / `channel_probe_results` 与索引，是 additive；旧二进制忽略。 |

---

## 6. 新问题

1. **生产 probe 调度仍未安装**（本 lane 未改生产配置，故未落 timer/cron）
   - 现象：代码已有 `bridge channel-health-ticker` 常驻/有限 tick 入口，但仓内没有生产 timer/cron 引用。
   - 影响：state 会 stale；router 在 24h 出口后若 state 不新鲜会按 fail-closed 拒绝映射后端。
   - 建议：部署面用现有 cron/systemd 运行单实例 `bridge channel-health-ticker -interval 5m`（复用 state flock），并在切流前确认 `snapshot.channel_probe.status=ok`。
2. **`exec` CLI 未接 router.Logf**
   - 现象：shadow would-deny/summary 只在注入了 `router.Logf` 的 shim 路径可见；`bridge exec -why` 丢弃日志。
   - 影响：运维无法从 exec 日志直接看到 shadow 原因，只能看候选顺序。
   - 建议：给 exec 接一个受控日志 sink，或让 `-why` 输出 would-deny 摘要；本 lane 的 smoke 用候选顺序验证行为，单元测试捕获日志文本。

已按 milestone 上报以上观察；不阻塞本切面。

---

## 7. Push / merge

- 只推 `fix/channel-health-wiring-0803-20261223`；未推 main/beta；未删除任何分支。
- Checkpoint：`e0186012`（merge main 后先推，满足 30 分钟 checkpoint）。
- Final head：`git ls-remote --heads origin fix/channel-health-wiring-0803-20261223` 自核（值见 lane done 通知）。
- 合并后才算完成；本结算为**已结算待合**。
