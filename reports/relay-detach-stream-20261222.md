# relay detachBackend 在飞流修复核查与真流冒烟（20261222）

状态：DONE（纯核查/结算分支，无生产代码改动；当前 `origin/main` 已是 drain 修复态）
标记：`RELAY-DETACH-STREAM-DONE`

## 结论与根因

- 任务要求修 `detachBackend` 直杀在飞流。实测当前 `origin/main`（`0de6d2bce5f1d8269c5f0a3917db0638d08abcbc`）
  与 `origin/beta`（`cec4f8de24b6230154a155206e754dbb1725b6db`）的 `internal/relay/relay.go`
  内容哈希一致（`sha256=9f93cbd8c2c9bf2614233b29bf60b26e597e01be96f77d15e767723c520b6b33`）。
- 历史根因：旧实现 `detachBackend` 摘牌后直接 `closeDetached(ag, "backend-removed")`，
  立即关闭整条隧道，导致该隧道上所有在途流转为 `tunnel-closed`（`RELAY-STREAM-DROP`）。
- 当前修复态（`internal/relay/relay.go:767-844`）：`detachBackend` 在同一把 `s.mu` 内撤销
  `allowed/slots/agents/regs`，把旧 agent 挂入 `s.detached`、置 `retiring=true` 与
  `closed="backend-removed"`，释放锁后记 `BACKEND-REMOVED ... action=drain` 并调用
  `retireAgent(ag)`；`retireAgent` 等待 `mux.Stats().Streams == 0` 后才 `closeDetached`，
  不主动切断在途流。监听端口仍立即关闭，不再接新连接。
- 现有回归已覆盖本任务路径：
  `internal/relay/relay_backend_removed_drain_test.go`（单流 drain/端口关闭/零 DROP/
  流归零回收/同名恢复）与 `internal/relay/relay_detach_multi_stream_test.go`
  （3 条并发在途流全部自然收尾）。
- 因此本 lane 不重复合入等价补丁，只落结算报告并真跑回归+真流冒烟复核；
  仅新增本报告文件，未改任何模块代码。

## Gate0 / 隔离环境

- 正向核验：`/work` 存在；`/work/bridge-fix-relay-detach-stream-20261222` 为独立 git worktree；
  `git rev-parse --is-inside-work-tree` = `true`；`df -BG /work` 可用 `103G`（>=20G）。
- 本会话在 executor（本地 `hostname=33407aeafef5`，非控制面落地写操作；`/work` 可用）。
- remote 为目标仓 `bridge`（broker rewrite 后
  `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`）。
- 隔离 worktree：`/work/bridge-fix-relay-detach-stream-20261222`（分支
  `fix/relay-detach-stream-20261222`，基于拉取后的 `origin/main`）。
- 会话专属临时目录：`/tmp/fix-relay-detach-stream-20261222/`。
- 仅推分支 `fix/relay-detach-stream-20261222`；未推 `main`/`beta`，未删任何分支，未 force。

## 登记面清单（逐项）

1. **registry**：无。未新增/修改服务注册表、relay 成员注册 schema 或持久化登记项；
   `allowed/agents/detached` 仅为进程内既有状态，本 lane 不改代码。
2. **env**：无。未新增环境变量，未改默认值或启动参数。
3. **双写**：无。未改状态文件/DB 双写路径，未改 `relayctl`/status 写入；本 lane 仅新增报告。
4. **schema**：无。未改 JSON/DB/API/日志字段 schema，未改 `BACKEND-REMOVED` 既有日志口径。
5. **冲突面**：无新增代码冲突面。当前 `origin/main` 已含 `detachBackend` drain 实现与
   `relay_backend_removed_drain_test.go`、`relay_detach_multi_stream_test.go`、
   `scripts/relay-stream-drop-root2-{repro,smoke}.sh`；本分支只新增
   `reports/relay-detach-stream-20261222.md`。既有待合源支
   `fix/relay-detach-backend-stream-20261219@2886565` 与 beta/main 同 hunk 冲突且已被语义覆盖，
   按既有结论不重做补丁、不强解冲突。

## 代码现状证据

```text
HEAD(origin/main)=0de6d2bce5f1d8269c5f0a3917db0638d08abcbc
origin/beta      =cec4f8de24b6230154a155206e754dbb1725b6db
sha256(main internal/relay/relay.go)=9f93cbd8c2c9bf2614233b29bf60b26e597e01be96f77d15e767723c520b6b33
sha256(beta internal/relay/relay.go)=9f93cbd8c2c9bf2614233b29bf60b26e597e01be96f77d15e767723c520b6b33
```

关键行：`relay.go:773 detachBackend`、`:796 BACKEND-REMOVED ... action=drain`、
`:808 retireAgent`、`:838 closeDetached(ag, "replaced-drained")`（仅在 Streams==0 后）。
说明：本克隆是浅历史（grafted），本地 `git merge-base --is-ancestor c1f9349 origin/main` 不可用
（rc=1 因历史截断，不代表代码缺失）；以文件内容与真跑回归为准。

## 回归测试（真跑）

```bash
cd /work/bridge-fix-relay-detach-stream-20261222
go test ./internal/relay -run '^(TestBackendRemovedDrainsActiveTunnel|TestDetachBackendDrainsAllInFlightStreams)$' -count=1 -v
go test ./internal/relay ./internal/tunnel -count=1
```

结果：

```text
--- PASS: TestBackendRemovedDrainsActiveTunnel (0.05s)
--- PASS: TestDetachBackendDrainsAllInFlightStreams (0.04s)
ok  github.com/stickland1101/bridge/internal/relay 0.140s
TARGETED_RC=0

ok  github.com/stickland1101/bridge/internal/relay 4.193s
ok  github.com/stickland1101/bridge/internal/tunnel 5.667s
PKGS_RC=0
```

## 冒烟（模块 + 命令 + rc）

- 模块：`internal/relay` 动态后端移除 drain 路径 + `cmd/bridge` 真二进制
  `bridge relay` / `bridge serve`（真实编译、真实隧道注册、真实 TCP/HTTP；
  延迟响应在途时重写 `backends.json` 删除后端，核对在途请求完整收尾、后端端口立即关闭、
  relay 日志零 `RELAY-STREAM-DROP`、另一后端 `/v1/health` 正常）。
- 说明：本分支无模块代码改动（纯核查/结算）；仍对现网关键路径执行真实进程冒烟。
- 命令：

```bash
TMPD=/tmp/fix-relay-detach-stream-20261222
ISO=/work/bridge-fix-relay-detach-stream-20261222
sed -e "s|^ROOT=.*|ROOT=$ISO|" \
    -e "s|^TMP=\$(mktemp -d /tmp/lane-keeper0048-root2-smoke\.XXXXXX)|TMP=\$(mktemp -d $TMPD/smoke.XXXXXX)|" \
    "$ISO/scripts/relay-stream-drop-root2-smoke.sh" > "$TMPD/smoke.sh"
bash "$TMPD/smoke.sh"
```

- 结果原文（脱敏）：

```text
REAL_HEALTH_OK name=health proto=2
INFLIGHT_STREAM_COMPLETED bytes=137
REAL_RELAY_DRAIN_OK no_stream_drop backend_port_closed health_unaffected
SMOKE_RC=0
```

- rc：`0`。

## 推送

仅推分支 `fix/relay-detach-stream-20261222` 到 origin，供 PR/合 beta 判定；未推
`main`/`beta`，未删分支。远端头以
`git ls-remote origin refs/heads/fix/relay-detach-stream-20261222` 自核为准。

## 新问题

无。任务前提“当前 detachBackend 仍直杀在飞流”与当前 `origin/main` 实测不符（已是 drain 修复态），
属前提偏差记录，不是新的产品缺陷。

`RELAY-DETACH-STREAM-DONE`
