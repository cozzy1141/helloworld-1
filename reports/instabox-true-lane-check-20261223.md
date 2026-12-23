# Instabox true-lane canary pre-check（单切面：免费额度 / 冷却 / relay 稳定性）

- lane：`fix/instabox-true-lane-check-20261223`
- marker：`INSTABOX-TRUE-LANE-CHECK-DONE`
- repo：`colab-lab`
- 隔离目录：`/work/colab-instaboxchk-20261223-47e41e87`（会话专属 `TMPDIR=/tmp/instabox-20261223-47e41e87/tmp`，未用共享 checkout）
- 结论：本切面可复现部分 **PASS**；真实免费账号额度/冷却与生产 30min 验收 **UNKNOWN**（本执行端不可见，不伪造 PASS）。本 lane 已结算，等 keeper 合入。

## 0. Gate0（正面条件）

| 条件 | 实际值 | 结论 |
| --- | --- | --- |
| 落租约宿主 | 执行端 `/work` 可写；`hostname=84c27942c464`；workspace_info `control_host=hcss-ecs-47d5`、`remote_root=/work/colab-lab` | **PASS**（12 位 hex 只作一项，不单独当沙箱证明） |
| `/work/colab-lab` 是 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | **PASS** |
| remote 经 insteadOf 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`url.https://code.stickland.top/.../github/.insteadof https://github.com/`（另有 `git@github.com:`） | **PASS** |
| 磁盘 | `df -h /work` → overlay 108G，可用 106G | **PASS**（≥20G） |
| 隔离 | 独立 clone `/work/colab-instaboxchk-20261223-47e41e87/repo`；`TMPDIR=/tmp/instabox-20261223-47e41e87/tmp` | **PASS**，未碰共享 checkout |
| 分支 | 从 broker clone 的 `main@7fd7cee` 新建本 fix 支 | **PASS** |

## 1. 先核已结算 shadow（8120 / 8104）

| 项 | 证据 | 结论 |
| --- | --- | --- |
| 8104 | 本执行端可定位记录：`/work/bridge/reports/relay-hot-reload-backends-20261218.md`（relay 热加载 backends/新 relay 端口；FAIL_TO_PASS 修前失败、修后 PASS；`go test ./internal/relay ./cmd/bridge ./internal/executor` 全 ok） | 报告存在且自述已结算；本 lane 不重跑其 Go 分支 → 复现性 **UNKNOWN** |
| 8120 | 本执行端未找到带 `8120` 的 lane 记录/报告（`rg '\b8120\b'` 只命中无关 commit hash） | **UNKNOWN**（不臆造映射） |

## 2. 单切面 PASS / FAIL / UNKNOWN

| 检查 | 证据 | 结论 |
| --- | --- | --- |
| 真 lane 429（免费额度/限流）→ 退避 → 成功 | `bridge laneq` 真 CLI + 真 SQLite + 本地 HTTP 夹具：ticket `canary-free-429` 第一次 429 `Retry-After: 1`，状态 `queued`、`attempts=1`、`next_attempt_at_ms` 在未来；1.5s 后重试 200 → `dispatched`、`attempts=2`、`external_id=ext-a`；服务端共 2 次请求，无重复派发 | **PASS** |
| 真 lane relay 503（结果未知）→ `unknown` 且不自动重试 | ticket `canary-relay-503` 收到 503 → `state=unknown`、`attempts=1`、`last_error=unknown: ... http 503`；后续 tick 不再派发，服务端仅 1 次请求 | **PASS** |
| 免费模型 relay 短窗稳定性 | 连续 3 次 `pi -p ... --model subq-savant-1.4-free`：`rc=0` ×3，4s / 2s / 7s，输出均 `OK`，无 429 | **PASS（短窗 3/3）** |
| 真实免费账号额度/冷却触发 | 本执行端无 Colab/免费账号租约或生产 `rotation.json`；短窗未出现 429，不能证明冷却路径 | **UNKNOWN** |
| relay / 凭据面健康 | `bridge cred doctor`：`mode=full ready=true`、7/7 env、helper+lease、gitconfig capability helper、broker insteadOf、无 staged PAT、无 static token env、`version 4c29f40`、`broker healthz HTTP 200`，`RC=0` | **PASS** |
| broker clone relay 稳定性 | 首次 HTTP/2 clone：`curl 92 HTTP/2 stream 7 was not closed cleanly: INTERNAL_ERROR`、`early EOF`、`rc=128`；`-c http.version=HTTP/1.1` 重试一次成功（`CLONE_OK`，head `7fd7cee`） | 一次 **FAIL**，重试 **PASS**（relay 抖动；非匿名直连，凭据只走 broker） |
| 生产台数 / 30min 验收 | `bridge sched status`：`RC=0`、`leases live: 0`、`colab: enabled=true require_lease=true`；无生产租约与只读状态 | **UNKNOWN** |

## 3. 相关回归（确切命令 + rc）

```text
$ PYTHONPATH=.:harness python3 -m pytest -q tests/test_scheduler.py tests/test_rotation.py \
    tests/test_colab_migration_cooldown_20261218.py tests/test_colab_provider_status_20261216.py \
    tests/test_provider_status_tracking.py
162 passed, 8 subtests passed in 11.75s
rc=0

$ PYTHONPATH=.:harness python3 -m pytest -q tests/test_rotation_controller.py \
    tests/test_rotation_proxy_target.py tests/test_colab_proxy.py
248 passed in 38.19s
rc=0
```

## 4. 冒烟节（模块 / 确切命令 / 结果原文脱敏 rc）

模块：`bridge laneq`（真实二进制 `4c29f40`）的派发状态机，经真实 HTTP 派发端点与本会话专属 SQLite；脚本 `tests/smoke_laneq_free_cooldown_relay_20261223.py`。

命令：

```bash
TMPDIR=/tmp/instabox-20261223-47e41e87/tmp \
BRIDGE_STATE_DIR=/tmp/instabox-20261223-47e41e87/tmp/state \
python3 tests/smoke_laneq_free_cooldown_relay_20261223.py
```

结果原文（脱敏，dummy token 不落盘；rc 为真实子进程返回码）：

```text
REPO_SMOKE_RC=0
requests: {"canary-free-429": 2, "canary-relay-503": 1}
after_tick1 canary-free-429: state=queued attempts=1 last_error="attempt 1/3: http 429 (retry after 1s)" next_attempt_at_ms=<future>
after_tick1 canary-relay-503: state=queued attempts=0
after_tick3 canary-free-429: state=dispatched attempts=2 external_id=ext-a
after_tick3 canary-relay-503: state=unknown attempts=1 last_error="unknown: lanequeue: dispatch outcome unknown: http 503"
assertions: all true (429 退避、重试成功、503 unknown、不自动重试、无重复派发)
tick rc: tick1=1 (requeued=1) tick2=1 (dispatched=1 failed=1) tick3=0
```

说明：tick 的 `rc=1` 是 `serve -once` 在出现 requeue/unknown 错误时的真实返回；整脚本 `rc=0` 表示全部断言成立。同一脚本连续跑 2 次均 `rc=0`、断言全 true。

## 5. 登记面清单

| 面 | 位置/形态 | 本轮结论 |
| --- | --- | --- |
| registry / lane 记录 | 统一 DB `lanes` / `lane_evaluations` / `lane_inbox` | 本执行端无 bridge.db → **UNKNOWN**；本 lane 只写 lane_notify inbox |
| env | `BRIDGE_CRED_*`（7 键）、`BRIDGE_TASK_ID`、`BRIDGE_TRACE_ID` | `bridge cred doctor` 7/7 ok；报告/日志未打印任何值 |
| 双写面 | lane queue legacy SQLite ↔ 统一 DB（`BRIDGE_DB_WRITE`/`DUAL_WRITE`） | 本执行端未启用统一 DB；冒烟用会话专属 `lane-queue.db` |
| 冲突面 | relay 端口 / policy 目录 / 账号 `cooldown_until` / inflight 预留 | 生产不可见，本轮不写生产；本地冒烟隔离 `HOME` 避免旧 inflight 预留占槽 |
| schema | lane-queue schema、inbox 事件字段（`branch`/`commit`/`marker`） | 未改 schema；done 事件按字段校验 |

## 6. 新问题

1. **broker clone 的 HTTP/2 流被对端关闭**：首次 clone `curl 92 HTTP/2 stream 7 was not closed cleanly: INTERNAL_ERROR`、`early EOF`、`rc=128`；HTTP/1.1 重试成功。现象/证据见 §2；影响是 clone 需重试；建议 relay 侧排查 HTTP/2 流关闭。已 `lane_notify`（milestone）。
2. **8120 lane 记录不可见**：无 lane DB/inbox，无法先核；影响是 shadow 复现性只能标 UNKNOWN；建议提供 lane DB 或 inbox 归档。

## 7. 护栏与结算

只推 `fix/instabox-true-lane-check-20261223`；未直推 main/beta；未删分支；未做控制面构建/部署/重启；未整读大文件或 reports；未用 `--no-filter`/`--unshallow`/`--find-object` 全量比对；未匿名直连 github.com 私仓；凭据只走 capability broker，日志/报告/提交不含凭据值。未付费、未绑卡。

结算状态：**已结算待合（merge 后才算完成；beta/main merge 由 keeper 队列）**。

`INSTABOX-TRUE-LANE-CHECK-DONE`
