# POOL-WATERMARK-STALE: 台数水位停更的采样与报警接线修复（2026-12-22）

- Lane: `fix/pool-watermark-stale-20261222`
- Marker: `POOL-WATERMARK-STALE-DONE`
- Base: `origin/beta` = `176a35c2`（`f0cfe50` 是另一条未合入的 relay-agents 分支，不是本支基线）
- Branch: `fix/pool-watermark-stale-20261222`
- Head at report time: `36c7c5ad`（5 个独有 commit；marker commit 在其后）
- Merge target: `beta` only. 未合 beta、未部署、未改生产 DB。

## 1. Gate0

| Check | Evidence | Result |
|---|---|---|
| hostname | `df0a17df6f49`；不是控制面 `hcss-ecs-47d5`。12 位 hex 本身不单独证明沙箱，仅作正面落点之一 | observed |
| `/work` | 存在；`/work/bridge` 是 git 仓库（另建隔离 worktree `/tmp/pool-watermark-stale-lane`，避免踩到同仓其它 lane 的未跟踪文件） | PASS |
| remote | `origin` 经 `insteadOf` 指向 `code.stickland.top` capability broker；未匿名直连 github.com | PASS |
| disk | `df -h /tmp`：overlay 108G，104G available | PASS (>20G) |
| credentials | 只走 broker/credential helper；本报告与提交不含任何凭据值 | PASS |

## 2. 现象与判定口径

控制面 keeper 在 04:33 观测到：`bridge.db` 的 `pool_watermark` 最新 `observed_at` 已约 2.8h 旧，
`colab=3/kaggle=3/resident=1` 是旧值，且生产 `relay_agents` 为 0 行。
`7719 relay-agents-true-rows@f0cfe50` 已结算但未合并、未部署。

本报告严格遵守：**UNKNOWN ≠ PASS**。stale 的数字不是当前台数；没有新鲜证据时一律按 UNKNOWN 处理。
生产 `bridge.db` 未被读取或修改，本仓不接触生产目录。

## 3. 根因

### 3.1 已由代码/夹具证实

1. **采样停了就没有任何报警路径。** 所有 supply 规则只在
   `RecordSupplyWatermark` 内、随新样本一起求值；`SampleMaxGapMS` 只用于限制告警
   streak，并没有“距上一样本超过阈值”的规则。因此 2h48m 的空档在旧代码上不会产生
   `supply_alerts` 行，也没有 inbox 边沿。失败夹具
   `TestSupplyStaleGapOpensAlert` 在 `ecb23701` 上复现：
   `stale gap did not open watermark_stale alert: []`，rc=1。
2. **任一 legacy 源读取失败会整体提前返回，supply 永远采不到。**
   `CollectOnce` 原来在 components/leases/sessions 任一处 `err != nil` 时直接
   `return`，此时还没到 `publishRelayStatus` 和 `buildSupplyInput`。sessions 的
   bounded tail 是 strict 的：尾部一条坏行即可让每轮都失败，collect 进程还活着但
   `pool_watermark` 永久停更。回归测试
   `TestCollectOnceSourceReadErrorStillSamplesSupply` 覆盖该路径。
3. **supply 写失败被吞成 OK。** `finishDashSupply` 原来把 `SupplyError` 只塞进
   `Skipped` 并仍设 `OK=true`，`collect-dash -once` 因此 rc=0。现在 supply 写失败
   设 `OK=false`，`-once` 输出后 rc=1；daemon 循环记录 `NOT OK` 继续下一轮。
4. **部署检查只看 DB 能开，不看水位新鲜。** `collect-dash-cron/install.sh --check`
   现在额外执行 `bridge db supply -max-age 20m`；缺 DB、无行或超过 20m 都 rc=1。
5. **双调用方 + 单写者锁。** cron（每分钟）和 dash 进程内循环（60s）都会采集；
   若 owner 持有排他写锁而调用方没有 `BRIDGE_DB_SOCKET`，直连写者只能重试到超时。
   `collect-dash` CLI 在 `BRIDGE_DB_MODE=service` 无 socket 时本来就 rc=2；本次让
   `bridge dash` 的进程内循环同样 fail-fast rc=2，不再静默。

### 3.2 未能证实（生产触发点 = UNKNOWN）

没有生产日志/生产 DB 访问，无法证明 04:33 究竟是哪一个触发点：坏 sessions 尾行、
采集容器/owner 锁冲突、cron 丢失、还是 DB 写入错误被吞。上述 1–5 是代码级可证缺陷，
与“进程还在但水位停更且不报警”一致，但**不是对生产现场的事后指认**。
`relay_agents=0 行` 是 7719 未合入/未部署的独立欠账，不代表 `pool_watermark` 的 relay
计数来源为空（后者来自 relay-status 镜像）。

## 4. 失败夹具先行

Commit `ecb23701` 只加夹具，不动实现：

```
$ go test ./internal/bridgedb -run TestSupplyStaleGapOpensAlert -count=1 -v
=== RUN   TestSupplyStaleGapOpensAlert
    supply_watermark_test.go:210: stale gap did not open watermark_stale alert: []
--- FAIL: TestSupplyStaleGapOpensAlert (0.08s)
FAIL
rc=1
```

夹具构造：先写 `base` 样本，再在 `base+2h48m` 写第二轮（对应 04:33→07:21），
断言必须出现 `watermark_stale:supply` 的 open 边沿且 `supply_alerts` 有 open 行。

## 5. 修复与逃生开关

- **新增 `watermark_stale` 规则**：每轮写入后比较 `MAX(observed_at_ms) < now` 的上一
  样本；空档大于 `SampleMaxGapMS`（默认 15m）即开 `watermark_stale:supply`
  （critical）。恢复后保留 `StaleHoldMS`（默认 1h），让 keeper 轮询仍能看到；到期自动
  close。summary 带上次样本年龄和阈值。
- **逃生开关**：`BRIDGE_SUPPLY_WATCH_DISABLED=1`（也接受 true/yes/on）经
  `SupplyPolicyFromEnv` 设 `StaleAlertDisabled`，只关闭新的 stale 规则；采样和其它
  低水位告警继续。`BRIDGE_SUPPLY_STALE_HOLD_MS` 可调保留时长。默认开启，不是
  shadow-only。
- **源读取错误不再中断整轮**：记录 `Skipped`/返回聚合错误，但仍发布可读域和 supply
  快照；不可读域保持 no_data，不伪造空集。
- **stale 即 UNKNOWN（读侧）**：`supplyread.View` 在 stale 时只返回时间/年龄，省略
  relay/provider/cooldown/successor 数字；dash 与 keeper 不再把旧值当当前值。
- **keeper 独立检查**：水位年龄超过 15m 且没有 open `watermark_stale:supply` 时，
  snapshot 的 `errors` 明确写 `supply: watermark stale ... no open watermark_stale alert`。
- **CLI/部署检查**：`bridge db supply -max-age DUR` 超龄 rc=1；installer `--check`
  使用默认 20m。

Commits（相对 `176a35c2`，5 个独有）：

```
ecb23701 test(supply): reproduce stale watermark gap without alert
db373810 fix(supply): alert stale watermark, keep sampling on source errors, UNKNOWN when stale
44bf92fe fix(collect): fail loud on supply write errors and owner-mode collect without socket
2524edc8 test(supply): cold-start, stale UNKNOWN and resumed-alert smoke
36c7c5ad test(supply): cover env escape hatch and stale hold
```

## 6. 验证

### 6.1 整树门

```
$ go build ./...
rc=0

$ go vet ./...
rc=0
```

### 6.2 目标包测试

```
$ go test ./internal/bridgedb ./internal/dashcollect ./internal/supplyread \
    ./internal/dash ./internal/keepersnap ./cmd/bridge -count=1
ok  github.com/stickland1101/bridge/internal/bridgedb   14.828s
ok  github.com/stickland1101/bridge/internal/dashcollect 8.853s
ok  github.com/stickland1101/bridge/internal/supplyread  0.079s
ok  github.com/stickland1101/bridge/internal/dash       30.845s
ok  github.com/stickland1101/bridge/internal/keepersnap  0.387s
ok  github.com/stickland1101/bridge/cmd/bridge         108.775s
rc=0
```

`bash -n deploy/collect-dash-cron/install.sh` rc=0；`--help` 正常输出。
`install.sh --check` 需要真实 docker + dash 容器，本沙箱没有，见“新问题”。

### 6.3 冒烟（真实 CLI，不是单测）

脚本：`scripts/acceptance/pool-watermark-stale-20261222/smoke.sh`
（隔离临时 state，显式传入全部 legacy 源路径；不碰真实 HOME 状态目录。）

```
$ bash scripts/acceptance/pool-watermark-stale-20261222/smoke.sh
== build ==
build_rc=0
== cold start collect (db absent) ==
collect_rc=0
cold_start_supply_rc=0 pools=['colab', 'kaggle', 'modelscope', 'resident'] observed_at_ms=1797889355488
== backdate a copy by 2h, snapshot must be stale/UNKNOWN ==
snapshot_stale_rc=0
stale_unknown_rc=0 status=stale agents_omitted=colab,kaggle,resident errors=2
== db supply -max-age must refuse the stale ledger ==
supply ts=2026-12-21T19:42:35Z colab=3 kaggle=3 modelscope=0 resident=3 open=0
bridge db supply: stale: pool colab age=2h0m2.001s > 5m0s
supply_max_age_rc=1
== resumed collect opens watermark_stale ==
stale_alert_rc=0 open_alerts=['watermark_stale:supply']
inbox_events=2
SMOKE_RC=0
rc=0
```

冒烟覆盖：冷启动 DB 不存在→真采样出 colab/kaggle/resident 各 3 台（relay_observed=true）；
把副本回拨 2h→snapshot 判 stale、三个池都不输出 `relay_agents`（UNKNOWN）、errors 明确提示无
stale 告警；`db supply -max-age 5m` 按预期 rc=1；再次采集→`watermark_stale:supply` open
且 lane-inbox 有事件。`relay_agents=3` 是隔离夹具值，不是生产台数；生产台数仍 UNKNOWN。

## 7. 新问题

1. **生产 `relay_agents` 仍 0 行**：`7719 relay-agents-true-rows@f0cfe50` 未合入/未部署。
   这是独立欠账，本 lane 不合并、不部署。
2. **双调用方仍存在**：cron 与 dash 进程内循环都采集。本 lane 只加了 service-mode
   socket fail-fast 和部署新鲜度检查，没有删掉任一调用方，也没有证明生产 owner 是否在跑。
3. **collector 完全死掉时仍不会主动通知**：stale 规则只能在“下一轮样本写入”时求值。
   完全无采集时，只能靠 keeper 消费 snapshot 的 stale/no-alert error。keeper 的告警
   lane 不在本仓，是否真的通知是 UNKNOWN。
4. **`install.sh --check` 未在本沙箱实跑**：需要真实 docker 和 `bridge-dash` 容器；
   这里只做了 `bash -n` 与 `--help`。生产上该检查是否已接入 run-control 的 fatal 口径
   也需现场确认。
5. **生产触发点 UNKNOWN**：没有生产日志，无法把 04:33 的停更归因到上述哪一个缺陷。

## 8. 全流程节

- **碰的资源**：`/work/bridge` 的 git 对象与隔离 worktree
  `/tmp/pool-watermark-stale-lane`；远端只推
  `fix/pool-watermark-stale-20261222`；临时 smoke 目录 `/tmp/pool-watermark-smoke.*`
  （脚本退出即删）。未碰生产目录、`/etc/cron.d`、docker、beta、main、生产数据库。
- **不存在怎么办**：DB 不存在→冷启动建库并采样（冒烟正向覆盖）；legacy 源不存在→
  `Skipped`/no_data，不伪造空集；源损坏→本轮报错但 supply 仍采样；owner socket 在
  service mode 缺失→rc=2 fail-fast；水位 stale→读侧 UNKNOWN，`-max-age` rc=1；
  inbox 目录不存在→在 state dir 下按需创建。
- **欠账入 PLAN**：① 合并并部署 7719，使 `relay_agents` 有真行；② 收敛 cron 与
  dash 进程内双调用方，明确 owner 单写者拓扑；③ 把 keeper 的 stale/no-alert error
  接到真正的告警 lane；④ 在生产 dash 容器实跑 `install.sh --check` 并把失败设为
  deploy fatal；⑤ 拿到生产日志后补做 04:33 停更的事后指认。PLAN 不在本仓，已在
  本节与本报告记录，待 keeper 同步。

## 9. 结算

- Base beta: `176a35c2`.
- Unique commits: 5 (marker commit +1), head before marker `36c7c5ad`.
- Branch pushed to origin; final `ls-remote` self-check is performed after the marker
  commit and reported in the lane done event: head ≠ `176a35c2`, unique commits > 0.
- Not merged into beta; not deployed.
- UNKNOWN (production trigger, true relay counts, keeper alert delivery) is not PASS.

POOL-WATERMARK-STALE-DONE
