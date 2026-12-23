# Task tracking S0 three-rate wiring (0803)

- 日期：2026-12-23
- 分支：`fix/task-tracking-s0-wire-0803-20261223`
- Marker：`TASK-TRACKING-S0-WIRE-0803-DONE`
- 状态：**已结算待合 (settled, pending merge)**
- 隔离目录：`/work/bridge-tts0wire0803`（唯一后缀）
- 会话临时目录：`/tmp/tts0wire0803-20261223`
- 基线：`fix/task-tracking-s0-rates-r2-20261223@ed5fcde`（已核对该远端支头；其父为 `main@493e724`）
- Checkpoint head：`53d4ca692685f71c46a68e2ee260551d5f5a62ad`（已推；报告提交后的最终头以 `ls-remote` 自核为准）

## 0. Gate0 正面落点

| 条件 | 证据 | 结果 |
| --- | --- | --- |
| 落租约宿主 | `BRIDGE_CRED_LEASE=lease-cred-prod-20261214`、`BRIDGE_CRED_URL=https://code.stickland.top/v1/cred`；`hostname=53873d5bd4f2` 仅记录 | PASS |
| `/work/bridge` 是 git 仓 | `git -C /work/bridge rev-parse --show-toplevel` → `/work/bridge`；`.git` 存在 | PASS |
| remote 经 insteadOf 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`；`insteadOf` 含 `https://github.com/`、`git@github.com:`、`https://cnb.cool/`、`git@cnb.cool:` | PASS |
| df >= 20G | `df -h /work` → `overlay 108G 3.7G 105G 4% /` | PASS |
| 隔离目录唯一、非共享 checkout | 从 broker origin 重新 clone 到 `/work/bridge-tts0wire0803`；未在 `/work/bridge` 共享工作树写代码 | PASS |

12 位 hex hostname 只作记录，不单独作为沙箱证明；workspace 映射（control `/home/collin`、executor `/work`）与独立 clone 路径才是依据。凭据由 capability broker 提供，未读取、复制或写入日志/报告。

## 1. 输入核对与边界

- `s0-rates-r2` 远端头 `ed5fcde6939d767c85d32ef13a331be774f35346`，与任务给定的 `ed5fcde` 一致；其提交只新增三率 probe/README/report，不改生产代码。
- S1 `shadow-diff` 不在本 lane 展开，也不做双修：未 checkout 或修改 S1 支。验收在每个场景前后对比 11 张 S1/source 表（`tasks`、`task_events`、`task_observations`、`task_shadow_diff`、`task_shadow_exit`、`lane_events`、`lane_queue`、`lanes`、`dispatches`、`sessions`、`lane_inbox`）行数，全部不变。
- 本 lane 不新增 schema/迁移，不碰 S1 表；三率 observation 只进入既有 append-only `events` 账本的 `task.rate.observed` 命名空间。

## 2. 交付

- `internal/taskrates/taskrates.go`：`Observation` 校验、稳定 `DedupeKey`、`Write`（生产 `AppendEvent`）、`ReadLatest`（`QueryEvents`）、`Reconcile`、`Wire`（writer+reader+reconcile+replay 同批）。
- `internal/taskrates/taskrates_test.go`：校验/去重键、真实 SQLite 写入-读取-对账、UNKNOWN 不为 0、DIFF/orphan 非空转。
- `cmd/bridge/task_rates.go` + `cmd/bridge/main.go`：`bridge task-rates wire|write|read|reconcile [-db PATH] [-rates-json FILE|-] [-json]`。
- `scripts/acceptance/task-tracking-s0-wire-20261223/`：`wire_rates.py`、`run.sh`、`README.md`；复用既有 `three_rates.py` 的真行分类器，不重写三率口径。

### 接线口径

| 面 | 实现 | 断言 |
| --- | --- | --- |
| writer | `task-rates wire/write` → `taskrates.Write` → `bridgedb.Store.AppendEvent` | 每条 observation 一行 `events`；账本增量等于新写行数 |
| reader | `task-rates read` → `taskrates.ReadLatest` → `QueryEvents` | 每率最新一行；外来 dedupe key/坏 payload 直接报错，不静默跳过 |
| 对账 | `taskrates.Reconcile`，由 `wire` 同批执行 | 期望行全部 `MATCH`；缺失为 `UNKNOWN:no_observation`，多余为 `UNKNOWN:orphan_observation` |
| dedup | `events.dedupe_key UNIQUE`；键 `task-rate:<rate>:<window>:<status>:<num>:<den>:<source-fp>` | 重放新增 0 行，账本计数不变 |
| 真行/UNKNOWN | `Observation.Validate` | `OK` 必须有正分母且 rate 精确等于 num/den；`UNKNOWN` 必须 `rate=null` 且有 reason |
| 不碰 S1 | 前后行数对比 | 11 张 S1/source 表全部不变；rate 行全部 `task-rate:` 前缀 |

## 3. Fail-first

先写 `internal/taskrates/taskrates_test.go`，实现前真实运行：

```text
$ go test ./internal/taskrates -count=1
# github.com/stickland1101/bridge/internal/taskrates [...]
internal/taskrates/taskrates_test.go:13:63: undefined: Observation
internal/taskrates/taskrates_test.go:16:59: undefined: StatusOK
internal/taskrates/taskrates_test.go:29:21: undefined: RateOrphan
internal/taskrates/taskrates_test.go:37:20: undefined: DedupePrefix
FAIL github.com/stickland1101/bridge/internal/taskrates [build failed]
rc=1
```

实现后同一命令 `ok ... 1.038s rc=0`。验收脚本另有一级 fail-first：写入前 `bridge task-rates read` 为空，PRE 阶段明确 `FAIL wire.reader no rate observations before writer`，不是把缺失当 0%。

## 4. 真跑证据（原文脱敏，附 rc）

二进制由本 checkout 真实构建：`go build -o /tmp/tts0wire0803-20261223/bin/bridge ./cmd/bridge` → rc=0。

### 4.1 自测：red → green → UNKNOWN

```text
$ ./run.sh --self-test --now-ms 1766400000000
FAIL  wire.reader                                  no rate observations before writer (fail-first red state)
PRE SUMMARY pass=0 fail=1 unknown=0 overall=FAIL rc=1
PASS  wire.writer                                  requested=3 new=3 existing=0 ledger 0->3
PASS  wire.dedup                                   replay new=0 ledger stays 3
PASS  wire.reader                                  latest rows=3
PASS  wire.reconcile                               rows=3 all MATCH
PASS  wire.real_or_unknown                         every rate is a real row or an explicit UNKNOWN
PASS  wire.dedupe_key_unique                       unique keys=3
PASS  wire.no_s1_write                             11 S1/source tables unchanged
PASS  wire.dedupe_namespace                        rate rows=3 all task-rate: (no S1 task: namespace)
WIRE SUMMARY pass=10 fail=0 unknown=0 overall=PASS rc=0
...
UNKNOWN 0/0 rate=None reason=no_spawn_attempts
PASS  wire.unknown_not_zero                        UNKNOWN rows keep rate=null and a reason (never 0%)
SELF-TEST red_rc=1/1 green_rc=0/0/0 RESULT=PASS rc=0
```

### 4.2 target 形态

```text
$ ./run.sh --target --now-ms 1766400000000
INFO  source.orphan                                OK 0/10 rate=0.0 reason=-
INFO  source.skip_no_followup                      OK 0/5 rate=0.0 reason=-
INFO  source.spawn_failure                         OK 0/10 rate=0.0 reason=-
WIRE SUMMARY pass=10 fail=0 unknown=0 overall=PASS rc=0
```

### 4.3 真实迁移库副本（源库只读、不改）

```text
$ /tmp/tts0wire0803-20261223/bin/bridge db migrate -db /tmp/tts0wire0803-20261223/empty/bridge.db
migrated: .../bridge.db
schema: 18 (binary 18)
status: ok
$ ./run.sh --db /tmp/tts0wire0803-20261223/empty/bridge.db --now-ms 1766400000000
INFO  source.orphan                                UNKNOWN 0/0 rate=None reason=no_spawn_attempts
...
PASS  wire.unknown_not_zero                        UNKNOWN rows keep rate=null and a reason (never 0%)
PASS  db.original_untouched                        sha256=9c997d6b9b80d7ae unchanged
DB SUMMARY pass=12 fail=0 unknown=0 overall=PASS rc=0
```

本机仍无带业务行的生产 `bridge.db`，所以真实库三率诚实为 **UNKNOWN**（有 reason、`rate=null`），不写成 0%；fixture 三率来自真实统一 schema 行。

## 5. 冒烟

- 模块：`internal/taskrates` + `cmd/bridge task-rates` + `scripts/acceptance/task-tracking-s0-wire-20261223`。
- 确切命令：见 4.1/4.2/4.3；另有
  `go test ./internal/taskrates ./cmd/bridge -count=1`、
  `go test ./internal/bridgedb -count=1`、
  `go vet ./internal/taskrates ./cmd/bridge`、`go build ./...`。
- 结果原文（脱敏）：
  - `ok github.com/stickland1101/bridge/internal/taskrates 1.038s`
  - `ok github.com/stickland1101/bridge/cmd/bridge 174.153s`
  - `ok github.com/stickland1101/bridge/internal/bridgedb 15.370s`
  - `VET_RC=0`、`BUILD_RC=0`
  - `--self-test` → `SELF-TEST ... RESULT=PASS rc=0`；`--target` → `WIRE SUMMARY ... rc=0`；`--db` → `DB SUMMARY ... rc=0`
- 关键路径是真启动 `bridge db migrate`、真实 SQLite schema、真实 `AppendEvent`/`QueryEvents` 与真实 CLI；单独 build/unit 不作为冒烟。

## 6. 登记面清单

- **registry**：新增一个 CLI 子命令 `bridge task-rates`（`wire|write|read|reconcile`）；无 lifecycle-registry env/cap 行。
- **env**：无。复用 `BRIDGE_DB`/`bridgedb.DefaultPath()`，无新运行时开关。
- **双写面**：无。唯一 writer 是 `internal/taskrates.Write`，唯一账本是 `events`；reader 不写。
- **冲突面**：仅 `events.dedupe_key` 命名空间。本 lane 用 `task-rate:`；S1 task journal 的 `task:` 命名空间未触碰。未改共享文件中的 S1/schema 定义。
- **schema**：无。无迁移/DDL；使用既有 v18 `events(dedupe_key TEXT UNIQUE)`。

## 7. 新问题

- 会话迁移（旧租约传输中断）清掉了隔离 checkout 的 `.git`；preserve bundle 的 `work.patch`/`untracked.txt` 为空（当时尚未写代码）。已从 broker 重建 `/work/bridge-tts0wire0803`，无工作丢失。建议迁移保留 `.git`，或在清单中明确“从远端 checkpoint 重建”。非产品缺陷。
- 本机无带业务行的生产 `bridge.db`，真实库三率只能记 UNKNOWN；这是证据可得性限制，不是口径问题。
- 其他：无。

## 8. 自检

- 只推 `fix/task-tracking-s0-wire-0803-20261223`；未推 `main`/`beta`，未删分支，未部署。
- 未使用 `--no-filter`/`--unshallow`/`--find-object` 全量比对。
- push 后以 `git ls-remote origin refs/heads/fix/task-tracking-s0-wire-0803-20261223` 自核头（最终值见 lane done 通知）。
- 合并后才算完成；本结算只是已结算待合。

TASK-TRACKING-S0-WIRE-0803-DONE
