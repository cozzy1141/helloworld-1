# per-face / per-pool relay wire bytes 结算 R2

- Lane: `feat/per-face-bytes-r2-20261223`
- Marker: `PER-FACE-BYTES-R2-DONE`
- Repo: `bridge`；Workdir: `/work/bridge-wt-per-face-bytes-r2-20261223T165002-4225`
- Base: `beta` @ `cf064d01`（开工时实核；任务期间 beta 已前进到 `9c1b8307`，本支未中途 rebase）
- Checkpoint: `11370b10`（骨架 + 先失败验收；已推远端）
- 状态: **已结算待合**（只推本支；合入后才算完成）

## Gate0

| 条件 | 证据 | 结果 |
|---|---|---|
| 租约宿主 | `hostname` → `5a27d0ac3994`（12 位 hex，租约正常形态；不是 `hcss-ecs-47d5`） | 通过 |
| `/work` 存在 | `ls /work` → `bridge`、`bridge-merge-fd-r3-…`、`bridge-wt-kaggle-passthrough-r2-…` 等 | 通过 |
| `/work/bridge` 是 git 仓 | `git -C /work/bridge rev-parse --is-inside-work-tree` → `true` | 通过 |
| `df >= 20G` | `df -h /work` → `overlay 8.0T 5.6T 2.5T 70% /` | 通过 |

租约迁移使上一轮 worktree 消失；本轮从**已推 checkpoint** 重建隔离 worktree 续跑，未重做已推的验收脚本。会话专属临时目录：`/tmp/pi-per-face-bytes-r2-20261223T165002-4225`。

## 前路核对与 clone 形态（实读）

开工时：

```
$ git ls-remote --heads origin beta 'feat/per-face-bytes*'
cf064d0124a32fe04c9f826b52480b1db0bdbf71	refs/heads/beta
```

- 远端不存在 `feat/per-face-bytes-20261223`，无双做风险，从 beta 头新建本支。
- 现在同一命令：`beta` = `9c1b8307`，`feat/per-face-bytes-r2-20261223` = checkpoint `11370b10`（最终头见推送记录）。
- clone 形态：`origin` fetch = `https://github.com/stickland1101/bridge.git`（`tree:0` 直连）；pushurl = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`（broker，保 ref_allow）。未把 broker 写成 fetch 源，未做 `--no-filter/--unshallow/--find-object/批量 blob`。

## 缺口清单

| # | 缺口 | 证据/影响 | 本 lane 处理 |
|---|---|---|---|
| 1 | per-face 计数已有，但没有 pool/epoch 归属 | `GroupStatus.Wire` 只有压缩面计数；无法按池结算，重启后也无法区分 reset 与负增量 | `relayGroup.status()` 用 `bridgedb.SupplyPoolFor` 填 `Wire.Pool`，并填本 group 的 `Wire.Epoch` |
| 2 | owner 路径丢 wire | `relayctl.OwnerSnapshot` 只带 agents/members/backends；`PublishRelaySnapshot` 的 `ObservedRelayGroup` 不含 wire | `RelaySnapshot.Wire` 随 owner 协议传递，写入统一 DB |
| 3 | 无 per-pool/per-face 的持久化 reader | dash 只展示 group 聚合；CLI 没有按池查询 | 复用现有 `metrics_samples` 表；新增 `bridge db relay-bytes` |
| 4 | 缺失/0/reset 不可区分，容易误判 PASS | 无对账输出 | `internal/relaybytes` 做 fail-closed 对账；`UNKNOWN_POOL`、`MISSING_*`、`RESET` 都不算 PASS |
| 5 | relay 直写路径只写 `relay_groups` | `relayctl.WriteUnifiedStatus` 不落 wire 样本 | 同一路径补写 `metrics_samples`；失败仍不阻塞 relay 数据面 |

## 改动

| 面 | 位置 | 变更 |
|---|---|---|
| 计数归属 | `cmd/bridge/relaygroups.go` | group 的 `pool` 复用 supply 分类器；`epoch` = PID + group 创建时间；状态里写 `Wire.Pool/Epoch` |
| 状态类型 | `internal/relayctl/relayctl.go` | `WireStats.Pool/Epoch`；`ByteFaces()` 只导出字节面（含 shadow compressed），frames/errors 不计入 |
| owner 输入 | `internal/relayctl/owner.go` | `OwnerSnapshot` 把每个 group 的 wire 字节面转成 `bridgedb.RelayWire` |
| 直写路径 | `internal/relayctl/unified.go` | `WriteUnifiedStatus` 写完 `relay_groups` 后写 wire 样本 |
| 存储/读取 | `internal/bridgedb/relay_wire.go`（新） | `RelayWire`/`RelayWireMetric`；有界校验；在现有 `metrics_samples` 上按 key 原子替换；只读查询 |
| 快照 | `internal/bridgedb/relay_snapshot.go` | `RelaySnapshot.Wire`；wire **不进入**结构 fingerprint（不刷 revision、不发结构事件）；在快照事务内写样本 |
| 聚合/对账 | `internal/relaybytes/relaybytes.go`（新） | 按 pool/face 汇总；latest-per-key；MATCH/MISMATCH/MISSING/RESET/UNKNOWN_POOL；空集不是 PASS |
| CLI | `cmd/bridge/relay_bytes.go`（新）、`cmd/bridge/db.go` | `bridge db relay-bytes [-relay-status PATH] [-since-ms N] [-reconcile] [-json]` |
| 验收 | `scripts/acceptance/per_face_bytes_r2.sh` | 真 CLI → 真 SQLite；直写与 owner socket 两条路径；坏计数/未知池/缺 DB 均断言失败闭合 |

## 登记面清单

| 面 | 是否触碰 | 结算 |
|---|---|---|
| registry / lifecycle registry | **无** | 未新增服务、端口、路由、进程或生命周期资源；只加了 CLI 子命令与 flag |
| env / config / deploy manifest | **无** | 未新增环境变量或配置项；`-reconcile` 是命令行 flag，不是 env |
| 双写面 | **有，已登记** | owner 路径在 `PublishRelaySnapshot` 同一事务内写 `relay_groups`（现有）+ `metrics_samples`（现有）。直写路径先写 `relay_groups`、再写 wire 样本，是两个事务；`relay-status.json` 仍是权威，第二段失败只记日志、不影响 relay 数据面，对账会报 MISSING_STORED 而不是 PASS |
| 与在飞/已结算未合支文件重叠 | **无已知** | 同主题 `feat/per-face-bytes-20261223` 不存在；`fix/cred-bytes-coverage-r2-20261223` @ `6d3dd137` 已是本支祖先（已合入）。按任务禁令未批量抓取全部远端分支，故不声称“所有分支都无重叠” |
| schema / 表登记 | **无新 schema** | 未新建 DB、表、列或 migration 版本。复用 schema v9 的 `metrics_samples`、`relay_groups`、`source_observations`；`metrics_samples` 的唯一键/索引原样使用 |
| shadow | **不适用** | 不改变请求路由、压缩模式或准入；只落可观测计数。没有切流条件，也就不需要 ≤24h 出口。CLI 本身只读；计数写入失败不会改变 relay 已服务的流量 |

## 全流程：资源清单与不存在行为

| 资源 | 存在时 | 不存在/失败时 |
|---|---|---|
| 统一 DB | 读写 `metrics_samples` 当前样本 | CLI 缺失 DB：`missing_db=true` 空态，不创建文件（验收实测） |
| `metrics_samples` 行 | 按 `(source,subject,metric,labels)` 原子替换，当前 epoch 只保留一行 | 无行：输出空 pools；`-reconcile` 时报 `MISSING_STORED`，不判 PASS |
| relay-status.json | 提供 live pool/group/face/epoch/时间 | 缺失：`live_error`，`ok=false`，exit 1 |
| pool 归属 | 已知池按名字写入 `subject` | 未知/空池：写 `unknown`，对账记 `UNKNOWN_POOL`，绝不并入 resident |
| epoch | 同一 epoch 内要求单调不减 | epoch 改变：`RESET`（重启是显式状态，不是负数误判）；无 epoch 的老状态会退化为 MISMATCH，仍不 PASS |
| owner socket | `collect-dash` 经单写者提交，wire 一并落库 | socket 不可用：既有 bounded retry/直写回退；wire 与 relay 快照同事务 |
| relay 直写 | `WriteUnifiedStatus` 写 `relay_groups` + wire 样本 | 统一 DB 写失败：既有语义为日志/返回错误，不影响 relay-status 文件与 relay 服务 |

## 先失败夹具

checkpoint `11370b10` 上的验收脚本先于实现提交；当时：

```
$ ./scripts/acceptance/per_face_bytes_r2.sh
flag provided but not defined: -reconcile
...
script_rc=2
```

失败点是 `bridge db relay-bytes -reconcile` 尚不存在，而不是环境缺依赖。

## 验收

```
$ go build ./...
build_rc=0
$ go vet ./internal/bridgedb ./internal/relayctl ./internal/relaybytes ./internal/dashcollect ./cmd/bridge
vet_rc=0
$ go test ./internal/bridgedb ./internal/relayctl ./internal/relaybytes ./internal/dashcollect ./cmd/bridge -count=1
ok  github.com/stickland1101/bridge/internal/bridgedb      18.297s
ok  github.com/stickland1101/bridge/internal/relayctl       0.744s
ok  github.com/stickland1101/bridge/internal/relaybytes      0.007s
ok  github.com/stickland1101/bridge/internal/dashcollect     8.779s
ok  github.com/stickland1101/bridge/cmd/bridge              66.993s
test_rc=0
```

## 冒烟：真 CLI → 真 SQLite → owner socket

验收脚本 `scripts/acceptance/per_face_bytes_r2.sh` 构建真二进制，先由 `collect-dash` 观测真 relay-status 夹具并写真 SQLite，再用 `relay-bytes -reconcile` 查询；随后启动 `db serve`，经 Unix socket 再走一遍 owner 单写者路径。夹具含 colab/kaggle 两池、零字节面、低计数、未知池和缺失 DB。

```
$ ./scripts/acceptance/per_face_bytes_r2.sh
read: {"checked": 16, "match": 16, "mismatch": 0, "missing_live": 0, "missing_stored": 0, "ok": true, "reset": 0, "unknown_pool": 0}
bad: {"checked": 24, ..., "match": 15, "mismatch": 1, ..., "ok": false, ..., "unknown_pool": 8}
PASS per-face/per-pool bytes acceptance
script_rc=0
```

模块：`internal/bridgedb`（存储/读回）、`internal/relayctl`（status↔owner 转换）、`internal/relaybytes`（对账）、`internal/dashcollect`（真实采集入口）、`cmd/bridge`（CLI）。密钥未打印；本流程不需要 token。

## 新问题

- 无阻塞新问题。
- 环境事实：本轮会话迁移使旧 worktree 消失；已从远端 checkpoint 重建并续跑，未重做已推内容。
- 环境事实：beta 在本支工作期间从 `cf064d01` 前进到 `9c1b8307`；本支未中途 rebase，合入前应按当时 beta 再验一次。
- 本会话没有 `lane_notify` 工具，未能发送 lane 通知；以上两项均非 blocked，记录于此。

## 边界

- `metrics_samples.value` 是 SQLite `REAL`；超过 2^53 的字节数会失去整数精度，当前计数器远低于该值。
- 当前状态是“每个 epoch 一行”的替换式样本；旧 epoch 保留用于识别 RESET，没有新增历史表或清理任务。
- wire 只覆盖字节面；frames、decode errors、stream 数不属于字节结算。
- `RelaySnapshot.Wire` 不参与结构 fingerprint：wire 变化不会增加 revision，也不会产生 `relay.snapshot_changed` 事件。
