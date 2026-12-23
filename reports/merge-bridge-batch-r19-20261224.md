# Merge bridge batch r19 → beta（MERGE-BRIDGE-R19-DONE）

- lane / 分支：`merge/bridge-batch-r19-20261224`
- checkpoint：`fix/merge-bridge-batch-r19-20261224`（`merge/*` namespace 按 r18 已知被 broker 403，本批直接推 `fix/*`）
- marker：`MERGE-BRIDGE-R19-DONE`
- repo：`bridge`
- 隔离 worktree：`/work/bridge-merge-r19-20261224`（共享 `/work/bridge` 的 git common dir；
  原 worktree 有其它 lane 的未提交改动，未触碰）
- 会话临时目录：`/tmp/bridge-merge-r19-20261224`（TMPDIR / GOCACHE / GOTMPDIR / 冒烟产物）
- 初始 beta 头（ls-remote 实核）：`246df0ba7060d6d8bca6c680514d81c3a4089d5b`
  （= r18 结算后头；任务给的目标一致）
- main 头（ls-remote 实核）：`4b51cb8bd2a5d290948b2fb75ca71f744e28c204`
  （04:03 部署 sha；只读核对，未推 main）
- 合后源码树头（本报告父提交）：`3a04d9adc3cda2f30892a58a87bb61afcec71180`
- 日期：2026-12-23（UTC）

## 0. Gate0

| 条件 | 实测 | 结论 |
|---|---|---|
| 落租约宿主 | hostname `5a27d0ac3994`（12 位 hex，租约正常；不是 `hcss-ecs-47d5`） | PASS |
| `/work` 存在 | `ls /work` 列出 bridge 及多个 lane 目录 | PASS |
| workdir 是目标仓 | `/work/bridge` 的 remote = `stickland1101/bridge`；`git ls-remote origin refs/heads/beta` = `246df0ba…`，与任务目标一致 | PASS |
| 双 URL | `origin` fetch=`https://github.com/stickland1101/bridge.git`（直连，read token 单仓 TTL，`[tree:0]`）；pushurl=broker `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`（保 ref_allow）；未把 broker 写死成 fetch 源；本路未用 insteadOf 绕行 | PASS |
| 磁盘 | `df -h /work`：overlay 8.0T，Avail 2.5T（70%） | PASS |

未在绑定核验前写任何远端 ref。隔离现场用共享仓 linked worktree，未做全量 clone。

**shallow 说明**：本仓是 shallow clone（`.git/shallow` 多边界）。为找到各支 merge-base，执行了一次
有界 `git fetch --deepen=200 --filter=tree:0 origin refs/heads/beta:refs/remotes/origin/beta-r19`
（rc=0，1.8s，只补提交图、无批量 blob）；未 `--unshallow`、未 `--no-filter`、未全量 fetch。

## 1. 逐支核头、判定与合并结果

`git ls-remote origin` 实测头（合前）：

```text
7266953c928733fe946f928c3f8ac8504f0bfbd9  refs/heads/feat/push-shadow-wire-r3-20261224
b23753c25f64da7785cf4c5ee6ea28c0de7c4ccc  refs/heads/feat/session-git-dedup-zstd-r3-20261224
eb3faab80037a2b5d00ea541f032731f1af93d8f  refs/heads/feat/unified-retention-r2-20261224
7080ce505608a29a78687a45d5872fc4619cf444  refs/heads/fix/tool-result-truncate-16k-20261224
```

| # | 候选 | ls-remote 头 | merge-base（祖先核验） | 独有提交 | marker / 冒烟节 / 登记面 / 新问题 | 合并结果 | 判定 |
|---|---|---|---|---|---|---|---|
| ① | `feat/session-git-dedup-zstd-r3-20261224`（8487，B-） | `b23753c2` | `86012460`（r15 merge） | 2 | 齐：marker `SESSION-GIT-DEDUP-ZSTD-R3-DONE`；真调用冒烟（restore round-trip + shadow 真日志）；登记面/全流程节齐；新问题=同文件与 r5 重叠需 keeper 排序 | **冲突**：`cmd/acp-remote/session_git_snapshot.go` 2 处 hunk（HEAD 的 history zstd 写入/decodeSnapshotJSON vs 支的 v3 ref+object 读取）。支内报告已写明“同文件合并需 keeper 排序”，未硬解 | **SKIP（冲突）** |
| ② | `feat/unified-retention-r2-20261224`（8480，pending_review ~1.7h） | `eb3faab8` | `bf580c5c`（r5 结算） | 3 | 齐：marker `UNIFIED-RETENTION-R2-DONE`；真 dry-run + checker 冒烟；登记面/全流程节齐；新问题=无 | **冲突**：`deploy/disk-retention.py` 7 处 hunk（HEAD 的 manifest/apply-guard 与支的扩容 roots/deleted-open guard 结构性分叉，冲突区约 300 行），非“小解” | **SKIP（冲突）** |
| ③ | `fix/tool-result-truncate-16k-20261224`（8478，pending_review） | `7080ce50` | `86012460` | 3 | **缺**：无本支 settlement 报告、无 marker、无冒烟节、无登记面/全流程节（树内只有代码+测试；`git grep` 无 `TOOL-RESULT-TRUNCATE-16K` marker） | 未合（缺结算节，不假合） | **SKIP（缺结算节，点名）** |
| ④ | `feat/push-shadow-wire-r3-20261224`（8491，B-） | `7266953c` | `246df0ba`（beta 头） | 3 | 齐：marker `PUSH-SHADOW-WIRE-R3-DONE`；真路径冒烟 on/shadow/off/shadow-flag；登记面/全流程节齐；新问题=shim autopush 未接线等 3 条 | 干净并入 `3a04d9ad` | **PASS** |

- 四支 `beta..branch` 独有提交均 > 0；无一支是 beta 祖先（无“已合”项）。
- 合入顺序：④ 先合（基线即 beta 头、无冲突），作为本批 checkpoint；① ② 冲突跳过，③ 缺节跳过。
- 未使用 `-X`、未手解任何冲突、未 cherry-pick 半个分支。

**冲突文件清单（跳过支）**

```text
feat/unified-retention-r2-20261224 : deploy/disk-retention.py   (7 conflict hunks)
feat/session-git-dedup-zstd-r3-20261224 : cmd/acp-remote/session_git_snapshot.go (2 conflict hunks)
fix/tool-result-truncate-16k-20261224 : 无冲突检查（缺 marker/冒烟/登记面，按规则直接跳过）
```

## 2. 合后整树门（build + vet）

命令（`/work/bridge-merge-r19-20261224`，`TMPDIR=/tmp/bridge-merge-r19-20261224`）：

```text
bash scripts/merge-gate.sh -C .
```

结果原文：

```text
MERGE_GATE_TREE=/work/bridge-merge-r19-20261224
MERGE_GATE_BUILD_RC=0
MERGE_GATE_BUILD_CLASS=PASS
MERGE_GATE_VET_RC=0
MERGE_GATE_VET_CLASS=PASS
MERGE_GATE_RED_PACKETS:
(none)
MERGE_GATE=PASS
```

## 3. 受影响模块冒烟（模块 / 确切命令 / rc 与结果原文）

只合入 ④，受影响模块：`cmd/acp-remote`、`cmd/bridge`、`internal/agents`、`internal/config`。

```text
$ go test ./cmd/acp-remote -run '^TestWorkspacePushSmokeModes$' -count=1 -v
--- PASS: TestWorkspacePushSmokeModes (0.03s)
    --- PASS: TestWorkspacePushSmokeModes/on (0.01s)
    --- PASS: TestWorkspacePushSmokeModes/shadow (0.00s)
    --- PASS: TestWorkspacePushSmokeModes/off (0.00s)
    --- PASS: TestWorkspacePushSmokeModes/shadow-flag (0.00s)
PASS
ok  github.com/stickland1101/bridge/cmd/acp-remote  0.049s        SMOKE_RC=0

$ go test ./cmd/acp-remote -run '^TestWorkspacePush' -count=1
ok  github.com/stickland1101/bridge/cmd/acp-remote  0.057s        PUSH_RC=0

$ go test ./internal/agents ./internal/config -count=1
ok  github.com/stickland1101/bridge/internal/agents  0.074s
ok  github.com/stickland1101/bridge/internal/config  0.006s        AC_RC=0

$ go build -o /tmp/bridge-merge-r19-20261224/bridge-smoke ./cmd/bridge   → BUILD_RC=0
$ /tmp/bridge-merge-r19-20261224/bridge-smoke -h                       → START_RC=0
bridge dev — 通用执行端 / 分流代理
commit: 3a04d9adc3cda2f30892a58a87bb61afcec71180

$ python3 scripts/validate-lifecycle-registry.py
GREEN registry=docs/lifecycle-registry.md rows=121 cap=44 dead-code=7 dual-write=16 kill-switch=27 shadow=19 workaround=8   REG_RC=0

$ go test ./cmd/bridge -run 'TestAppendUniqueEnv|TestServe' -count=1
ok  github.com/stickland1101/bridge/cmd/bridge  0.021s            CB_RC=0
```

`TestWorkspacePushSmokeModes` 调用真实 `pushWorkspaceWithMode`：`on` 用真实 `archive.TarGz` 打包到 spool；
`shadow-flag` 是 `mode=on + BRIDGE_PUSH_SHADOW=1`，断言 `pushed=0`、无 spool、manifest `phase=shadow`。
非仅 unit/build。② ① ③ 未合入，未跑其模块冒烟（无合入树）。

## 4. 登记面清单

| 面 | 本次改动 / 结论 | 证据 |
|---|---|---|
| registry/env | ④ 新增运行时开关 `BRIDGE_PUSH_SHADOW`（默认 off，只认 `1/true/yes/on`），已登记 `docs/lifecycle-registry.md` 的 `bridge-push-shadow-flag` 行（观察期至 2026-12-28、退出判据、拆旧日期）并写入 `deploy/acp-remote.env.example`、`deploy/docker/executor.env.example`。① 的 `BRIDGE_SESSION_GIT_SNAPSHOT_DEDUP_ZSTD` 仅在其支内登记（未合入 beta）；② 无新 env（复用既有 3 个）；③ 无登记节。 | `git diff 246df0ba..HEAD -- docs/lifecycle-registry.md deploy/acp-remote.env.example deploy/docker/executor.env.example`；registry validator GREEN rows=121 |
| 双写面 | ④ shadow 只写本地 manifest sidecar（`$BRIDGE_STATE_DIR/workspace-push-manifests`），`transferred=false`，不写远端 manifest；`on` 仍是既有的本地+远端 manifest 双写，行为未改。**无新增 DB 双写**。 | 支内报告 §双写面；`workspace_push_manifest.go` |
| 与在飞/已结算未合支重叠 | ④ 与 ① 都可能追加 `docs/lifecycle-registry.md` 表格行（各自一行、文本不同，非同一行）；④ 不改 session-git 代码。① 与已合入 beta 的 r5 `fix/storage-snapshot-zstd-r5` 重叠 `cmd/acp-remote/session_git_snapshot.go`（本批冲突跳过）；② 与 r17 已合 retention 改动重叠 `deploy/disk-retention.py`（本批冲突跳过），其报告还列 `docs/disk-retention.md` 与多个未合 ref 重叠；③ 与 r18 已合 tool truncate 改动同域 `internal/sessionclient/*`、`cmd/acp-remote/session_sync.go`（未合，需作者补结算）。 | `git merge-tree` 冲突文件；各支报告 |
| schema / 表登记 | **无** DB migration / schema / 表变更：合并 diff 无 `migration`/`schema`/`.sql`；④ 只新增环境变量与文件型 manifest 行；①②③ 未合入。 | `git diff --name-only 246df0ba..HEAD \| grep -Ei 'migration\|schema\|\.sql$'` → 无匹配 |

## 5. 全流程节（资源清单 + 生命周期）

| 资源 | 建立/来源 | 生命周期与释放 |
|---|---|---|
| linked worktree `/work/bridge-merge-r19-20261224` | `git worktree add --detach … 246df0ba` 后切 `merge/bridge-batch-r19-20261224` | 本 lane 隔离现场；结算后可由控制面 `git worktree remove`，未触碰 `/work/bridge` 的未提交改动 |
| 本地分支 `merge/bridge-batch-r19-20261224` + checkpoint `fix/merge-bridge-batch-r19-20261224` | 合并提交所在分支 | checkpoint 已推 broker（`3a04d9ad`）；`merge/*` 远端未建（已知 403）；结算后由控制面清理 |
| `/tmp/bridge-merge-r19-20261224` | TMPDIR / GOCACHE / GOTMPDIR / bridge-smoke / 日志 | 会话临时目录，可整体删除；未写生产路径 |
| beta ref | 本报告提交后 push | 推后 `ls-remote` 自核；不由本 lane 回滚（需控制面） |
| 4 个源支 refs | 任务给定，已 ls-remote 核头 | ④ 已合但删除 403 → 保留待控制面清理；①②③ 未合 → 保留 |
| ④ 的 shadow manifest 文件 | acp-remote push 调用内写 JSON sidecar | 复用既有 7 天 / 500 文件保留出口；无新常驻进程、端口、goroutine、缓存；异常走既有 `WORKSPACE-PUSH-MANIFEST-ERR`；unset flag 即回滚三模式 |
| production DB/配置/凭据 | 未触碰 | 不适用：只做源码合并、build/vet、隔离冒烟；未部署、未改 config、未写生产 DB、未读取凭据值 |

## 6. 推送、源支删除尝试与 403

- checkpoint：`git push origin HEAD:refs/heads/fix/merge-bridge-batch-r19-20261224` → rc=0
  （`* [new branch]`，ls-remote 头 `3a04d9ad`）。
- 源支删除：只对实际合入的 ④ 尝试一次：`git push origin --delete feat/push-shadow-wire-r3-20261224`
  → **HTTP 403**：

```text
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
Everything up-to-date
DEL_RC=1
```

  尝试后 ls-remote 头仍为 `7266953c928733fe946f928c3f8ac8504f0bfbd9`（分支保留）。
  ①②③ 未合入，未尝试删除。未重试、未 force、未扩权。

## 7. 新问题

1. **① 8487 与 r5 同文件冲突**：`cmd/acp-remote/session_git_snapshot.go` 2 hunks，需 keeper 排序/语义解析；支内报告也声明默认关、retention 是切流前置。
2. **② 8480 与 r17 后 beta 冲突**：`deploy/disk-retention.py` 7 hunks（manifest/apply-guard vs roots/deleted-open），非小解，需 keeper/作者合并。
3. **③ 8478 缺结算节**：无 marker/报告/冒烟/登记面，不能合；需作者补齐后再入批。
4. **④ 8491 遗留**：`cmd/bridge/shim.go:547` autopush 仍直接 `PushDir`，不读 `BRIDGE_PUSH_SHADOW`（支内报告已登记，留后续 lane）。
5. **`lane_notify` 不可用**：`command -v lane_notify` 为空，无法发 blocked/milestone 通知；以上问题只做文字登记。
6. **发车三数之 P1 年龄算不出**：本 executor 无 taskboard / lane queue priority 数据源；P1 年龄 = **UNKNOWN / FAIL**，需控制面查询。
7. **shallow 限制**：`behind(main)` 只能给下限，精确值 UNKNOWN；未 `--unshallow`。

## 8. 发车三数

实测时间 2026-12-23T20:16:12Z（推 beta 前；本报告提交使 ahead +1）。

| 数 | 值 | 来源/口径 |
|---|---|---|
| beta 领先 | `ahead(main..HEAD)=5`（本报告提交后；当前 `3a04d9ad` 为 4）；`behind=3`，**精确值 UNKNOWN**（shallow clone，未 `--unshallow`） | `git rev-list --count 4b51cb8b..HEAD` / `HEAD..4b51cb8b`（origin/main=`4b51cb8b` ls-remote 实核后单 ref tree:0 取回） |
| 最老未提 | `36ba2f9e` = **2026-12-23T19:47:33Z**，结算时年龄 **1663s ≈ 28m** | `git log --reverse --format='%ct' origin/main..HEAD` 最早提交 |
| 含 P1 年龄 | **UNKNOWN / FAIL** | 缺口：无 taskboard/lane queue priority 数据源；仓库 `trunk.Change` 只有 P0 字段，git 历史不含 P1 标记 |

## 9. 目标 beta 与自核

- 初始 beta：`246df0ba7060d6d8bca6c680514d81c3a4089d5b`。
- 合后源码树头（报告父提交）：`3a04d9adc3cda2f30892a58a87bb61afcec71180`（`git rev-parse HEAD` 实核）。
- 本报告提交后 `git push origin HEAD:refs/heads/beta`；推后 `git ls-remote` 自核，
  最终 beta 头 = 本报告提交（结算消息记录实核值）。
- 未推 `main`；只推 `fix/merge-bridge-batch-r19-20261224` checkpoint 与 `beta`。

## 10. 逐支最终判定

```text
① feat/session-git-dedup-zstd-r3-20261224 : SKIP  (conflict: cmd/acp-remote/session_git_snapshot.go)
② feat/unified-retention-r2-20261224      : SKIP  (conflict: deploy/disk-retention.py)
③ fix/tool-result-truncate-16k-20261224   : SKIP  (missing marker/smoke/registration settlement)
④ feat/push-shadow-wire-r3-20261224       : PASS  (merged 3a04d9ad)
已合（beta 祖先）                          : 无
```

MERGE-BRIDGE-R19-DONE
