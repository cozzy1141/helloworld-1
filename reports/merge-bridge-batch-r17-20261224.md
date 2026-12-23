# Merge bridge batch r17 → beta（MERGE-BRIDGE-R17-DONE）

- lane / 分支：`merge/bridge-batch-r17-20261224`；checkpoint 实推 `fix/merge-bridge-batch-r17-20261224`
  （`merge/*` namespace 推送被 broker 403，见 §5）
- marker：`MERGE-BRIDGE-R17-DONE`
- repo：`bridge`
- 隔离 worktree：`/work/bridge-merge-r17-20261224`（共享 `/work/bridge` 的 git common dir；
  原 worktree 有未提交改动，未触碰）
- 会话临时目录：`/tmp/bridge-merge-r17-20261224`（TMPDIR / GOCACHE / GOTMPDIR / smoke 夹具 / 日志）
- 初始 beta 头（ls-remote 实核）：`86012460893000e4766c1aac93080b35afddefae`（= 目标前缀 `86012460`）
- main 头（ls-remote 实核）：`64b4f865327d8ce887a5c3ede651ec0759447944`
- 合后源码树头（本报告父提交）：`596c136918e1b9b7ddd33a4b1280604ebe72043a`
- 日期：2026-12-23（UTC）

## 0. Gate0

| 条件 | 实测 | 结论 |
|---|---|---|
| 落租约宿主 | hostname `5a27d0ac3994`（12 位 hex，租约正常；不是 `hcss-ecs-47d5`） | PASS |
| `/work` 存在 | `ls /work` 列出 bridge 及多个 lane 目录 | PASS |
| workdir 是目标仓 | `/work/bridge` 的 `git remote -v` = `stickland1101/bridge`；`git ls-remote origin refs/heads/beta` = `86012460…` 与任务目标前缀一致 | PASS |
| 双 URL | `origin` fetch=`https://github.com/stickland1101/bridge.git`（直连，tree:0）；pushurl=`https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`（broker，保 ref_allow）；insteadOf 仅作既有绕行，未把 broker 写死成 fetch 源 | PASS |
| 磁盘 | `df -h /work`：overlay 8.0T，Avail 2.5T | PASS |

未在绑定核验前写任何远端 ref。隔离目录用共享仓 linked worktree，未做全量 clone。

## 1. 逐支合前核验、合并结果与 PASS/SKIP

`ls-remote` 实测头（任务给定 @ 前缀与实头逐字对照）：

```text
83ed6342a07bb5e537a9570e799dd0c2d2795dc7  refs/heads/feat/context-metering-t0t1-20261224
eb3faab80037a2b5d00ea541f032731f1af93d8f  refs/heads/feat/unified-retention-r2-20261224
c4f933fdafc2c7e0f3f892cc7253c709f85069ac  refs/heads/fix/bridge-push-fd-conflict-r2-20261224
0b81861bf8ee792a9923998ef457a57277ddb67f  refs/heads/fix/storage-snapshot-zstd-r5-20261224
7080ce505608a29a78687a45d5872fc4619cf444  refs/heads/fix/tool-result-truncate-16k-20261224
86012460893000e4766c1aac93080b35afddefae  refs/heads/beta
64b4f865327d8ce887a5c3ede651ec0759447944  refs/heads/main
```

| # | 候选 | ls-remote 头 | merge-base（祖先核验） | 独有提交 | marker / 冒烟节 / 登记面 / 新问题 | 合并结果 | 判定 |
|---|---|---|---|---|---|---|---|
| ① | `feat/unified-retention-r2-20261224`（8480） | `eb3faab8` = @eb3faab8 | `bf580c5c`（存在于本地历史） | 3 | `UNIFIED-RETENTION-R2-DONE`；有真 CLI/dry-run 冒烟节；有登记面清单；新问题=无 | **冲突跳过**：`deploy/disk-retention.py` CONFLICT(content)；`git merge --abort` rc=0，未手解 | **SKIP** |
| ② | `fix/storage-snapshot-zstd-r5-20261224`（8483） | `0b81861b` = @0b81861b | `86012460`（beta 本身是祖先） | 2 | `STORAGE-ZSTD-R5-DONE`；有真 git 仓快照/恢复 + retention CLI 冒烟节；有登记面/全流程节；新问题=无 | 干净并入 `d640a5434` | **PASS** |
| ③ | `feat/context-metering-t0t1-20261224`（8477） | `83ed6342` = @83ed6342 | `cf064d01`（存在于本地历史；beta 后进 42 提交，未 rebase） | 2 | `CONTEXT-METERING-T0T1-DONE`；有真 CLI/DB acceptance 冒烟节；登记面写在 §6（无新 env/registry、无 schema，复用 `metrics_samples`）；新问题/UNKNOWN 在 §10 | 干净并入 `ab8aa847c` | **PASS** |
| ④ | `fix/tool-result-truncate-16k-20261224`（8478） | `7080ce50`（任务未给 @ 头） | `86012460` | 3 | **缺 marker / 缺结算报告 / 缺冒烟节 / 缺登记面**：相对 merge-base 的 `reports/`、`docs/` diff 为空；提交信息无 DONE/settle marker；仅代码+测试 12 文件 | 未合（按指令缺则跳过） | **SKIP** |
| ⑤ | `fix/bridge-push-fd-conflict-r2-20261224`（8484） | `c4f933fd`（任务未给 @ 头） | `880dd982`（存在于本地历史） | 3 | `FD-CONFLICT-R2-DONE`；有真进程+真 HTTP 接口冒烟节；有登记面/全流程节；新问题 3 条（见支内报告） | 干净并入 `596c13691` | **PASS** |

- 每支均满足：`ls-remote` 实头可核、merge-base 存在、`beta..branch` 独有提交 > 0。
- ① 的冲突文件是 `deploy/disk-retention.py`（beta 已有 retention 改动；② 合入后同一文件也再改）。
  按指令不硬解，abort 干净退出，源支保留。
- ④ 的头可核但结算面缺失；按指令跳过，源支保留。
- 合入顺序 ①→②→③→④→⑤；仅 ②③⑤ 进入合并树。

## 2. 合后整树门（build + vet）

命令（`/work/bridge-merge-r17-20261224`，`TMPDIR=/tmp/bridge-merge-r17-20261224`）：

```text
bash scripts/merge-gate.sh -C .
```

结果原文：

```text
MERGE_GATE_TREE=/work/bridge-merge-r17-20261224
MERGE_GATE_BUILD_RC=0
MERGE_GATE_BUILD_CLASS=PASS
MERGE_GATE_VET_RC=0
MERGE_GATE_VET_CLASS=PASS
MERGE_GATE_RED_PACKETS:
(none)
MERGE_GATE=PASS
MERGE_GATE_RC=0
```

## 3. 受影响模块冒烟（模块 / 确切命令 / rc 与结果原文）

### 3.1 storage-snapshot-zstd（②，`cmd/acp-remote` + `deploy/disk-retention.py`）

```text
$ go test ./cmd/acp-remote -count=1 -timeout 900s
ok  github.com/stickland1101/bridge/cmd/acp-remote  100.504s        (rc=0)

$ python3 deploy/test_disk_retention.py
Ran 23 tests in 30.905s
OK                                                                  (rc=0)
```

`cmd/acp-remote` 包内含真实 git 仓的 snapshot capture/store/restore 关键路径；retention 测试真跑
CLI dry-run/apply 子进程，非仅 unit/build。

### 3.2 context metering（③，`internal/contextmeter` + `internal/bridgedb` + `cmd/bridge`）

```text
$ bash scripts/acceptance/context-metering-t0t1-20261224.sh
ok  github.com/stickland1101/bridge/internal/contextmeter  0.005s
ok  github.com/stickland1101/bridge/internal/bridgedb      0.144s
T0 report assertions: PASS
T1 shadow-only assertions: PASS
metrics_samples round-trip: PASS (15 rows)
CONTEXT-METERING-T0T1-ACCEPTANCE-PASS                                (rc=0)
```

该脚本真调用 `bridge context-meter` CLI 与真实 SQLite `metrics_samples` 往返，并断言输入
transcript SHA 不变、T1 shadow 零写盘。

### 3.3 push fd 冲突（⑤，`internal/client` + `internal/archive` + `cmd/acp-remote`）

```text
$ go test ./internal/archive ./internal/client ./internal/fslock -count=1 -timeout 300s
ok  github.com/stickland1101/bridge/internal/archive  0.065s
ok  github.com/stickland1101/bridge/internal/client   3.520s
ok  github.com/stickland1101/bridge/internal/fslock   0.303s               (rc=0)
```

真进程 + 真 HTTP 接口冒烟（本地 `127.0.0.1:18081` 起 `/v1/fs/put|stat|file` 服务，真推真读）：

```text
$ go run ./smoke_fdleak http://127.0.0.1:18081 dummy-token /tmp/bridge-merge-r17-20261224/smoke-fdleak
SMOKE-OK push_bytes=4324 stat_exists=true entries=2 file="hello-from-smoke\n" deleted_fds=0
SMOKE_RC=0

服务端日志：
POST /v1/fs/put?dest=%2Fwork%2Fsmoke-fdleak HTTP/1.1 200
GET /v1/fs/stat?path=%2Fwork%2Fsmoke-fdleak HTTP/1.1 200
GET /v1/fs/file?path=%2Fwork%2Fsmoke-fdleak%2Fkeep.txt HTTP/1.1 200
```

### 3.4 跳过支

①（冲突）、④（缺结算）未合入，未重跑其冒烟；其源支内部记录（①有真 CLI/dry-run 冒烟节）
仍可在源支核对。源支全部保留。

## 4. 登记面清单

| 面 | 本次改动 / 结论 | 证据 |
|---|---|---|
| registry/env | 合并 diff 无 `docs/lifecycle-registry.md` 或 registry 文件改动。② 无新 registry/env；③ 无新 env（仅 CLI flag，默认 off）；⑤ 新增可选 `BRIDGE_SYNC_LOCK_DIR`、`BRIDGE_SYNC_RETRY_BASE`，尚未登记进 `deploy/acp-remote.env.example`（支内报告列为非阻塞缺口） | `git diff --name-only 86012460..HEAD \| rg -i 'lifecycle-registry'` 无匹配；各支报告 §登记面 |
| 双写面 | ② latest 明文 `<key>.json` + 历史 `snapshot-*.json.zst`（两种表示，读取端都认，不是同一数据双写）；③ `metrics_samples` 按 key 事务内替换（单写手，无双写）；⑤ 本地 `workspace-push-*.json` 与远端 `.bridge-workspace-manifest.json` 两处 manifest（beta 既有行为，保留 mode 分流），spool/flock 仅为本地状态 | 各支报告；合并 diff |
| 与在飞/已结算未合支重叠 | ①（未合）`docs/disk-retention.md` 与 `fix/merge-conflict-8380-8266-20261223`、`fix/disk-session-git-next-1118-20261223`、`fix/disk-retention-apply-gate-20261222` 重叠，且与 ② 同触 `deploy/disk-retention.py`；② 与 8389 r2（未合）在 session-backups/Makefile/docs 相邻但不同文件；③ 与 8450 per-face（未合）共用 `metrics_samples`（接口对齐，未 cherry-pick）；⑤ 与源支 `fix/bridge-push-fd-leak-20261223`（被本支取代）、`feat/bridge-push-manifest-flag-20261223`（已在 beta）、`fix/merge-conflict-8380-8266-20261223` 重叠。已合入的 ②③⑤ 文件集无相互冲突 | §1；各支报告 |
| schema/表登记 | 无 DB migration / schema / 表变更：合并 diff 无 `migration`/`schema`/`.sql` 文件。③ 复用既有 `metrics_samples` 表（无 DDL）；② 快照仍是 JSON 文档仅外层压缩；⑤ 不触 DB | `git diff --name-only 86012460..HEAD \| rg -i 'migration\|schema\|\.sql'` → 无匹配 |

## 5. 推送、源支删除尝试与 403

- checkpoint：`git push origin refs/heads/merge/bridge-batch-r17-20261224:…` → `HTTP 403`
  （`merge/*` namespace 被 broker 拒绝）。改推等价 checkpoint
  `fix/merge-bridge-batch-r17-20261224` → rc=0（`* [new branch]`）。未扩权、未绕过。
- 源支删除：只对实际合入的 3 支各尝试一次（`git push origin --delete <branch>`），全部 403：

| 源支 | 删除输出原文（脱敏） | 尝试后 ls-remote 头 |
|---|---|---|
| `fix/storage-snapshot-zstd-r5-20261224` | `error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403`；`send-pack: unexpected disconnect while reading sideband packet`；`fatal: the remote end hung up unexpectedly`；`DELETE_RC=1` | `0b81861bf8ee792a9923998ef457a57277ddb67f` |
| `feat/context-metering-t0t1-20261224` | 同上 403；`DELETE_RC=1` | `83ed6342a07bb5e537a9570e799dd0c2d2795dc7` |
| `fix/bridge-push-fd-conflict-r2-20261224` | 同上 403；`DELETE_RC=1` | `c4f933fdafc2c7e0f3f892cc7253c709f85069ac` |

未尝试删除 ①④（未合入，保留）。`pending_cleanup`：上述 3 支 + ①
`feat/unified-retention-r2-20261224` + ④ `fix/tool-result-truncate-16k-20261224`（后两支待重做/补结算）。

## 6. 新问题

1. **① `feat/unified-retention-r2-20261224` 与 beta 冲突被跳过**
   - 现象：`deploy/disk-retention.py` CONFLICT(content)；`git merge --abort` rc=0，未手解。
   - 影响：8480 的 retention R2 checkpoint 未进 beta；源支保留。
   - 建议：以新 beta 为基线 rebase/重做该文件（保留 ② 的 zstd `SNAPSHOT_NAME_RE` 改动），验证后入下一批。
2. **④ `fix/tool-result-truncate-16k-20261224` 缺 marker/结算报告/冒烟节/登记面**
   - 现象：头 `7080ce50` 可核、独有 3 提交，但相对 merge-base 无 `reports/`/`docs/` 变更，提交信息无结算 marker。
   - 影响：本批无法查收支内冒烟与登记面，按指令跳过；源支保留。
   - 建议：补 settlement 报告（含真启动/接口冒烟、registry/env/双写/schema、新问题）后再入批。
3. **⑤ 继承的未结项**：`internal/client` deleted_open 夹具在 beta 上不红（需稳定复现夹具）；
   `BRIDGE_SYNC_LOCK_DIR`/`BRIDGE_SYNC_RETRY_BASE` 未登记 env 示例；fd P0 根治的部署后双快照验收未做。
4. **403 面**：`merge/*` namespace 推送 403（checkpoint 改用 `fix/*`）；3 个已合源支删除 403，
   分支保留，需控制面清理。未重试、未 force、未扩权。
5. **发车三数之 P1 年龄算不出**：本 executor 只有 git 与租约环境，没有 taskboard/lane queue 的
   priority/P1 数据源（仓库内 `trunk.Change` 只有 P0 字段），P1 年龄为 UNKNOWN，需控制面查询。

## 7. 目标 beta 与自核

- 初始 beta：`86012460893000e4766c1aac93080b35afddefae`。
- 合后源码树头（报告父提交）：`596c136918e1b9b7ddd33a4b1280604ebe72043a`（`git rev-parse HEAD` 实核）。
- 本报告提交后 `git push origin HEAD:refs/heads/beta`；推后 `git ls-remote` 自核。
  因 §8 shallow 计数更正，追加一次仅含更正的 beta push（源支/代码未变）。
- 未推 `main`；只推 `fix/merge-bridge-batch-r17-20261224` checkpoint（早期）与 beta 一次。

## 8. 发车三数

实测时间 2026-12-23T18:53:17Z（推 beta 前；本报告提交使 ahead +1）。

> 更正（第二次 beta push 仅含本更正）：首次结算把 `behind` 写成 `2`，那是 shallow 边界下的不完整遍历；
> 同一 `origin/main=64b4f865` 复核为 `27`（shallow-limited）。`ahead=11` 不受影响，`behind` 精确值 UNKNOWN。

| 数 | 值 | 来源/口径 |
|---|---|---|
| beta 领先 | `ahead(main..beta)=11`（精确：本地历史完整）；`behind>=27`，**精确值 UNKNOWN**（本仓是 shallow clone，`.git/shallow` 14 行；任务禁 `--unshallow`，不能补全遍历） | `git rev-list --count 64b4f865..5304f054` / `5304f054..64b4f865`（origin/main=`64b4f865` 实核） |
| 最老未提 | `dff624fd` = **2026-12-23T18:03:04Z**，结算时年龄 **3013s ≈ 50m** | `git log --reverse --format='%ct' origin/main..HEAD` 最早提交；若“未提”指未合入源支，则最老为 ① `22f8aad4` = 2026-12-23T14:59:33Z（仍未合） |
| 含 P1 年龄 | **UNKNOWN / FAIL** | 缺口：本 executor 无 taskboard/lane queue priority 数据源；仓库 `trunk.Change` 只有 P0 字段，git 历史不含 P1 标记。需控制面查询，不能从本租约算出 |

## 9. 全流程节（资源清单 + 生命周期）

| 资源 | 建立/来源 | 生命周期与释放 |
|---|---|---|
| linked worktree `/work/bridge-merge-r17-20261224` | `git worktree add --detach … 86012460` 后切 `merge/bridge-batch-r17-20261224` | 本 lane 隔离现场；结算后可 `git worktree remove`，不触碰原 `/work/bridge` 的未提交改动 |
| 本地分支 `merge/bridge-batch-r17-20261224` + checkpoint `fix/merge-bridge-batch-r17-20261224` | 合并提交所在分支 | checkpoint 已推 broker（`fix/*`）；`merge/*` 远端 403 未建；结算后由控制面清理 |
| `/tmp/bridge-merge-r17-20261224` | TMPDIR/GOCACHE/GOTMPDIR/日志/smoke 夹具 | 会话临时目录，可整体删除；未写生产路径 |
| 冒烟 HTTP 服务 `127.0.0.1:18081` | `python3 smoke_server.py 18081` 临时起 | 冒烟后 `kill` 已停；仅内存状态，无持久化 |
| 远端 `beta` ref | 本报告提交后 push；§8 更正追加一次 | 推后 `ls-remote` 自核；不由本 lane 回滚（需控制面） |
| 5 个源支 refs | 任务给定，已 `ls-remote` 核头 | ②③⑤ 已合但删除 403 → 保留待控制面清理；①④ 未合 → 保留待重做/补结算 |
| production DB/配置/凭据 | 未触碰 | 不适用：本批只做源码合并、build/vet、隔离冒烟；未部署、未改 config、未写生产 DB、未读取凭据值 |
