# Merge bridge batch r18 → beta（MERGE-BRIDGE-R18-DONE）

- lane / 分支：`merge/bridge-batch-r18-20261224`；checkpoint 实推
  `fix/merge-bridge-batch-r18-20261224`（`merge/*` namespace 推送被 broker 403，见 §5）
- marker：`MERGE-BRIDGE-R18-DONE`
- repo：`bridge`
- 隔离 worktree：`/work/bridge-wt-merge-r18-20261224`（共享 `/work/bridge` 的 git common dir；
  原 worktree 有未提交改动，未触碰）
- 会话临时目录：`/tmp/bridge-merge-r18-20261224`（TMPDIR / GOCACHE / GOTMPDIR / smoke 夹具 / 日志）
- 初始 beta 头（ls-remote 实核）：`55d237c8754d5ab7c58732aa56003935bfe7333c`
  （= r17 结算后头，任务目标“以 ls-remote 实核为准”）
- main 头（ls-remote 实核）：`64b4f865327d8ce887a5c3ede651ec0759447944`
- 合后源码树头（本报告父提交）：`790e47f1de2d009f11208ea2b1671dd56984615b`
- 日期：2026-12-23（UTC）

## 0. Gate0

| 条件 | 实测 | 结论 |
|---|---|---|
| 落租约宿主 | hostname `62588b9c1c8d`（12 位 hex，租约正常；不是 `hcss-ecs-47d5`） | PASS |
| `/work` 存在 | `ls /work` 列出 bridge 及多个 lane 目录 | PASS |
| workdir 是目标仓 | `/work/bridge` 的 `git remote -v` = `stickland1101/bridge`；`git ls-remote origin refs/heads/beta` = `55d237c8…` 与任务目标一致 | PASS |
| 双 URL | `origin` fetch=`https://github.com/stickland1101/bridge.git`（直连，tree:0）；pushurl=`https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`（broker，保 ref_allow）；insteadOf 仅作既有绕行，未把 broker 写死成 fetch 源 | PASS |
| 磁盘 | `df -h /work`：overlay 8.0T，Avail 2.5T | PASS |

未在绑定核验前写任何远端 ref。隔离目录用共享仓 linked worktree，未做全量 clone。

## 1. 逐支合前核验、合并结果与 PASS/SKIP/已合判定

`ls-remote` 实测头：

```text
c78a345368725372bf2d59701276cc394d2a5954  refs/heads/feat/per-face-bytes-r2-20261223
8941d2def3dc99479e2665f42b317fda6e58129e  refs/heads/fix/conflict-8388-20261223
c03d231834a544cc9f3128e5b2676f3e73dfeffd  refs/heads/fix/conflict-8391-20261223
(absent)                                  refs/heads/fix/cred-broker-healthz-20261218
55d237c8754d5ab7c58732aa56003935bfe7333c  refs/heads/beta
64b4f865327d8ce887a5c3ede651ec0759447944  refs/heads/main
```

| # | 候选 | ls-remote 头 | merge-base（祖先核验） | 独有提交 | marker / 冒烟节 / 登记面 / 新问题 | 合并结果 | 判定 |
|---|---|---|---|---|---|---|---|
| ① | `feat/per-face-bytes-r2-20261223`（8450） | `c78a3453` | `4572fd03`（r6 结算，存在于历史） | 21（vs beta；支自身最后 2 提交为 per-face 工作） | marker `PER-FACE-BYTES-R2-DONE`；有真 CLI→SQLite→socket 冒烟节；有登记面/全流程节；新问题见支内报告（无阻塞） | 干净并入 `c0083959b` | **PASS** |
| ② | `fix/conflict-8388-20261223`（8453） | `8941d2de` | `4572fd03` | 30（vs beta；解析提交含 tool-result truncate/dedup r2） | marker `CONFLICT-8388-8391-DONE`（提交信息）+ `TOOL-RESULT-TRUNCATE-DEDUP-R2-DONE`（支内报告）；有冒烟/登记面节；新问题=支内记录 | 干净并入 `5ec556aca` | **PASS** |
| ③ | `fix/conflict-8391-20261223`（8453） | `c03d2318` | `4572fd03` | 30（vs beta；解析提交含 channelhealth S2 classify） | marker `CONFLICT-8388-8391-DONE`（提交信息）+ `TEMPKEY-S2-CLASSIFY-DONE`（支内报告）；有真二进制冒烟/登记面/全流程节；新问题=支内记录 | 干净并入 `790e47f1d` | **PASS** |
| ④ | healthz 6191 @ `0261856`（分支名以 ls-remote/账本核） | `02618568` 已在 beta 历史；`fix/cred-broker-healthz-20261218` ls-remote 已不存在（已删） | 已在 beta | 0 | marker 已结算（`CRED-BROKER-HEALTHZ-DONE`） | 不重复合 | **已合（跳过点名）** |

- 每支均满足：`ls-remote` 实头可核、`beta..branch` 独有提交 > 0（④ 为 0，故已合）。
- ④ 的“分支名”在远端已不可见；以提交 `02618568`（`docs(report): re-verify CRED-BROKER-HEALTHZ on current beta`）
  实核为 beta 祖先，`git rev-list --count beta..02618568` = 0。任务提到的 cred broker healthz 返 SPA
  误导 doctor 的修复已在 beta，无需再合。
- ① 的结算状态为 `pending_review`（任务注约 1.75h）；按缺项/冲突规则未阻塞，本批干净合入。
- 合入顺序 ①→②→③；三支均无冲突标记，未使用 `-X`、未手解冲突。

## 2. 合后整树门（build + vet）

命令（`/work/bridge-wt-merge-r18-20261224`，`TMPDIR=/tmp/bridge-merge-r18-20261224`）：

```text
bash scripts/merge-gate.sh -C .
```

结果原文：

```text
MERGE_GATE_TREE=/work/bridge-wt-merge-r18-20261224
MERGE_GATE_BUILD_RC=0
MERGE_GATE_BUILD_CLASS=PASS
MERGE_GATE_VET_RC=0
MERGE_GATE_VET_CLASS=PASS
MERGE_GATE_RED_PACKETS:
(none)
MERGE_GATE=PASS
```

## 3. 受影响模块冒烟（模块 / 确切命令 / rc 与结果原文）

### 3.1 per-face bytes（①，`cmd/bridge` + `internal/bridgedb` + `internal/relaybytes` + `internal/relayctl`）

```text
$ ./scripts/acceptance/per_face_bytes_r2.sh
read: {"checked": 16, "match": 16, "mismatch": 0, "missing_live": 0, "missing_stored": 0, "ok": true, "reset": 0, "unknown_pool": 0}
bad: {"checked": 24, ..., "match": 15, "mismatch": 1, ..., "ok": false, ..., "unknown_pool": 8}
PASS per-face/per-pool bytes acceptance
script_rc=0
```

脚本构建真二进制：`collect-dash` 观测真 relay-status 夹具并写真 SQLite，再跑
`bridge db relay-bytes -reconcile`；随后启动 `bridge db serve`，经 Unix socket 重走 owner 单写者路径。
坏计数/未知池/缺 DB 均断言失败闭合。

### 3.2 tool-result truncate/dedup（②，`cmd/acp-remote` + `internal/sessionclient` + `internal/transcriptz` + `internal/sessionfile` + `internal/metrics` + `internal/server`）

```text
$ bash scripts/acceptance/transcript-zstd-truncate-20261223/run.sh
mode=optimized lanes=20 raw_bytes=915411 stored_bytes=53843 ratio=0.0588 stored_raw=505035 tool_share=0.893 tool_in=817359 tool_out=406983
mode=optimized settlement_readability=ok lanes=20 markers=20 smoke=1
ACCEPTANCE-GREEN                                                       (rc=0)

$ go test ./internal/sessionclient ./internal/transcriptz ./internal/sessionfile ./internal/metrics ./internal/server ./cmd/acp-remote -count=1
FAIL  github.com/stickland1101/bridge/internal/sessionclient  31.354s   （首次并发跑）
ok    github.com/stickland1101/bridge/internal/transcriptz     0.256s
ok    github.com/stickland1101/bridge/internal/sessionfile     0.105s
ok    github.com/stickland1101/bridge/internal/metrics         0.014s
ok    github.com/stickland1101/bridge/internal/server          30.109s
ok    github.com/stickland1101/bridge/cmd/acp-remote           102.822s
TEST_RC=1

$ go test ./internal/sessionclient -count=1
ok  github.com/stickland1101/bridge/internal/sessionclient    11.004s   (rc=0)
$ go test ./internal/sessionclient -count=3
ok  github.com/stickland1101/bridge/internal/sessionclient    33.364s   (rc=0)
```

`internal/sessionclient` 首次并发跑出现一次 FAIL（未捕获到具体测试名）；隔离复跑 1 次与
`-count=3` 均 PASS，判定为 flaky，非稳定回归，列入 §6 新问题。

### 3.3 channelhealth S2 classify（③，`cmd/bridge` + `internal/channelhealth`）

```text
$ go build -o /tmp/bridge-merge-r18-20261224/bridge-smoke ./cmd/bridge   (rc=0)

$ bash test/channel_health_shadow_smoke.sh /tmp/bridge-merge-r18-20261224/bridge-smoke
PASS channel_health_shadow_smoke members=3 transfers=2 rows=2 exit_delta_h=24.0
PASS channel_health_shadow_log_mode=600 path=/tmp/bridge-merge-r18-20261224/channel-health-shadow-smoke.GMtEQc/shadow/decisions.jsonl
SHADOW_SMOKE_RC=0

$ bash test/channel_health_smoke.sh /tmp/bridge-merge-r18-20261224/bridge-smoke
=== 10. no secret/raw response body in outputs, state, events, or configs ===
SMOKE ASSERT OK: no secret or raw body leaked; all v2 smoke checks passed
CH_SMOKE_RC=0

$ go test ./internal/channelhealth ./cmd/bridge -count=1
ok  github.com/stickland1101/bridge/internal/channelhealth    2.672s
ok  github.com/stickland1101/bridge/cmd/bridge               64.319s  (rc=0)
```

真二进制在全新临时目录启动、加载真 config、验证未解析 key 路径、缺 state、写 2 行 JSONL、
24h exit、48h clamp 与 0600 权限；非仅 unit/build。

### 3.4 跳过支

④ healthz 已合，未重复跑；其修复已在 beta。

## 4. 登记面清单

| 面 | 本次改动 / 结论 | 证据 |
|---|---|---|
| registry/env | 合并 diff **无** `docs/lifecycle-registry.md`、registry 或 env example 改动。① 无新 env（CLI 子命令/flag）；② 代码读取 4 个既有面 env：`BRIDGE_TOOL_RESULT_MAX_BYTES`、`BRIDGE_TOOL_RESULT_BREAKER_BYTES`、`BRIDGE_TRANSCRIPT_MAX_TOOL_BYTES`、`BRIDGE_TRANSCRIPT_TOOL_BREAKER_BYTES`（默认 0=关/不限），未写入 deploy env example（支内报告已列为非阻塞缺口）；③ 无新 env，只有 CLI flag `-log/-shadow-max/-kind/-state/-config`。② 的 `/status` JSON 新增 4 个计数器字段。 | `git diff 55d237c8..HEAD -- docs/lifecycle-registry.md '*env*'` 为空；`rg BRIDGE_TOOL_RESULT...` 仅代码读取 |
| 双写面 | ① **有，已登记**：owner 路径同一事务写 `relay_groups` + `metrics_samples`；直写路径先写 `relay_groups` 再写 wire 样本（两事务，失败只记日志，对账报 `MISSING_STORED`）。② 无新增第二写路径（指标为进程内 atomic，转录仍单写者）。③ shadow JSONL 为观测旁路 + state JSON，不写业务 DB。 | ① 支内报告；`internal/bridgedb/relay_wire.go` 的 `metrics_samples` upsert |
| 与在飞/已结算未合支重叠 | ① 同主题 `feat/per-face-bytes-20261223` 不存在；`fix/cred-bytes-coverage-r2` 已合。② 与 `fix/tunnel-tool-truncate-r2`（已合入 beta）在 `internal/sessionclient/{termdisplay,pump}.go`、`cmd/acp-remote/session_sync.go` 同域；其自身 `fix/tool-result-truncate-dedup-r2`（`5a719535`，结算未合）已随本支并入。③ 与 `fix/api-errclass-extract`（`f0e8dba3`，未合）重叠 `probe.go`、`types.go`；与 `fix/temp-key-s1-pool`（`090976dc`，未合）重叠 `probe.go`；与 `fix/temp-key-s2-classify-shadow`（`633d187e`，未合）重叠 `channelhealth.go`、`shadow.go`、`shadow_test.go`；与 `fix/temp-key-s3-apply`（`355bae5a`，未合）重叠上述 4 文件；其自身 `feat/temp-key-s2-classify`（`c97e856a`，结算未合）已随本支并入。S3 其余支按支内报告无文件重叠。 | `comm` 实际文件交集（§1 merge 树 41 文件）；各支报告 |
| schema / 表登记 | **无** DB migration / schema / 表变更：合并 diff 无 `migration`/`schema`/`.sql` 文件。① 复用既有 `metrics_samples`/`relay_groups`（无 DDL）；② 无持久化 schema；③ 仅 state JSON 增一个枚举值 `ClassBadRequest`，无字段/版本/migration 变化。 | `git diff --name-only 55d237c8..HEAD \| grep -Ei 'migration\|schema\|\.sql$'` → 无匹配 |

## 5. 推送、源支删除尝试与 403

- checkpoint：`git push origin HEAD:refs/heads/merge/bridge-batch-r18-20261224`
  → `HTTP 403`（`merge/*` namespace 被 broker 拒绝）。改推
  `fix/merge-bridge-batch-r18-20261224` → rc=0（`* [new branch]`，ls-remote 头 `790e47f1d`）。
  未扩权、未绕过。
- 源支删除：只对实际合入的 3 支各尝试一次（`git push origin --delete <branch>`），全部 403：

| 源支 | 删除输出原文（脱敏） | 尝试后 ls-remote 头 |
|---|---|---|
| `feat/per-face-bytes-r2-20261223` | `error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403`；`send-pack: unexpected disconnect while reading sideband packet`；`fatal: the remote end hung up unexpectedly`；`DELETE_RC=1` | `c78a345368725372bf2d59701276cc394d2a5954` |
| `fix/conflict-8388-20261223` | 同上 403；`DELETE_RC=1` | `8941d2def3dc99479e2665f42b317fda6e58129e` |
| `fix/conflict-8391-20261223` | 同上 403；`DELETE_RC=1` | `c03d231834a544cc9f3128e5b2676f3e73dfeffd` |

未尝试删除 ④（未合/已合于 beta，无源支可删）。`pending_cleanup`：上述 3 支 + 已结算未合的
`fix/tool-result-truncate-dedup-r2-20261223`、`feat/temp-key-s2-classify-20261223`（内容已随本批进 beta）。

## 6. 新问题

1. **`internal/sessionclient` flaky**：首次与其它包并发跑 FAIL（未捕获具体测试名），隔离复跑
   `-count=1`/`-count=3` 均 PASS。非稳定回归，但需后续定位（可能与进程/时序负载相关）。
2. **403 面**：`merge/*` namespace 推送 403（checkpoint 改用 `fix/*`）；3 个已合源支删除 403，
   分支保留，需控制面清理。未重试、未 force、未扩权。
3. **env 登记缺口**：② 的 4 个 `BRIDGE_*` key 只在代码中读取，未进 deploy env example /
   lifecycle registry（其报告已声明非阻塞）。
4. **发车三数之 P1 年龄算不出**：本 executor 无 taskboard / lane queue 的 priority/P1 数据源；
   任务注 ① `pending_review` 约 1.75h 仅为外部元数据，不能从本租约 git 历史算出。P1 年龄 = **UNKNOWN / FAIL**，
   需控制面查询。
5. **shallow 限制**：本仓是 shallow clone（13 边界），`behind(main)` 只能给下限，精确值 UNKNOWN；
   任务禁 `--unshallow`，未补全遍历。

## 7. 目标 beta 与自核

- 初始 beta：`55d237c8754d5ab7c58732aa56003935bfe7333c`。
- 合后源码树头（报告父提交）：`790e47f1de2d009f11208ea2b1671dd56984615b`（`git rev-parse HEAD` 实核）。
- 本报告提交后 `git push origin HEAD:refs/heads/beta`；推后 `git ls-remote` 自核，最终 beta 头 =
  本报告提交（结算消息记录实核值）。
- 未推 `main`；只推 `fix/merge-bridge-batch-r18-20261224` checkpoint 与 beta。

## 8. 发车三数

实测时间 2026-12-23T19:23:27Z（推 beta 前；本报告提交使 ahead +1）。

| 数 | 值 | 来源/口径 |
|---|---|---|
| beta 领先 | `ahead(main..HEAD)=25`（报告提交后 26）；`behind=2`，**精确值 UNKNOWN**（shallow clone，13 边界；未 `--unshallow`） | `git rev-list --count 64b4f865..HEAD` / `HEAD..64b4f865`（origin/main 实核） |
| 最老未提 | `972a6e06f` = **2026-12-23T12:23:00Z**，结算时年龄 **25227s ≈ 7h0m** | `git log --reverse --format='%ct' 64b4f865..HEAD` 最早提交 |
| 含 P1 年龄 | **UNKNOWN / FAIL** | 缺口：无 taskboard/lane queue priority 数据源；仓库 `trunk.Change` 只有 P0 字段。① 的 `pending_review≈1.75h` 是任务元数据，不能从 git 算出 |

## 9. 全流程节（资源清单 + 生命周期）

| 资源 | 建立/来源 | 生命周期与释放 |
|---|---|---|
| linked worktree `/work/bridge-wt-merge-r18-20261224` | `git worktree add -b merge/bridge-batch-r18-20261224 … 55d237c8` | 本 lane 隔离现场；结算后可 `git worktree remove`，不触碰原 `/work/bridge` 的未提交改动 |
| 本地分支 `merge/bridge-batch-r18-20261224` + checkpoint `fix/merge-bridge-batch-r18-20261224` | 合并提交所在分支 | checkpoint 已推 broker（`fix/*`，`790e47f1d`）；`merge/*` 远端 403 未建；结算后由控制面清理 |
| `/tmp/bridge-merge-r18-20261224` | TMPDIR/GOCACHE/GOTMPDIR/日志/smoke 夹具/bridge-smoke | 会话临时目录，可整体删除；未写生产路径 |
| 冒烟临时目录（channel-health shadow `.GMtEQc` 等） | 冒烟脚本 `mktemp` | 脚本退出后保留于 /tmp，可随会话目录删除；仅测试夹具，无生产状态 |
| 远端 `beta` ref | 本报告提交后 push | 推后 `ls-remote` 自核；不由本 lane 回滚（需控制面） |
| 3 个源支 refs | 任务给定，已 `ls-remote` 核头 | 已合但删除 403 → 保留待控制面清理 |
| production DB/配置/凭据 | 未触碰 | 不适用：只做源码合并、build/vet、隔离冒烟；未部署、未改 config、未写生产 DB、未读取凭据值 |
