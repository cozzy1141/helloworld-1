# Task tracking S0 three rates R2 (orphan / skip-no-followup / spawn-failure)

- 日期：2026-12-23
- 分支：`fix/task-tracking-s0-rates-r2-20261223`
- Marker：`TASK-TRACKING-S0-RATES-R2-DONE`
- 状态：**已结算待合 (settled, pending merge)**
- 隔离目录：`/work/bridge-tts0r2`（唯一后缀）
- 会话专属临时目录：`/tmp/tts0r2-sess`
- 基线：broker origin `main=493e7246`（正常 clone，不做全历史比对）

## Gate0

| 条件 | 证据 | 结果 |
| --- | --- | --- |
| 落租约宿主 | hostname `53873d5bd4f2`；workspace_info 显示 control `/home/collin/bridge`、executor `/work/bridge` | PASS |
| `/work/bridge` 是 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 经 insteadOf 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`；`insteadOf` 含 `https://github.com/`、`git@github.com:`、`https://cnb.cool/`、`git@cnb.cool:` | PASS |
| df >= 20G | `df -h /work` → `overlay 108G ... Avail 106G` | PASS |
| 隔离目录唯一、非共享 checkout | clone 自 broker origin 到 `/work/bridge-tts0r2`；未使用 `/work/bridge` 工作树 | PASS |

12 位 hex hostname 只作记录，不单独作为沙箱证明；workspace 映射与独立 clone 路径才是依据。凭据由 capability broker 提供，未写入日志或本报告。

## 范围与交付

只做 S0 三率一个切面，不碰 S1 shadow，不改生产代码：

`scripts/acceptance/task-tracking-s0-rates-20261223/`

- `three_rates.py`：从统一 `bridge.db` 的真实行计算三率并断言真行判据。
- `run.sh`：wrapper（`BRIDGE_BIN` 复用已构建二进制）。
- `README.md`：口径、判据、运行方式、登记面。

### 三率口径

| 率 | 分子 | 分母 | S0 目标 |
| --- | --- | --- | --- |
| 孤儿率 `orphan_rate` | spawn attempt 中 `lane_id` 为空或无 `lanes` 行 | 超过 grace 的 spawn attempt | `<= 0.02` |
| 跳过无下文率 `skip_no_followup_rate` | 跳过票据中零后续行 | 超过 grace 的跳过票据 | `<= 0.05` |
| spawn 失败率 `spawn_failure_rate` | 未 accepted 的 started dispatch | 1 小时窗口内 started dispatch | `<= 0.30` |

- spawn attempt：`granted_at>0` 或 `dispatched_at>0` 或状态为 `dispatched/completed`；`cancelled/expired` 但从未 grant 的票据不算 spawn。
- 孤儿：`sessions` 行只是线索不是账，不能把孤儿救成非孤儿。
- 跳过后的后续：同身份的更晚 `queued/granted/dispatched` 票据、`lane_events`、`lane_inbox`、accepted/receipt/turn_end dispatch、session start/heartbeat、或移动到 `running/settled/merged/deployed` 的 `lanes` 行。
- spawn 成功：`accepted_at>0` 或 `state='accepted'`（与 `internal/dynconc` inflight 同口径）；失败为补集。`0.30` 预算 = `1 - dynconc.Policy.SpawnSuccessFloor`（默认 `0.70`）。
- 零分母/缺表 = `UNKNOWN` 并 FAIL，绝不渲染成 0%。

## 真跑证据（原文脱敏，附 rc）

二进制由本 checkout 真实构建：`go build -o /tmp/tts0r2-sess/bridge ./cmd/bridge` → `BUILD_OK`（rc=0）。

### 1. fail-first：当前坏形态（fixture，真实 CLI + 真实 migrate + 真只读 SQL）

```
BRIDGE_BIN=/tmp/tts0r2-sess/bridge \
  ./scripts/acceptance/task-tracking-s0-rates-20261223/run.sh --self-test --now-ms 1766400000000
PASS  setup.migrate                                real bridge db migrate rc=0 db=.../bridge.db
PASS  rows.spawn_denominator                       spawn attempts=9
PASS  rows.skip_denominator                        skipped tickets=5
PASS  rows.spawn_failure_denominator               started dispatches=10
FAIL  criterion.spawn_identity                     spawn attempts with empty lane_id=1 first=st-unjoinable
PASS  criterion.orphan_no_lane                     orphans=3 all have no lanes row
PASS  criterion.accounted_evidence                 accounted=6 all carry evidence
PASS  criterion.skip_followup                      skips=5 no_followup=2 verified across 6 sources
PASS  criterion.spawn_failure_evidence             dispatches=10 failed=6 classified by accepted_at/state
PASS  criterion.orphan_exact                       rows=3 exact
PASS  criterion.skip_no_followup_exact             rows=2 exact
PASS  criterion.spawn_failure_exact                rows=6 exact
FAIL  rate.orphan                                  3/9 rate=0.3333 target <= 0.02
FAIL  rate.skip_no_followup                        2/5 rate=0.4000 target <= 0.05
FAIL  rate.spawn_failure                           6/10 rate=0.6000 target <= 0.3
SUMMARY pass=11 fail=4 unknown=0 overall=FAIL rc=1
```

`rc=1`。三率现数（当前坏形态）：孤儿 `0.3333`、跳过无下文 `0.4000`、spawn 失败 `0.6000`。

### 2. target 形态（契约可满足）

```
BRIDGE_BIN=/tmp/tts0r2-sess/bridge \
  ./scripts/acceptance/task-tracking-s0-rates-20261223/run.sh --target --now-ms 1766400000000
PASS  rows.spawn_denominator                       spawn attempts=10
PASS  rows.skip_denominator                        skipped tickets=5
PASS  rows.spawn_failure_denominator               started dispatches=10
PASS  criterion.spawn_identity                     spawn attempts=10 all carry lane_id
...
PASS  rate.orphan                                  0/10 rate=0.0000 target <= 0.02
PASS  rate.skip_no_followup                        0/5 rate=0.0000 target <= 0.05
PASS  rate.spawn_failure                           0/10 rate=0.0000 target <= 0.3
SUMMARY pass=15 fail=0 unknown=0 overall=PASS rc=0
```

`rc=0`。

### 3. 真实迁移库（只读，不 seed）

```
/tmp/tts0r2-sess/bridge db migrate -db /tmp/tts0r2-sess/empty/bridge.db   # migrated ... schema: 18 (binary 18) status: ok, rc=0
./scripts/acceptance/task-tracking-s0-rates-20261223/run.sh --db /tmp/tts0r2-sess/empty/bridge.db --now-ms 1766400000000
PASS  db.schema                                    tables present at .../bridge.db
UNKNOWN rows.spawn_denominator                     no spawn attempts in window
UNKNOWN rows.skip_denominator                      no skipped tickets in window
UNKNOWN rows.spawn_failure_denominator             no started dispatches in window
...
UNKNOWN rate.orphan                                0/0 denominator=0 (missing source, not 0%)
UNKNOWN rate.skip_no_followup                      0/0 denominator=0 (missing source, not 0%)
UNKNOWN rate.spawn_failure                         0/0 denominator=0 (missing source, not 0%)
SUMMARY pass=6 fail=0 unknown=6 overall=FAIL rc=1
```

`rc=1`。本机没有带业务行的 `bridge.db`（`/work`、`/tmp` 搜索只有空迁移库），所以真实库现数诚实记为 **UNKNOWN**，不写成 0%。上节 fixture 现数来自真实 schema 行，不是日志猜测。

## 冒烟

- 模块：`scripts/acceptance/task-tracking-s0-rates-20261223`（真实 `cmd/bridge` 二进制、真实 `bridge db migrate`、真实统一 schema、真实只读 SQL）。
- 确切命令：见上 1/2/3。
- 结果原文（脱敏）：`--self-test` → `SUMMARY pass=11 fail=4 unknown=0 overall=FAIL rc=1`；`--target` → `SUMMARY pass=15 fail=0 unknown=0 overall=PASS rc=0`；空真实库 `--db` → `SUMMARY pass=6 fail=0 unknown=6 overall=FAIL rc=1`。
- 关键路径是真启动 CLI + 真建库 + 真 SQL 查询；单独 build/unit 不作为冒烟。
- 未改生产 Go 代码，因此无需重跑某个生产包测试；脚本自身 `python3 -m py_compile` → `COMPILE_OK`。

## 登记面清单

- **registry**：无。未新增生产命令、路由或指标注册项；这是 S0 验收包。
- **env**：无。`BRIDGE_BIN` 是既有测试 wrapper 约定，不是新运行时开关。
- **双写面**：无。测量恒以只读方式打开 DB；fixture 只写一次性 temp DB。
- **冲突面**：无。全部文件是 `scripts/acceptance/task-tracking-s0-rates-20261223/` 下的新文件加本报告；未改共享文件，也未触碰 S1 shadow 分支文件。
- **schema**：无。只读消费现有统一 schema（`lanes`、`lane_queue`、`lane_events`、`lane_inbox`、`sessions`、`dispatches`），不加迁移。

## 新问题

无。没有发现新的 blocker；本机无业务数据 DB 只影响“真实现数”的可得性，已按 UNKNOWN 记录，不影响口径。

## 自检

- 只推 `fix/task-tracking-s0-rates-r2-20261223`；未推 `main`/`beta`，未删分支，未部署。
- push 后 `git ls-remote origin refs/heads/fix/task-tracking-s0-rates-r2-20261223` 自核头。
- 未使用 `--no-filter`/`--unshallow`/`--find-object` 全量比对。

TASK-TRACKING-S0-RATES-R2-DONE
