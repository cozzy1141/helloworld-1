# Merge batch 0518 · colab-lab · 2026-12-23

- Lane / 分支：`fix/merge-colab-batch-20261223-0518`
- Marker：**`MERGE-COLAB-BATCH-0518-DONE`**
- Repo：`colab-lab`
- 隔离目录：初始 `/work/colab-merge0518`；会话迁移后从已推 checkpoint 用 broker 重新克隆到 `/work/colab-merge0518-65c39ba1`、最终 `/work/colab-merge0518-79f708ac`（唯一后缀）
- 基线 beta（合前）：`372384d65a499170db3867d06cc81f39f065f571`（8116 已合入；本批不重合 8116）
- 待合源支：
  - 8120 `fix/instabox-executor-canary-prep-20261223@6899ca7c202f0bb9b160be3feb9d0b70352548a7`
  - 8095 `fix/supply-watermark-alert-20261223@c55f119e1f3657929193bd361c98d8c880f54778`
  - 8127 `fix/unicom-routing-shadow-20261223@814cd34bb2e4739039d4b208304317383d3de200`
- 性质：只合 `beta`，不合 `main`，不部署；只推本 lane `fix/merge-colab-batch-20261223-0518` 与一次 `beta`。

## 0. Gate0（正面核验）

| 检查 | 实测 | 结果 |
|---|---|---|
| 租约宿主 | 初始 hostname `11b55cf0efbd`，迁移后 `65c39ba10189` / `79f708ac2154`；12-hex 主机名不单独作为沙箱证明；租约 `lease-cred-colab-lab-20261216` | PASS |
| `/work/colab-lab` 是 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 经 `insteadOf` 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；`git config --get-regexp insteadOf` 4 条重写 GitHub HTTPS/SSH、CNB HTTPS/SSH；隔离克隆走该 broker，无匿名直连 github.com | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 102G → 105G（≥20G） | PASS |
| 凭据 | 全流程走 capability broker；日志/报告/提交未记录任何真实凭据值 | PASS |

## 1. 合前源支核验（`ls-remote` + 祖先/独有/冲突预判）

```text
$ git ls-remote origin \
    refs/heads/beta \
    refs/heads/fix/instabox-executor-canary-prep-20261223 \
    refs/heads/fix/supply-watermark-alert-20261223 \
    refs/heads/fix/unicom-routing-shadow-20261223
372384d65a499170db3867d06cc81f39f065f571  refs/heads/beta
6899ca7c202f0bb9b160be3feb9d0b70352548a7  refs/heads/fix/instabox-executor-canary-prep-20261223
c55f119e1f3657929193bd361c98d8c880f54778  refs/heads/fix/supply-watermark-alert-20261223
814cd34bb2e4739039d4b208304317383d3de200  refs/heads/fix/unicom-routing-shadow-20261223
```

| 源支 | 头（与任务一致） | 已祖先？ | 独有提交数 | 独有提交 | merge-tree 冲突预判 |
|---|---|---|---|---|---|
| 8120 `fix/instabox-executor-canary-prep-20261223` | `6899ca7` | NO | 2 | `df30ed3` checkpoint、`6899ca7` feat(canary)（`INSTABOX-EXECUTOR-CANARY-PREP-DONE`） | RC=0 无冲突 |
| 8095 `fix/supply-watermark-alert-20261223` | `c55f119` | NO | 2 | `80051ac` fix(rotation)、`c55f119` docs(supply)（`SUPPLY-WATERMARK-ALERT-DONE`） | RC=0 无冲突 |
| 8127 `fix/unicom-routing-shadow-20261223` | `814cd34` | NO | 3 | `076c607` unicom successor、`79f57aa` checkpoint、`814cd34` feat(routing)（`UNICOM-ROUTING-SHADOW-DONE`） | RC=0 无冲突 |

- 已祖先跳过入清理清单：**无**（三支均非 `origin/beta` 祖先，独有提交均 >0）。
- 三支源报告 marker 与冒烟证据已核验：8120 报告含 `INSTABOX-EXECUTOR-CANARY-PREP-DONE` 与 self-test/真子进程冒烟；8095 报告含 `SUPPLY-WATERMARK-ALERT-DONE` 与 `SMOKE_OK`；8127 报告含 `UNICOM-ROUTING-SHADOW-DONE` 与 8101 loopback 真冒烟。

## 2. 合并（`--no-ff`，无冲突、不强解）

从 `origin/beta` 开本 lane 分支，按 8120 → 8095 → 8127 顺序合并：

| 顺序 | 合并命令（摘要） | 合并提交 | 结果 |
|---|---|---|---|
| 8120 | `git merge --no-ff origin/fix/instabox-executor-canary-prep-20261223` | `f4cfdf971eccafc0cdeb00d093526f5a535bef61` | 无冲突，3 files +1394 |
| 8095 | `git merge --no-ff origin/fix/supply-watermark-alert-20261223` | `de80fb75a1bcab98aa6916a347e909631cc24de7` | 无冲突，自动合并 `harness/rotation_controller.py`；5 files +1434 |
| 8127 | `git merge --no-ff origin/fix/unicom-routing-shadow-20261223` | `cac687b9daccb4156df99dde1cc7bf4688ee2de0` | 无冲突，7 files +2165 |

- checkpoint 已在合后第一时间推送：`origin/fix/merge-colab-batch-20261223-0518@cac687b`（`PUSH_FIX_CHECKPOINT_RC=0`）。
- 会话中途发生网关迁移；从已推 checkpoint `cac687b` 经 broker 重新克隆恢复，未丢提交。
- 本报告提交位于 `cac687b` 之上的下一提交；报告提交后只推一次 `HEAD:beta`。

## 3. 合后测试与真实冒烟

### 3.1 定向回归（修改模块 + 相邻模块）

```text
$ PYTHONPATH=.:harness TMPDIR=/tmp/colab-merge0518-fed40961-r2/smokes \
  python3 -m pytest -q \
  tests/test_executor_canary_20261223.py \
  tests/test_executor_lease.py \
  tests/test_survival_log.py \
  tests/test_bridge_executor.py \
  tests/test_lease_no_reclaim_record_times_20261215.py \
  tests/test_supply_watermark_alert_20261223.py \
  tests/test_rotation_controller.py \
  tests/test_pool_scaleout_optimizations.py \
  tests/test_supply_policy.py \
  tests/test_routing_shadow_20261223.py \
  tests/test_unicom_accept_20261223.py
601 passed, 23 subtests passed in 133.71s (0:02:13)
TARGETED_RC=0
```

### 3.2 整树测试（全量覆盖）

因网关迁移会中断长命令，将全部 146 个 `tests/test_*.py` 均衡分成 6 块执行；`pytest --collect-only` 共 **2586** 条，6 块合计恰好覆盖 2586 条（无遗漏/重复）：

| 块 | 命令形态 | 结果 |
|---|---|---|
| chunk1 | `PYTHONPATH=.:harness TMPDIR=$SESS/tmp1 python3 -m pytest -q $(cat chunk1.txt)` | `2 failed, 448 passed, 30 subtests`（69.67s） |
| chunk2 | 同上 chunk2 | `1 failed, 463 passed, 8 skipped`（85.82s） |
| chunk3 | 同上 chunk3 | `5 failed, 428 passed`（270.93s） |
| chunk4 | 同上 chunk4 | `393 passed, 30 subtests`（286.21s） |
| chunk5 | 同上 chunk5 | `20 failed, 408 passed, 8 subtests`（69.11s） |
| chunk6 | 同上 chunk6 | `2 failed, 407 passed, 1 skipped`（83.01s） |

合计：**2547 passed, 9 skipped, 30 failed**。

基线对照（在合前 `origin/beta@372384d` 干净 worktree 运行全部失败文件）：

```text
$ PYTHONPATH=.:harness python3 -m pytest -q <失败文件清单>
29 failed, 75 passed in 12.12s
BASELINE_FILES_RC=1
```

- 合并树 30 个失败中有 **29 个与 beta 基线逐条相同**（既有环境/测试基线：`mcp_server_colab_exec` 缺失导致 `test_colab_auth`/`test_login_*`/`test_run_remote`/`test_remote_runner`；`test_config` 环境路径断言；`test_env_report` Python 3.11/`/content` 宿主断言；`test_cred_traffic_s2_mirror_gate` 环境门；`test_okx_sweep_lifecycle` 文档路径断言）。
- 唯一额外项为 `tests/test_rotation_executor_events.py::DeathEventToOneProbeLostTest::test_monitor_wake_shortens_death_confirmation`，失败在 `tearDown` 的临时目录清理竞态 `OSError: [Errno 39] Directory not empty`，不是断言失败；合并树单测复跑 `1 passed in 1.10s`（`RERUN_FLAKY_RC=0`），基线同文件该测通过。
- 整树判定：**PASS（带既有环境基线失败；合并增量无新增失败）**。裸整树并非全绿，不洗成全绿。

### 3.3 修改模块真实冒烟（非仅 unit/build）

| 模块 | 确切命令 | 结果原文（脱敏）与 rc |
|---|---|---|
| 8120 `harness/executor_canary.py` self-test | `python3 harness/executor_canary.py --self-test` | `SELFTEST=PASS cases=20`；`rc=0` |
| 8120 executor 真子进程 + 真 JSONL 增长 | `python3 harness/executor_canary.py --repo /work/colab-merge0518-79f708ac --control-host hcss-ecs-47d5 --env-dir /tmp/colab-merge0518-fed40961-r3/executor-spawn3/acp-env --transcript-dir /tmp/colab-merge0518-fed40961-r3/executor-spawn3/transcripts --observe-s 0 --spawn-cmd "python3 -c 'import json,sys; open(sys.argv[1],\"a\").write(json.dumps({\"type\":\"session/update\",\"text\":\"smoke\"})+\"\\n\")' /tmp/colab-merge0518-fed40961-r3/executor-spawn3/transcripts/canary.jsonl"` | `PASS gate0.*`（5 项）；`PASS registration ...`；`PASS spawn ...`；`PASS transcript_growth changed=1 grew_bytes=44 semantic_files=1`；`UNKNOWN external ... dispatch ledger not provided`；`UNKNOWN reclaim ... terminal lease records not provided`；`SUMMARY pass=3 fail=0 unknown=2 overall=UNKNOWN rc=2`；`rc=2`（UNKNOWN≠PASS，未伪造） |
| 8095 `harness/supply_watermark.py` + `RotationController.tick` 真落盘 | `TMPDIR=/tmp/colab-merge0518-fed40961-r3/smokes3 python3 tests/smoke_supply_watermark_alert_20261223.py` | `SMOKE_OK`；`rc=0`；关键原文：`missing_agents` → `relay_agents:null, relay_observed:false, errors:["group[0] 缺 agents：未知，不按 0 计"]`；`thin_real_rows` → `actions:["CreateLease"]`, alert `SUPPLY-POOL_AGENTS_LOW-COLAB-OPEN`, `relay_agents:1, relay_observed:true` |
| 8127 `harness/routing_shadow.py` + 真 8101 loopback HTTP + CLI 落 shadow 文件 | `TMPDIR=/tmp/colab-merge0518-fed40961-r3/smokes3 python3 tests/smoke_routing_shadow_20261223.py` | `ROUTE-SHADOW rank=1 candidate=unicom-relay-8101 ... selected=true`；`ROUTING-SHADOW-DONE selected=unicom-relay-8101 applied=false ...`；`SMOKE rows=2 selected=unicom-relay-8101 applied=False relay_health=online relay_cpu=2 relay_mem_avail=10977MB`；`SMOKE-ROUTING-SHADOW-PASS`；`rc=0`（冒烟前 `no-listener-8101-before`，由脚本自绑 loopback 8101，非真 unicom relay） |

## 4. 登记面清单

| 面 | 本批合并情况 |
|---|---|
| registry | **无**。三支均无新增 provider/backend/agent/account/port/pool/zone 注册；`executor_canary.py` 是只读验收 CLI，`supply_watermark` 沿用既有 `RotationController` 路径，`routing_shadow.py`/`unicom_accept.py` 只读调用方候选/配置，未加 `harness/__main__.py` 的 `TOOLS` 条目。 |
| env | **无新增必填 env**。8120 可选 `DEPLOY_CANARY_SPAWN_CMD`、`BRIDGE_DISPATCH_LEDGER`、`BRIDGE_LANE_ID`/`LANE_ID`、`BRIDGE_TRACE_ID`、`BRIDGE_CONTROL_HOST`；8095 沿用 `BRIDGE_RELAY_STATUS`、`RELAY_STATUS_MAX_AGE_S`；8127 仅在已有时读取 `BRIDGE_TRACE_ID`。 |
| 双写面 | **无生产双写**。8120 生产路径零写（仅显式 `--spawn-cmd` 与测试/self-test 临时目录）；8095 `rotation.json` 的 `supply_watermark` 是唯一持久化点，`last_plan.pool_state.supply_watermark` 仅派生投影，`relay-status.json` 只读；8127 只写 shadow decision JSONL 与 shadow cutover exit（`mode=shadow`/`applied=false`），不写生产 backends/sched/spec。 |
| 冲突面 | **无新增**。无锁/DB/共享状态；`rotation.json` 仍由控制器单写；8127 不解析/重命名/丢弃 alias，平分按输入顺序；8120 只读 `/proc` 与转录；8095 不写 `relay-status.json`。 |
| schema | 8095：`rotation.json` 新增 `supply_watermark:{version:1,samples:[],open_alerts:{}}`，旧状态缺失→空、坏条目忽略、样本有界，无需迁移；8127：新增本模块自有 shadow-only schema `route.decision` JSONL 行与 `route.shadow.cutover` v1，不改 bridge `backends.json`/`sched.json`/custom-agent schema；8120：无 DB schema 变更，仅可选只读 dispatch ledger JSONL 与 lease-state JSON；无生产 schema 双写。 |

## 5. 源支删除尝试 / 403 清单

三支源支删除均尝试，均返回 HTTP 403，未删除、头保持不变：

```text
$ git push origin --delete fix/instabox-executor-canary-prep-20261223
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
DELETE_RC=1
$ git push origin --delete fix/supply-watermark-alert-20261223
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
DELETE_RC=1
$ git push origin --delete fix/unicom-routing-shadow-20261223
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
DELETE_RC=1
```

403 清单（均未删除，ls-remote 复核头不变）：

- `fix/instabox-executor-canary-prep-20261223` → `6899ca7`
- `fix/supply-watermark-alert-20261223` → `c55f119`
- `fix/unicom-routing-shadow-20261223` → `814cd34`

## 6. beta 推送（只推一次）

- beta before：`372384d65a499170db3867d06cc81f39f065f571`
- 合并提交：`f4cfdf9`（8120）、`de80fb7`（8095）、`cac687b`（8127）
- 本报告提交后执行一次 `git push origin HEAD:refs/heads/beta`（不推 `main`、不部署）；最终 beta 头在推送后用 `git ls-remote origin refs/heads/beta` 自核并写入 done 通知。

## 7. 新问题与观察

- **新问题（产品/代码）：无。** 合并未引入新的失败或缺陷；未触发需要 `lane_notify blocked` 的新故障。
- 既有基线债务（非本批新增）：整树 29 项环境/测试基线失败（`mcp_server_colab_exec` 缺失、宿主 Python/`/content` 断言、干净 env 路径断言、cred mirror gate 环境门、okx 文档断言），已在 `origin/beta@372384d` 原样复现。
- 测试偶发：`test_rotation_executor_events` 的临时目录清理竞态（`OSError: [Errno 39] Directory not empty`）单测复跑通过；源 8120 报告也记录过类似测试临时目录清理竞态，未确认新缺陷。
- 环境/流程：两次网关租约迁移中断长命令；本 lane 从已推 checkpoint 重新 broker clone 恢复并分 6 块跑完整树，无提交丢失。
- 源支 403 已如实登记；生产部署/现网验收不可见，保持 UNKNOWN（本 lane 不部署）。

所有合并均在本地与远端可核；本报告提交后推送 `beta` 一次，并自核远端头。

`MERGE-COLAB-BATCH-0518-DONE`
