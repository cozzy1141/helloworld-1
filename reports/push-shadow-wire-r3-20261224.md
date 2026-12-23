# push-shadow wire r3 (task 8490 / 8463) — PUSH-SHADOW-WIRE-R3-DONE

- 分支：`feat/push-shadow-wire-r3-20261224`（只推本支；未合 beta、未推 main）
- 基线：`beta = 246df0ba7060d6d8bca6c680514d81c3a4089d5b`（ls-remote 复核）
- 支头：代码实现 `3ceb5de6de32c1f2949305890655ff62320504d6`；本报告为后续提交，最终 head 以 `git ls-remote` 为准（相对 beta 独有提交 >=2）
- checkpoint：`36ba2f9e`（fail-first 夹具先推）→ 实现 `3ceb5de6`
- Gate0：hostname=`5a27d0ac3994`（12 位租约名，正常）；`/work` 存在；overlay 8.0T、可用 2.5T（70%）
- 仓库绑定：origin fetch=github direct（`BRIDGE_CRED_DIRECT_FETCH=1`），pushurl=broker；beta/ main 均由 ls-remote 核对

## 做了什么

新增 relay 层开关 `BRIDGE_PUSH_SHADOW`（默认关，只认 `1/true/yes/on`）：

- `BRIDGE_PUSH_SHADOW=1` 且 `BRIDGE_WORKSPACE_PUSH_MODE` 不是 `off` 时，bridge-push 强制按
  `shadow` 执行：扫描工作区、落一份真实的 `phase=shadow`/`mode=shadow` manifest 行，
  不造 tar、不调用 `PushDirStream`、不写远端 manifest；
- 显式 `BRIDGE_WORKSPACE_PUSH_MODE=off` 仍最高优先，不落 manifest；
- 默认不设置时，on/shadow/off 三模式语义完全不变；
- 0600 文件值优先于进程环境（沿用 `acpFlags.lookupEnv`）。

最小接线面：

| 面 | 位置 | 内容 |
|---|---|---|
| 解析 | `cmd/acp-remote/workspace_push_manifest.go:50,88,111` | `envPushShadow`、`workspacePushMode` 降级、`pushShadowEnabled` |
| 配置常量 | `internal/config/config.go:71` | `EnvPushShadow = "BRIDGE_PUSH_SHADOW"` |
| relay 透传 | `cmd/bridge/serve.go:190` | 与 `BRIDGE_WORKSPACE_PUSH_MODE` 一起无条件进 `EnvPassthrough` |
| spec 渲染 | `internal/agents/spec.go:360-380` | `injectPushEnv` 把两个变量写进 binary env（custom agent + antigravity 两条路径） |
| deploy 示例 | `deploy/acp-remote.env.example`、`deploy/docker/executor.env.example` | 默认值、生效规则、off 优先级 |
| 文档 | `docs/bridge-workspace-push-manifest-20261223.md` | 新开关小节 |
| 生命周期登记 | `docs/lifecycle-registry.md` | `bridge-push-shadow-flag`：观察期、退出判据、拆旧日期 2026-12-28 |

**未启用 flag**：生产/示例里没有设置 `BRIDGE_PUSH_SHADOW=1`；单 canary 启用归主会话认领。

## fail-first（现网形态）

checkpoint `36ba2f9e` 只含 `cmd/acp-remote/workspace_push_shadow_flag_test.go`。在未接线
的代码上：

```
--- FAIL: TestWorkspacePushShadowFlagForcesShadow (0.00s)
    workspace_push_shadow_flag_test.go:30: push-shadow 只观察不传输，PushDirStream 调用 1
FAIL
FAIL	github.com/stickland1101/bridge/cmd/acp-remote	0.023s
```

同一夹具还钉住默认关（不设置时仍 push）与 `off` 最高优先（设置 shadow 也不落 manifest）。

## 冒烟（真路径，shadow 开/关两态）

命令：

```
go test ./cmd/acp-remote -run '^TestWorkspacePushSmokeModes$' -count=1 -v
```

结果 `rc=0`：`--- PASS: TestWorkspacePushSmokeModes (0.04s)`，子测试
`on` / `shadow` / `off` / `shadow-flag` 全 PASS。该冒烟调用真实的
`pushWorkspaceWithMode`：`on` 用真实 `archive.TarGz` 打包到 spool 并统计字节；
`shadow-flag` 是 `mode=on + BRIDGE_PUSH_SHADOW=1`，断言 `pushed=0`、无 spool 文件、
manifest `phase=shadow` 且覆盖 200/200 文件。另外：

```
go test ./cmd/acp-remote -run '^TestWorkspacePush' -count=1   # rc=0
go test ./cmd/acp-remote -count=1 -timeout 900s               # rc=0, ok ... 100.130s
go test ./internal/agents ./internal/config -count=1           # rc=0
go test ./cmd/bridge -run 'TestAppendUniqueEnv|TestServe'      # rc=0
```

## 整树 build + vet

```
go build ./...   # rc=0
go vet ./...     # rc=0
python3 scripts/validate-lifecycle-registry.py
# GREEN registry=docs/lifecycle-registry.md rows=121 ... rc=0
```

## 双写面

- shadow 只写本地 manifest sidecar（`$BRIDGE_STATE_DIR/workspace-push-manifests`），
  `transferred=false`，调用方不写远端 manifest、不做远端核对；
- on 仍是本地 manifest + 远端 manifest 的既有双写，行为未改；
- 没有新增数据库写入、没有新增表/列。

## schema / 表登记

**无**。本支只新增环境变量和文件型 manifest 行，不新增 DB schema、表或索引；
manifest 保留策略复用既有 7 天 / 500 文件出口。

## 全流程

- **资源**：不新增常驻进程、端口、goroutine、监听器或缓存。shadow 仅在既有
  acp-remote push 调用内做一次目录扫描并写一个 JSON manifest；manifest 目录沿用
  既有保留策略（默认按天 7 天、最多 500 个文件，可配 0 关闭对应清理）。
- **生命周期**：每次 push 调用内完成；失败按既有 `WORKSPACE-PUSH-MANIFEST-ERR`
  路径报错，不吞。
- **shadow 退出条件**：`deleted_open<100MB`、无 `>10MB` push 文件、60m fetch
  `bytes_out<1MB`、eth0 `<30MiB/min`；随后 `mode=off` 24h。
- **观察窗口**：至 2026-12-28（lifecycle registry 行）。
- **拆旧日期**：2026-12-28；删除 bridge-push 代码与 `BRIDGE_PUSH_SHADOW`。
- **回滚**：unset `BRIDGE_PUSH_SHADOW` 即回到原三模式；无需重启数据迁移。

## 重叠面

- `8487 session-git-r3`：同仓在飞分支 `feat/session-git-dedup-zstd-r3-20261224`
  （head `b23753c2`，未合入）。本支不改 session-git 代码；唯一可能同文件的是
  `docs/lifecycle-registry.md` 的表格追加（各自一行，文本不同）。合入顺序由主会话定，
  本支不合并 beta。
- `8401`（workspace push manifest）：远端分支已删除；其代码已在 beta
  `246df0ba`（`cmd/acp-remote/workspace_push_manifest.go` 存在），本支直接复用，未重写。
- `8463`：未找到可复用的独有支头（同主题无 push-shadow 分支），从 beta 新做。

## 新问题

1. `cmd/bridge/shim.go:547` 的 autopush 仍直接 `PushDir`，不读 `BRIDGE_PUSH_SHADOW`。
   本支把新开关限定在 acp-remote 的 bridge-push 路径并在文档写明；autopush 的 shadow
   需要独立的真实行账本，留后续 lane。
2. `lane_notify` 在租约内不可用（`which lane_notify` 为空），因此本报告只做文字登记，
   未发 lane 通知；主会话若需要可代为开 lane。
3. 流量门仍 FAIL（eth0 5.16MiB/min、broker 60m bytes_out=2722586）。本支只提供开关和
   真实行判据，不声称已降流量；降流量要等主会话认领 canary 并启用。

PUSH-SHADOW-WIRE-R3-DONE
