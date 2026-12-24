CHANNEL-HEALTH-CONSUME-DONE

# channel-health 消费核验与调度接线（2026-12-24）

分支：`fix/channel-health-consume-20261224`（基线 beta `1ffacc8f7cee57c6939e1dce9fd8510312988333`）
工作树：`/tmp/channel-health-consume-20261224.GfG3vW/wt`（隔离 worktree，未改动共享 `/work/bridge`）
标记：`CHANNEL-HEALTH-CONSUME-DONE`

## 结论速览（UNKNOWN ≠ PASS）

| 检查项 | 结论 | 证据摘要 |
|---|---|---|
| 1. channel-health 代码是否在 beta/main | **PASS** | `ls-remote` beta=`1ffacc8f7…`、main=`4a29a5f08…`；核心 `internal/channelhealth/*`、`cmd/bridge/channelhealth*.go`、`internal/bridgedb/channel_probe.go`、router/keeper 消费代码均在 beta，且 beta 是 main 的祖先。`faa4b0a94`、`61d319496`、`35bada09e`、`9dfa70e53`、`4e0aa0578`、`70892e84d`、`c03d23183` 已在 beta/main。 |
| 2. 生产侧 probe 调度/exec 日志接线是否已在 beta/main | **FAIL（已在本分支直接补上）** | `0593a2677`（`deploy/channel-health-probe/*`、cron/systemd、`cmd/bridge/exec.go` router.Logf）不在 beta/main（`git merge-base --is-ancestor` rc=1）；仅存在于 `origin/fix/channel-health-next-0848-20261223`。本分支已移植并修正运行入口/节奏。 |
| 3. producer 是否真的写行 | **PASS** | 真 CLI 冒烟：`channel-health-ticker -ticks 1` 与调度入口 `run-probe.sh` 均写入 `channel_probe_ticks` 1 行 + `channel_probe_results` 2 行（`subq=open/auth_disabled`、`hy=closed/ok`），同时更新 breaker state JSON。 |
| 4. consumer 是否真的读取并影响路由/breaker 决策 | **PASS** | router `newChannelHealthGate` → `GateDetailed` → `HealthyForDecision` 读取 state；真 `bridge exec -why` 输出 `backend=hy`、`order=hy`、`rejected=subq: channel-health: open:auth_disabled (permanent) [code=backend_unhealthy]`，且 state 文件 sha256 前后不变（consumer 只读）。keeper `snapshot` 读取 ticker DB 行。 |
| 5. DB 行是否影响路由/breaker | **PASS（按设计为 shadow-only，不影响路由）** | 构造更新的 DB 行 `e2e-constructed-2`（`subq=closed/ok`）后，`snapshot` 切换到新行（`ok=2`），但 router 仍按 state 文件拒绝 `subq`；证明 DB 行是 keeper shadow 视图，router 输入是 state JSON。 |
| 6. 生产主机是否已实际定时产出 | **UNKNOWN** | 主机 `iZt4ne9ksbcci0hfki66o3Z` 无 collin crontab、`/etc/cron.d` 无 channel-health、无 `~/.config/systemd/user`、无 `channel-health.json`、无 `bridge.db`；`/usr/local/bin/bridge channel-health status -json` 显示 `state_missing=true`、8 个 channel 全部 `no_data/unhealthy`。未在本任务中改生产主机；需部署执行 `deploy-ensure.sh` 并注入配置/密钥后才可转 PASS。 |

## Gate0 / 环境

- hostname：`iZt4ne9ksbcci0hfki66o3Z`
- 共享 cwd：`/work/bridge`（分支 `feat/bridge-push-manifest-flag-20261223`，未在此改动）；所有修改在隔离 worktree `/tmp/channel-health-consume-20261224.GfG3vW/wt`。
- remote（脱敏）：`origin https://github.com/stickland1101/bridge.git (fetch) [tree:0]`；push 走 broker `https://code.stickland.top/v1/cred/<redacted>`。
- `git ls-remote origin refs/heads/beta refs/heads/main`：
  - `beta = 1ffacc8f7cee57c6939e1dce9fd8510312988333`
  - `main = 4a29a5f0895c122442adfda7ff089e9c22168bde`
- 未执行全量 fetch/clone/unshallow/find-object；仅使用本地已有对象与 tree:0 视图。
- `git merge-base --is-ancestor`：`0593a2677`、`e1dda32ff` 对 beta/main 均 rc=1（不在 beta/main）；beta 是 main 的祖先。

## 调用链（file:line）

### Producer（唯一写 state 与 DB 行）
- `cmd/bridge/main.go:144` 分发到 `cmd/bridge/channelhealth_ticker.go:21` `cmdChannelHealthTicker`；`-ticks 1` 单轮。
- `internal/channelhealth/ticker.go:32` `RunProbeTick`：
  - `internal/channelhealth/ticker.go:40` 调用 `ProbeAll` 写 breaker state（`state.json`）。
  - `internal/channelhealth/ticker.go:76` 调用 `store.RecordChannelProbeTick`。
- `internal/bridgedb/channel_probe.go:76` `RecordChannelProbeTick` 写入 `channel_probe_ticks` + `channel_probe_results`。
- 调度入口 `deploy/channel-health-probe/run-probe.sh:49`：`args=(channel-health-ticker -ticks 1)`；flock + timeout 在 `:56`。
- 调度形态：`deploy/systemd/bridge-channel-health-probe.timer:6`（`OnUnitActiveSec=2min`）或 `deploy/cron/bridge-channel-health-probe.cron:29`（`*/2 * * * *`）；`deploy/channel-health-probe/install.sh:180-181` 强制两形态节奏一致。

### Consumer（只读）
- Router：`internal/router/router.go:417` `newChannelHealthGate` 加载 config/state（`:439` `LoadState`）；`:454` `allow` → `:512` `channelhealth.GateDetailed`；`:776` `probeAll` 在任何 transport probe 前执行 gate，拒绝的后端生成 synthetic unhealthy 且不拨号；`:857` `CandidatesFor` 使用过滤后的候选。
- 判定语义：`internal/channelhealth/gate.go:34` `GateDetailed` → `internal/channelhealth/status.go:231` `HealthyForDecision`（no_data / placeholder / config hash / freshness TTL / open-half-open / threshold / binding）。
- Keeper shadow：`internal/keepersnap/keepersnap.go:300` `ReadChannelProbeLatest`；`:305` 写入 `Snapshot.ChannelProbe`（`json:"channel_probe"`）；`internal/bridgedb/channel_probe.go:180` 读取最新 tick，默认 5 分钟 freshness（`:25`）。
- Exec 诊断接线（本分支移植）：`cmd/bridge/exec.go:90` `-router-log`/`BRIDGE_EXEC_ROUTER_LOG` 默认开；`:142` 在加载配置前 `installExecRouterLog`；`:874` 将 router.Logf 接到 stderr。

## 本分支改动（小改动直接接线）

1. 移植 `0593a2677` 的调度接线与 exec router 日志：
   - `deploy/channel-health-probe/{run-probe.sh,install.sh,deploy-ensure.sh}`
   - `deploy/cron/bridge-channel-health-probe.cron`
   - `deploy/systemd/bridge-channel-health-probe.{service,timer}`
   - `deploy/test_channel_health_probe_install.py`、`Makefile` 目标、`docs/channel-health-probe.md`
   - `cmd/bridge/exec.go`、`cmd/bridge/exec_router_log_test.go`
   - `docs/lifecycle-registry.md`（解决与 HEAD 的 BRIDGE_DASH_DB_READ_* 行冲突：两侧行全部保留）
2. 修正 0593a2677 的调度入口：原入口只跑 `channel-health probe`，不会写 `channel_probe_*` 行；改为 `channel-health-ticker -ticks 1`，单轮同时写 state 与 DB 行。
3. 修正节奏：原 5min timer/cron 与默认 `freshness_s=300` 无余量（抖动/耗时会造成 stale 窗口让 router fail-closed）；改为 2min，并同步 installer 检查、文档、回归测试。
4. 未改生产主机；未改共享 `/work/bridge`。

## 验证命令与真实输出

### 构建 / 单测
```text
$ go build -o /tmp/channel-health-consume-20261224.GfG3vW/art/bridge ./cmd/bridge
BUILD_OK

$ go test -count=1 ./internal/channelhealth ./internal/router ./internal/keepersnap ./internal/preflight ./internal/bridgedb
ok github.com/stickland1101/bridge/internal/channelhealth 1.635s
ok github.com/stickland1101/bridge/internal/router 7.703s
ok github.com/stickland1101/bridge/internal/keepersnap 0.225s
ok github.com/stickland1101/bridge/internal/preflight 22.293s
ok github.com/stickland1101/bridge/internal/bridgedb 11.777s

$ go test -count=1 -v ./cmd/bridge -run 'ExecRouterLog'
--- PASS: TestInstallExecRouterLog (0.00s)
--- PASS: TestExecRouterLogFlagAndEnv (0.00s)
PASS

$ python3 deploy/test_channel_health_probe_install.py
Ran 7 tests in 0.770s
OK

$ python3 scripts/validate-lifecycle-registry.py
GREEN registry=docs/lifecycle-registry.md rows=126 cap=45 dead-code=7 dual-write=16 kill-switch=30 shadow=20 workaround=8
```

### 既有冒烟（使用本次构建的二进制）
```text
$ bash test/channel_health_smoke.sh <built-bridge>        # rc=0
SMOKE ASSERT OK: no secret or raw body leaked; all v2 smoke checks passed

$ bash test/channel_health_router_smoke.sh <built-bridge> # rc=0
order=hy
rejected=subq: channel-health: open:rate_limited (transient) [code=backend_unhealthy]
ticker db rows: ticks=1 results=2
ROUTER_SMOKE_OK

$ bash test/channel_health_shadow_smoke.sh <built-bridge> # rc=0
PASS channel_health_shadow_smoke members=3 transfers=2 rows=2 exit_delta_h=24.0
```

### 调度入口真跑（env 文件 → run-probe.sh → ticker → state+DB → router/keeper 消费）
```text
WRAPPER_OUT tick=probe-1798074267089060800 finished_at_ms=1798074267179 mode=shadow results=2
WRAPPER_DB_TICKS [('probe-1798074267089060800', 'shadow', 2, 1, 1)]
WRAPPER_DB_ROWS [('probe-1798074267089060800', 'hy', 'closed', 'ok', 0), ('probe-1798074267089060800', 'subq', 'open', 'auth_disabled', 1)]
WRAPPER_PRODUCER_OK ticker wrote state+2 DB rows; subq open/auth_disabled
trace=dc3d1a69 backend=hy tier=resident reason=resident ready: relay 健康探活通过，slots 0/4 jobs，load1 0.00，mem_avail 0MB
order=hy
rejected=subq: channel-health: open:auth_disabled (permanent) [code=backend_unhealthy]
WRAPPER_ROUTER_CONSUME_OK wrapper-written state gated subq; state unchanged
WRAPPER_KEEPER_VIEW {"status": "ok", "tick_id": "probe-1798074267089060800", "mode": "shadow", "observed_at_ms": 1798074267179, "age_s": 0, "results_total": 2, "ok": 1, "open": 1, ...}
WRAPPER_KEEPER_CONSUME_OK snapshot read wrapper ticker DB row
DEPLOY_ENSURE_OK isolated cron target matches checked-in 2min schedule
```
（`DEPLOY_ENSURE_OK` 在隔离 `--cron-dir`/`--log` 下验证 `deploy-ensure.sh --ensure/--check` 与源 cron 文件逐字节一致，未触碰主机 `/etc/cron.d`。）

### 构造真实 DB 行验证消费边界
```text
DB_TICKS [('e2e-tick-1-1', 'shadow', 2, 1, 1)]
DB_ROWS [('e2e-tick-1-1', 'hy', 'closed', 'ok', 0), ('e2e-tick-1-1', 'subq', 'open', 'auth_disabled', 1)]
PRODUCER_OK ticker wrote state+2 result rows; subq open/auth_disabled
order=hy
rejected=subq: channel-health: open:auth_disabled (permanent) [code=backend_unhealthy]
ROUTER_CONSUME_OK ticker-written state gated subq; state file unchanged
KEEPER_CONSUME_OK snapshot read ticker DB row
CONSTRUCTED_ROW tick=e2e-constructed-2 subq=closed/ok hy=closed/ok
KEEPER_VIEW_2 {"status": "ok", "tick_id": "e2e-constructed-2", "mode": "shadow", ..., "ok": 2, ...}
order=hy
rejected=subq: channel-health: open:auth_disabled (permanent) [code=backend_unhealthy]
ROUTER_IGNORES_DB_ROW_OK newest DB row says closed/ok but router still gates via state file
```

### 生产主机只读审计（未改主机）
```text
$ crontab -l
no crontab for collin
$ ls -1 /etc/cron.d
e2scrub_all
sysstat
$ ls ~/.config/systemd/user
No such file or directory
$ ls -l /usr/local/bin/bridge
-rwxr-xr-x 1 root root 22229152 Dec 23 17:56 /usr/local/bin/bridge
$ ls ~/.local/state/bridge
（无 channel-health.json、无 bridge.db）
$ /usr/local/bin/bridge channel-health status -json
{"ok": true, "state_missing": true, "state_path": "/home/collin/.local/state/bridge/channel-health.json",
 "freshness_ttl_s": 300, "channels": [8 个 channel 全部 state=no_data, healthy=false, last_error=binding_unresolved]}
$ /usr/local/bin/bridge snapshot -json ... -bridge-db /home/collin/.local/state/bridge/bridge.db
{"status": "no_data"}
$ find /home/collin /work /var/lib -maxdepth 5 -name bridge.db
（无输出）
```

## 新问题 / 后续最小计划

1. **生产主机尚未启用定时 producer（UNKNOWN）**：主机没有 scheduler、state、DB、channel-health env 文件；`/usr/local/bin/bridge` 仍是 Dec 23 构建。最小落地步骤（部署侧执行，不在本任务改主机）：
   - 部署包含本分支/合并后代码的 bridge 二进制；
   - 在 `~/.config/bridge/channel-health.env` 配置 `BRIDGE_CHANNEL_HEALTH_CONFIG`、`BRIDGE_DB` 及密钥引用（不落明文密钥）；
   - 执行 `bash deploy/channel-health-probe/deploy-ensure.sh`（systemd timer 优先，否则 cron 兜底），再 `deploy-ensure.sh --check`；
   - 等待一轮后核对 `channel-health status -json`（`state_missing=false`、无 errors）与 `SELECT COUNT(*) FROM channel_probe_ticks/channel_probe_results`、`bridge snapshot -json` 的 `channel_probe`。
2. **DB 行与路由的边界**：当前 `channel_probe_*` 行是 keeper shadow 视图，router 只读 `channel-health.json` state；这是现有设计，不是 bug。若未来要求“DB 行直接驱动 router”，属于大改动（需要 router 读 DB 的锁/迁移/回退路径与双读对账），本任务不建议在出口日前做；最小计划是先保持 state 为路由单一输入，DB 行做 keeper 审计/影子对账。
3. **旧报告说明**：`reports/channel-health-next-0848-20261223.md`（随 0593a2677 移植保留）记录的是原分支的 5min/`channel-health probe` 形态；本分支已按上面的 2min/`channel-health-ticker -ticks 1` 修正，以本报告与 `docs/channel-health-probe.md` 为准。
