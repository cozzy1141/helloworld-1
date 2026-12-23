# storage snapshot zstd R5 settlement

marker: STORAGE-ZSTD-R5-DONE

## 结论

session-git 历史快照改为 zstd 落盘（`.json.zst`），latest `<key>.json` 保持明文兼容，
读取端同时兼容旧明文 `.json` 历史；retention 同步识别/解码新后缀。
最小切片完成，分支已推，未合 `beta`/`main`，未部署生产。

## 仓库绑定与核头

- hostname=`ad3977f46805`（12 位 hex，租约正常；非 `hcss-ecs-47d5`），`/work` 存在。
- workdir=`/work/bridge`（共享仓库，已被其它 lane 占用且有未提交改动）；
  本路用同仓 linked worktree `/work/bridge-wt-zstd-r5-20261224`，未触碰原 worktree 改动。
- origin fetch=`https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`
  （insteadOf 绕行 `https://github.com/`，未把 broker 写死成 fetch 源）；
  pushurl=broker 同址（保留 ref_allow）。
- `git ls-remote origin beta` = `86012460893000e4766c1aac93080b35afddefae`，与目标 beta 前缀
  `86012460` 一致；拉取 refspec `refs/heads/beta:refs/remotes/origin/beta`，`--filter=tree:0`。
- 8389 原支（`fix/storage-snapshot-zstd-r2-20261223`）ls-remote 头
  `44c1926fe0767daaf0ac0001360ffb6ff2e14f6e`，对 beta 独有 4 个提交、落后 134 个提交。
  核头后未合并/未 cherry-pick 该支（避免双合），本路切片与其 session-backups 区域不重叠，
  未重做其工作。字节量级：fetch 未报告，UNKNOWN。

## 改动（commit f5cc7dca）

- `cmd/acp-remote/session_git_snapshot.go`：历史快照 zstd 编码写 `.json.zst`；
  prune 认新旧两种后缀；读取按后缀解码，旧 `.json` 原样兼容。
- `cmd/acp-remote/session_git_snapshot_test.go`：fail-first 夹具
  `TestSessionGitSnapshotHistoryZstd`（压缩比 + 解压往返 + 旧格式兼容读 + 压缩历史读回）。
- `deploy/disk-retention.py`：`SNAPSHOT_NAME_RE` 接受 `.json.zst`；`_read_session_git_doc`
  可选 `zstandard` 解码（缺失时 uncertain 保守保留，不误删）。

## fail-first 证据

先红（实现前）：

```
--- FAIL: TestSessionGitSnapshotHistoryZstd (0.00s)
    session_git_snapshot_test.go:634: 历史快照未 zstd 压缩, files=[snapshot-01798049581543064579.json]
FAIL
```

后绿（实现后，同包相关用例）：

```
ok  	github.com/stickland1101/bridge/cmd/acp-remote	1.424s
```

## 构建/测试

- 整树 build：`go build ./...` → rc=0（无输出）。
- 整树 vet：`go vet ./...` → rc=0（无输出）。
- 模块全包测试：`go test ./cmd/acp-remote -count=1` → rc=0，
  `ok github.com/stickland1101/bridge/cmd/acp-remote 114.537s`。
- retention 测试：`python3 deploy/test_disk_retention.py` → `Ran 23 tests in 24.844s` / `OK`。

## 冒烟（真调用）

- 模块：`cmd/acp-remote`。命令：`go test ./cmd/acp-remote -count=1`；rc=0；
  结果原文 `ok github.com/stickland1101/bridge/cmd/acp-remote 114.537s`。其中
  `TestRemoteGitSnapshotCaptureAndStore`/`TestSmokeSessionGitSnapshotAndRestore` 用真实
  git 仓库与本地 executor 走抓取→落盘→读回→恢复关键路径，非仅 unit/build。
- 模块：`deploy/disk-retention.py`。命令：`python3 deploy/test_disk_retention.py`；rc=0；
  结果原文 `Ran 23 tests in 24.844s` + `OK`（子进程真跑 CLI dry-run/apply）。
- 额外接口真调用（zstd 历史 + 旧明文）：`_read_session_git_doc` 输出
  `name_match: True`、`read_why:  sid: sid-smoke head: abc1234`、
  `legacy_why:  sid: sid-smoke`；rc=0。

## 登记面清单

- registry/env：无新增 registry 项或 env；复用既有 `HOME` 路径与
  `BRIDGE_SESSION_GIT_HISTORY_MAX_BYTES`。Python 侧 `zstandard` 为可选运行时依赖，
  非 registry 配置（缺失时保守保留）。
- 双写面：latest `<key>.json` 明文 + 历史 `snapshot-*.json.zst` 压缩；读取端两种格式都认，
  非同一数据的双写。
- 与在飞/已结算未合支重叠：8389 r2 支 `44c1926f`（已结算未合）只改 session-backups/Makefile/
  docs，与本路 session-git 文件不重叠；本路未合并它。其它在飞支未触碰这三个文件。
- schema/表登记：无 DB schema 或表变更（快照仍为 JSON 文档，仅外层压缩）。

## 全流程

- 资源清单：每个会话历史目录 `snapshot-*.json(.zst)` 文件；根目录 `<key>.json` latest。
- 生命周期：写入（temp+rename 原子写 0600）→ Go prune 按 `keep=8` 与字节预算保留 →
  retention 读取/结算后回收（tier 允许时）。zstd encoder/decoder 按调用创建并 `Close`，
  无常驻句柄；临时文件失败即删。
- 生产 apply：不在本路，UNKNOWN（未部署、未对生产数据跑 retention apply）。

## 推送

- refspec：`refs/heads/fix/storage-snapshot-zstd-r5-20261224:refs/heads/fix/storage-snapshot-zstd-r5-20261224`
  （单支、只推分支，未推 beta/main）。
- 远端头：`f5cc7dca04b8c18d578edcf88f72546c083855ff`（本结算提交前；结算提交后再推一次）。

## 新问题

无。
