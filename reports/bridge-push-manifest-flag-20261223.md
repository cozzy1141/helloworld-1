# bridge-push manifest 仪器化与三模式开关结算（2026-12-23）

**完成标记：`BRIDGE-PUSH-MANIFEST-FLAG-DONE`**

- 仓库：`/work/bridge`（`bridge`）
- 分支：`feat/bridge-push-manifest-flag-20261223`
- 基线：`880dd982 Merge pull request #70 from stickland1101/beta`
- 工作提交：`a8fde737`、`cc4e5661`、`714d2c34`（本报告提交另计）
- 本路范围：只做仪器化 + 三模式 flag，为 shadow→off 铺路。
  - **不做** sync 限额（用户 2026-12-23 20:37 裁决）。
  - **不直接**关闭现网 push；默认仍是 `on`。

## 交付内容

### 1. Manifest 仪器化

- `internal/archive/workspace_manifest.go`：抽出 `walkWorkspaceEntries`，manifest
  与 inventory 共用与 `TarGz` 相同的排除口径（`SkipDirs`、systemd-private-*、
  根 `.gitignore`、软链/非常规跳过、`MaxFileSize`、不可读逐条计数）。
- `internal/archive/workspace_inventory.go`：path/size/mtime 清单、
  `entry_list_sha256`（域 `bridge-workspace-inventory-v1\n`，排序后
  `path\0size\0mtime_ns\n` 哈希）、top 10。
- `internal/archive/devid_unix.go` / `devid_other.go`：Unix 读 `st_dev`；其他平台
  显式 UNKNOWN，不伪造 0。
- `cmd/acp-remote/workspace_push_manifest.go`：
  - 每次 push 打包前落 `start`，结束后同路径原子重写 `done`/`failed`；
  - 字段含 trigger、source path、st_dev、entry count、total bytes、
    entry_list_sha256、top entries、tar bytes、开始/结束时间、lane/session
    （只落 `sha256:<12hex>`）、trace/error（脱敏）；
  - 0600、同目录临时文件 + rename；
  - 默认目录 `$BRIDGE_STATE_DIR/workspace-push-manifests`，未设置时
    `~/.local/state/bridge/workspace-push-manifests`；
  - **绝不落源目录内**：显式配置落在源内直接报错；默认目录被源包含时回退到
    系统临时目录；
  - retention：默认按天 7 天、最多 500 个文件，
    `BRIDGE_WORKSPACE_PUSH_MANIFEST_RETENTION_DAYS` /
    `BRIDGE_WORKSPACE_PUSH_MANIFEST_MAX_FILES` 可调；0 表示该项不清理；
    只清本模块的 `workspace-push-*.json`，当前文件不删。
- `cmd/acp-remote/main.go`、`migrate.go`：pre-sync / push-now /
  checkout-repair / migration 全部走统一入口 `pushWorkspaceWithMode`。

### 2. 三模式 flag

`BRIDGE_WORKSPACE_PUSH_MODE=on|shadow|off`，默认 `on`（空值也是 on）。

| 值 | 行为 |
|---|---|
| `on` | 现行为：造 tar、传输、远端 manifest、核对；同时落本地 manifest |
| `shadow` | 只扫描并落 manifest；**不造 tar、不调用 PushDirStream、不写远端** |
| `off` | 不扫描、不落 manifest、不造 tar、不传，只记一行 `WORKSPACE-PUSH-MODE` 事件 |

非法值启动即失败，点名变量和原值，不静默回落：

```
BRIDGE_WORKSPACE_PUSH_MODE 非法值 "shdaow"（支持 on|shadow|off）
```

### 3. 透传链

1. 控制面设置 `BRIDGE_WORKSPACE_PUSH_MODE`，或写进 0600
   `~/.config/bridge/acp-remote.env`（文件值优先）。
2. `cmd/bridge/serve` 解析 `-env-passthrough` / `BRIDGE_ENV_PASSTHROUGH` 后，
   **无条件追加** `BRIDGE_WORKSPACE_PUSH_MODE` 并去重（`appendUniqueEnv`），
   不依赖运维是否记得列出来。
3. `internal/agents` 渲染 custom-agent spec 时把当前值写进 binary `env`
   （`RenderSpec` 与 `RenderAntigravitySpec` 都覆盖）。
4. `acp-remote` 启动时 `parseWorkspacePushMode` 校验并存入 `cfg.pushMode`。

对应测试：`TestAppendUniqueEnv`、
`TestRenderSpecCarriesWorkspacePushMode`、
`TestRenderAntigravitySpecCarriesWorkspacePushMode`、
`TestWorkspacePushManifest*`。

## 冒烟证据

命令：

```bash
go test ./cmd/acp-remote -run '^TestWorkspacePushSmokeThreeModes$' -count=1 -v
```

结果：`rc=0`，三个子测试全 PASS。该冒烟使用真实 `archive.TarGz` 打包到 spool，
只把网络传输替换为计数；shadow/off 断言 spool 目录为空。

### on（真实 tar 打包 + manifest）

`tar_bytes=2417`，spool 中 1 个 tar 文件，manifest phase=`done`：

```json
{
 "schema_version": 1,
 "phase": "done",
 "mode": "on",
 "trigger": "smoke",
 "source_path": "/tmp/.pi/agent/sessions/tmp/TestWorkspacePushSmokeThreeModes3553235308/001",
 "st_dev": 54,
 "st_dev_known": true,
 "entry_count": 200,
 "total_bytes": 102400,
 "entry_list_sha256": "6866aa581ae26d4f5f1c013cd72ae1c848252aef686fed3af5d9edb0104e4383",
 "top_entries": [
  {
   "path": "dir00/file000.txt",
   "size": 512,
   "mtime_unix_nano": 1798033049503674956
  },
  {
   "path": "dir00/file010.txt",
   "size": 512,
   "mtime_unix_nano": 1798033049506727786
  },
  {
   "path": "dir00/file020.txt",
   "size": 512,
   "mtime_unix_nano": 1798033049510682296
  },
  {
   "path": "dir00/file030.txt",
   "size": 512,
   "mtime_unix_nano": 1798033049503843536
  },
  {
   "path": "dir00/file040.txt",
   "size": 512,
   "mtime_unix_nano": 1798033049505035256
  },
  {
   "path": "dir00/file050.txt",
   "size": 512,
   "mtime_unix_nano": 1798033049505303246
  },
  {
   "path": "dir00/file060.txt",
   "size": 512,
   "mtime_unix_nano": 1798033049504435056
  },
  {
   "path": "dir00/file070.txt",
   "size": 512,
   "mtime_unix_nano": 1798033049511219746
  },
  {
   "path": "dir00/file080.txt",
   "size": 512,
   "mtime_unix_nano": 1798033049511312976
  },
  {
   "path": "dir00/file090.txt",
   "size": 512,
   "mtime_unix_nano": 1798033049509056646
  }
 ],
 "tar_bytes": 2417,
 "started_at": "2026-12-23T13:37:29.516448226Z",
 "ended_at": "2026-12-23T13:37:29.526706316Z",
 "lane": "sha256:f38a652cafe9",
 "session": "sha256:d1af4116f61b",
 "trace": "t-smoke"
}
```

### shadow（无 tar / 无传输）

`tar_bytes=0`，spool 文件数 **0**，manifest phase=`shadow`：

```json
{
 "schema_version": 1,
 "phase": "shadow",
 "mode": "shadow",
 "trigger": "smoke",
 "source_path": "/tmp/.pi/agent/sessions/tmp/TestWorkspacePushSmokeThreeModes3553235308/001",
 "st_dev": 54,
 "st_dev_known": true,
 "entry_count": 200,
 "total_bytes": 102400,
 "entry_list_sha256": "6866aa581ae26d4f5f1c013cd72ae1c848252aef686fed3af5d9edb0104e4383",
 "top_entries": [
  {
   "path": "dir00/file000.txt",
   "size": 512,
   "mtime_unix_nano": 1798033049503674956
  },
  {
   "path": "dir00/file010.txt",
   "size": 512,
   "mtime_unix_nano": 1798033049506727786
  },
  {
   "path": "dir00/file020.txt",
   "size": 512,
   "mtime_unix_nano": 1798033049510682296
  },
  {
   "path": "dir00/file030.txt",
   "size": 512,
   "mtime_unix_nano": 1798033049503843536
  },
  {
   "path": "dir00/file040.txt",
   "size": 512,
   "mtime_unix_nano": 1798033049505035256
  },
  {
   "path": "dir00/file050.txt",
   "size": 512,
   "mtime_unix_nano": 1798033049505303246
  },
  {
   "path": "dir00/file060.txt",
   "size": 512,
   "mtime_unix_nano": 1798033049504435056
  },
  {
   "path": "dir00/file070.txt",
   "size": 512,
   "mtime_unix_nano": 1798033049511219746
  },
  {
   "path": "dir00/file080.txt",
   "size": 512,
   "mtime_unix_nano": 1798033049511312976
  },
  {
   "path": "dir00/file090.txt",
   "size": 512,
   "mtime_unix_nano": 1798033049509056646
  }
 ],
 "tar_bytes": 0,
 "started_at": "2026-12-23T13:37:29.531818055Z",
 "ended_at": "2026-12-23T13:37:29.531818055Z",
 "lane": "sha256:f38a652cafe9",
 "session": "sha256:d1af4116f61b",
 "trace": "t-smoke"
}
```

### off（只记一行事件，无 manifest）

```text
[acp-remote] trace=t-smoke WORKSPACE-PUSH-MODE mode=off trigger=smoke local=/tmp/.pi/agent/sessions/tmp/TestWorkspacePushSmokeThreeModes3553235308/001 remote=/work/smoke
```

### Shadow 验收

- 无 push 文件产生（比“无 >10MB”更强；`maxPushFile=0`）。
- manifest 覆盖 100%：工作区 200 个普通文件，`entry_count=200`。
- 真实执行端上的 `deleted_open`、fetch `bytes_out`、`eth0` 指标尚未取得，
  当前是 **UNKNOWN，不报 PASS**。

## 整树检查

在最终工作树上执行：

```text
go build ./...   rc=0
go vet ./...     rc=0
go test ./... -count=1   rc=0
```

## 复用的模块

- `internal/archive` 的 `Options`、`SkipDirs`、`SkipPattern`、`LoadGitignore`、
  `SkipStats`；新增共享 `walkWorkspaceEntries`，排除规则不漂移。
- `internal/dispatch.DefaultStateDir()` 作为 manifest 状态目录。
- `internal/config.EnvWorkspacePushMode` 仅用于 serve 透传的常量名。
- `internal/client.PushDirStream` 原样保留；三模式入口只决定是否调用它。

## Clone 双 URL 形态（实读）

```text
$ git config --show-origin --get-regexp '^remote\.origin\.(url|pushurl)$'
file:.git/config	remote.origin.url https://github.com/stickland1101/bridge.git
file:.git/config	remote.origin.pushurl https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git
```

即 fetch 直连 GitHub，push 走 broker；没有把 broker 写死成 origin。

## 出口 / 后续

`TODO(expires=2026-12-27)` 已写在 `cmd/acp-remote/workspace_push_manifest.go`
头注释，同时见 `docs/bridge-workspace-push-manifest-20261223.md`：

- 四类执行端各 ≥2 路 shadow → off 24h；
- 验收：`deleted_open < 100MB`、无 `>10MB` push 文件、60m fetch
  `bytes_out < 1MB`、`eth0 < 30MiB/min`；
- 到期删除 bridge-push 代码；限额不另安排。
