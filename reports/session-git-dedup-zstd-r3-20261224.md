# session-git 去重 + zstd R3 结算

marker: SESSION-GIT-DEDUP-ZSTD-R3-DONE

branch: `feat/session-git-dedup-zstd-r3-20261224`
base beta (作业开始时 ls-remote): `86012460893000e4766c1aac93080b35afddefae`
code commit: `93cfa0b48753d46022892d5cc87bad2e5cbfa705`

## 结论

最小切片完成：session-git 写入路径新增按内容 hash 去重 + zstd 对象存储，
默认关闭（旧明文行为完全不变）。`shadow` 模式只观测并打印真实字节账日志，
`on` 模式才切换；任何异常回退旧路径。未合 `beta`/`main`，未部署，未开 flag。

## 仓库绑定与核头

- hostname=`5a27d0ac3994`（12 位 hex，租约正常；不是 `hcss-ecs-47d5`），`/work` 存在，Gate0 通过。
- 主 workdir=`/work/bridge` 已有其它 lane 的未提交改动；本路用同仓 linked worktree
  `/work/bridge-sgdz-r3-20261223T185417-136888`，会话专属临时目录
  `/tmp/sgdz-r3-20261223T185417-136888`，未触碰主 worktree。
- origin fetch=`https://github.com/stickland1101/bridge.git`（直连，read token 单仓 TTL）；
  pushurl=broker `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`
  （push 保留 ref_allow）。未把 broker 写死成 fetch 源；本 worktree 未使用 insteadOf 绕行。
- 初始核头：`git ls-remote origin beta` = `86012460893000e4766c1aac93080b35afddefae`，
  单支显式 refspec + `--filter=tree:0 --depth=1` 取到同一提交；字节量级 UNKNOWN（命令未报告）。
- 作业期间 beta 前进：结算时 `git ls-remote origin beta` =
  `55d237c8754d5ab7c58732aa56003935bfe7333c`（merge-r17 已落 beta，含 8483
  storage-snapshot-zstd-r5）。`86012460` 是 `55d237c8` 的祖先；本支**未合并 beta**，
  对当前 beta 独有提交数 = 1（结算提交前；结算提交后 = 2）。
- 8465/8466 原支：`git ls-remote origin` 全 ref 列表中没有 8465/8466 命名支，
  与任务前提“同题 NOEXT cancelled 零交付”一致；无可续跑支，从 beta 做最小实现，
  未合并/未 cherry-pick 其它 session-git 支。

## 改动

- `cmd/acp-remote/session_git_snapshot.go`：v3 引用格式、sha256 内容寻址对象、
  zstd 编解码、引用感知 prune/GC、reader 兼容 v2 明文与 v3 引用、shadow 字节账。
- `cmd/acp-remote/session_sync.go`：真实日志出口
  `SESSION-GIT-DEDUP-SHADOW ...` 与 `SESSION-GIT-DEDUP-ZSTD-FALLBACK ...`。
- `cmd/acp-remote/session_git_dedup_zstd_test.go`：fail-first 磁盘增量夹具、
  默认关、shadow 真日志、v3 恢复往返。
- `docs/session-git-snapshot-20261218.md`：格式、开关/逃生、切流条件、
  观察期、拆旧日期、retention 前置条件。

## fail-first 证据

实现前（红）：

```
--- FAIL: TestSessionGitSnapshotDedupZstdDiskDelta (0.01s)
    session_git_dedup_zstd_test.go:70: 重复快照磁盘增量=82079 未低于未去重基线 82031 的 10% (first=164158 second=246237)
FAIL
```

实现后（绿，同夹具真实字节）：

```
DEDUP-DISK first=541 second=735 delta=194 raw_json=82031 limit_10pct=8203
--- PASS: TestSessionGitSnapshotDedupZstdDiskDelta (0.01s)
```

即重复写入增量 194B，低于未去重完整快照 82031B 的 10%（8203B）。

## 构建 / 测试

- 整树 build：`go build ./...` → rc=0（无输出）。
- 整树 vet：`go vet ./...` → rc=0（无输出）。
- 模块全包：`go test ./cmd/acp-remote -count=1` → rc=0，
  `ok github.com/stickland1101/bridge/cmd/acp-remote 101.364s`。
- PASS_TO_PASS（现有 session-git 恢复/读写路径）：

```
go test ./cmd/acp-remote -run 'TestRemoteGitSnapshot|TestRestoreGitSnapshot|TestSessionSyncerGitSync|TestSmokeSessionGitSnapshot|TestPruneSnapshotHistory|TestSessionGitSnapshotIntervalEnv' -count=1
ok github.com/stickland1101/bridge/cmd/acp-remote 2.065s
```

## 冒烟（真调用）

- 模块 `cmd/acp-remote`，关键路径：抓取 → v3 落盘 → 读回解压 → 源租约消失后恢复。
  命令：`go test ./cmd/acp-remote -run 'TestSessionGitSnapshotDedupZstdRestoreRoundTrip' -count=1 -v`
  → rc=0，`--- PASS: TestSessionGitSnapshotDedupZstdRestoreRoundTrip (0.33s)`。
- 模块 `cmd/acp-remote`，shadow 真实日志出口：
  `go test ./cmd/acp-remote -run 'TestSessionGitSnapshotDedupZstdShadowLogsRealLine' -count=1 -v`
  → rc=0，日志原文：

```
SESSION-GIT-DEDUP-SHADOW trace=tr-dedup-shadow sid=sid-dedup-shadow raw_bytes=20624 zstd_bytes=131 legacy_write_bytes=41268 projected_write_bytes=527 saved_bytes=40741 saved_pct=98.7 dedup_hit=false mode=shadow
```

- 冷启空目录：构建 `acp-remote` 后在空临时目录执行
  `HOME=<空目录> acp-remote -h` → rc=0（仅打印 usage，不建状态目录）。
  完整服务冷启需要 adapter/backend/credential，本路不具备，UNKNOWN；数据路径冷启由
  每个测试的空 `HOME` 临时目录真实覆盖（自动创建 `session-git` 并写入/读回）。

## 登记面清单

- registry/env：新增运行时开关 `BRIDGE_SESSION_GIT_SNAPSHOT_DEDUP_ZSTD`
  （off|shadow|on，默认 off），登记在 `docs/session-git-snapshot-20261218.md`。
  未改 `docs/lifecycle-registry.md`：该表是 deploy-agent/pipeline env 与生命周期大赦登记，
  本开关是 acp-remote 默认关闭的运行时逃生开关，不是已在飞的生命周期项；切流时由 keeper
  决定是否补登记行，理由写明。
- 双写面：不是同一数据的双写。`shadow` 只写旧明文并计算候选账，不写对象；
  `on` 写“压缩对象 + 明文引用”，不并存完整明文副本；异常才回退旧明文。
- 与在飞/已结算未合支重叠：**有**。`merge/bridge-batch-r17-20261224` 已把
  `fix/storage-snapshot-zstd-r5-20261224`（8483）合入 beta，r5 改过
  `cmd/acp-remote/session_git_snapshot.go`、`session_git_snapshot_test.go`、
  `deploy/disk-retention.py`。本支基于 r5 之前的 beta，未触碰 r17 worktree、未合并其支。
  冲突面先声明：同文件合并需 keeper 排序；r5 的历史后缀是 `.json.zst`，本支引用文件是
  `.json`，若两者同树，本支 prune 只数 `.json`，r5 retention 会把本支引用当 uncertain
  保守保留（不误删）。默认关闭，生产在切流前必须统一。
- schema/表登记：无 DB schema、无表、无 DDL。新增的是 session-git 磁盘文档 schema v3
  （`{v,enc,ref,at,raw_bytes,stored_bytes,trace,sid}` + `objects/<sha256>.json.zst`），
  已在上述 docs 登记；retention 对 v3 的识别列入切流前置条件。

## 全流程

- 资源清单：每会话 `session-git/<sid>/snapshot-<unixnano>.json` 引用文件（keep=8、64MiB 预算）、
  `session-git/<sid>/objects/<sha256>.json.zst` 对象、根级 `<trace>.json` latest。
- 生命周期：state=引用/对象文件（0700 目录、0600 文件、temp+rename 原子写）；
  runtime=每次调用创建 zstd encoder/decoder 并 `Close`，无常驻句柄/协程；
  cache=无；logs=shadow 行与 fallback 行走现有 runner `logf`；config=单个 env 开关。
- 回收：写入后按份数/字节预算 prune 引用，再删未被 latest/历史引用的对象。
  retention 当前对 v3 引用保守保留（不误删、不回收），已列为开启前必须完成的前置。
- 生产 apply：不在本路，UNKNOWN（未部署、未开 flag、未对生产数据跑 retention apply）。

## 切流 / 观察期 / 拆旧

- 切流条件：shadow ≥7 天且 ≥500 次写入、无 decode/fallback 错误、`saved_pct` 中位数 ≥30%、
  对象数 ≤ 引用数、retention 已识别 v3、控制面余量 >20G 且演练过 `off` 回退。
- 观察期：开启后 14 天；异常立即 `off`（逃生开关）。
- 拆旧：最早 2027-03-31，且全部主机 on ≥30 天、无 v2 reader；否则重新登记日期。
- 负责人：flag 开启与 canary 判定留给 keeper/主会话，本路不开启。

## 推送

- refspec：`refs/heads/feat/session-git-dedup-zstd-r3-20261224:refs/heads/feat/session-git-dedup-zstd-r3-20261224`
  （单支；未推 beta/main）。
- 远端头（code commit）：`93cfa0b48753d46022892d5cc87bad2e5cbfa705`；结算提交后再推一次，最终头以
  `git ls-remote origin refs/heads/feat/session-git-dedup-zstd-r3-20261224` 为准。

## 新问题

无新增阻塞问题。需要 keeper 知道的已知重叠：作业期间 beta 已前进到 `55d237c8` 并含 r5 的
同文件改动；本支未合并 beta，合并排序与 retention 统一见“登记面清单”。
