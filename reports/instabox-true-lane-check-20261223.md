# Instabox true-lane canary pre-check（单切面：免费额度 / 冷却 / relay 稳定性）

- lane：`fix/instabox-true-lane-check-20261223`
- marker：`INSTABOX-TRUE-LANE-CHECK-DONE`
- repo：`colab-lab`
- 隔离目录：`/work/colab-instaboxchk-20261223-47e41e87`（会话专属 `TMPDIR=/tmp/instabox-20261223-47e41e87/tmp`，未用共享 checkout）
- 状态：**CHECKPOINT（前置核进行中；PASS/FAIL/UNKNOWN 见下表）**

## 0. Gate0（正面条件）

| 条件 | 实际值 | 结论 |
| --- | --- | --- |
| 落租约宿主 | 执行端 `/work` 可写；`hostname=84c27942c464`；workspace_info `control_host=hcss-ecs-47d5`、`remote_root=/work/colab-lab` | 通过（12 位 hex 只作一项，不单独当沙箱证明） |
| `/work/colab-lab` 是 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | 通过 |
| remote 经 insteadOf 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`url.https://code.stickland.top/.../github/.insteadof https://github.com/`（另有 `git@github.com:`） | 通过 |
| 磁盘 | `df -h /work` → overlay 108G，可用 106G | 通过（≥20G） |
| 隔离 | 独立 clone `/work/colab-instaboxchk-20261223-47e41e87/repo`，`TMPDIR=/tmp/instabox-20261223-47e41e87/tmp` | 通过，未碰共享 checkout |
| 分支 | 从 broker clone 的 `main@7fd7cee` 新建本 fix 支 | 通过 |

## 1. 先核已结算 shadow（8120 / 8104）

| 项 | 证据 | 结论 |
| --- | --- | --- |
| 8104 provider-verify | `/work/bridge/reports/relay-hot-reload-backends-20261218.md`：relay 热加载 backends / 新 relay 端口，FAIL_TO_PASS 修前失败、修后 PASS，PASS_TO_PASS `go test ./internal/relay ./cmd/bridge ./internal/executor` 全 ok | 报告存在且自述已结算；本 lane 不重跑其 Go 分支 → 复现性 **UNKNOWN** |
| 8120 canary-prep | 本执行端未找到带 `8120` 的 lane 记录/报告（`rg` 只在无关 commit hash 命中） | **UNKNOWN**（不臆造映射） |

## 2. 单切面现状（免费额度 / 冷却 / relay 稳定性）

| 检查 | 证据 | 结论 |
| --- | --- | --- |
| 免费模型 relay 可用性 | 连续 3 次 `pi -p --no-session --no-tools --provider gptload --model subq-savant-1.4-free 'Reply with exactly: OK'`：`rc=0` ×3，耗时 4s / 2s / 7s，输出均 `OK`，无 429 | 短窗 **PASS**（3/3） |
| 免费额度错误/冷却触发 | 本执行端没有可用的 Colab/免费账号租约或生产 `rotation.json`；短窗未出现 429，不能证明冷却路径 | **UNKNOWN**（不伪造 PASS） |
| relay/凭据面健康 | `bridge cred doctor`：`mode=full ready=true`，7/7 env、helper+lease、gitconfig capability helper、broker insteadOf、无 staged PAT、无 static token env、`version 4c29f40`、`broker healthz HTTP 200`，`RC=0` | **PASS** |
| broker clone 稳定性 | 首次 HTTP/2 clone：`curl 92 HTTP/2 stream 7 was not closed cleanly: INTERNAL_ERROR` / `early EOF`，`rc=128`；`-c http.version=HTTP/1.1` 重试一次成功 | 观察到一次 **FAIL**、重试 **PASS**（relay 抖动；非匿名直连，凭据只走 broker） |
| 本地调度可见性 | `bridge sched status` → `RC=0`，`leases live: 0`，`colab: enabled=true require_lease=true`；无生产租约 | **UNKNOWN**（生产状态不可见） |

## 3. 冒烟节（已跑的原文，脱敏）

模块/入口：`bridge cred doctor`（真实 CLI，凭据面/relay broker）。

```text
$ bridge cred doctor
bridge 4c29f40 credential plane mode=full (ready=true)
  [ok  ] env        7/7 keys
  [ok  ] broker     healthz HTTP 200
RC=0
```

模块/入口：`pi` 免费模型 relay（真实子进程，3 次）。

```text
$ pi -p --no-session --no-tools --provider gptload --model subq-savant-1.4-free 'Reply with exactly: OK'
call 1: rc=0 elapsed=4s out=OK
call 2: rc=0 elapsed=2s out=OK
call 3: rc=0 elapsed=7s out=OK
```

模块/入口：`git clone` 经 broker（真实网络路径）。

```text
attempt HTTP/2: rc=128  error: RPC failed; curl 92 HTTP/2 stream 7 was not closed cleanly: INTERNAL_ERROR (err 2)
attempt HTTP/1.1: CLONE_OK  head=7fd7cee  origin=https://code.stickland.top/.../colab-lab.git
```

## 4. 登记面清单

| 面 | 位置/形态 | 本轮结论 |
| --- | --- | --- |
| registry / lane 记录 | 统一 DB `lanes` / `lane_evaluations` / `lane_inbox`（本执行端无 bridge.db） | 不可见 → UNKNOWN；本 lane 只写 lane_notify inbox |
| env | `BRIDGE_CRED_*`（7 键）、`BRIDGE_TASK_ID`、`BRIDGE_TRACE_ID` | `bridge cred doctor` 7/7 ok；未打印任何值 |
| 双写面 | lane queue legacy SQLite ↔ 统一 DB（`BRIDGE_DB_WRITE`/`DUAL_WRITE`） | 本执行端未启用统一 DB；本轮用会话专属 lane-queue.db 冒烟 |
| 冲突面 | relay 端口 / policy 目录 / 账号 cooldown 状态 | 生产不可见；本轮不写生产 |
| schema | lane-queue schema、inbox 事件字段（`branch`/`commit`/`marker`） | 未改 schema；done 事件按字段校验 |

## 5. 新问题

- 观察 1：broker clone 首次 HTTP/2 流被对端 INTERNAL_ERROR 关闭，需 HTTP/1.1 重试。属 relay 抖动，未阻塞本 lane；建议 relay 侧排查 HTTP/2 cleartext/流关闭。
- 观察 2：8120 lane 记录在本执行端不可见，无法先核；需要 lane DB/inbox 才可复核。

## 6. 下一步（本 lane 内）

1. 用真实 `bridge laneq` CLI（会话专属 DB）做一次 429→退避→成功 / 断连→unknown 的单切面冒烟。
2. 跑相关 in-repo 回归（scheduler cooldown / provider status / relay policy）。
3. 补最终 PASS/FAIL/UNKNOWN 表并推分支结算。
