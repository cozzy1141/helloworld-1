# Dash DB-read applied/diff 收敛与真行证据（DASH-DB-APPLIED-DONE）

- 分支：`fix/dash-db-applied-20261223`（基线 `origin/beta` `bf580c5c`）
- 仓库：`bridge`；主 clone `/work/bridge`；隔离 worktree `/work/bridge-wt-dashdb-applied-20261223T1318-2369`
- 会话临时目录：`/tmp/dashdb-applied-20261223T1318-2369`
- 结算：本支已推上游，待合并 beta；合并前不称完成
- 任务背景：r4（8373）/r3（8364）已结算待合；本租约核对 beta 是否已含 r4，已含则只做 diff 残差收敛/点名与真行证据，不重做 r4

## 0. Gate0（先读后写）

| 检查 | 证据 | 结论 |
| --- | --- | --- |
| 租约宿主 | `hostname` → `62588b9c1c8d`（12 位 hex，正常 lease 形式；不是 `hcss-ecs-47d5`） | PASS |
| `/work` | `df -h /work` → `overlay 8.0T 5.6T 2.5T 70% /`；`/work/bridge` 存在 | PASS（≥20G） |
| 隔离 | 独立 worktree `/work/bridge-wt-dashdb-applied-20261223T1318-2369`；未在共享 checkout 写入 | PASS |
| Remote | `origin` fetch = `https://github.com/stickland1101/bridge.git`；pushurl = broker `code.stickland.top` | PASS |
| insteadOf | 全局配置有 `url.<broker>.insteadOf=https://github.com/`；直连 fetch 失败时作为有记录的 workaround 使用 | 已记录 |
| 凭据 | 只用 broker 凭据/本机 git 配置；报告与日志无明文凭据 | PASS |

## 1. Beta 是否已含 r4/r3

`git ls-remote origin refs/heads/beta` → `bf580c5c7ef3be325ae624beb5972cce14fd8814`。

```text
$ git merge-base --is-ancestor 9664e09a origin/beta; echo r4_ancestor_rc=$?
r4_ancestor_rc=0
$ git merge-base --is-ancestor aadc8744 origin/beta; echo r3_ancestor_rc=$?
r3_ancestor_rc=0
```

r4 `9664e09a`（"fix(dash): gate DB read cutover on diff+timer evidence"）与 r3 `aadc8744`
都已是 beta 的祖先 ⇒ 按任务规则走“已含则修 diff 残差”，不重做 cutover 功能。

## 2. 复现旧口径残差与根因

用真实 SQLite 行构造旧口径：10 个 colab + 7 个 kaggle 已配置后端，provider-status 只覆盖
5 个 colab 租约，没有 kaggle status；URL 均不可达（探活失败）。修复前的读侧把 DB 行的
`state=active` 直接当在线事实：

```text
colab  components_online   legacy=5   db=10   diff
kaggle components_online   legacy=0   db=7    diff
```

根因：`bridge db collect-dash` 把 backends.json 的每条配置都写成 `state=active`，DB 里没有
探活/健康事实；读侧只有 provider-status 能覆盖健康，未被覆盖的后端仍计在线。`components_total`
两侧一致（10/10、7/7），所以差异只在 `components_online`。

## 3. 最小修复

| 文件 | 改动 |
| --- | --- |
| `internal/dash/db_read_shadow.go` | 统计每个池中“DB 在线但没有 provider-status 健康事实”的后端数；保留真实数值 diff，在 `detail` 点名：`db online unverified=N: no provider-status health fact, state=active is config not health`。local 池与已被 provider 覆盖的后端不计入 |
| `internal/dash/db_read_shadow_test.go` | 新增 `TestDBReadShadowAttributesUnverifiedOnline`：provider 只覆盖 colab-1 时，colab 在线 match=1，kaggle 保留 `legacy=0 db=1` diff 且 detail 必须含 `unverified=1` 与缺失健康事实说明 |
| `docs/dash-db-read-shadow-20261221.md` | 已知残差段补充精确归因与旧口径数字，明确仍须 collector 修复或显式点名 |
| `scripts/verify-dash-online-attribution.sh` | 可复跑的真实行对账脚本（collect → dash 真启动 → `/api/state` → 逐池断言） |

未把未验证在线改成 0 或 offline：缺失的健康事实不是 0；保留 diff 并点名，符合
“缺失≠0、UNKNOWN≠PASS”。

## 4. 逐池对账表（真实 DB 行，脚本输出原文）

```text
$ BRIDGE_BIN=/tmp/dashdb-applied-20261223T1318-2369/bridge \
    bash scripts/verify-dash-online-attribution.sh
collect_rc=0
applied=False status=diff freshness=ok
pool   metric               legacy       db  delta status  detail
colab  components_online         5       10     -5 diff    db online unverified=5: no provider-status health fact, state=active is config not health
colab  components_total         10       10      - match
colab  live_sessions             0        0      - match
colab  sessions                  0        0      - match
kaggle components_online         0        7     -7 diff    db online unverified=7: no provider-status health fact, state=active is config not health
kaggle components_total          7        7      - match
kaggle live_sessions             0        0      - match
kaggle sessions               None        0      - UNKNOWN legacy sessions source no_data/error
local  components_online         0        0      - match
local  components_total          0        0      - match
local  live_sessions             0        0      - match
local  sessions                  0        0      - match
PASS old-caliber online residual attributed per pool
ATTRIBUTION_VERIFY_RC=0
```

残差点名结论：
- `colab/components_online` diff：5 条无 provider-status 健康事实，DB 把配置 active 当在线；
- `kaggle/components_online` diff：7 条全部无健康事实；
- `kaggle/sessions` UNKNOWN：legacy session 源 no_data，不能猜成 0；
- 其余指标 match。两条 online diff 如需放行，只能由操作者显式加入
  `BRIDGE_DASH_DB_READ_RESIDUAL_ALLOW`；默认不放行。

## 5. applied 真开条件与回滚开关实测

真开条件（代码口径）：显式读开关（`BRIDGE_DASH_DB_READ_ENABLE=1` 或 CLI flag）+
复核日期 ≥ `2026-12-28`（可用 `DASH_DB_READ_NOW_DATE` 模拟）+ 三池齐全 + freshness ok +
每个指标 match 或显式点名的 diff + 持久 marker（两阶段：首轮绿灯写 marker，下一轮才切读）。
`BRIDGE_DASH_DB_READ_DISABLED=1` 永远优先并清 marker。

```text
$ BRIDGE_BIN=... DASH_DB_READ_NOW_DATE=2026-12-28 bash scripts/verify-dash-cutover-evidence.sh
== phase 1: green evidence really applies ==
applied=true
PASS applied=true gated by match+freshness
marker_integrity=OK applied=True reason=enabled
== phase 2: stale timer must not apply ==
applied=false
PASS stale timer blocked: freshness=stale applied=False
== phase 3: pool diff must not apply ==
applied=false
PASS diff blocked: status=diff residuals=[('colab/components_online', 'diff', 'db online unverified=1: ...'), ('colab/components_total', 'diff', 'legacy=0 db=1 delta=-1')]
== phase 3b: the same diff with an explicitly named residual may apply ==
applied=true
PASS named residual applied: ['colab/components_online', 'colab/components_total']
== phase 4: rollback escape wins ==
applied=false
EVIDENCE_VERIFY_RC=0
```

```text
$ BRIDGE_BIN=... DASH_DB_READ_NOW_DATE=2026-12-28 bash scripts/verify-dash-cutover-applied.sh
shadow_integrity=OK applied=True read_only=True status=match pools=3
state=enabled date=2026-12-28 enable=1 disabled=0
marker_integrity=OK applied=True reason=enabled
PASS applied=true and marker present
PASS rollback applied=false reason=rollback_disabled
APPLIED_VERIFY_RC=0
```

负门也实测：非法日期、复核日前、`DISABLED=1` 均不放行；回滚后 applied marker 被清除。

## 6. dash 读 DB 真行证据

### 6.1 snapshots 增长（真 SQLite 行）

同一 DB 上重复真实 `bridge db collect-dash -once`：

```text
dash_snapshots_before=1       components=17
collect_round_2_rc=0
dash_snapshots_after_round_2=2 components=17
collect_round_3_rc=0
dash_snapshots_after_round_3=3 components=17
```

历史轮次是追加而不是覆盖；`components=17` 与配置的 10 colab + 7 kaggle 一致。

### 6.2 读侧真行对账

第 4 节的表来自真实 dash 进程（`/api/state?full=1`）对真实 DB 行的比较：DB 侧 colab
total=10 / kaggle total=7，online 分别 10/7，并逐池点名未验证数 5/7；不是空 fixture 的 0。

## 7. 登记面（registry / env / 双写 / 冲突 / schema）

| 面 | 结论 | 理由 |
| --- | --- | --- |
| registry/env | 本改动新增 0 个 env/flag | 复用 r4 已登记的 `BRIDGE_DASH_DB_READ_ENABLE`、`BRIDGE_DASH_DB_READ_DISABLED`、`BRIDGE_DASH_DB_READ_MARKER`、`BRIDGE_DASH_DB_READ_SHADOW_LEDGER`、`DASH_DB_READ_NOW_DATE`、`BRIDGE_DASH_DB_READ_RESIDUAL_ALLOW`；无新状态文件 |
| 双写面 | 无 | 只改 shadow 报告 detail 与断言；不写 bridge.db、不写 marker/ledger 以外的新文件，不参与切流双写 |
| 冲突面 | 有潜在文本冲突 | `fix/dash-applied-diff-reconcile-20261223` @ `79463c0c` 已结算但不在 beta（`merge-base --is-ancestor` rc=1），同样改 `db_read_shadow.go`；其余 `fix/dash-applied-check-0848`、`fix/dash-applied-fix-r2-1233`、`fix/dash-applied-next-1103`、`fix/dash-snapshots-applied-r2` 均已是 beta 祖先（rc=0），不重复合。本改动只加 29 行归因逻辑，位于 r4 代码之上 |
| schema/表 | 无 | 无 migration、无表/索引变更，`CurrentSchemaVersion` 不变；`dash_snapshots`/`backends` 只读复用 |

## 8. 模块烟测（module / exact command / rc）

模块：`internal/dash` + `cmd/bridge` dash CLI。

```text
$ go build -o /tmp/dashdb-applied-20261223T1318-2369/bridge ./cmd/bridge
BUILD_RC=0

$ go test ./internal/dash -run 'TestDBReadShadowAttributesUnverifiedOnline|TestDBReadShadowProviderStatusIsOnlineTruth|TestDBReadShadowDiffFixtureAppliedFalse' -count=1
ok  github.com/stickland1101/bridge/internal/dash  0.395s
TEST_RC=0

$ go test ./internal/dash -count=1
ok  github.com/stickland1101/bridge/internal/dash  25.492s
FULL_TEST_RC=0
```

真实接口调用：`scripts/verify-dash-online-attribution.sh` 真启动 dash、真读 `/api/state?full=1`、
真读 SQLite（不是单测桩），`ATTRIBUTION_VERIFY_RC=0`；`verify-dash-cutover-evidence.sh`
`EVIDENCE_VERIFY_RC=0`；`verify-dash-cutover-applied.sh` `APPLIED_VERIFY_RC=0`。

## 9. 新问题

- `scripts/verify-dash-cutover-applied.sh:41` 有一处既有 shell 文本被当作命令执行：
  `evidence-backed: command not found`。脚本仍以 rc=0 通过，但该行是既有噪声，不是本次改动引入，
  未在本次范围内修改，如实记录。
- 生产层根因仍在：collector 不落健康事实，provider-status 未覆盖的后端只能点名，不能收敛为
  0。本次没有把它伪装成 PASS；真正收敛需要在 collector 落健康，或由操作者显式点名。

## 10. 自核

- 只推 `fix/dash-db-applied-20261223`，未推 main/beta，未删分支。
- marker 以 lane inbox 为准；报告无法自包含推送后的最终 SHA。
- 未部署/重启任何生产服务；所有冒烟都在隔离 fixture / 临时目录。
- 缺失≠0、UNKNOWN≠PASS：kaggle/sessions 与未验证在线都保留 UNKNOWN/diff 并点名。

DASH-DB-APPLIED-DONE
