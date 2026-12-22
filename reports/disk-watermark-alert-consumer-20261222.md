# 磁盘水位告警消费方 / owner（2026-12-22）

- Lane：`fix/disk-watermark-alert-consumer-20261222`
- Marker：`DISK-WATERMARK-ALERT-CONSUMER-DONE`
- 仓库：`bridge`；基线（本 lane 的父提交）：`fix/disk-retention-prod-wire-20261222 @ 651737f`
  （7720 已推、机器门 PASS 的上下文；本 lane 是在其上的独立分支，不改写它的历史）
- 本 lane checkpoint：`5288446`（consumer 实现）、`78256c8`（dash 验收 + 文档）；
  报告提交后的最终 head 以 `origin/fix/disk-watermark-alert-consumer-20261222`
  的 `ls-remote` 为准，并在 `lane_notify done` 事件中带出。
- 范围：**只推本分支；未合并 beta/main；未部署；未在生产执行 apply/写告警。**
  冒烟只写 `/tmp` 隔离目录。

## 0. Gate0（positive）

- `hostname` = `df0a17df6f49`，不是控制面 `hcss-ecs-47d5`；12 位 hex 名本身不作为
  沙箱证明，继续核验落点。
- `/work` 存在；`/work/bridge` 是 git 仓。
- `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`；
  `url.*.insteadOf` 已覆盖 github/cnb 的 https/ssh 形式，未匿名直连 `github.com` 私仓。
- `df -h /work /`：`overlay 108G 2.9G 105G 3% /`，充足。
- 凭据只经 capability broker/`cred-git-helper` 使用；本报告、日志、提交不含任何凭据值。
- 共享 checkout 有其它 lane 的 65 个未跟踪文件；为避免污染，本 lane 在独立 worktree
  `/work/bridge-disk-watermark-alert-consumer-20261222`（基于 `651737f`）执行，未碰
  共享 checkout 的未跟踪内容。

## 1. 根因（证据，不是猜）

1. **写入方已有**：`deploy/disk-watermark-governor.py:write_lane_alert()` 在
   `<8.5 GiB` 时写 v1 lane-inbox `blocked` 事件到
   `<root>/disk-watermark-alerts/<seq>-blocked-<ts>.json`（marker
   `DISK-WATERMARK-CRITICAL-ALERT`，flock + 原子写 + seq 递增）；
   `deploy/disk-retention.py` 复用同一个 writer，不写第二套格式。
2. **仓内没有按 lane 的告警消费方/owner**：`rg` 只找到写入方、通用
   `internal/laneinbox` watcher 和 `laneq` 的 refill hint。`keepersnap.Inbox`
   只有全局 `max_seq/lanes/files`，因此：
   - 别的 lane 只要有更大的 seq，磁盘 critical 事件在 keeper 快照里就完全不可见；
   - 没有 `state/freshness/age/free`，keeper 无法判断“没有告警”还是“没读/没数据”。
3. **UNKNOWN 会被读成 0**：没有观测时，聚合数字的零值与真实零无法区分。
   本 lane 的契约是：缺失/不可读/时间不可信一律 UNKNOWN 且数值字段省略；
   真实测到的 0（例如同一秒写入的 `age_s=0`、`free_gib=0`）仍保留为 0。
4. 前一 lane 的报告 `reports/disk-retention-prod-wire-20261222.md` 也把
   “Alert consumer missing”列为新债务；本 lane 关闭它。

## 2. 先失败夹具（red-first）

`internal/keepersnap/diskalert_test.go` 先写入一个真实的 v1 critical 事件
（`seq=5`、marker、`free_bytes/free_gib`、watermark `max_seq=3`），断言 keeper
快照必须能读到 `critical/fresh/age=300/unacked=2/free_gib=2.8`。

在父提交 `651737f` 上运行（未实现时）：

```text
$ go test ./internal/keepersnap -run DiskAlert
# github.com/stickland1101/bridge/internal/keepersnap [github.com/stickland1101/bridge/internal/keepersnap.test]
internal/keepersnap/diskalert_test.go:42:10: snap.DiskAlert undefined (type Snapshot has no field or method DiskAlert)
...
FAIL
rc=1
```

实现后同一命令 `rc=0`（见第 4 节）。

## 3. 修复（复用既有机制，不新造写入方）

| 文件 | 改动 |
|---|---|
| `internal/laneinbox/laneinbox.go` | 新增只读 `LaneView`/`ViewLane`：复用与 `Poll/Peek` 相同的 watermark 解析和 lane 文件命名规则，只聚焦一个 lane。缺失/损坏 watermark 时 `Watermark/Unacked` 保持 nil（UNKNOWN），绝不合成 0。per-lane 扫描抽成 `scanLaneDir`，`scanInbox` 与 `ViewLane` 共用；隐藏控制文件（`.keeper-seen.json`）不再被当成 malformed 事件。 |
| `internal/diskalert/diskalert.go` | 新增磁盘告警消费包：lane 固定 `disk-watermark-alerts`，只读不写，不推进 wake watermark。解析最新事件的 kind/ts/marker/free 字段，输出 `state/freshness/age_s/unacked`。 |
| `internal/keepersnap/keepersnap.go` | `Snapshot` 增加 `disk_alert` 字段，由 `diskalert.Read(cfg.InboxPath, now)` 采集；进入 `rev` 与输出上限，dash `/api/keeper/snapshot` 自动带出。 |
| `cmd/bridge/snapshot.go` | 文本输出增加 `disk_alert:` 行；unknown 显示 `unknown`，不显示 0。 |
| `internal/dash/keeper_test.go` | 端点验收：同 inbox 中别的 lane `seq=9` 时，磁盘 lane `seq=1` 的 critical 仍必须出现，且 `age_s=56`、`free_gib` 非 nil。 |
| `docs/session-archive-retention.md`、`docs/disk-retention.md`、`docs/lifecycle-registry.md` | 记录消费方/owner、UNKNOWN 契约；registry 的 `disk-watermark-9.5-8.5gib` 行 Signal 增加 `bridge snapshot disk_alert.state/freshness`。 |

语义表：

| 证据 | `state` | `freshness` | 数值字段 |
|---|---|---|---|
| 最新事件 `blocked`，age ≤ 30m | `critical` | `fresh` | `age_s`、`free_*`；有 watermark 时 `unacked` |
| 最新事件 `blocked`，age > 30m | `critical`（仍暴露） | `stale` | `age_s` 保留 |
| lane/ inbox 不存在 | `no_data` | `unknown` | 全部省略（不是 0） |
| root 存在但不可读 | `unknown` | `unknown` | 全部省略 |
| 最新 payload malformed | `critical`（文件名 kind 是权威信号） | 由文件名 ts 决定 | marker/free 省略，`error` 说明 |
| 文件名 ts 在未来 | `critical` | `unknown` | `age_s` 省略，`error` 说明 |
| watermark 缺失/损坏 | 由事件决定 | 由事件决定 | `watermark/unacked` 省略，`baseline=true` |
| payload 真实 `free_gib=0` | `critical` | 由 ts 决定 | 保留指针 `0`（真实测量） |

## 4. 验证命令与 rc

```text
$ go build ./...
rc=0
$ go vet ./...
rc=0
$ go test -count=1 ./internal/diskalert ./internal/keepersnap ./internal/laneinbox ./internal/dash
ok  github.com/stickland1101/bridge/internal/diskalert
ok  github.com/stickland1101/bridge/internal/keepersnap
ok  github.com/stickland1101/bridge/internal/laneinbox
ok  github.com/stickland1101/bridge/internal/dash
rc=0
$ python3 deploy/test_disk_watermark_governor.py
Ran 8 tests ... OK
rc=0
$ python3 scripts/validate-lifecycle-registry.py
GREEN registry=docs/lifecycle-registry.md rows=92 cap=41 ...
rc=0
```

整树测试：

```text
$ go test ./...
...
--- FAIL: TestEnvPairsForSessionTmpFallback (0.00s)
    sessiontmp_test.go:18: 回退环境 = [..., "TMPDIR=/tmp/.pi/agent/sessions/tmp", ...], want [..., "TMPDIR=/tmp"]
FAIL github.com/stickland1101/bridge/cmd/acp-remote
rc=1
```

这是本环境 `TMPDIR` 与测试假设不一致导致的**既存失败**，不是本 lane 引入：
在父提交 `651737f` 的干净 worktree 上单独运行同一测试同样 `rc=1`。本 lane 改动的
`internal/{diskalert,keepersnap,laneinbox,dash}` 与 `cmd/bridge/snapshot.go` 全部通过。

## 5. 冒烟：冷启真写告警 + 消费方真读

全部在 `/tmp` 隔离树；没有生产写入。`SMOKE=/tmp/disk-alert-smoke.8nlMTP`。

### 5.1 冷启 governor 真写 critical 事件

```text
$ mkdir -p "$SMOKE/lane-inbox" "$SMOKE/transcripts" "$SMOKE/pi"
$ python3 deploy/disk-watermark-governor.py --disk-free-gib 8.0 \
    --state "$SMOKE/governor.json" --lane-inbox-root "$SMOKE/lane-inbox" \
    --transcripts-root "$SMOKE/transcripts" --pi-root "$SMOKE/pi" \
    --archive-index "$SMOKE/archive-index.json"
disk-watermark free_gib=8.000 run_below_gib=9.5 alert_below_gib=8.5 level=critical
retention triggered=true ran=true skipped=- rc=0
alert triggered=true written=true skipped=- channel=lane-inbox path=$SMOKE/lane-inbox/disk-watermark-alerts/1-blocked-20261221T212258Z.json
summary mode=apply ... alert_written=true alert_fallback=false ...
rc=0

$ find "$SMOKE/lane-inbox" -type f -printf '%P\n' | sort
disk-watermark-alerts/.lock
disk-watermark-alerts/1-blocked-20261221T212258Z.json
```

### 5.2 keeper 快照真读同一事件

```text
$ /tmp/bridge-disk-alert-consumer snapshot -inbox "$SMOKE/lane-inbox" \
    -state-dir "$SMOKE" -disk-path / -meminfo /proc/meminfo \
    -transcripts "$SMOKE/transcripts" -bridge-db "$SMOKE/no-such.db" > "$SMOKE/snapshot.json"
rc=0
$ python3 -c '... assert state==critical, freshness==fresh, free_gib==8.0, marker==...'
disk_alert={"age_s": 0, "baseline": true, "free_bytes": 8589934592, "free_gib": 8,
            "freshness": "fresh", "latest_seq": 1,
            "marker": "DISK-WATERMARK-CRITICAL-ALERT", "state": "critical",
            "unacked": null, "watermark": null}
assert rc=0
```

这里的 `age_s=0` 是**同一秒的真实观测**；`unacked/watermark=null` 是因为冷启还没有
watcher watermark（UNKNOWN），不是因为“0 条未读”。

文本视图：

```text
$ /tmp/bridge-disk-alert-consumer snapshot -json=false ...
inbox_max_seq: 1
disk_alert: state=critical freshness=fresh age_s=0 free_gib=8 unacked=unknown
disk_alert_marker: DISK-WATERMARK-CRITICAL-ALERT
rc=0
```

### 5.3 空冷启：UNKNOWN 不报 0

```text
$ /tmp/bridge-disk-alert-consumer snapshot -inbox "$EMPTY/lane-inbox" ... > "$EMPTY/snapshot.json"
rc=0
empty_disk_alert={"available": false, "baseline": true, "freshness": "unknown",
                  "lane_id": "disk-watermark-alerts", "present": false,
                  "state": "no_data"}
assert age_s/free_gib/free_bytes/unacked/watermark/max_seq/latest_seq 均不存在
rc=0
```

## 6. 全流程节（touched resources / missing 时 / 欠账）

- **触到的资源**：只读 `lane-inbox/disk-watermark-alerts/*` 与
  `lane-inbox-wake.json`；冒烟写 `/tmp` 下的 governor state、索引和隔离 lane-inbox。
  `bridge snapshot` 对 DB 只读（本次传入不存在的 DB，得到 `supply.status=no_data`）。
  没有写生产 lane-inbox、没有推进 watermark、没有写 `bridge.db`、没有部署/重启任何单元。
- **缺失时行为**：inbox 不存在 → `state=no_data, freshness=unknown`，数值字段省略；
  watermark 缺失/损坏 → `baseline=true`，`unacked` UNKNOWN；payload 损坏 →
  文件名 kind 仍是权威信号，仍报 critical；时间不可信（未来）→ `freshness=unknown`。
  任何情况下都不把缺失报成 0。
- **退出/清理**：事件与 temp 目录可随时删除；consumer 无状态；driver 的 `.lock`
  是既有 lane_notify 机制。告警在新事件到来前保持 critical（超过 30m 标 stale）。
- **欠账入 PLAN**：见第 7 节（recovery/close 事件、status-file fallback 读者、
  dash UI tile、通用 per-lane 聚合、整树测试环境的 TMPDIR 假设）。

## 7. 新问题

1. **没有恢复/关闭事件**：两个 writer 只写 `blocked`，磁盘恢复后不会写
   `done`/recovery。consumer 只能把旧观测标 `stale`，不能自动判定已解决；
   critical 会一直保留到新事件或人工处理。（severity: medium）
2. **status-file fallback 仍无读者**：lane-inbox 写失败时 governor 把告警留在
   `disk-watermark-governor.json`（`alert_fallback=true`），本 consumer 只读 lane
   真相源，不会读该回退通道。若坚持单真相源，需要 keeper 在该回退出现时人工介入，
   或另立显式降级读取契约。（severity: medium）
3. **整树测试既存失败**：`cmd/acp-remote TestEnvPairsForSessionTmpFallback` 在本环境
   因 `TMPDIR` 已存在而失败；已在父提交 `651737f` 复现，与本 lane 无关，但会挡住
   “`go test ./...` 全绿”的陈述。（severity: low，环境/测试假设）
4. **dash 只有 API，没有 UI tile**：`/api/keeper/snapshot` 已返回 `disk_alert`，
   但本次未改页面渲染；owner 需要读 JSON 或在后续 lane 加可视化。（severity: low）
5. **全局 `Inbox.MaxSeq` 仍会掩盖其它 lane 的事件**：本 lane 只给磁盘告警做了 per-lane
   消费视图；通用的 per-lane 摘要仍值得做。（severity: low）

## 8. 分支自检与 marker

基线 `651737f`；checkpoint head `78256c8`（报告提交后还有 1 个 docs 提交）。
`origin` 上该分支此前不存在，因此 head ≠ 基线且 `git rev-list --count 651737f..origin/fix/disk-watermark-alert-consumer-20261222`
> 0。最终自检在报告推送后执行：

```text
$ git ls-remote --heads origin refs/heads/fix/disk-watermark-alert-consumer-20261222
<final head>  refs/heads/fix/disk-watermark-alert-consumer-20261222
rc=0
```

`DISK-WATERMARK-ALERT-CONSUMER-DONE`
