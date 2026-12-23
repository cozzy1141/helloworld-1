# bridge-push fd 冲突解 R2 (8371 -> beta)

- marker: `FD-CONFLICT-R2-DONE`
- 分支: `fix/bridge-push-fd-conflict-r2-20261224`
- 源支: `fix/bridge-push-fd-leak-20261223` @ `32fd7ba1`（独有提交 `83efcb42`, `32fd7ba1`）
- 目标: `beta` @ `86012460`（`86012460893000e4766c1aac93080b35afddefae`，ls-remote 实核）
- merge-base: `880dd982e6b3e20c828c77f16562098647274e0e`
- 只推本分支；不合 beta、不直推 main。合入由 merge 批执行。

## Gate0 / 仓绑定

- `hostname` = `ad3977f46805`：12 位 hex，租约正常，不是 `hcss-ecs-47d5`。
- `/work` 存在；workdir `/work/bridge` 可读。
- `git ls-remote origin refs/heads/beta` = `86012460893000e4766c1aac93080b35afddefae`，与目标 beta 前缀 `86012460` 一致，未绑错仓。
- 本路使用共享 worktree（`/work/bridge` 的 git common dir），未做全量 clone/fetch。环境里已有 `url.https://code.stickland.top/...insteadOf https://github.com/`，这是既有绕行；本路没有把 broker 写成新的 fetch 源，也没有改共享 remote 配置。推送用显式 broker URL（只 push，不 fetch），未使用 `--no-filter`/`--unshallow`/批量 blob。

## 冲突解（逐处）

第一个提交 `83efcb42` 在 `cmd/acp-remote/main.go`（6 处）和 `internal/archive/workspace_manifest.go`（2 处）冲突；第二个提交 `32fd7ba1` 在 `main.go`（1 处）冲突。

1. `main.go` step 超时常量：保留 beta 的 `spawnCheckoutStepTimeout=150s`，同时加入 fd 的 `workspacePushStepTimeout=10min`；`spawnPrepStepTimeout` 用 fd 的准确注释（sync 已单独计时）。
2. `main.go` `maybePushWorkspace`：保留 beta 的 `workspacePushMode` 解析与 `off` 早退；保留 fd 的 `explicitPush`、`reuse=!explicitPush` 和 `classifySyncFailure` 日志。
3. `main.go` `pushWorkspaceNowFrom`：保留 beta 的 trigger 入口（`pre-sync`/`push-now`/`checkout-repair` 日志语义），并加 fd 的 `reuse bool` 参数。
4. `main.go` push 主体：先按 beta 的三模式（on/shadow/off）与 on 模式 manifest 逻辑；拿到 mode 后加 fd 的跨进程 flock、等锁后远端 manifest 复核、composition 同口径大小估算。`reuse` 只在 on 模式短路，shadow 仍会写自己的本地记录。
5. `main.go` checkout 修复：走 beta 的 `pushWorkspaceNowFromTrigger(..., "checkout-repair", false)`，保持强制真推。
6. `workspace_manifest.go`：保留 beta 的 `walkWorkspaceEntries` 调用契约（manifest/inventory 只收常规文件），实现改为 fd 的统一 `walkWorkspace`（排除表、名字模式、根 .gitignore、软链、单文件上限一处处理）；内容 hash 用 fd 的 ctx-aware 版本。
7. `main.go` 进程内重试去重：保留 beta 的 mode 门；fd 的 `syncKey` 改为 `local != nil` 时才计算，避免 shadow 模式空 manifest 解引用；`alreadyPushed`/`markPushed` 只在有 key 时生效。

fd 关闭、ctx 取消、退避去重逻辑未丢：`internal/client` spool fd 关闭、`internal/archive` ctx-aware walk、`internal/fslock` `LockContext`、`sync_push.go` 的分类/退避/单飞均随提交落地。

## fail-first

有效红绿夹具（并发整包重写会同时持有多个 deleted spool fd）：

- 红（beta scratch，未合入）：`go test ./cmd/acp-remote -run '^TestPushWorkspaceSameTargetIsSingleFlight$' -count=1 -timeout 120s` -> rc=1
  - 原文: `sync_push_fdleak_test.go:153: 第一路成功并写回 manifest 后，第二路应复用结果：PushDirStream calls=2，want 1`
- 绿（本支）：同一命令 -> rc=0，`ok github.com/stickland1101/bridge/cmd/acp-remote 0.034s`

说明：`internal/client` 的 `TestPushDirStreamCancelClosesSpoolFD` 在 beta `86012460` 上不能独立复现旧 deleted_open 增长（初始化 `hc` 后为 PASS；不初始化则因 `Client{}` 的 nil http client panic）。因此本路用 acp-remote 单飞夹具作为 fail-first；client 级夹具补强记为下面的新问题。

## PASS_TO_PASS

- `go test ./cmd/acp-remote -count=1 -timeout 900s` -> rc=0，`ok ... 105.067s`（push/checkout/spawn 全包）
- `go test ./internal/archive ./internal/client ./internal/fslock -count=1 -timeout 300s` -> rc=0，三包均 `ok`
- 定向: `TestPushWorkspaceSameTargetIsSingleFlight|TestPushWorkspaceSequentialRetryReuses|TestLocalDirSizeMatchesWorkspaceManifestExclusions` -> 全 PASS，含 `WORKSPACE-SYNC-REUSE ... 等锁期间另一路已推完并核对` 与 `... 本进程重试，跳过重压`。

## 整树 build / vet

- `go build ./...` -> rc=0
- `go vet ./...` -> rc=0

## 冒烟（真进程 + 真接口调用）

模块：`internal/client` PushDirStream fd 生命周期 + `internal/archive` 打包。
命令：先在 `127.0.0.1:18081` 起一个只实现 `/v1/fs/put|stat|file` 的 HTTP 服务，再执行
`go run ./smoke_fdleak http://127.0.0.1:18081 dummy-token /work/smoke-fdleak`
结果原文：

```
SMOKE-OK push_bytes=8391398 stat_exists=true entries=2 file="hello-from-smoke\n" deleted_fds=0
SMOKE_RC=0
```

服务端同时记录到真实的 `POST /v1/fs/put?dest=...`、`GET /v1/fs/stat?...`、`GET /v1/fs/file?...` 三次接口调用。

## 登记面

- registry/env：
  - `BRIDGE_SYNC_SPOOL_DIR`：既有，`docs/bridge-workspace-push-manifest-20261223.md` 有登记。
  - `BRIDGE_SYNC_LOCK_DIR`（新，可选覆盖锁目录）与 `BRIDGE_SYNC_RETRY_BASE`（新，测试/演练退避基数）：当前只在代码注释/测试中使用，未进 `deploy/acp-remote.env.example`；默认值可用，属非阻塞登记缺口（见新问题）。
- 双写面：本地 `workspace-push-*.json` 记录与远端 `.bridge-workspace-manifest.json` 两处 manifest 写入（beta 既有行为，本路保留 mode 分流）；fd 面另有 spool 临时文件与 flock 文件，均为本地状态。
- 与在飞/已结算未合支重叠：已知与源支 `fix/bridge-push-fd-leak-20261223` 重叠（本支取代它）；与 `feat/bridge-push-manifest-flag-20261223` 的 push mode 改动重叠（该面已在 beta）；8418/8479 merge 批曾两次 CONFLICT-SKIP 本支。对同文件面做 `git log --all --not beta --since=2026-12-18` 核查，近期其余触达主要是 merge 支（如 `fix/merge-conflict-8380-8266-20261223`），未发现新的同名登记/schema 冲突。
- schema/表登记：无。改动只涉及文件锁、spool 临时文件、manifest JSON 与 HTTP 流，不新增数据库表/字段。

## 全流程（资源与生命周期）

| 资源 | 建立 | 生命周期/释放 |
| --- | --- | --- |
| spool 临时文件 fd | `PushDirStream` 内 `CreateTemp` | 立即 unlink；`defer spool.Close()`，ctx 取消/超时也尽快退出压缩 |
| flock 文件 | `acquireSyncLock` 按 (local,remote) 哈希路径打开 | `defer releaseSyncLock` 解锁并关闭；等锁可被 ctx 取消 |
| 本地 push manifest JSON | `pushWorkspaceWithMode` 写 start/shadow/done/failed | 文件形式，按 `BRIDGE_WORKSPACE_PUSH_MANIFEST_*` 既有保留策略回收 |
| 远端 workspace manifest | 推送成功后 `publishWorkspaceManifest` | 由下一次推送覆盖；随远端工作区存在 |
| HTTP 连接/响应体 | `putTar`/`Stat`/`GetFile` | 响应体 defer 关闭；错误响应先 drain 再关以复用连接 |

## 新问题

1. `internal/client` 的 deleted_open 夹具在 beta 上不红（见 fail-first 说明），需要补一个能稳定复现旧 fd 增长的夹具；本路不阻塞，单飞夹具已覆盖并发重写面。
2. 新环境变量 `BRIDGE_SYNC_LOCK_DIR` / `BRIDGE_SYNC_RETRY_BASE` 未登记到 `deploy/acp-remote.env.example`；默认值不依赖登记，非阻塞。
3. P0 根治仍未部署：本支只完成冲突解与验证，线上 `deleted_open` 的部署后双快照验收不在本路。

FD-CONFLICT-R2-DONE
