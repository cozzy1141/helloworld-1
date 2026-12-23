# dash applied fix r2 (1233): 8257 audit rejection of 8246

- Marker: `DASH-APPLIED-FIX-R2-1233-DONE`
- Branch: `fix/dash-applied-fix-r2-1233-20261223`
- Base: `fix/dash-applied-next-1103-20261223` @ `ce59841d` (8246 head)
- Checkpoint head at report time: `60cfce48` (final head is self-checked with `ls-remote` in the settlement message)
- Repo: `bridge`
- Gate0: `workspace_info` reports control host `hcss-ecs-47d5`; this session runs on the executor side (`hostname=785dbb5fd424`, `/work` present, `df` free 106G > 20G). Not on the control-plane host, no BLOCKED condition.

## 0. 续作取舍

直接基于 8246 支头 `ce59841d` 续作，而不是把载荷 cherry-pick 到 `main`：

- `ce59841d` 是 `main@02af4fc` 的线性后代（8246 的核心提交 `f2699408`、`64bdd074` 已在其历史里），载荷已经是完整树。
- cherry-pick 到 `main` 只会得到同一棵树，却丢失“8246 -> 修复轮”的审计链路，并增加一次重复冲突面。
- 本支因此保留 8246 的四个文件，再加 fail-first 夹具提交 `81707d26` 和修复提交 `60cfce48`；没有改写 8246 的历史。

## 1. 缺陷与最小修复

### A. 缺失 state dir 时 `--require-evidence` 假成功

旧逻辑只有在 `--evidence-dir` 显式给出或目录已存在时才调用 classifier。目录不存在时 `evidence_rc` 保持初始化值 `0`，随后 `--require-evidence` 直接 `exit 0`。

修复：`--require-evidence` 本身强制调用 classifier（`|| [ "$require_evidence" = 1 ]`）。classifier 对缺失 marker/ledger/log 已返回 `UNKNOWN`/`rc=2`，不伪造 PASS。

### B. `--require-evidence` 绕过 `--require-enabled`

旧逻辑先处理 `--require-evidence` 并 `exit "$evidence_rc"`，`--require-enabled` 的检查在后面永远到不了。

修复：先执行 `--require-enabled` 前置门（非 enabled 即 `rc=1`），再处理 evidence 冲突（`--no-evidence` 为 `rc=2`）或 evidence 结果。优先级固定为：`require-enabled` 失败 > evidence 参数冲突 > evidence rc。`--require-enabled` 单独使用时契约不变。

### C. 新 evidence 脚本未登记 lifecycle registry

在 `docs/lifecycle-registry.md` 的 `dash-db-read-shadow` 行 Evidence 中登记：

- `scripts/lib/dash_db_read_evidence.py:1`
- `scripts/verify-dash-canary-evidence.sh:1`

没有新 env 变量，没有新 shadow 类型，因此不另起重复行；该行本来就是 dash DB-read shadow 的唯一登记面。

## 2. Fail-first 夹具（先红）

`scripts/verify-dash-canary-evidence.sh` 新增三个 raw case（无 `--evidence-dir`，`HOME` 指向无 state dir 的目录），并把失败改为累计而不是首个即退出。

```
$ TMPDIR=/tmp/dash-fix-r2-1233-UL9P6A/tmp bash scripts/verify-dash-canary-evidence.sh
...
== require-evidence with absent state dir is UNKNOWN, never rc=0 ==
case=require_evidence_absent_state rc=0 want_rc=2
FAIL case=require_evidence_absent_state rc=0 want=2
== require-evidence cannot bypass require-enabled ==
case=require_enabled_not_bypassed rc=0 want_rc=1
FAIL case=require_enabled_not_bypassed rc=0 want=1
== both require flags: enabled but evidence UNKNOWN stays non-zero ==
case=require_both_evidence_unknown rc=0 want_rc=2
FAIL case=require_both_evidence_unknown rc=0 want=2
RESULT=FAIL dash_canary_evidence failures=3
RED_RC=1
```

同一轮里既有的 positive/`applied=false`/diff/stale/empty 五个 case 仍为期望 rc；红只来自上述三个新 case。

## 3. 修复后冒烟（真调用）

### 3.1 Evidence 验收

```
$ TMPDIR=/tmp/dash-fix-r2-1233-UL9P6A/tmp bash scripts/verify-dash-canary-evidence.sh
== positive: applied=true + fresh match ledger + fresh collect log ==
EVIDENCE_STATUS=PASS
case=positive rc=0 want_rc=0
...
== require-evidence with absent state dir is UNKNOWN, never rc=0 ==
EVIDENCE_STATUS=UNKNOWN
case=require_evidence_absent_state rc=2 want_rc=2
== require-evidence cannot bypass require-enabled ==
EVIDENCE_STATUS=UNKNOWN
case=require_enabled_not_bypassed rc=1 want_rc=1
== both require flags: enabled but evidence UNKNOWN stays non-zero ==
EVIDENCE_STATUS=UNKNOWN
case=require_both_evidence_unknown rc=2 want_rc=2
== switch-only form keeps the old contract ==
RESULT=PASS dash_canary_evidence
GREEN_RC=0
```

### 3.2 状态 CLI 直接调用

```
$ HOME=/tmp/dash-fix-r2-1233-UL9P6A/missing-home BRIDGE_DASH_DB_READ_ENABLE=1 \
  BRIDGE_DASH_DB_READ_DISABLED=0 DASH_DB_READ_NOW_DATE=2026-12-28 \
  bash scripts/dash-db-read-cutover-status.sh --require-evidence
state=enabled date=2026-12-28 enable=1 disabled=0
evidence marker=absent
evidence ledger=absent
evidence timer=UNKNOWN
EVIDENCE_STATUS=UNKNOWN
RC=2

$ HOME=/tmp/dash-fix-r2-1233-UL9P6A/missing-home BRIDGE_DASH_DB_READ_ENABLE=0 \
  BRIDGE_DASH_DB_READ_DISABLED=0 DASH_DB_READ_NOW_DATE=2026-12-28 \
  bash scripts/dash-db-read-cutover-status.sh --require-evidence --require-enabled
state=default_off date=2026-12-28 enable=0 disabled=0
...
EVIDENCE_STATUS=UNKNOWN
RC=1

$ bash scripts/dash-db-read-cutover-status.sh --no-evidence --require-evidence
EVIDENCE_STATUS=UNKNOWN (--no-evidence conflicts with --require-evidence)
RC=2
```

### 3.2b Classifier 直接调用

```
$ python3 scripts/lib/dash_db_read_evidence.py --state-dir /tmp/dash-fix-r2-1233-UL9P6A/empty \
  --cli-state enabled --now-ms 1800000000000
evidence marker=absent
evidence ledger=absent
evidence timer=UNKNOWN
EVIDENCE_STATUS=UNKNOWN
RC=2
```

### 3.4 Registry 真校验

```
$ python3 scripts/validate-lifecycle-registry.py
GREEN registry=docs/lifecycle-registry.md rows=111 cap=42 dead-code=7 dual-write=15 kill-switch=24 shadow=15 workaround=8
REG_RC=0
```

`--self-test` 也真跑：四个负例均 RED，positive GREEN，`SELFTEST_RC=0`。

## 4. 登记面清单

| 面 | 登记/处理 | 证据或“无”的理由 |
|---|---|---|
| registry / env | 已在 `docs/lifecycle-registry.md` 的 `dash-db-read-shadow` Evidence 登记两个新脚本 | `scripts/lib/dash_db_read_evidence.py:1`, `scripts/verify-dash-canary-evidence.sh:1`；无新 env |
| 双写面 | 无 | classifier 只读文件，不写 `bridge.db`、不写 marker/ledger、不启动 dash；不新增双写源 |
| 冲突面 | 见第 5 节 | 8261/8268 远端 ref 未找到；已存在的 cutover 支逐项列出 |
| schema / 表登记 | 无 | 无迁移、无表/列变更，classifier 不打开数据库 |
| deploy 形态 | 无 | 本支不改 compose/systemd/cron；8246 前置已接线 |
| 文件面 | `scripts/dash-db-read-cutover-status.sh`（改）、`scripts/verify-dash-canary-evidence.sh`（改夹具）、`docs/lifecycle-registry.md`（登记）、本报告 | `scripts/lib/dash_db_read_evidence.py` 是 8246 已带载荷，本支未再改 |

## 5. 与在飞 dash 支的冲突面

任务书只给了 lane 名 `8261 dash-busy`、`8268 dash-db-cutover`，没有给远端 ref。对当前 432 个 head 快照检索：含 `busy` 的 head = 0，含 `db-cutover` 的 head = 0。因此：

| 在飞 lane | 远端 ref | 与本支四文件的冲突面 | 分类 |
|---|---|---|---|
| 8261 dash-busy | 未找到 | 无法做文件级比对；若它触碰 `docs/lifecycle-registry.md`、`scripts/dash-db-read-cutover-status.sh`、`scripts/lib/dash_db_read_evidence.py` 或 `scripts/verify-dash-canary-evidence.sh`，即为冲突 | **UNKNOWN**，不当“无冲突” |
| 8268 dash-db-cutover | 未找到精确同名 ref | 同上 | **UNKNOWN** |

为避免把“没找到”当“没冲突”，对当前所有 dash cutover/applied ref 做了文件级扫描（按各支最后一个 merge 之后的 lane 提交 diff）：

| 现存 dash 支 | 重叠文件 | 具体冲突面 |
|---|---|---|
| `fix/dash-cutover-solidify-r2-0803-20261223` | `docs/lifecycle-registry.md`, `scripts/dash-db-read-cutover-status.sh` | registry 同一 `dash-db-read-shadow` 行，但其版本没有新 evidence 脚本登记；status 脚本是旧尾（只有位置式 `--require-enabled`，无 evidence 参数块）。若它后合并会回退本支修复 |
| `fix/dash-cutover-timer-solidify-20261223` | 同上 | 同上；另外旧 `now_date` 未做严格日期校验 |
| `fix/dash-cutover-verify-r2-20261223` | 同上 | 同上 |
| `fix/dash-snapshots-applied-r2-20261223` | 同上 | 同上 |
| `fix/dash-cutover-applied-verify-20261223` | 无 | 不触碰本支四个文件 |
| `fix/dash-cutover-verify-20261223` | 无 | 不触碰本支四个文件 |
| `fix/dash-applied-diff-reconcile-20261223` | 无 | 不触碰本支四个文件 |
| `fix/dash-applied-verify-successor-20261223` | 无 | 不触碰本支四个文件 |
| `fix/dash-applied-check-0848-20261223` | 前置载荷 | 已在 8246/本支历史里，不是并列在飞冲突 |

合并建议：先合 8246，再合本支；上述四个旧 cutover 支若仍要合，应先 rebase 到本支头并删掉重复的 status/registry 旧段，否则以旧覆盖新。

## 6. 全流程节

- **资源清单**：`bash`、`python3`、coreutils（`date`/`mktemp`/`stat`）、`grep`；`systemctl` 可选。无数据库、无 dash 进程、无网络资源。
- **生命周期**：夹具用 `mktemp -d "${TMPDIR:-/tmp}/dash-canary-evidence-XXXXXX"` 建会话专属目录，`trap 'rm -rf "$work"' EXIT` 清理；status/classifier 全程只读，不写 state dir。
- **不存在怎么办**：state dir / marker / ledger / collect log 缺失 -> classifier 输出 `UNKNOWN`，`--require-evidence` 下 `rc=2`，绝不 `rc=0`；`systemctl` 缺失 -> `systemd_active=UNKNOWN`；`python3` 缺失 -> shell 非零失败，不伪装通过。
- **整树门**：`go test -p 1 ./...` -> `GOTEST_P1_RC=0`。首次并行 `go test ./...` 曾在 `internal/sched TestScanCountsBridgeShimDetail` 因 shim RSS=0 失败；单包 `go test ./internal/sched -count=1` 为 `ok`，且本支相对 base 的 `*.go` 变更数为 0，故判为并行资源下的既存 flaky，不是本支引入。没有把该次失败算 PASS。

## 7. 新问题

1. 8261/8268 在远端 head 快照中没有可映射 ref，冲突面保持 **UNKNOWN**；需要 lane owner 给准确分支名后重扫。
2. `dash-db-read-shadow` 这一行 registry 被至少四个现存 cutover 支同时修改，合并顺序会造成旧文本覆盖新文本；建议这些支 rebase 或放弃重复段。
3. 并行整树 `go test ./...` 的 `internal/sched TestScanCountsBridgeShimDetail` 对 shim RSS=0 敏感（`-p 1` 通过）；属于 sched 测试环境假设，另行 owner 处理，不在本支扩大范围。

## 8. 结算

- Marker: `DASH-APPLIED-FIX-R2-1233-DONE`
- 只推本 fix 支，未推 `main`/`beta`，未删除任何分支。
- 支头自核：`git ls-remote origin refs/heads/fix/dash-applied-fix-r2-1233-20261223`（最终 sha 见结算消息）。
- `UNKNOWN` 项（8261/8268 冲突映射、并行整树 flake）均未计为 PASS。
