# Dash/collect enable R3 (2026-12-22)

Marker: `DASH-COLLECT-ENABLE-R3-DONE`

- repo: `bridge`
- branch: `fix/dash-collect-enable-r3-20261222`
- isolated worktree: `/work/bridge-dash-collect-r3`
- base: `5cdc51b0760569949f5a375f2e514a3a2217725a`（`Merge pull request #60 from stickland1101/beta`）
- code checkpoint: `cddad1034e6df420e2022b93b019600ebd61b3fa`（已推本支；未合 beta/main，未部署）
- settlement: 本报告提交（见 `git log`）
- production control plane: `hcss-ecs-47d5`（只读核对；未写生产配置）

结论：R3 需要补的两块都已在独立分支落地并真跑冒烟：

1. **collect 生产发布失败修复**：`EventInputs` 之前把完整
   `sessionlog.Event` 无界 `json.Marshal` 成 `payload_json`，撞上
   `bridgedb` 的 `maxEventPayloadBytes = 16 << 10` schema 上限，导致整轮
   `collect-dash/publish` 失败。本支加入有界编码，保留身份字段并保证
   `<=16384` 字节，真实 `SyncDashEvents` 路径已验证。
2. **dash 读切流默认关 + 明确回滚**：新增
   `BRIDGE_DASH_DB_READ_ENABLE` / `-dash-db-read-enable`（默认 false），
   叠加 shadow 复核日期门 `2026-12-28`，以及永远优先的
   `BRIDGE_DASH_DB_READ_DISABLED=1` 回滚开关。裸 `-bridge-db` 路径不会
   静默翻转四个 dash 读域。

生产 enable 本 lane 未执行；步骤写在文末，交 keeper/main session 在合并部署后按顺序执行。

## 只读生产核对（证据）

所有生产文件只通过 workspace 只读工具查看；未执行写操作，未读取/输出任何凭据值。

| 检查 | 只读实测 | 判定/限制 |
|---|---|---|
| `bridge.db` 实时状态 | `bridge.db` 462,524,416 bytes，mtime `2026-12-22 09:56`；`bridge.db-wal` 8,684,992 bytes，`bridge.db-shm` 32,768 bytes；另有 `bak-pre616fa1c/preaf26006/pred45605a-20261222` 备份 | 文件仍在增长；本环境无法直接对宿主 `bridge.db` 执行 SQL 计数，行数证据取自生产自身 collect 日志，未把推断当实测 |
| collect 生产日志 | `collect-dash.cron.log` 391,753 bytes，mtime `2026-12-22 09:56`；正常 `target=` 行可见 `components=19 leases=20..21 sessions=97..105 events=4096 skipped=`（不同时段还有 `sessions=48..77`、`telemetry=733..740`） | collect 曾成功写入并持续有正常行；`telemetry=` 在不同版本/时段有无，未拿它推断调度状态 |
| collect 发布错误 | 日志尾部连续出现 `bridge db collect-dash: collect-dash/publish: bridgedb: invalid input: JSON payload exceeds 16384 bytes`（尾部块内 ≥10 连发） | **新问题已在本支修复**；生产未部署前仍会继续失败 |
| `bridge-dash` 容器相关失败 | 日志中多次出现 `Error response from daemon: No such container: bridge-dash` | 宿主定时命令按仓库模板尝试 `docker exec bridge-dash`，但对应时段容器不存在；仅为日志证据，容器当前状态未单独断言 |
| dash 数据源 | `~/.config/bridge` 无 `dash.env`；`dash-history.jsonl` 3,844,333 bytes，mtime `2026-12-16 16:24`，尾部最后样本 `ts=1797438256`（`2026-12-16 16:24:16 UTC`） | 文件证据显示 dash 历史写入已停在 12-16；没有观察到新读切流开关生效，默认仍走 legacy/未切流 |
| collect 调度器来源 | `/home/collin/.local/state/bridge/crontab.bak-2026-11-23` 无 collect-dash 行；`/etc/cron.d/bridge-collect-dash` 不存在；`~/.config/systemd/user` 无 timer 文件；root `crontab` 读取 permission denied | **调度器 provenance 不能从可访问路径证实**；不把「文件缺失」推断成「root crontab 不存在」。日志中 `target=/home/bridge/...` + `docker exec bridge-dash` 形态与仓库 `/etc/cron.d` 模板一致，仅作佐证 |
| 7867/collect-solidify 三步入账口径 | 本 checkout 是 grafted/shallow，仅可达基段 `5cdc51b`；`reports/collect-solidify-enable-20261222.md` 与仓库内 `deploy/collect-dash-cron/*`、systemd/cron 模板证明该载荷内容已在本基线，但本地 git 历史无法证明远端 `d025e693 -> beta` 祖先关系 | ancestry 以远端合并记录/报告为准，不用浅历史作断言；本支不改该安装器语义 |

### 只读对账计数

生产 `bridge.db` 的直接 SQL 查询在当前 workspace 工具/沙箱边界内不可达（沙箱看不到宿主 `/home/collin` 真实状态，workspace 工具只读文件不执行 SQL）。因此对账使用**生产自身 collect 输出**与隔离环境真实 SQLite 结果：

- 生产正常输出：`components=19 leases=20..21 sessions=97..105 events=4096`，说明四个 dash 域都有历史成功发布；当前尾部发布因 16384 字节错误受阻。
- 隔离冒烟真实 SQLite（同一 `CollectOnce` + `SyncDashEvents` 路径，含 60KB+ reason/16KB+ cwd 的超大事件）：`backends=1 leases=0 sessions=2 events=2`，`source_observations=4`，`max(length(payload_json))=10114 <= 16384`，身份字段 `id=sess-big trace=trace-big lane_id=lane-big` 保留，`cwd` 截到 10000 字符。
- 结论：四域 `source_observations` 计数语义一致（4 个域），修复后真实超大行可发布，不再触发 schema 上限。

## 改动清单

| 文件 | 内容 |
|---|---|
| `internal/dash/db_read_enable.go`（新） | `BRIDGE_DASH_DB_READ_ENABLE` / `BRIDGE_DASH_DB_READ_DISABLED`；`DashDBReadCutoverStatus` 返回 `default_off`、`shadow_window_until_2026-12-28`、`enabled`、`rollback_disabled`；回滚永远优先；`DashDBReadCutoverStart = 2026-12-28` |
| `internal/dash/unified_sources.go` | 四个 dash 域（components/leases/sessions/events）在未显式设置 `BRIDGE_DB_READ` 时，必须过新默认关开关；裸 `-bridge-db` 不再单独翻转；`lane_queue` 保持历史 path-only 行为 |
| `internal/dash/dash.go` | `Config.DashDBReadEnable` |
| `cmd/bridge/dash.go` | 新 `-dash-db-read-enable`（默认 false）；开启且 `-bridge-db` 为空时回落到 `bridgedb.DefaultPath()`；日志输出 `DB 读切流: ...`（启用/回滚时） |
| `deploy/docker/compose.control.yml` | dash 容器注入 `BRIDGE_DASH_DB_READ_ENABLE=${...:-0}` 与 `BRIDGE_DASH_DB_READ_DISABLED=${...:-0}` |
| `internal/dashcollect/collect.go` | `eventPayloadLimit = 16 << 10`；`boundedEventPayload` 对超限事件逐级缩减可变文本并保留身份字段，极端情况回落有界身份信封；`EventInputs` 改用该函数 |
| `internal/dash/db_read_enable_test.go`（新） | 默认关、shadow 日期门、env/flag/回滚优先级、四域必须显式开关 |
| `internal/dashcollect/event_payload_test.go`（新） | 超大事件经 `EventInputs` 后真实 `SyncDashEvents` 可接受，`payload_json <= 16384` 且身份保留 |
| `scripts/dash-db-read-cutover-status.sh`（新） | 只读状态/预检脚本，支持 `--require-enabled` 与 `DASH_DB_READ_NOW_DATE`（测试日期门） |
| `docs/lifecycle-registry.md` | 登记新增 env 两项、更新 shadow 行并新增 `dash-db-read-disabled` kill-switch 行 |

## 测试与构建（确切命令 + 原始 rc）

```text
$ cd /work/bridge-dash-collect-r3 && GOPROXY=off go build ./...
BUILD_RC=0

$ gofmt -l cmd/bridge/dash.go internal/dash/dash.go internal/dash/unified_sources.go \
    internal/dash/db_read_enable.go internal/dash/db_read_enable_test.go \
    internal/dashcollect/collect.go internal/dashcollect/event_payload_test.go
GOFMT_RC=0

$ bash -n scripts/dash-db-read-cutover-status.sh
BASH_SYNTAX_RC=0

$ GOPROXY=off go test -p 1 -run 'TestDashDBReadCutover|TestUnifiedDashDomainsNeedExplicitReadSwitch' -v ./internal/dash
=== RUN   TestDashDBReadCutoverDefaultOff
--- PASS: TestDashDBReadCutoverDefaultOff (0.00s)
=== RUN   TestDashDBReadCutoverRequiresShadowWindow
--- PASS: TestDashDBReadCutoverRequiresShadowWindow (0.00s)
=== RUN   TestDashDBReadCutoverEnvAndRollback
--- PASS: TestDashDBReadCutoverEnvAndRollback (0.00s)
=== RUN   TestUnifiedDashDomainsNeedExplicitReadSwitch
--- PASS: TestUnifiedDashDomainsNeedExplicitReadSwitch (0.00s)
PASS
ok  	github.com/stickland1101/bridge/internal/dash	0.068s
RC=0

$ GOPROXY=off go test -p 1 ./internal/dashcollect
ok  	github.com/stickland1101/bridge/internal/dashcollect	22.575s
RC=0

$ GOPROXY=off go test -p 1 ./internal/bridgedb
ok  	github.com/stickland1101/bridge/internal/bridgedb	35.237s
RC=0

$ GOPROXY=off go test -p 1 -run 'TestDashCollect' -v ./cmd/bridge
--- PASS: TestDashCollectOptionsWiring (0.00s)
--- PASS: TestDashCollectWiringCallSiteIsComplete (0.01s)
PASS
ok  	github.com/stickland1101/bridge/cmd/bridge	0.147s
RC=0

$ GOPROXY=off go test -p 1 -run TestEventInputsBoundsOversizedPayload -v ./internal/dashcollect
--- PASS: TestEventInputsBoundsOversizedPayload (0.48s)
PASS
ok  	github.com/stickland1101/bridge/internal/dashcollect	0.48s
RC=0

$ python3 scripts/validate-lifecycle-registry.py
GREEN registry=docs/lifecycle-registry.md rows=106 cap=42 dead-code=7 dual-write=13 kill-switch=22 shadow=14 workaround=8
RC=0
```

整包 `go test -p 1 ./internal/dash` 跑出既有失败
`TestTwoPassiveDashboardsLeaveStateUntouched`（30.34s，`relay_agents` 源被
判 stale 导致 degraded），与上一份 `collect-solidify-enable` 报告记录的既有失败一致；
在干净基线上同样失败，本支未触碰该被动面板路径。`internal/dashcollect` 整包 rc=0。
测试启动时宿主另有 `/root/bridge-lq-final` 的 `go test -count=1 -p 4 ./...`
争用 CPU，导致更早一次 120s 超时，后续串行 `-p 1` 全部完成。

## 冒烟（隔离目录、真二进制、真 SQLite；确切命令 + rc 原文）

工作目录 `/tmp/dash-collect-r3-smoke`，全部路径/端口/HOME 隔离，不碰宿主状态。

### 1. 真实 `collect-dash -once`：超大事件发布

夹具含一个 60KB reason + 16KB cwd 的 END 事件和一个普通 START 事件：

```text
$ $T/bridge db collect-dash -once -db $T/state/bridge.db \
    -backends $T/backends.json -leases $T/leases.json \
    -colab-lease $T/colab.json -kaggle-lease $T/kaggle.json \
    -modelscope-lease $T/ms.json -modelscope-ai-lease $T/msai.json \
    -sessions $T/sessions.jsonl -relay-status $T/relay-status.json \
    -provider-status-dir $T/provider-status -lock-timeout 2s
collect rc=0
target=/tmp/dash-collect-r3-smoke/state/bridge.db components=1 leases=0 sessions=2 events=2 telemetry=0 skipped=relay:/tmp/dash-collect-r3-smoke/relay-status.json: invalid relay status version, groups, or timestamp

SQLite (mode=ro):
backends 1
leases 0
sessions 2
events 2
source_observations 4
max event payload 10114
sources [('components', 1), ('events', 2), ('leases', 0), ('sessions', 2)]
```

（`skipped=relay:...` 是空夹具 relay-status 格式未补齐的预期跳过，不影响四域发布。）

### 2. 真实 `bridge dash` HTTP 启动：默认关 / 预窗口 / 回滚

```text
$ $T/bridge dash -listen 127.0.0.1:18765 -interval 1 -history 5 -procs 2 \
    -config $T/backends.json -bridge-db $T/state/bridge.db -legacy-sqlite-reads \
    -events-file $T/sessions.jsonl -relay-status $T/relay-status.json \
    -state $T/state/history.jsonl -audit-file $T/state/audit.jsonl -admin-file "" \
    -agent-ops $T/state/agent-ops.jsonl -agents=false -collect-interval 0 &
$ curl -fsS --max-time 5 http://127.0.0.1:18765/api/state > $T/state-off.json
dash_off curl_rc=0
db_read_shadow False diff None

# 显式开 flag，但当前日期 2026-12-22 仍在 shadow 窗口内
$ BRIDGE_DASH_DB_READ_ENABLE=1 $T/bridge dash ... -listen 127.0.0.1:18766 ...
curl_rc=0
db_read_shadow False diff None

# 同时给回滚开关，回滚优先
$ BRIDGE_DASH_DB_READ_ENABLE=1 BRIDGE_DASH_DB_READ_DISABLED=1 $T/bridge dash ... -listen 127.0.0.1:18767 ...
curl_rc=0
  DB 读切流: false (rollback_disabled)
db_read_shadow False diff None
```

### 3. 只读状态脚本：默认关 / 未过日期门 / 日期门后 / 回滚

```text
$ bash scripts/dash-db-read-cutover-status.sh
state=default_off date=2026-12-22 enable=0 disabled=0
status_default_rc=0

$ bash scripts/dash-db-read-cutover-status.sh --require-enabled
state=default_off date=2026-12-22 enable=0 disabled=0
status_require_default_rc=1

$ BRIDGE_DASH_DB_READ_ENABLE=1 DASH_DB_READ_NOW_DATE=2026-12-29 \
    bash scripts/dash-db-read-cutover-status.sh --require-enabled
state=enabled date=2026-12-29 enable=1 disabled=0
status_enabled_jan_rc=0

$ BRIDGE_DASH_DB_READ_ENABLE=1 BRIDGE_DASH_DB_READ_DISABLED=1 \
    bash scripts/dash-db-read-cutover-status.sh
state=rollback_disabled date=2026-12-22 enable=1 disabled=1
status_rollback_rc=0
```

## 新问题（立即上报）

1. **`JSON payload exceeds 16384 bytes` 持续阻断生产 collect 发布（本支已修，未部署）**：
   生产 `collect-dash.cron.log` 尾部连续失败，根因是 `EventInputs` 对整条
   `sessionlog.Event` 无界序列化，超过 `bridgedb.maxEventPayloadBytes`。本支
   `cddad10` 修复并用超大夹具走通真实 `SyncDashEvents`；需合并部署后观察生产
   日志是否恢复 `target=` 正常行且无该错误。
2. **生产日志多次 `No such container: bridge-dash`**：宿主定时命令在对应时段
   找不到 `bridge-dash`，说明至少有过容器缺失/调度落空。影响：collect 可能
   双调度落空或 cron 失败而不自知。建议 keeper 在部署窗口核对
   `docker ps -a --filter name=bridge-dash`、collect 调度来源与日志新鲜度，
   不要据此直接假定单一路径。
3. **调度 provenance 未证实**：可访问路径中 `/etc/cron.d/bridge-collect-dash`
   缺失、无 user systemd timer、无 `dash.env`、手装 crontab 备份无 collect 行；
   root crontab 读取被拒。不要断言“没有手装 crontab”；需 root/keeper 执行
   `crontab -l -u root`（或对应 sudo 路径）确认后，按 `--adopt-crontab` 顺序处理。
4. **dash 历史陈旧**：`dash-history.jsonl` 最后写入停在 `2026-12-16 16:24`，
   与日志中 `bridge-dash` 容器缺失并存；需要 keeper 确认 dash 是否在运行/是否
   被其他入口替代。未把此现象当作读切流已生效。
5. **既有测试失败**：`internal/dash` 的
   `TestTwoPassiveDashboardsLeaveStateUntouched` 在本支和基线均因 relay stale
   失败，与本支改动无关，未夹带修复。

## 生产 Enable / Rollback 步骤（本 lane 未执行；交 keeper/main session）

前提：本支合入并部署含 `cddad10` 的镜像/二进制。任一步失败即停并保留 rc 原文。

### A. collect 调度启用（先证明新调度与 freshness，再迁旧手装）

```bash
# 1) 安装并激活：systemd user timer 优先；无用户管理器才回退 /etc/cron.d
bash deploy/collect-dash-cron/deploy-ensure.sh

# 2) 证明调度结构 + DB freshness（source_observations + pool_watermark）
bash deploy/collect-dash-cron/deploy-ensure.sh --check

# 3) 只有 2 通过后才迁移手装 crontab（自动备份，只删同命令行；先由 root 确认 crontab 内容）
bash deploy/collect-dash-cron/install.sh --adopt-crontab
```

补充只读核验（路径按实际 timer/cron 结果选择）：

```bash
python3 scripts/verify-collect-cron-freshness.py \
  --db "$HOME/.local/state/bridge/bridge.db" --max-age 180 --json
```

回滚/逃生：
- 部署级逃生：`BRIDGE_COLLECT_DASH_CRON_DISABLED=1` 后重跑安装器（移除受管 cron/unit）。
- 调度回滚：`bash deploy/collect-dash-cron/deploy-ensure.sh --disable`；手装 crontab 用 `--adopt-crontab` 打印的备份恢复。

### B. dash DB 读切流（默认关；不得早于 2026-12-28 shadow 复核）

1. **复核前保持默认**：`BRIDGE_DASH_DB_READ_ENABLE=0`（或不设），
   `BRIDGE_DASH_DB_READ_DISABLED=0`；确认 `bash scripts/dash-db-read-cutover-status.sh`
   输出 `state=default_off`。
2. **2026-12-28 复核通过后**：
   - 确认 `~/.local/state/bridge/bridge.db` 的 `source_observations` 四域新鲜、
     `collect-dash.cron.log` 不再出现 16384 错误、`bridge-dash` 容器健康；
   - 在 compose 环境设 `BRIDGE_DASH_DB_READ_ENABLE=1`、`BRIDGE_DASH_DB_READ_DISABLED=0`，
     重建/重启 dash 容器；
   - `bash scripts/dash-db-read-cutover-status.sh --require-enabled` 必须
     `state=enabled`（rc=0）；启动日志应出现 `DB 读切流: true (enabled)`；
   - 检查 `/api/state` 四域数据源切到 DB 且与 collect 日志/count 对账一致。
3. **即时回滚**：设 `BRIDGE_DASH_DB_READ_DISABLED=1` 并重启 dash（保留 enable=1 也能回滚）；
   状态脚本应为 `rollback_disabled`，启动日志 `DB 读切流: false (rollback_disabled)`，
   四域回到 legacy 路径。注意：若环境显式设置了 `BRIDGE_DB_READ` allowlist，
   该既有显式列表仍优先于新开关，需一并核对/移除。

## 全流程节

**碰的资源**：本分支/worktree `/work/bridge-dash-collect-r3`；远端仅新建并推送
`origin/fix/dash-collect-enable-r3-20261222`；本报告与上述代码/测试/脚本/registry 文件。
**未碰**：生产 `/etc/cron.d`、生产 crontab、生产 compose/容器运行栈、`~/.config/bridge`、
`bridge.db`、beta/main；未删除分支；未做凭据读取或全历史比较。

**缺失/否证处理**：root crontab 不可读、宿主 `bridge.db` 不可直接 SQL 的边界均按
`UNKNOWN`/证据限制写明，未用推测替代；若后续部署发现 `/work` 或分支丢失，按已推
checkpoint `cddad10` 重建后继续。

**后续欠账**：
1. keeper/main session 合并本支并部署，确认生产 16384 错误消失；
2. 生产按 A 步骤装 collect 调度并证明 freshness，再 `--adopt-crontab`；
3. 2026-12-28 shadow 复核后再决定是否执行 B 切流；2027-01-04 前完成 legacy 读路径退场或重新登记；
4. 处理 `No such container: bridge-dash` 与 dash 历史陈旧问题（查容器/调度实际状态）；
5. 既有 `TestTwoPassiveDashboardsLeaveStateUntouched` 另行定位。
