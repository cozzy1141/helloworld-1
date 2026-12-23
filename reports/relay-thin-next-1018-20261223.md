# 台数变薄下一跳（1018）结算报告

- 日期：2026-12-23
- 分支：`fix/relay-thin-next-1018-20261223`（base `main` @ `02af4fc`）
- Marker：`RELAY-THIN-NEXT-1018-DONE`
- 仓库：`bridge`；`colab-lab` 只读核对，未跨仓修改。
- 生产配置/cron：未改、未装。

## 1. 结论

1. **bridge 侧的下一跳缺口已补一个切面**：默认池（colab/kaggle/resident）从 relay 快照里消失时，旧代码把该池当“未观测”静默跳过：`pool_agents_low` 不评估，`total_relay_agents_low` 还可能拿部分和（只加已观测池）当总数而误报。现在：未观测池 = UNKNOWN，并开 `pool_relay_unobserved:<pool>`；总数只在三个默认池全部观测时才“已知”。
2. **colab-c/colab-d 为何消失（回收/掉线/口径）在现网是 UNKNOWN**：本环境没有生产 `relay-status.json`、`bridge.db`、`rotation.json`/`state.json`，无法用真实 9→7 数据归因。代码级口径检查见 §2；不能用默认值或推断冒充现网值。
3. **补台是否在跑、账号 backoff 是否锁死：代码路径 PASS，现网状态 UNKNOWN**（同上，缺生产状态）。

## 2. fail-first 核（逐项，UNKNOWN 不当 PASS）

| # | 检查项 | 结论 | 证据句柄 | 说明 |
| --- | --- | --- | --- | --- |
| F1 | colab-c/colab-d 消失是回收、掉线还是口径 | **UNKNOWN** | 需生产 relay/rotation/lease 日志；本环境仅有代码与报告 | relay-status 只有当前计数，没有“上一个持有者为何消失”的历史，单看计数无法区分回收与掉线 |
| F1a | 口径：relay-status `groups[].agents` 总和 vs dash 对账 `relay_agents` | **PASS（代码级）** | `internal/dash/session_reconcile.go:786`（Count=逐组 Agents 求和）、`:690-730`（by_pool 只在组内单池时归属，跨池不拆） | 同一快照下总数同源求和，不会凭空少算；by_pool 对跨池组有意不拆 |
| F1b | 口径：`pool_watermark.relay_agents` vs relay-status | **PASS（同一观测内总和一致；by_pool 可不同）** | `internal/bridgedb/supply_watermark.go:323-356`（先按 members，余数按 backends 权重拆）、`:358-385`（覆盖池） | 与 F1a 的差别只是跨池组拆法；不是台数丢失。`relay_agents` 表另按 `(group,canonical name)` 去重（`internal/bridgedb/relay_agents.go:143-147`），别名归一时行数可能小于组 agents |
| F1c | 现网 “relay_agents vs relay-status agents=3” 数值一致 | **UNKNOWN** | 无生产 DB/status；三源时间戳不同：`relay-status.updated` / `pool_watermark.observed_at_ms` / `relay_agents.last_seen_at` | 跨时间戳比较会造出假不一致；直接路径下缺失组还会保留 60s（`internal/bridgedb/relay.go:113-127`），owner 路径则立即替换（`relay_snapshot.go:120-129`） |
| F2 | 补台 bringup 是否在跑 | **代码 PASS / 现网 UNKNOWN** | `colab-lab/harness/rotation.py:2517`（`_pool_replace_dead`）、`:1763-1789`（8/hr 限流）、`:305`/`:515`（STARTING 并行帽） | 路径存在且有测试；10:03–10:21 是否真的在跑需要 rotation 日志/state，本环境不可达 |
| F3 | backoff 是否“自续期锁死” | **代码不变量 PASS / 现网 UNKNOWN** | `rotation_controller.py:1812-1836`（裁剪只删非 live id，live 保留）、`:2788-2820`（短命计数/档位）、`rotation.py:135-141`（120→600→1800→7200s 上限） | 没有“每 tick 自续期”的无界增长；但连续短命回收可让账号长期停在 7200s 档，这是有界的设计行为。现网是否被锁需状态文件 |
| F4 | 缺失默认池是否被当 0 | **修复前 FAIL → 修复后 PASS** | 新测试 `TestSupplyRelayTotalUnknownWhenADefaultPoolIsUnobserved`、`TestSupplyUnobservedPoolOpensAndClosesAlert`、`TestSupplyTotalAlertDoesNotFireOnPartialRelayObservation` | 修复前：部分观测 `relayTotal` 返回 `total=8 known=true`；缺失池无告警；部分总数可开 total 告警。修复后全部通过 |

PLAN P0“台数/Colab 补台闭环”：在可访问工作区（`/work` 最大深度 2）未找到该 PLAN 原文，**UNKNOWN**；最接近的仓内文档是 `reports/colab-supply-audit-20261220.md` 与 `reports/pool-watermark-stale-20261222.md`，只能作为代码级参考，不能当现网实测。

## 3. 本切面实现（只改一个点）

改动文件：

- `internal/bridgedb/supply_watermark.go`（+53/−6）
- `internal/bridgedb/supply_watermark_test.go`（+124）

行为：

1. `relayTotal()` 要求 colab/kaggle/resident 三个默认池都 `RelayObserved`；任一缺失或未观测 → `(0,false)`（UNKNOWN），不再返回部分和。可选池（如 modelscope）在观测到时仍计入，缺失不会让完整总数变 UNKNOWN。
2. 新增规则 `pool_relay_unobserved`：某默认池在保留窗口内**曾被真实观测**、当前又缺失/未观测 → 开 `critical` 告警；恢复观测 → 自动关闭。从未观测过的池在冷启动时不开（那是普通 UNKNOWN，不是“消失”）。

不做的事：没有改 relay 注册/回收、没有改 colab-lab、没有改阈值默认值、没有装 cron、没有写生产配置。

## 4. 登记面清单

| 面 | 内容 | 理由 |
| --- | --- | --- |
| registry | **无新增 CLI 子命令/工具/MCP/skill**；只新增告警规则字符串 `pool_relay_unobserved` | 复用既有 `supply_alerts` 行，不扩命令面 |
| env | **无新增环境变量**；`BRIDGE_SUPPLY_*` 阈值/默认值未改 | 新规则是即时告警，不需要新旋钮；逃生开关仍可用 `BRIDGE_SUPPLY_WATCH_DISABLED` 关 stale 规则（不影响本规则） |
| 双写面 | **无新增写者**：DB 仍是权威（`RecordSupplyWatermark` → `evaluateSupplyAlertsTx` → `applySupplyRuleTx`），lane-inbox 仍是既有的提示副本（`writeSupplyInbox`/`laneinbox.NotifyLifecycle`） | 没有并行写路径；告警行和 inbox 事件同源 |
| 冲突面 | R5 `fix/relay-supply-r5-20261223` 改 `evaluateSupplyStaleTx` 的 hold 锚；R6 `fix/relay-supply-r6-20261223` 改 `db_supply.go` 的 `-max-age` 与 `RequiredSupplyPools()`。本切面只改 `relayTotal()` 与 `evaluateSupplyAlertsTx()` | 合并时 `isDefaultSupplyPool()` 应让位给 R6 的 `RequiredSupplyPools()`，避免两套默认池清单（合并提示，不是本支缺陷） |
| schema | **无迁移、无新表/列/索引**；`supply_alerts` 复用 rule/object/dedupe_key/state，`pool_watermark` 不变 | 回滚只需 revert 本提交；已写入的 `pool_relay_unobserved:*` 行旧代码不会评估，需人工关闭或等恢复后由新代码关闭 |

## 5. 全流程节

资源清单（只读）：

- 文件：`relay-status.json`、`backends.json`、`leases.json`、`colab-lease.json`、`kaggle-lease.json`、`sessions.jsonl`。
- 表：`relay_groups`、`pool_watermark`、`supply_alerts`（另有 `relay_agents` 作为口径对照）。
- 告警副本：`lane-inbox/supply-watermark-alerts/`。

不存在时怎么办：

- 无 DB：`bridge db supply` 走 no-db 空态并退出，不建库（`cmd/bridge/db_supply.go:18-26`）。
- 无 relay-status / 无 relay 观测：所有池 UNKNOWN，不写合成 0（`relayObservedPools` 的注释与 `relay_observed` 语义）。
- 池从未观测过：不开 `pool_relay_unobserved`（新测试覆盖冷启动）。
- 曾经观测、现在消失：开 `pool_relay_unobserved:<pool>`，总数转 UNKNOWN。
- lease/backends 文件缺失：采集器按空态跳过，不伪造“已观测空集”（CLI 帮助与 collect 的 skipped 输出）。

整树门：

```
$ go test ./... -count=1 -p 1
94 个包 ok，0 FAIL；串行（-p 1）跑完整树，无并发争用导致的偶发超时。
$ go test ./... -p 1   # 缓存确认
rc=0
```

改动包另有定向结果：

```
$ go test ./internal/bridgedb/ ./internal/dashcollect/ -count=1
ok  github.com/stickland1101/bridge/internal/bridgedb   58.477s
ok  github.com/stickland1101/bridge/internal/dashcollect 23.469s
$ go build ./... && go vet ./internal/bridgedb/ ./internal/dashcollect/
build+vet rc=0
```

## 6. 冒烟（真 CLI 调用，不是 unit/build/vet）

构建：

```
$ go build -o /tmp/lane-1018-tmp-3e01d744/bridge ./cmd/bridge
# rc=0
```

真跑（每轮都是 `bridge db collect-dash -once` + `bridge db supply -json`，用隔离 HOME/DB）：

```
$ /tmp/lane-1018-tmp-3e01d744/smoke/run.sh /tmp/lane-1018-tmp-3e01d744/bridge /tmp/lane-1018-tmp-3e01d744/smoke
== round1: all pools observed (3/3/3) ==
collect rc=0 ok=True skipped=['modelscope-leases:/tmp/lane-1018-tmp-3e01d744/smoke/home/.config/bridge/modelscope-lease.json']
== round2: colab relay group vanished (wait out the 60s absent-row guard) ==
collect rc=0 ok=True skipped=['modelscope-leases:/tmp/lane-1018-tmp-3e01d744/smoke/home/.config/bridge/modelscope-lease.json']
== round3: colab restored ==
collect rc=0 ok=True skipped=['modelscope-leases:/tmp/lane-1018-tmp-3e01d744/smoke/home/.config/bridge/modelscope-lease.json']
round1 open=[]
round2 open=['pool_relay_unobserved:colab'] colab={'relay_agents': 0, 'relay_observed': False}
round3 open=[]
SMOKE PASS: quiet -> pool_relay_unobserved:colab open (colab UNKNOWN) -> closed
SMOKE_RC=0
```

关键含义：round2 的 colab 是 `relay_observed=false`（UNKNOWN），不是 0；同时没有 `total_relay_agents_low` 误报；round3 恢复后自动关闭。告警副本也落到了 `lane-inbox/supply-watermark-alerts/`（`SUPPLY-pool_relay_unobserved-colab-OPEN` / `...-CLOSED`）。

## 7. 新问题（本次发现）

1. **`pool_agents_low` 在池变为未观测后会“挂着不更新”**：其谓词在 `!RelayObserved` 时返回 `known=false`，规则不再评估，已开的低水位告警既不自关也没有新心跳；新规则会并行再开一条。建议后续合并时在 unobserved 状态下显式关闭/标注低水位告警。
2. **同一秒内 relay 快照内容变化会被 `ErrConflict` 挡住**：`internal/bridgedb/relay_snapshot.go:114-117` 在 `ObservedAtMS` 相同而 fingerprint 不同时返回冲突，采集中会保留旧快照，直到 relay 下一次 5s 心跳。本次冒烟两次命中（round2/round3 之间必须错开 1s），属有界的观测延迟，不是数据丢失。
3. **`relayObservedPools` 只按具名 members/backends 标覆盖池**：若某组 `agents` 大于具名成员数，余数会按后端权重记到某个池（`:323-356`），但该池可能没被标为 observed（`:358-385`），于是该池有 `relay_agents>0` 却 `relay_observed=false`，低水位告警被抑制、总数转 UNKNOWN。生产相关性 UNKNOWN，需真实快照才能判断。

## 8. 结算

- Marker：`RELAY-THIN-NEXT-1018-DONE`
- 代码头（checkpoint）：`7d5a82f`（`supply: unobserved default relay pool is UNKNOWN, not 0`）
- 支：只推 `fix/relay-thin-next-1018-20261223`；未推 `main`/`beta`；未删分支。
- ls-remote 自核（checkpoint 时）：

```
$ git ls-remote --heads origin fix/relay-thin-next-1018-20261223
7d5a82faad3ad9f4bbe17b3e2ed2a9f8c2813ca5	refs/heads/fix/relay-thin-next-1018-20261223
$ git rev-parse HEAD
7d5a82faad3ad9f4bbe17b3e2ed2a9f8c2813ca5
```

报告提交是 checkpoint 的子提交；最终支头以推送后的 `git ls-remote` 为准（报告无法包含自身提交的 sha），最终 sha 写进 lane 回执。本地 `git rev-parse HEAD` 与远端同名支头逐字符自核后才算完成。

- 凭据：未记录任何凭据值。
- 现网值：colab-c/colab-d 归因、9→7 台实测、bringup 运行状态、账号 backoff 锁状态均为 **UNKNOWN**，未用代码默认值冒充。
