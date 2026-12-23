# bridge-push fd 冲突续解 R3 (8371/8484 -> 本支)

- marker: `FD-LEAK-CONFLICT-R3-DONE`
- 分支: `fix/fd-leak-conflict-r3-20261224`
- 源支: `fix/bridge-push-fd-leak-20261223` @ `32fd7ba1`（8371）；`fix/bridge-push-fd-conflict-r2-20261224` @ `c4f933fd`（8484，已结算待核）
- 目标: 只推本分支，不合 beta、不直推 main；合入由 merge 批执行。
- 基线: `beta` @ `5a639600`，`main` @ `4b51cb8b`（均 ls-remote 实核）。

## Gate0 / 仓绑定

- `hostname` = `5a27d0ac3994`：12 位 hex，租约正常，不是 `hcss-ecs-47d5`，未 BLOCKED。
- `/work` 存在；workdir `/work/bridge` 可读。
- `git ls-remote origin refs/heads/beta refs/heads/main`：
  - `5a639600ceedb62c04db9828813300efda1a8724 refs/heads/beta`（与基线前缀 `5a639600` 一致）
  - `4b51cb8bd2a5d290948b2fb75ca71f744e28c204 refs/heads/main`（与 `4b51cb8b` 一致）
- 仓绑定正确：origin fetch = `https://github.com/stickland1101/bridge.git`（partial clone，`remote.origin.promisor=true`、`partialclonefilter=tree:0`）；pushurl = `https://code.stickland.top/v1/.../github/stickland1101/bridge.git`。本路复用共享 worktree/对象，未 clone/fetch，未把 broker 写成 fetch 源，未用 insteadOf 绕行。推送只走 pushurl，显式 refspec。
- 传输量级：fetch 0（未 fetch）；push 为小 refspec 更新，字节数 UNKNOWN（git 未报告）。

## 源支核对（ls-remote / 祖先 / 独有 / 重叠）

- 8371 头：`32fd7ba1f35284642d660411aed0ab68af12337c`（`fix/bridge-push-fd-leak-20261223`）。
- 8484 头：`c4f933fdafc2c7e0f3f892cc7253c709f85069ac`（`fix/bridge-push-fd-conflict-r2-20261224`）。
- 祖先关系：两支互不为祖先；`c4f933fd` 是 beta 的祖先（rc=0），`32fd7ba1` 不是（rc=1）。`merge-base(32fd7ba1, beta) = 880dd982`；`merge-base(c4f933fd, beta) = c4f933fd`。
- 独有提交：`32fd7ba1` 相对 `880dd982` 独有 `83efcb42`、`32fd7ba1`；`c4f933fd` 已把等价修复重解为 `c8a678fc`、`7c78833e` 并带后续 merge 批。`git cherry beta 32fd7ba1` 显示两条均为 `+`（补丁 id 不同，不是完全等价），说明 r2 已按 beta 语义解过。
- 与 beta 重叠文件：fd 核心面 `cmd/acp-remote/{sync_push.go,sync_push_fdleak_test.go,sync_push_test.go,main.go,spawn_breaker.go}`、`internal/{archive/{tar.go,composition.go,exclusions.go},client/{client.go,push_stream_fd_test.go},fslock/fslock.go}`。`git diff 32fd7ba1..beta` 在这些文件中只剩 `internal/archive/workspace_manifest.go`（beta 的共享 walk 重构）与 `internal/client/client.go`（与本 fd 面无关的 Canary 字段）两处差异；`deleted_open` 相关代码、spool fd 关闭、ctx-aware 打包、单飞/退避/去重均已在 beta。
- 取较新完整者：`c4f933fd`（2026-12-23 18:26，含 r2 完整冲突解并被 beta 收编）为基，而不是较旧的 `32fd7ba1`（15:53）。

## 冲突解（逐处）

在隔离 worktree `/work/bridge-wt-fd-r3-20261224`（分支 `fix/fd-leak-conflict-r3-20261224` @ `c4f933fd`）执行 `git merge --no-commit --no-ff 32fd7ba1`：

- 冲突仅 2 处：`cmd/acp-remote/main.go`、`internal/archive/workspace_manifest.go`。
- 两处均取较新完整面（c4 的 r2 解）：保留 beta 的 spawn/checkout step 超时与 push mode 分流、manifest/inventory 共享 `walkWorkspace` 口径，同时保留 fd 面的 `workspacePushStepTimeout`、`reuse=!explicitPush`、跨进程 flock、等锁后远端 manifest 复核、composition 同口径估算、ctx-aware 内容 hash。
- fd 语义未丢：push 后 spool fd `defer Close`、ctx 取消/超时中途退出、`fslock.LockContext`、单飞、失败分类与指数退避、进程内 `alreadyPushed/markPushed` 去重、`deleted_open` 相关注释/计数夹具均在最终树中。
- merge commit `7a2e425a` 的树与 c4 逐字节一致：`git diff --stat 7a2e425a c4f933fd` 为空。
- 源支不删：`fix/bridge-push-fd-leak-20261223`、`fix/bridge-push-fd-conflict-r2-20261224` 均保留。

## fail-first（红 -> 绿）

新增夹具 `internal/client/push_stream_deleted_open_test.go`（不改任何既有验收脚本）。它用 32MiB 不可压缩文件 + 127 个硬链接（tar 会完整读 ~4GiB），在 `PushDirStream` 仍压包时取消 ctx，并在压包进行中轮询 `/proc/self/fd` 的 deleted spool fd；要求 250ms 内归零。

- 红（隔离 scratch worktree `/work/bridge-wt-fd-r3-prefix` @ 修复前 `880dd982`，只拷入该夹具）：
  - 命令：`go test ./internal/client -run '^TestPushDirStreamCancelReleasesSpoolFDWhileCompressing$' -count=1 -v -timeout 180s`
  - rc=1；原文：`ctx 取消 250ms 后仍有 1 个 bridge-push fd 未关闭（deleted_open 会随重试增长）`；`--- FAIL: TestPushDirStreamCancelReleasesSpoolFDWhileCompressing (14.35s)`
- 绿（本支）：
  - 同一命令 -> rc=0；`ok github.com/stickland1101/bridge/internal/client 0.120s`
- 说明：既有 `TestPushDirStreamCancelClosesSpoolFD` 在 `PushDirStream` 返回后才检查，defer 已关 fd，压包再慢也看不到旧泄漏；新夹具在压包进行中采样，因此旧实现稳定红。

## PASS_TO_PASS

- `go test ./internal/client ./internal/archive ./internal/fslock -count=1 -timeout 300s` -> rc=0；`ok internal/client 3.587s`、`ok internal/archive 0.066s`、`ok internal/fslock 0.305s`
- `go test ./cmd/acp-remote -count=1 -timeout 900s` -> rc=0；`ok github.com/stickland1101/bridge/cmd/acp-remote 100.671s`（push/checkout/spawn 全包）

## 整树 build / vet

- `go build ./...` -> rc=0
- `go vet ./...` -> rc=0

## 冒烟（真启动 + 真接口调用 + deleted fd 真计数）

模块：`internal/client` PushDirStream spool fd 生命周期 + `/v1/fs/{put,stat,file}` 真实 HTTP 调用。

命令：先在 `127.0.0.1:18081` 起一个只实现 `/v1/fs/put|stat|file` 的 HTTP 服务，再执行
`go run ./smoke_fdleak http://127.0.0.1:18081 dummy-token /tmp/smoke-fdleak-ws`

结果原文：

```
SMOKE-OK push_bytes=120 stat_exists=true entries=2 file="hello-from-smoke\n" deleted_fds=0
SMOKE_RC=0
```

服务端同时记录到真实调用：`POST /v1/fs/put?dest=%2Fwork%2Fsmoke-fdleak`、`GET /v1/fs/stat?path=...`、`GET /v1/fs/file?path=...%2Fkeep.txt`（均 200）。

## 登记面

- registry/env：本支无新增 env/registry。夹具只用既有 `BRIDGE_SYNC_SPOOL_DIR`（已在 `docs/bridge-workspace-push-manifest-20261223.md` 登记）。
- 双写面：无新增。本支对生产代码无新增写入；夹具只写临时工作区/spool 临时文件，远端由 httptest 内存服务接收。
- 与在飞/已结算未合支重叠：与 8371 `fix/bridge-push-fd-leak-20261223`、8484 `fix/bridge-push-fd-conflict-r2-20261224` 重叠，本支以 8484 较新完整解为基收编 8371；两支均保留不删。
- schema/表登记：无。不涉及数据库表/字段。

## 全流程（资源与生命周期）

| 资源 | 建立 | 生命周期/释放 |
| --- | --- | --- |
| spool 临时文件 fd | `PushDirStream` 内 `CreateTemp` 后立即 unlink | `defer spool.Close()`；ctx 取消后打包在拷贝块边界退出 |
| flock 文件 | `acquireSyncLock` 按 (local,remote) 哈希路径 | `defer releaseSyncLock` 解锁并关闭；等锁可被 ctx 取消 |
| 夹具工作区（32MiB 文件 + 127 硬链接） | `t.TempDir()` | `t.TempDir` 测试结束自动删除；硬链接不额外占盘 |
| 夹具 spool 目录 | `t.TempDir()` + `BRIDGE_SYNC_SPOOL_DIR` | 测试结束自动删除；fd 在 PushDirStream 返回前关闭 |
| httptest HTTP 服务 | `httptest.NewServer` | `defer srv.Close()` |
| 冒烟工作区/服务 | `/tmp/smoke-fdleak-ws`、临时 Python HTTP 服务 | 冒烟后杀服务；工作区为临时目录 |

## 新问题

无阻塞新问题。备注（非阻塞）：既有 `TestPushDirStreamCancelClosesSpoolFD` 仍是“返回后检查”的弱夹具；本支新增的压包中采样夹具已覆盖旧泄漏面。P0 线上部署后双快照验收仍不在本路。

FD-LEAK-CONFLICT-R3-DONE
