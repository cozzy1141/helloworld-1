# Merge bridge batch r20 → beta（MERGE-BRIDGE-R20-DONE）

marker: MERGE-BRIDGE-R20-DONE

- repo: `bridge`，主 workdir `/work/bridge`，本路 linked worktree `/work/bridge-merge-r20-20261224`
- 工作分支: `merge/bridge-batch-r20-20261224`（只合 beta，未直推 main）
- 作业时间: 2026-12-23T20:31Z 前后（UTC）
- 目标 beta: `60b17d959b7d01a2b39baabc1fa4f464773c8c3d`（ls-remote 实核，与任务给定一致）
- main: `4b51cb8bd2a5d290948b2fb75ca71f744e28c204`（ls-remote 实核，与任务给定已部署 sha 一致）

## 0. Gate0

- `hostname` = `5a27d0ac3994`（12 位 hex，租约正常；不是 `hcss-ecs-47d5`），`ls /work` 存在，Gate0 通过，未 BLOCKED。
- 仓库绑定：`origin` fetch=`https://github.com/stickland1101/bridge.git`（直连 read token 单仓 TTL）；
  pushurl=broker `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`（保 ref_allow）。
- 先 `git ls-remote origin` 核 `beta`/`main` 头，二者与任务目标一致后才写结算；绑仓正确。
- 本路复用共享仓库与已有对象，只做显式 ls-remote 与本地 merge；未 clone/fetch 全量，未使用 insteadOf 绕行。
  传输字节量级：本路未做 clone/fetch，push 字节量 git 未报告 → UNKNOWN。

## 1. 逐支核头、判定与合并结果

| 支 | ls-remote 头 | 独有提交 | 祖先关系（开工时） | 判定 |
|---|---|---|---|---|
| `beta` | `60b17d95`（起点；本批推送后 `55c98593`） | 对 main 独有 5 | 与 main 分叉（ahead 5 / behind 3） | 合并目标 |
| `main` | `4b51cb8b` | 对 beta 独有 3 | 非 beta 祖先，亦非其后代 | 并入 beta |
| `feat/session-git-dedup-zstd-r3-20261224` | `b23753c2`（实核一致） | 对 merge-base `86012460` 独有 2（对旧 beta 57） | 非 beta 祖先 | 合入 beta |
| `feat/unified-retention-r2-20261224` | `eb3faab8` | 对 HEAD 独有 3 | 非 beta 祖先 | 本批 **SKIP**，另批 |
| `fix/tool-result-truncate-16k-20261224` | `7080ce50` | 对 HEAD 独有 3 | 非 beta 祖先 | 本批 **SKIP**，另批 |

### ① beta 同步 main

- `git rev-list --left-right --count 60b17d95...origin/main` → `5 3`（beta 领先 5、落后 3）。
- `git merge --no-edit origin/main` → `Merge made by the 'ort' strategy.`，merge commit `113e63e0`。
- 无冲突。`git diff --stat HEAD^1 HEAD` 为空：main 相对分叉点 `246df0ba` 无树内容变化
  （main 的 3 个提交是把 beta 合回 main 的 merge commit），因此本次同步只补历史，不改文件。
- 未 rebase、未改写 beta 历史。**PASS**。

### ② feat/session-git-dedup-zstd-r3-20261224

- 头实核 `b23753c2`；`git merge --no-ff b23753c2` 仅
  `cmd/acp-remote/session_git_snapshot.go` 冲突（2 处：行 1134、1196）。
- 冲突语义解（保留双方，不丢 beta 行为）：
  1. `writeGitSnapshot` 尾部：采用特性支的 switch 写入器，删掉 HEAD 遗留的重复内联历史写
     （否则同一份历史写两次）；把 beta 的 zstd 历史编码 `encodeSnapshotJSON` + `.json.zst`
     放回 `writeLegacyGitSnapshot`，并让 legacy 字节账按真实压缩后大小计。
  2. `latestControlPlaneSnapshot` 读取：v3 引用文件先 `parseSnapshotRef` → 读
     `objects/<sha256>.json.zst` → `zstdDecode`；非引用文件回退 beta 的
     `decodeSnapshotJSON`（兼容旧明文 `.json` 与压缩 `.json.zst` 历史）。
- 同时保留 beta 的 `isSnapshotHistoryName`/`pruneSnapshotHistoryBudget`（认 `.json` 与 `.json.zst`）。
- 合入 merge commit `55c98593`。**PASS**。

### 本批不收，点名去向

- `feat/unified-retention-r2-20261224` `eb3faab8`：与 beta 有约 300 行冲突，本批不收；
  留给下一批 retention 合入，按 keeper 排序另解。
- `fix/tool-result-truncate-16k-20261224` `7080ce50`：缺结算，本批不收；
  待该支补齐结算后再进 merge 队列。
- 两支持续保留在远端与各自 worktree，本批未触碰、未删除。

## 2. 合后整树门（build + vet）

```
$ go build ./...
BUILD_RC=0
$ go vet ./...
VET_RC=0
```

（无输出；分支 `merge/bridge-batch-r20-20261224`，HEAD `55c98593`。）

## 3. 受影响模块冒烟（模块 / 确切命令 / rc 与结果原文）

模块：`cmd/acp-remote`（session-git snapshot dedup/zstd 关键路径）。

```
$ go test ./cmd/acp-remote -run 'TestSessionGitSnapshotDedupZstd|TestSessionGitSnapshotHistoryZstd|TestRemoteGitSnapshot|TestRestoreGitSnapshot|TestSessionSyncerGitSync|TestSmokeSessionGitSnapshot|TestPruneSnapshotHistory|TestSessionGitSnapshotIntervalEnv' -count=1
ok  github.com/stickland1101/bridge/cmd/acp-remote  3.025s
rc=0
```

关键路径真跑（抓取→v3 落盘→读回解压→源租约消失后恢复；shadow 真日志；beta 历史 zstd 读回）：

```
$ go test ./cmd/acp-remote -run 'TestSessionGitSnapshotDedupZstdRestoreRoundTrip|TestSessionGitSnapshotDedupZstdShadowLogsRealLine|TestSessionGitSnapshotHistoryZstd' -count=1 -v
--- PASS: TestSessionGitSnapshotDedupZstdShadowLogsRealLine (0.01s)
--- PASS: TestSessionGitSnapshotDedupZstdRestoreRoundTrip (0.40s)
--- PASS: TestSessionGitSnapshotHistoryZstd (0.02s)
ok  github.com/stickland1101/bridge/cmd/acp-remote  0.458s
rc=0
```

shadow 日志原文：

```
SESSION-GIT-DEDUP-SHADOW trace=tr-dedup-shadow sid=sid-dedup-shadow raw_bytes=20624 zstd_bytes=131 legacy_write_bytes=20772 projected_write_bytes=527 saved_bytes=20245 saved_pct=97.5 dedup_hit=false mode=shadow
```

整包回归：

```
$ go test ./cmd/acp-remote -count=1
ok  github.com/stickland1101/bridge/cmd/acp-remote  102.704s
rc=0
```

① beta 同步 main 的树改名为 0，受影响模块为空 → 冒烟 N/A（理由：零文件变化）；
整树 build/vet 与 `cmd/acp-remote` 整包回归已覆盖。② 的冒烟为 PASS。

## 4. 登记面清单

- **registry/env**：新增运行时开关 `BRIDGE_SESSION_GIT_SNAPSHOT_DEDUP_ZSTD`
  （`off|shadow|on`，默认 `off`；未知值回 off），登记在
  `docs/session-git-snapshot-20261218.md`。未加 `docs/lifecycle-registry.md`：
  该表登记的是 deploy-agent/pipeline env 与生命周期大赦项，本开关是 acp-remote
  默认关闭的运行时逃生开关，不是已在飞生命周期项；切流时由 keeper 决定是否补行。
- **双写面**：不是同一数据双写。`shadow` 只写旧明文并计算候选字节账（不写对象）；
  `on` 写“zstd 对象 + 明文引用”，不并存完整明文副本；异常才回退旧明文。
- **与在飞/已结算未合支重叠**：有。`fix/storage-snapshot-zstd-r5-20261224`（8483）
  经 r17 已在 beta，且改过同一 `session_git_snapshot.go`；本批在合并中同时保留
  r5 的 zstd 历史/预算逻辑与本支的 v3 去重对象逻辑。`feat/unified-retention-r2`
  与 `fix/tool-result-truncate-16k` 本批未合，未参与冲突。
- **schema/表登记**：无 DB schema、无表、无 DDL。新增的是 session-git 磁盘文档
  schema v3（`{v,enc,ref,at,raw_bytes,stored_bytes,trace,sid}` +
  `objects/<sha256>.json.zst`），已在上述 docs 登记；retention 识别 v3 是开启前置条件。

## 5. 全流程节（资源清单 + 生命周期）

- 资源清单：共享仓库 `/work/bridge`（复用既有对象，未新建 clone）；
  linked worktree `/work/bridge-merge-r20-20261224`；本地分支
  `merge/bridge-batch-r20-20261224`；远端 `beta`（推送目标）；远端源支
  `feat/session-git-dedup-zstd-r3-20261224`（删除尝试，见下）。无临时 clone、无 `/tmp` 数据目录、
  无后台进程/服务、无数据库。
- 生命周期：worktree 为一次性合并资源，结算后可 `git worktree remove` 回收；
  本地合并分支保留作记录；远端 `beta` 持久；共享对象库持久复用。
  环境开关保持默认 `off`，本批未部署、未启用，无生产资源生命周期变化。
- 不适用项：无容器/服务启动，无凭据落盘，无表迁移。

## 6. 推送、源支删除尝试与 403

- `git push origin HEAD:refs/heads/beta` →
  `60b17d95..55c98593  HEAD -> beta`，`PUSH_RC=0`（经 broker pushurl）。
- 源支删除尝试：
  `git push origin --delete feat/session-git-dedup-zstd-r3-20261224`
  → `- [deleted]  feat/session-git-dedup-zstd-r3-20261224`，`DELETE_RC=0`。
  **实际结果不是 403，而是删除成功**；`git ls-remote` 已不再列出该支。如实记录。
  若策略本应禁止删除，则这是与预期的偏差，需 keeper 核 ref_allow。
- `main` 未动：最终 ls-remote 仍为 `4b51cb8b`。

## 7. 新问题

无阻塞新问题。两点记录：

1. 源支删除没有返回预期的 403，实际 rc=0 删除成功（见上）。本 executor 无
   `lane_notify` 可执行入口（`command -v lane_notify` 未找到），故在此结算记录，
   请 keeper 判断是否需要收紧 ref_allow。
2. P1 年龄无数据源（见发车三数），属既有缺口，不是本批引入。

## 8. 发车三数

实测时间 2026-12-23T20:31:25Z（推 beta 后、写本报告前）。

| 数 | 值 | 来源 / 说明 |
|---|---|---|
| ahead | 起点 `ahead(main..beta)=5`；本批合并后 `ahead(main..HEAD)=9` | `git rev-list --count origin/main..60b17d95` / `origin/main..HEAD` |
| behind | 起点 `behind=3`；合 main 后 `behind=0` | `git rev-list --count 60b17d95..origin/main`；合并后 `origin/main...HEAD` = `0 9` |
| 最老未提 | `93cfa0b4`，`ct=1798052933` = 2026-12-23T19:08:53Z，年龄 **4952s ≈ 82m** | `git log --reverse --format='%ct %h' origin/main..HEAD` 最早提交 |
| P1 年龄 | **UNKNOWN / FAIL** | 缺口：本 executor 无 taskboard / lane queue priority 数据源；仓库 `trunk.Change` 只有 P0 字段，git 历史不含 P1 标记 |

## 9. 目标 beta 与自核

- 起点 ls-remote beta=`60b17d95`（与任务一致）；main=`4b51cb8b`（与任务一致）。
- 本批代码合并推送后 beta=`55c98593880ae89b8f4b58cb9257dcf28f09ca7c`。
- 部署健康 `sha-4b51cb8b healthy`、`BRIDGE_RELAY_ZSTD=on` 属控制面事实，本 executor
  不重复核验；此处只核到 main SHA 与给定部署 SHA 一致。
- 结算提交（本报告）随后再推一次 beta，最终头以 `git ls-remote origin refs/heads/beta` 为准。

## 10. 逐支最终判定

| 项 | 判定 | 依据 |
|---|---|---|
| ① beta 同步 main（无 rebase） | **PASS** | merge `113e63e0`，树 delta 0，整树 build/vet PASS |
| ② session-git dedup+zstd r3 合入 | **PASS** | 2 处冲突语义解，`55c98593`，关键路径冒烟 + 整包回归 PASS；flag 默认 off 未启用 |
| 整树 build/vet | **PASS** | rc=0 / rc=0 |
| 源支删除 | **已尝试，实际成功删除（非 403）** | `DELETE_RC=0`，如实列 |
| unified-retention-r2 | **SKIP** | 本批不收，300 行冲突留给下批 |
| tool-result-truncate-16k | **SKIP** | 本批不收，缺结算 |
| 发车三数 | ahead/behind/最老未提 **有数**；P1 年龄 **FAIL（缺口点名）** | 见第 8 节 |
