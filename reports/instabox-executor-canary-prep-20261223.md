# INSTABOX-EXECUTOR-CANARY-PREP-20261223：executor 真 lane canary fail-first 验收准备

- 任务/分支：`fix/instabox-executor-canary-prep-20261223`
- 隔离目录：`/work/colab-instaboxcanary-5e2064ce`（trace/租约后缀 `5e2064ce`；本会话专属 clone）
- 前置：`ecdad53` `docs(reports): instabox provider verify successor (pure report; head/marker and canary gaps)`，位于 `origin/fix/instabox-provider-verify-successor-20261223`；本支直接以 `ecdad53` 为父（successor@ecdad53）
- 基线：`origin/main = 7fd7cee4e69fa1fe91daad43ffea5e8d73258c6a`（`ecdad53` 的父提交）
- 标志：`INSTABOX-EXECUTOR-CANARY-PREP-DONE`
- 性质：新增只读验收 CLI、fail-first 测试与报告。不部署、不改生产配置/DB、不申请付费计划、不合 `main`/`beta`、不删分支。
- 结论：**fail-first 验收与测试 PASS；现网 host-executor witness 为 registration/spawn/转录增长 PASS，external UNKNOWN，reclaim FAIL（1 个孤儿 ACP env 文件）→ 整体 FAIL（rc=1）**。本报告不把 shadow 或本地替代品报成真 lane PASS。

## 0. Gate0 正面核

| 条件 | 实测 | 结论 |
| --- | --- | --- |
| 落租约宿主 | `hostname` → `da625bbbfe5f`；`workspace_info.control_host=hcss-ecs-47d5`，`remote_home=/tmp`，`/home/collin → /work` | 通过（主机名不等于控制面；12 位 hex 不单独当沙箱证明） |
| `/work` 与 git 仓 | `/work` 存在；`/work/colab-lab` 是 git 工作区；本会话独立 clone `/work/colab-instaboxcanary-5e2064ce` | 通过 |
| remote 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git` | 通过 |
| `insteadOf` | 4 条：`https://github.com/`、`git@github.com:`、`https://cnb.cool/`、`git@cnb.cool:` → `code.stickland.top` broker（仓库级配置；本机不支持 `git config --global`） | 通过；未匿名直连 github.com 私仓 |
| `df` | `/work` overlay 108G，可用约 105GiB（远超 20G） | 通过 |
| 凭据 | clone/push 全走 capability broker；未读取、回显或提交任何 key/token | 通过 |
| 隔离 | 独立 clone，唯一后缀 `5e2064ce`；未共享 `/work/colab-lab` checkout | 通过 |
| shallow | 本 clone 为 shallow；未使用 `--unshallow` / `--no-filter` / `--find-object` 做全量比对 | 如实记录 |

## 1. 前置 head / marker 核验（successor@ecdad53）

```text
$ git log -1 --oneline ecdad53
ecdad53 docs(reports): instabox provider verify successor (pure report; head/marker and canary gaps)
$ git show --stat --oneline ecdad53
 .../instabox-provider-verify-successor-20261223.md | 190 +++++++++++++++++++++
$ git grep -n 'INSTABOX-PROVIDER-VERIFY-SUCCESSOR-DONE' ecdad53 -- reports
reports/instabox-provider-verify-successor-20261223.md:190:...
```

| 核验项 | 结果 | 判定 |
| --- | --- | --- |
| 前置提交 | `ecdad53` 存在，父为 `origin/main 7fd7cee` | PASS（对象可核） |
| 前置分支 | `origin/fix/instabox-provider-verify-successor-20261223` 指向 `ecdad53` | PASS（head 可核） |
| 前置 marker | 报告正文第 190 行有 `INSTABOX-PROVIDER-VERIFY-SUCCESSOR-DONE`；这是报告文本，不是一个已合并 ref | 如实记录，不当作远端合并凭据 |
| 前置结论 | 仓内无 instabox provider 实现、8075 端点或 instabox 专用凭据；前置核验与真 lane canary 均为 UNKNOWN | 继承，不推翻 |
| 本支关系 | 本支父提交即 `ecdad53`；不依赖前置是否已合入 `beta`/`main` | successor 链可核 |

> 本支只补 executor canary 的**验收准备**，不补 instabox adapter/8075/凭据；那些仍是前置报告列出的缺口。

## 2. 验收设计：五段、三态、fail-first

新增 `harness/executor_canary.py`（只读）与 `tests/test_executor_canary_20261223.py`。

| 段 | 正证据（PASS） | FAIL / UNKNOWN 口径 |
| --- | --- | --- |
| `registration` | 活的 `bridge serve` 进程带 `-connect` relay URL、`-name` 后端名，且 `/proc/<pid>` 的 fd/inode 对上一条 ESTABLISHED 非 loopback TCP 连接 | 缺 connect/name → FAIL；socket 表不可读 → UNKNOWN；无已建立远端连接 → FAIL；无 serve 进程 → UNKNOWN |
| `spawn` | serve 的后代中有非 zombie 活进程 | 只有 zombie → FAIL；无后代 → UNKNOWN（空闲或不可观测，不当 0） |
| `external` | 后代 argv 里有唯一的 `acp-env .../acp-<id>.env` 外部会话身份；若给 dispatch ledger，则过滤后有非占位 `external_id` | 重复/无真实 ACP id → FAIL；无 ledger → UNKNOWN；ledger 有行但无 real external_id → FAIL |
| `transcript_growth` | JSONL 字节增长且新增行可解析为语义事件（`session/update`、`tool_call`、`turn_end` 等） | 只增 placeholder/heartbeat → FAIL；根目录缺失 → UNKNOWN；被动窗口无增长 → UNKNOWN；配置了 spawn 命令却无增长 → FAIL |
| `reclaim` | `acp-*.env` 无孤儿、serve 后代无 zombie、每个终态租约都有 `reclaimed_at` + `reclaim_reason` | 孤儿 env/zombie/终态缺字段 → FAIL；无终态租约或未提供 state → UNKNOWN |

判定规则：

- `UNKNOWN != PASS`；缺数据不按 0 处理，不用推测补 PASS。
- 每个 judge 先喂坏证据（必须 FAIL/UNKNOWN），再喂好证据（必须 PASS）；`--self-test` 共 20 例。
- 只读 `/proc`、文件**名**与 JSONL 大小；`acp-*.env` 只列名，绝不打开内容（可能含凭据）。
- 不使用 `deploy_canary_gate.py` 的 shadow 结果，也没有任何 shadow 输出被写进本报告。

## 3. 现网形态实跑（host-executor witness）

命令：

```bash
python3 harness/executor_canary.py \
  --repo /work/colab-instaboxcanary-5e2064ce \
  --control-host hcss-ecs-47d5 --observe-s 3
```

输出（`rc=1`，最终一次）：

```text
PASS    gate0.host                   hostname=da625bbbfe5f
PASS    gate0.repo                   /work/colab-instaboxcanary-5e2064ce
PASS    gate0.broker                 origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
PASS    gate0.insteadof              broker rewrite present
PASS    gate0.disk                   free=104.73GiB min=20.00GiB
MODE host-executor-witness (no shadow substitution; UNKNOWN != PASS)
PASS    registration                 serve pid=6402 name=colab-f connect=wss://colab.uglycat.cc/v1/tunnel/register remote_sockets=1 children=43
PASS    spawn                        live_descendants=43 zombies=0 pids=7117,9825,11845,13475,15045,16834,57450,87222
UNKNOWN external                     acp_ids=7; dispatch ledger not provided
PASS    transcript_growth            changed=2 grew_bytes=26215 semantic_files=2
FAIL    reclaim                      orphan_acp_env=1; terminal lease records not provided; zombies=0
SUMMARY pass=3 fail=1 unknown=1 overall=FAIL rc=1
```

| 段 | 实跑 | 说明 |
| --- | --- | --- |
| `registration` | **PASS** | `serve` 是活的，`-connect`/`-name` 齐全，且有一条已建立远端 socket。这是执行端 witness，不是 relay 侧注册回执；没有回执就不额外宣称。 |
| `spawn` | **PASS** | 43 个活后代、0 zombie。证明 serve 确实派生进程，不是 in-process 假象。 |
| `external` | **UNKNOWN** | 7 个唯一 ACP staging id 可见，但没有 dispatch ledger 的 `external_id`。ACP id 与 dispatch external_id 是不同 id 空间，不互相推断。 |
| `transcript_growth` | **PASS** | 3 秒窗口内 2 个 JSONL 文件共增长 26215 字节，且有语义事件。注意这是宿主 executor 的被动窗口，不是定向 canary；早先一次窗口无增长时为 UNKNOWN，不把波动写成稳定结论。 |
| `reclaim` | **FAIL** | `zombies=0`，但 `/tmp/.acp-env/acp-2cd16b6b.env` 无任何活进程引用（详见 §6）；无终态租约记录，session/idle/lease 回收仍不可验。 |
| 总判定 | **FAIL** | FAIL 优先于 UNKNOWN；同时仍有 UNKNOWN，不能写成 canary PASS。 |

真 canary 派发状态：**UNKNOWN**。本执行端没有可核的 canary dispatch receipt/台账；本节只是宿主 executor 的现场 witness。

## 4. 冒烟（真启动 / 真调用）

| # | 命令 | 结果 |
| --- | --- | --- |
| 1 | `python3 -m pytest -q tests/test_executor_canary_20261223.py` | **15 passed** |
| 2 | `python3 harness/executor_canary.py --self-test` | **SELFTEST=PASS cases=20**，`rc=0` |
| 3 | §3 live 命令 | overall **FAIL**，`rc=1`（registration/spawn/transcript PASS；external UNKNOWN；reclaim FAIL） |
| 4 | spawn + 转录增长 smoke（下） | `transcript_growth` **PASS** `changed=1 grew_bytes=44 semantic_files=1`；overall **FAIL**，`rc=1`（reclaim 孤儿 env） |
| 5 | `python3 -m pytest -q tests/test_executor_lease.py tests/test_survival_log.py tests/test_bridge_executor.py tests/test_lease_no_reclaim_record_times_20261215.py` | **251 passed, 23 subtests passed** |

第 4 条是真子进程 + 真 JSONL 写入（临时目录），只证明探针链路，不是真 lane：

```bash
tmp=$(mktemp -d /tmp/executor-canary-spawn-XXXXXX)
python3 harness/executor_canary.py \
  --repo /work/colab-instaboxcanary-5e2064ce --control-host hcss-ecs-47d5 \
  --transcript-dir "$tmp" --observe-s 0 \
  --spawn-cmd "python3 -c 'import json,sys; open(sys.argv[1],\"a\").write(json.dumps({\"type\":\"session/update\",\"text\":\"smoke\"})+\"\\n\")' $tmp/canary.jsonl"
```

关键输出：

```text
PASS    registration                 ...
PASS    spawn                        ...
UNKNOWN external                     acp_ids=7; dispatch ledger not provided
PASS    transcript_growth            changed=1 grew_bytes=44 semantic_files=1
FAIL    reclaim                      orphan_acp_env=1; terminal lease records not provided; zombies=0
SUMMARY pass=3 fail=1 unknown=1 overall=FAIL rc=1
```

冒烟注记：第 5 条第一次运行时出现一次 `OSError: [Errno 39] Directory not empty`（`test_bootstrap_spawns_workspace_sync` 的临时目录清理竞态）；该单测单独复跑通过，四个文件全量复跑也 251 passed。未归因于本 lane 改动；若再次出现应按测试清理竞态单独排查。

## 5. 登记面清单

| 面 | 本 lane 情况 |
| --- | --- |
| registry | **无新增注册**。没有新 provider/backend/agent 注册，没有 daemon 接线；CLI 只读进程表。 |
| env | **不新增必填 env**。可选：`DEPLOY_CANARY_SPAWN_CMD`、`BRIDGE_DISPATCH_LEDGER`、`BRIDGE_LANE_ID`/`LANE_ID`、`BRIDGE_TRACE_ID`、`BRIDGE_CONTROL_HOST`。只读 `/tmp/.acp-env/acp-*.env` 的**文件名**，从不读内容。 |
| 双写面 | **无**。生产路径零写：不写 backends/sched/spec/state/DB；只有 `--spawn-cmd`（操作者显式给出）与测试/self-test 的临时目录会写。 |
| 冲突面 | **无**。无锁、无 DB、无共享状态；`--self-test` 用独立临时目录，live 只读 `/proc` 与转录。 |
| schema | **无 DB schema 变更**。可选只读输入：dispatch ledger JSONL 行含 `external_id`（可带 `lane_id`/`trace_id`，或嵌套 `data`）；lease state JSON 的 `leases`/`records` 行含 `status`、`reclaimed_at`、`reclaim_reason`。 |
| 理由 | 这是验收工具，不是运行时数据面；不登记任何生产对象。 |

## 6. 新问题

- **新的生产缺陷：无。** 本 lane 没有发现需要 `lane_notify blocked` 的新故障。
- 保持 UNKNOWN 的缺口（不是新缺陷，也不当 0）：
  1. 执行端看不到 dispatch ledger，`external_id` 无法与本次执行对账；
  2. 执行端没有终态 lease state，session/idle/lease 回收不可验；
  3. 被动 3 秒窗口无转录增长，不能证明也不能否定 canary 转录；
  4. instabox adapter/8075/专用凭据仍缺（前置报告 §2/§6，本支未改）。
- 实现中的一个误报已修正：宽泛的 `acp-.*\.env` 会把无关 argv 里的 `acp-remote.env.example` 当成外部 id；现改为严格的 `acp-env .../acp-<id>.env` 调用匹配，并有测试锁定。
- 冒烟中的一次临时目录清理竞态见 §4 注记；复跑通过，未确认是新问题。

## 7. 结算

- 本支只推 `fix/instabox-executor-canary-prep-20261223`；checkpoint `df30ed3` 已推。最终头在推送后用 `git ls-remote origin refs/heads/fix/instabox-executor-canary-prep-20261223` 自核，并写入 done 通知。
- 未直推 `main`/`beta`，未删分支，未部署，未申请付费计划。
- 合并状态：**未合并，待合**；按任务约定合并后才算完成。
- PLAN 欠账：
  1. 由控制面提供 dispatch ledger 与终态 lease state，把 `external`/`reclaim` 从 UNKNOWN 变为可判；
  2. 真 canary 派发后用本 CLI 重跑并保留 PASS/FAIL/UNKNOWN 原始输出；
  3. instabox adapter/端点/凭据（前置 lane 欠账）；
  4. 本支报告与代码合并。

`INSTABOX-EXECUTOR-CANARY-PREP-DONE`
