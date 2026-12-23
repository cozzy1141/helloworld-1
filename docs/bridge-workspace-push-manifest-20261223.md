# bridge-push manifest 仪器化与三模式开关（2026-12-23）

## 背景与范围

`bridge-push` 每路约 580,742,008B 的同尺寸 tarball，且曾因 deleted fd 泄漏填满
控制面盘；tarball 的构成（雪球 / 固定源 / 冻结重打）当时是 UNKNOWN。本路只做
移除链第一步：

- 每次 push 前后落 manifest sidecar，先定构成；
- 新增 `BRIDGE_WORKSPACE_PUSH_MODE=on|shadow|off`，为 shadow→off 铺路；
- **不做** sync 限额（用户 2026-12-23 20:37 裁决）；
- **不直接**关闭现网 push，默认仍是 `on`。

后续顺序：仪器化定构成 → 8369 直连推广 + 8371 fd 根治部署 → 四类执行端各 ≥2 路
shadow → off 24h → 删除 bridge-push 代码。

## 代码路径

- `cmd/acp-remote/main.go`
  - `maybePushWorkspace`：spawn 前预同步决策（pre-sync）。
  - `pushWorkspaceNowFrom` / `pushWorkspaceNowFromTrigger`：push-now /
    checkout-repair 入口。
  - `workspaceSyncClient.PushDirStream`：工作区传输接口。
- `cmd/acp-remote/migrate.go`：`forcePushWorkspace`（迁移路径同样走三模式入口）。
- `internal/client/client.go`：`PushDirStream` 与 `pushSpoolDir()`（
  `BRIDGE_SYNC_SPOOL_DIR`，默认 `os.TempDir()`；deleted fd 泄漏就在这里）。
- `internal/archive/workspace_manifest.go`：与 `TarGz` 共用的排除口径。
- `internal/archive/workspace_inventory.go`：本路新增的 path+size+mtime 清单。

## 三模式

| 值 | 行为 |
|---|---|
| `on`（默认/空） | 现行为：造 tar、传输、写远端 manifest、核对；打包前落 `start` manifest，结束后同路径重写 `done`/`failed` |
| `shadow` | 扫描并落 `phase=shadow` manifest；**不造 tar、不调用 PushDirStream、不写远端** |
| `off` | 不扫描、不落 manifest、不造 tar、不传，只记一行 `WORKSPACE-PUSH-MODE` 事件 |

非法值（如 `shdaow`）在 `runAcp` 启动时直接失败：

```
BRIDGE_WORKSPACE_PUSH_MODE 非法值 "shdaow"（支持 on|shadow|off）
```

不会静默回落到 `on`。

## 透传链（flag 必须真的到达执行进程）

1. 控制面设置 `BRIDGE_WORKSPACE_PUSH_MODE`，或写进 0600
   `~/.config/bridge/acp-remote.env`（`-env-from` 文件值优先于进程环境）。
2. `cmd/bridge/serve` 解析 `-env-passthrough` / `BRIDGE_ENV_PASSTHROUGH` 后，
   **无条件追加** `BRIDGE_WORKSPACE_PUSH_MODE` 再传给子进程（去重）；不依赖运维
   是否记得列出来。
3. `internal/agents` 渲染 custom-agent spec 时，把当前值写进 binary `env`
   （`RenderSpec` 与 `RenderAntigravitySpec` 都覆盖）。
4. `acp-remote` 在 `runAcp` 启动时解析、校验并存入 `cfg.pushMode`；每次 push
   经 `pushWorkspaceWithMode` 取用。

## 额外 shadow 开关 `BRIDGE_PUSH_SHADOW`

`BRIDGE_PUSH_SHADOW`（默认关；只认 `1/true/yes/on`）是 relay 层的独立
shadow 开关，不改 `BRIDGE_WORKSPACE_PUSH_MODE` 的三模式语义：

- 未设置/其它值：完全保持上面的 mode 行为；
- 开启且 mode 不是 `off`：本次 push 按 `shadow` 执行（只落 `phase=shadow`
  的真实 manifest 行，不造 tar、不调用 `PushDirStream`）；
- mode 显式为 `off`：`off` 仍最高优先，不落 manifest。

`cmd/bridge/serve` 会把 `BRIDGE_WORKSPACE_PUSH_MODE` 与 `BRIDGE_PUSH_SHADOW`
一起无条件追加进 `EnvPassthrough`，`internal/agents` 再把两者写进 custom-agent
spec 的 binary env。默认不开启；开启属于主会话认领单 canary 的决定。

## Manifest

默认目录：

```
$BRIDGE_STATE_DIR/workspace-push-manifests
# 未设置 BRIDGE_STATE_DIR 时：
~/.local/state/bridge/workspace-push-manifests
```

可用 `BRIDGE_WORKSPACE_PUSH_MANIFEST_DIR` 覆盖。**任何情况下都拒绝写进源工作区**
（显式配置落在源内直接报错；默认目录落在源内时回退到系统临时目录），避免
manifest 被下一次打包带上去形成雪球自包含。

字段（JSON，0600，文件名 `workspace-push-<时间>-<mode>-<随机>.json`）：

- `schema_version`、`phase`（`start`/`shadow`/`done`/`failed`）、`mode`、`trigger`
- `source_path`
- `st_dev` + `st_dev_known`（无 Unix `st_dev` 的平台显式为 UNKNOWN，不伪造 0）
- `entry_count`、`total_bytes`
- `entry_list_sha256`：排序后 `path\0size\0mtime_ns\n` 清单的 sha256
- `top_entries`：按 size 倒序的前 10 个条目
- `tar_bytes`、`started_at`、`ended_at`
- `lane` / `session`：sha256 前缀（脱敏），不落原始标识
- `trace`（脱敏）、`error`（失败时，脱敏）

**保留出口**：默认按天保留 7 天、最多 500 个文件。可用
`BRIDGE_WORKSPACE_PUSH_MANIFEST_RETENTION_DAYS` 与
`BRIDGE_WORKSPACE_PUSH_MANIFEST_MAX_FILES` 调整；值为 0 表示该项不清理。清理只
匹配本模块的 `workspace-push-*.json`，当前文件永不删除。

## Shadow 出口（待部署验收）

`TODO(expires=2026-12-27)` 同时写在 `cmd/acp-remote/workspace_push_manifest.go`：

- 四类执行端各 ≥2 路 shadow 后再切 off 24h；
- 验收：`deleted_open < 100MB`、无 `>10MB` push 文件、60m fetch
  `bytes_out < 1MB`、`eth0 < 30MiB/min`；
- 到期删除 bridge-push 代码；限额不另安排。

在拿到真实执行端数据前，上述指标是 UNKNOWN，不能报 PASS。

## 复用的模块

- `internal/archive` 的 `Options`、`SkipDirs`、`SkipPattern`、`LoadGitignore`、
  `SkipStats`；
- 新增 `walkWorkspaceEntries` 同时供 `BuildWorkspaceManifest` 与
  `BuildWorkspaceInventory` 使用，排除口径只有一份实现；
- `internal/dispatch.DefaultStateDir()` 作为 manifest 状态目录；
- `internal/config.EnvWorkspacePushMode` 只用于 serve 透传的常量名。
