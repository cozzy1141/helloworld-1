# S0 三率接线与 colab train 载荷独立抽核（0848）

- 日期：2026-12-23
- 分支：`fix/audit-s0-colabtrain-0848-20261223`
- Marker：`AUDIT-S0-COLABTRAIN-0848-DONE`
- repo：`bridge`
- 性质：**只读抽核 + 报告**。未改被审代码，未合入 `beta`/`main`，未部署，未删分支；只推本审计分支。
- 隔离目录：`/work/bridge-audit-s0-colabtrain-0848-0848`（经 broker remote clone）；被审支 detached worktree `/work/bridge-audit-s0-colabtrain-0848-0848-target`
- 会话临时目录：`/tmp/audit-s0-colabtrain-0848-0848`
- 基线：`origin/beta=b30a096e`；抽核时 `origin/main=02af4fc3`（train 报告的历史对账固定在其报告记录的 SHA，不受当前 main 前进影响）
- 核对时间：2026-12-23T01:00Z–01:45Z；中途网关错误/会话迁移，在新容器重建隔离目录并重跑冒烟（见 §7）。被审支头与 beta 头均未变。

## 0. Gate0

| 条件 | 证据 | 结果 |
| --- | --- | --- |
| hostname 不是控制面 `hcss-ecs-47d5` | 迁移前 `fd4fbc6ecbec`，迁移后 `b7ee6bd610a4`（12-hex 仅记录） | PASS |
| `/work` 存在 | `test -d /work` → ok | PASS |
| `/work/bridge` 是 git 仓 | `git -C /work/bridge rev-parse --show-toplevel` → `/work/bridge` | PASS |
| remote 经 insteadOf 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`；insteadOf 覆盖 github/cnb 的 https 与 ssh | PASS |
| df ≥ 20G | `df -h /work` → `overlay 108G 1.9G 106G 2% /` | PASS |
| 隔离 clone 非共享 checkout | 从控制面 clone 后把 origin 指向 broker URL，再 fetch；未在 `/work/bridge` 工作树写代码 | PASS |
| 凭据卫生 | 只经 capability broker；报告/命令未输出 token 或带凭据 URL | PASS |

说明：隔离 clone 继承了 `/work/bridge` 的 shallow 边界（`.git/shallow` 含当前 tip）。固定历史 SHA 的三方核对可正常进行；当前头的 merge 可判定性为 UNKNOWN，按任务规则未使用 `--unshallow`/`--no-filter`/`--find-object`。文本冲突另用 `git merge-file` 三 blob 法独立证明（§3.4 F3）。

## 1. 任务号映射边界

`8200`/`8192`/`8206` 是 UI/DB 数字 ID；repo 只按 trace/external_id/backend 关联。已检索全部 refs 的提交消息与 `reports/`、`docs/` 的文本 blob，没有权威映射 → **UNKNOWN**。

按任务描述选择最匹配的已推支进行抽核：

| 任务号 | 描述 | 被审支 |
| --- | --- | --- |
| 8200 | task-tracking S0 三率接线 | `fix/task-tracking-s0-wire-0803-20261223@6fa29228`（含基线 `fix/task-tracking-s0-rates-r2-20261223@ed5fcde6`） |
| 8192/8206 | colab train 载荷 | `fix/bridge-beta-b8c7-train-20261223@59a93b99`、`fix/bridge-beta-train-check-20261223@0ee44923` |

若控制面把 8192/8206 映射到别的支，本报告结论需按新映射重核。已有先例：`fix/bridge-beta-train-check` 报告本身也把 `8108` 记为 UNKNOWN。

## 2. 结论总表

| # | 对象 | 支@头 | 结论 | 一句话 |
| --- | --- | --- | --- | --- |
| 1 | S0 三率接线 | `fix/task-tracking-s0-wire-0803-20261223@6fa29228` | **B-** | 自测/目标/空库/复制库冒烟全部复现；继承 F1 分母 200 帽、F2 对账身份不全、F3 合 beta 文本冲突 |
| 2 | S0 三率 probe | `fix/task-tracking-s0-rates-r2-20261223@ed5fcde6` | **B-** | 报告数字全部复现；F1（LIMIT 200）根因在此支 |
| 3 | colab train 载荷 A | `fix/bridge-beta-b8c7-train-20261223@59a93b99` | **B-** | 报告数字逐项一致（registry=111、24 commits、65 files +8142/−159、merge-tree 树一致）；载荷仍有报告自列的 2 个 FAIL 前置 + 生产 UNKNOWN |
| 4 | colab train 载荷 B | `fix/bridge-beta-train-check-20261223@0ee44923` | **B-** | 报告数字逐项一致（12/2、45 files +5770/−123、双 merge-base、merge-tree 树一致）；8108/P1 映射仍 UNKNOWN |

**总体：B-。无 退回，无 D。** 可继续流程，但不满足 A：F1/F2 应在三率数字被用作门禁前修复；wire 合 beta 前需解冲突。

## 3. S0 三率接线（wire）

### 3.1 diff 范围

相对 `493e724`：12 files，+2412/−0，无 schema/迁移。核心：`internal/taskrates/taskrates.go`（469 行）、`cmd/bridge/task_rates.go`（237 行）、`cmd/bridge/main.go`（+3）、`internal/taskrates/taskrates_test.go`（126 行）、两个验收脚本目录与两份报告。`rates-r2` 的 `ed5fcde` 是它的直接基线（`ed5fcde^=493e724`）。

### 3.2 是否真解

- **真接线**：writer 走生产 `bridgedb.Store.AppendEvent`，reader 走 `QueryEvents`，不是自建第二张表；`events.dedupe_key` UNIQUE + `ON CONFLICT DO NOTHING` 提供幂等，重放返回原行。
- **真行/UNKNOWN**：`Observation.Validate` 要求 `OK` 有正分母且 rate 精确等于 num/den；`UNKNOWN` 必须 `rate=null` 且有 reason。零分母不会渲染成 0%。
- **不碰 S1**：代码只写 `events` 的 `task.rate.observed` 命名空间（`task-rate:` 前缀），未调用 S1 表写入。
- **先验后写**：`Write` 先校验整批再追加，坏 observation 不会产生前导部分写。

### 3.3 冒烟复现（本会话新容器重跑）

| 模块 | 确切命令 | rc/结果原文（节选） |
| --- | --- | --- |
| internal/taskrates | `go test ./internal/taskrates -count=1` | `ok ... 0.158s`，rc=0 |
| cmd/bridge 静态 | `go vet ./internal/taskrates ./cmd/bridge`；`go build ./cmd/bridge`；`go build ./...` | `VET_RC=0`、`BUILD_RC=0`、`BUILD_ALL_RC=0` |
| wire 自测 | `BRIDGE_BIN=... ./scripts/acceptance/task-tracking-s0-wire-20261223/run.sh --self-test --now-ms 1766400000000` | `SELF-TEST red_rc=1/1 green_rc=0/0/0 RESULT=PASS rc=0`；三场景 `WIRE SUMMARY ... overall=PASS rc=0`（10/10/11 checks） |
| wire target | 同上 `--target` | `WIRE SUMMARY pass=10 fail=0 unknown=0 overall=PASS rc=0` |
| wire 复制库 | `bridge db migrate` 后 `run.sh --db <db>` | `DB SUMMARY pass=12 fail=0 unknown=0 overall=PASS rc=0`；`db.original_untouched sha256=fd1554ca... unchanged` |

仅 unit/build 不算冒烟；以上包含真实 CLI、真实 `db migrate`、真实 SQLite schema、真实 `AppendEvent`/`QueryEvents` 与 REPLAY。

### 3.4 发现

**F1（B-，继承自 rates-r2）spawn_failure 分母被静默截断为 200。**
`three_rates.py:182-188` 的 `SPAWN_FAIL_SQL` 末尾是 `ORDER BY started_at DESC LIMIT 200`。复现（本会话）：

```text
seeded dispatches: 250
PASS  rows.spawn_failure_denominator   started dispatches=200
PASS  rate.spawn_failure               30/200 rate=0.1500 target <= 0.3
true rate = 80/250 = 0.32 (>0.30 -> should FAIL)
```

250 条真行只算 200 条；80 条失败被截到窗口外，0.32 的 FAIL 被渲染为 0.15 PASS。没有截断标记、没有 UNKNOWN。违反“默认值无有限帽”，且 wire 会把该假 PASS 持久化。建议去掉 LIMIT 或分页计数并在截断时记 UNKNOWN；修复应落在 rates-r2。

**F2（B-）Reconcile 不比较 observation 身份。**
`Reconcile` 只比较 status/numerator/denominator/rate；UNKNOWN 只检查“有 reason”，不比较 reason；`WindowMS`、`SourceFingerprint`、`ObservedAtMS` 完全不比较。复现：

```text
# 已 wire 三条后，把 orphan 的 window_ms 改为 123456789、source_fingerprint 改为 fp-DIFFERENT
$ bridge task-rates reconcile -db ... -rates-json ...
orphan             MATCH
skip_no_followup   MATCH
spawn_failure      MATCH
reconcile_rc=0
```

不同窗口/不同来源指纹仍报 MATCH；dedupe key 已含这些字段，对账却不用它。建议用 `DedupeKey()` 做身份比较（UNKNOWN 再比 reason）。

**F3（B-）合入 beta 有文本冲突。**
`git merge-file` 三 blob 法（base `493e724:cmd/bridge/main.go`=`989e3dc8`，beta=`62663a29`，wire=`c751b1dc`）：

```text
merge-file rc=1 conflicts=1
<<<<<<< beta.go
	case "task":
		cmdTasks(append([]string{"db"}, os.Args[2:]...))
=======
	case "task-rates":
		cmdTaskRates(os.Args[2:])
>>>>>>> wire.go
```

两边都在 `case "tasks":` 后加 case。解决是保留两个 case，机械但必须在合并前做；当前报告写“已结算待合”，不是 merge-clean。

**F4（注）DedupeKey 不含 `ObservedAtMS`。** 同一 window/计数/指纹的重复观测不会追加新行，`read` 的最新时间停留在旧值。若只看最新状态可接受，若要时间序列/新鲜度则不够。

**F5（注，证据面）no-S1-write 检查在 v18 库上部分为空。** `--db` 库为 schema 18：`tasks` + 6 张 lane/session 表存在；`task_events`、`task_observations`、`task_shadow_diff`、`task_shadow_exit` 不存在（记 `absent`）。因此“11 张 unchanged”中 4 张是空断言。代码层面确无 S1 写入，但该断言未在 v19 DB 上真跑。

**F6（注）`write` 对不存在的 DB 路径会自动建库并迁移**（rc=0，生成约 1MB DB），而不是报错。路径打错时不会静默失败，值得在 README/登记面写明。

### 3.5 READINESS 轻表（碰到的资源 / 不存在 / 空 / 旧版行为）

| 资源 | 不存在 | 空 | 旧版/新版 | 证据 |
| --- | --- | --- | --- | --- |
| DB 文件（read） | `bridge task-rates read` → `stat ... no such file` rc=1 | 0 字节文件 → `bridgedb: read schema version ... no such table: schema_migrations` rc=1 | v18 = 本支当前 schema；v19（beta 当前）见下行 | 本会话实跑 |
| DB 文件（write） | 自动建库+迁移，rc=0（F6） | — | v19 DB 上 v18 二进制：write rc=1 `bridgedb: degraded: schema_newer` | 本会话实跑 |
| DB 文件（read，v19 DB） | — | 返回 `[]` rc=0（`QueryEvents` 不检查 degraded） | `db health` rc=1 `status: degraded / schema: 19 (binary 18) / degraded: schema_newer` | 本会话实跑；与 b8c7 报告 §2 #9 一致 |
| `events.dedupe_key` | 不需要迁移：v18 已有 UNIQUE 列 | 空账本 → 首次 wire new=3 | 重放 → new=0，账本计数不变 | 冒烟 §3.3 |
| 外来 dedupe key（同 kind） | — | — | read rc=1：`event seq N has foreign dedupe key "task:foreign"` | 本会话实跑 |
| 坏 payload（同 kind） | — | — | read rc=1：`payload: invalid character ...` | 本会话实跑 |
| 零分母 | — | UNKNOWN `0/0 rate=None reason=...`，不写 0% | — | `--db` 空库冒烟 |
| >1000 条 rate event | — | — | 分页代码路径已读；未做 1000+ 压力实跑 → UNKNOWN | 代码审查 |
| 只传部分 rate 的 wire | — | 空批：reader 数不匹配即 FAIL | 非空库上子集批：`wire.reader`/`wire.reconcile` FAIL（fail-closed）；`write` 本身允许子集 | 代码路径 |
| >200 条 started dispatch | — | — | 只算最新 200（F1） | 本会话实跑 |
| 生产 `bridge.db` | 本机不存在带业务行的生产库 → 真实三率 UNKNOWN | — | — | 与 wire 报告一致 |

## 4. S0 三率 probe（rates-r2）

diff：仅 `scripts/acceptance/task-tracking-s0-rates-20261223/` 3 文件 + 报告，无生产代码/schema/env/registry。

| 场景 | 确切命令 | 复现结果 |
| --- | --- | --- |
| 当前坏形态 | `python3 three_rates.py --bin <wire-bin> --now-ms 1766400000000` | `SUMMARY pass=11 fail=4 unknown=0 overall=FAIL rc=1`（orphan 3/9=0.3333、skip 2/5=0.4、spawn_failure 6/10=0.6） |
| target 形态 | 同上 `--target` | `SUMMARY pass=15 fail=0 unknown=0 overall=PASS rc=0` |
| 空真实库 | 同上 `--db <migrated-empty-db>` | `SUMMARY pass=6 fail=0 unknown=6 overall=FAIL rc=1`（三率均 UNKNOWN，非 0%） |

结论 **B-**：报告数字逐项复现，口径与 UNKNOWN 处理正确；根因 F1（LIMIT 200）在此支，需修复后再把三率用于门禁。

## 5. colab train 载荷 A：b8c7 发车冻结

diff：仅 `reports/bridge-beta-b8c7-train-freeze-20261223.md`（192 行），无代码。

复核报告的关键数字（在报告冻结的 SHA 上重算）：

| 报告声明 | 复核结果 |
| --- | --- |
| `main=493e724` 是 beta 严格祖先；`beta..main=0`、`main..beta=24` | 一致；24 = 16 非 merge + 8 merge |
| 净载荷 `main..beta` = 65 files，+8142/−159 | 一致 |
| 相对 `418f5b65` = 25 files，+2373/−37，14 commits | 一致 |
| `merge-tree --write-tree main beta` = tree `050f72c7...` rc=0 | 一致（`050f72c70391d5d8eec163bdb737578d224da063`） |
| registry 校验 rows=111（cap=42/dead-code=7/dual-write=15/kill-switch=24/shadow=15/workaround=8） | 一致（在 b8c7d011 树上重跑 validator：GREEN rc=0） |
| 6 个源支头（a7c1d6a6/f67929ad/42a5ee71/5f934fe1/daa3e749/6a5f63c7） | 当前远端仍一致 |
| `main@493e724` 旧二进制打开 v19 DB → `db health` rc=1 degraded schema_newer | 一致（本会话构建 beta v19 二进制建库后实测：rc=1、`status: degraded`、`schema: 19 (binary 18)`、`degraded: schema_newer`） |

未能独立复核（UNKNOWN）：credential `EXPIRES/MAX` 具体值、进程 env 与 `lane.env` 的 token/identity 差异（读取凭据值被禁止）、生产 deploy manifest/known-good、docker/容器冒烟（本 executor 无 docker）、生产 canary/flag 状态。报告已自列这些为 FAIL/UNKNOWN，未把它们写成 PASS。

结论 **B-**：报告事实准确、风险披露充分；载荷不是全绿（2 个 FAIL 前置 + 多项 UNKNOWN），且 v19 迁移后回滚必须配 DB 快照。可继续发车流程，但不满足 A。

## 6. colab train 载荷 B：train-check

diff：仅 `reports/bridge-beta-train-check-20261223.md`（234 行），无代码。

| 报告声明 | 复核结果 |
| --- | --- |
| `main..beta=12`、`beta..main=2`（不是 fast-forward） | 一致；12 = 8 非 merge + 4 merge |
| 任务给的 `beta=402746d` 是旧点/merge-base，不是 beta 头 | 一致：`beta...402746d` 左右计数 = 13/0 |
| `main/beta` 有两个 merge-base：`402746d`、`3bd59039` | 一致 |
| 净载荷 45 files，+5770/−123 | 一致 |
| `merge-tree` = `03c261ae...` rc=0 | 一致（`03c261aeb4dd8c8eae52bf24c92abdef34017f6e`） |
| `8108` 在 repo 内不可定位；P1 标签无仓内证据 | 一致：数字 ID 只存在于 UI/DB；repo 文本无权威映射，报告已诚实写 UNKNOWN |

结论 **B-**：报告核对准确，错误的任务输入（旧 beta SHA）被明确指出；8108/P1 映射仍未解，需控制面提供后才能判定该载荷完整。

## 7. 会话迁移记录

- 本 turn 前发生网关错误：旧租约传输中断，控制面用 2026-12-23T01:25:33Z 快照恢复；容器从 `fd4fbc6ecbec` 变为 `b7ee6bd610a4`。
- `/work/bridge-audit-s0-colabtrain-0848-0848` 与 `/tmp/audit-s0-colabtrain-0848-0848` 未被快照保留。已按同一配方重建：broker URL clone → detached worktree → 重建二进制 → 重跑全部冒烟与数字核对。
- 被审支头未变：`6fa29228`、`ed5fcde6`、`59a93b99`、`0ee44923`；`beta=b30a096e` 未变。因此迁移前的分析与迁移后的复现一致。

## 8. 新问题

1. **F1**：`three_rates.py` spawn_failure 分母 `LIMIT 200` 静默截断，可把 FAIL 变 PASS（实跑 30/200=0.15 PASS vs 真值 80/250=0.32 FAIL）。
2. **F2**：`taskrates.Reconcile` 不比较 window/source_fingerprint/observed_at/UNKNOWN reason，可报假 MATCH。
3. **F3**：`fix/task-tracking-s0-wire-0803-20261223` 合 `beta` 在 `cmd/bridge/main.go` 文本冲突（`git merge-file` rc=1，1 处）。
4. 注：F4 dedupe 不含观测时间；F5 no-S1-write 在 v18 上部分为空；F6 `write` 缺库时自动建库。
5. 会话迁移未保留隔离工作区；不影响结论（已重建重跑）。

## 9. 自检

- 只推 `fix/audit-s0-colabtrain-0848-20261223`；未推 `main`/`beta`，未删分支，未部署，未改被审代码（target worktree `git status` 干净）。
- 未使用 `--no-filter`/`--unshallow`/`--find-object`；clone/remote 走 broker + insteadOf。
- 当前头 merge 可判定性受隔离 clone 的 shallow 边界限制处已标 UNKNOWN；文本冲突用三 blob `git merge-file` 独立证明。
- push 后以 `git ls-remote` 自核本支头。

`AUDIT-S0-COLABTRAIN-0848-DONE`
