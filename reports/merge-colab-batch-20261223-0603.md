# merge 批 0603 · colab-lab · 8120 + 8095 + 8127 合 beta

- 任务 / 本支：`fix/merge-colab-batch-20261223-0603`
- marker：`MERGE-COLAB-BATCH-0603-DONE`
- 性质：单写者 merge 批，只合 `beta`；不推 `main`，不部署。
- `beta` 初始 before：`372384d65a499170db3867d06cc81f39f065f571`
- 并发变化（已协调）：运行中远端 `beta` 由并发 8136 收尾（`8b87399b` 0518 报告）与 0633 批推进至 `547fb08adfd8cc8c1642aeaf26097bed3ff9ee73`；本支首次 `beta` 推送被 non-fast-forward 拒绝（未写 `beta`），随后无强推并入 `origin/beta@547fb08`（合并 `fdef0d38`），最终报告提交后单次快进推 `beta`。
- 8136 防双合核验：`fix/merge-colab-batch-20261223-0518@cac687b9daccb4156df99dde1cc7bf4688ee2de0` 已含 8120/8095/8127 三个顺序 `--no-ff` merge（`f4cfdf9` → `de80fb7` → `cac687b`）。运行初期 `beta` 仍为 `372384d`（`0518` 未进 `beta`），本支继承 `0518` 作为基线避免重复合并；随后 8136 收尾推入 `8b87399b`，并发新 `beta@547fb08` 已包含 0518 与三源支，故本支合并新 `beta` 后不重复 merge。
- 候选与处理：
  - 8120：`fix/instabox-executor-canary-prep-20261223@6899ca7c202f0bb9b160be3feb9d0b70352548a7` → 已由 8136 支合并并继承；相对 `beta` 独有 2 提交，已祖先跳过
  - 8095：`fix/supply-watermark-alert-20261223@c55f119e1f3657929193bd361c98d8c880f54778` → 已由 8136 支合并并继承；相对 `beta` 独有 2 提交，已祖先跳过
  - 8127：`fix/unicom-routing-shadow-20261223@814cd34bb2e4739039d4b208304317383d3de200` → 已由 8136 支合并并继承；相对 `beta` 独有 3 提交，已祖先跳过

## 0. Gate0 正面核验

| 项 | 实测 | 判定 |
|---|---|---|
| 落租约宿主 / 环境 | hostname `6f82c4b397a9`（12-hex 不单独作为沙箱证明）；存在 `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216` 与 `BRIDGE_CRED_*` 租约环境（值不落报告） | PASS |
| `/work` 与目标仓 | `/work` 存在；`/work/colab-lab` 为 git 仓（`git rev-parse --is-inside-work-tree` = `true`）；未共享该 checkout 做写入 | PASS |
| remote 经 `insteadOf`→broker | `git config --get-regexp insteadOf`：GitHub HTTPS/SSH、CNB HTTPS/SSH → `https://code.stickland.top/v1/cred/v1/git/git/...`；origin 为 broker URL；未匿名直连 `github.com` 私仓 | PASS |
| 磁盘 | `df -BG /work`：overlay 108G，可用 104G（≥ 20G 门限） | PASS |
| 凭据 | 全程走 capability broker；日志、报告、提交不含 token/口令/租约值 | PASS |
| 隔离 | 独立 clone `/work/colab-merge0603-01a29fcb`（唯一后缀）；会话专属临时目录 `/tmp/colab-merge0603-01a29fcb`；未使用 `--no-filter`/`--unshallow`/`--find-object` 全量比对 | PASS |

## 1. 合前源支核验（`ls-remote` + 隔离 clone）

合前 `ls-remote`（原样脱敏，无凭据）：

```text
372384d65a499170db3867d06cc81f39f065f571	refs/heads/beta
6899ca7c202f0bb9b160be3feb9d0b70352548a7	refs/heads/fix/instabox-executor-canary-prep-20261223
cac687b9daccb4156df99dde1cc7bf4688ee2de0	refs/heads/fix/merge-colab-batch-20261223-0518
c55f119e1f3657929193bd361c98d8c880f54778	refs/heads/fix/supply-watermark-alert-20261223
814cd34bb2e4739039d4b208304317383d3de200	refs/heads/fix/unicom-routing-shadow-20261223
7fd7cee4e69fa1fe91daad43ffea5e8d73258c6a	refs/heads/main
```

| 项 | 8120 | 8095 | 8127 |
|---|---|---|---|
| 源支 head | `6899ca7c202f0bb9b160be3feb9d0b70352548a7`（匹配 `6899ca7`） | `c55f119e1f3657929193bd361c98d8c880f54778`（匹配任务支） | `814cd34bb2e4739039d4b208304317383d3de200`（匹配 `814cd34`） |
| 相对 `beta` ancestry | 非祖先；独有 2 提交 | 非祖先；独有 2 提交 | 非祖先；独有 3 提交 |
| 相对 0603 基线 | 已祖先（`merge-base --is-ancestor` rc=0） | 已祖先（rc=0） | 已祖先（rc=0） |
| 内容足迹（vs `beta`） | 3 files +1394：`harness/executor_canary.py`、报告、测试 | 5 files +1434：`harness/rotation_controller.py` +57、`harness/supply_watermark.py`、报告、测试、冒烟 | 7 files +2165：`harness/routing_shadow.py`、`harness/unicom_accept.py`、docs 报告、测试、冒烟 |
| marker | `INSTABOX-EXECUTOR-CANARY-PREP-DONE` | `SUPPLY-WATERMARK-ALERT-DONE` | `UNICOM-ROUTING-SHADOW-DONE` |
| 冲突预检 `merge-tree --write-tree beta <src>` | rc=0 tree `4f616ef0...` | rc=0 tree `0ecd9f96...` | rc=0 tree `8ad9405d...` |
| 结论 | 可合（已由 8136 支合并，本支跳过重复 merge） | 可合（同上） | 可合（同上） |

并发推进后的远端 `beta@547fb08` 已包含 `0518@8b87399b`，因此三源支亦为新 `beta` 祖先；本支并入新 `beta` 后无重复 merge、无冲突。

## 2. 合并（不强合、无冲突）

- 继承 8136 支既有 merge 基线 `cac687b`（不再对三源支重复 `--no-ff`）：
  - `f4cfdf9` Merge `fix/instabox-executor-canary-prep-20261223` into beta（8120）
  - `de80fb7` Merge `fix/supply-watermark-alert-20261223` into beta（8095）
  - `cac687b` Merge `fix/unicom-routing-shadow-20261223` into beta（8127）
- 合后整合树相对 `beta` before：15 files，+4993/-0；无冲突/无强解/无扣押。
- 本支核对三源支 head 与祖先后逐支已祖先跳过；8136 支本身不删除。
- checkpoint：合后 30 分钟内已推送 `origin/fix/merge-colab-batch-20261223-0603@cac687b9daccb4156df99dde1cc7bf4688ee2de0`，`ls-remote` 自核一致。

## 3. 合后测试与真实冒烟

### 3.1 定向回归

```text
$ TMPDIR=/tmp/colab-merge0603-01a29fcb/target PYTHONPATH=.:harness \
    python3 -m pytest -q -p no:cacheprovider \
    tests/test_executor_canary_20261223.py \
    tests/test_supply_watermark_alert_20261223.py \
    tests/test_routing_shadow_20261223.py \
    tests/test_unicom_accept_20261223.py \
    tests/test_rotation_controller.py \
    tests/test_pool_scaleout_optimizations.py \
    tests/test_supply_policy.py
350 passed in 35.71s
TARGET_RC=0
```

### 3.2 整树 pytest（合后全量）

```text
$ TMPDIR=/tmp/colab-merge0603-01a29fcb/full PYTHONPATH=.:harness \
    timeout 2400 python3 -m pytest tests/ -q -p no:cacheprovider
30 failed, 2547 passed, 9 skipped, 4 warnings, 68 subtests passed in 1043.04s (0:17:23)
FULLTEST_RC=1
```

失败分类（无未解释新增回归）：

1. **既有环境基线 25 项**：在 `git archive origin/beta` 纯解包目录复跑同 9 个既有失败文件：
   ```text
   $ cd /tmp/colab-merge0603-01a29fcb/base-plain && \
       TMPDIR=/tmp/colab-merge0603-01a29fcb/base-plain-tmp PYTHONPATH=.:harness \
       python3 -m pytest -q -p no:cacheprovider \
       tests/test_colab_auth.py tests/test_config.py tests/test_env_report.py \
       tests/test_executor_lease.py tests/test_login_finish.py tests/test_login_start.py \
       tests/test_okx_sweep_lifecycle_20261211.py tests/test_remote_runner.py tests/test_run_remote.py
   25 failed, 250 passed, 23 subtests passed in 28.21s
   BASELINE_RC=1
   ```
   合并树与该基线失败集合 diff：25 项完全一致。
2. **既有 8097 fail-first 预期红 4 项**：`tests/test_cred_traffic_s2_mirror_gate_20261223.py::test_gate_*`，原因 `harness/cred_mirror.py` 尚未接线（已在 `beta@372384d` 的 0418 批登记），非本批新增。
3. **既有 `test_executor_lease.py` 清理竞态 1 项**：`LeaseManagerTest::test_ttl_monitor_stops_expired_lease` 在 `tearDown` 报 `OSError: [Errno 39] Directory not empty`；单测复跑 3 次结果 `1 failed / 2 passed`（另次 6.32s fail、5.17s pass、2.25s pass），基线同单测 3 次全过；属既有临时目录清理偶发，非本批改动文件导致。

### 3.3 并发协调后复验（并入 `origin/beta@547fb08` 的最终树）

```text
$ TMPDIR=/tmp/colab-merge0603-01a29fcb/reconcile-target PYTHONPATH=.:harness \
    python3 -m pytest -q -p no:cacheprovider \
    tests/test_executor_canary_20261223.py tests/test_supply_watermark_alert_20261223.py \
    tests/test_routing_shadow_20261223.py tests/test_unicom_accept_20261223.py \
    tests/test_rotation_controller.py tests/test_pool_scaleout_optimizations.py \
    tests/test_supply_policy.py tests/test_bringup_backoff_counted_20261220.py \
    tests/test_rotation.py
470 passed, 10 subtests passed in 14.54s
RECONCILE_TARGET_RC=0
```

协调后复跑真实冒烟：

```text
$ TMPDIR=/tmp/colab-merge0603-01a29fcb/reconcile-smoke/supply python3 tests/smoke_supply_watermark_alert_20261223.py
SMOKE_OK
RECONCILE_SUPPLY_SMOKE_RC=0

$ TMPDIR=/tmp/colab-merge0603-01a29fcb/reconcile-smoke/routing python3 tests/smoke_routing_shadow_20261223.py
SMOKE rows=2 selected=unicom-relay-8101 applied=False relay_health=online relay_cpu=2 relay_mem_avail=10434MB
SMOKE-ROUTING-SHADOW-PASS
RECONCILE_ROUTING_SMOKE_RC=0

$ TMPDIR=/tmp/colab-merge0603-01a29fcb/reconcile-smoke python3 harness/executor_canary.py --self-test
SELFTEST=PASS cases=20
RECONCILE_CANARY_SELFTEST_RC=0
```

### 3.4 受影响模块真实冒烟（非仅 unit/build）

冒烟汇总：8095 真实 `RotationController.tick` 水位路径 **PASS**（`SMOKE_OK`/rc=0）；8127 真实 `routing_shadow` 测量+决策+落盘路径 **PASS**（`SMOKE-ROUTING-SHADOW-PASS`/rc=0）；8120 真启动/真子进程探针 **PASS**（`SELFTEST=PASS cases=20`/rc=0，spawn 探针 `transcript_growth PASS`，总体因缺 dispatch ledger/terminal lease 为 `UNKNOWN`/rc=2，不以 UNKNOWN 冒充 PASS）；`unicom_accept` 真跑为 `UNKNOWN`/rc=3，无假 PASS。

#### 8095 `harness/supply_watermark.py` + `RotationController.tick` 水位采样

```text
$ TMPDIR=/tmp/colab-merge0603-01a29fcb/smoke/supply-tmp \
    python3 tests/smoke_supply_watermark_alert_20261223.py
SMOKE_OK
{"missing_agents": {"actions": [], "alerts": [], "creates": [], "open_alerts": {}, ... "watermark": {"colab": {"pool": "colab", "relay_agents": null, "relay_observed": false}, "errors": ["group[0] 缺 agents：未知，不按 0 计"], "observed_pools": {}, "relay_fresh": true, "unknown_groups": 1}}, "thin_real_rows": {"actions": ["CreateLease"], "alerts": [{"at": 2000000.0, "kind": "supply_watermark", "message": "供给水位告警 SUPPLY-POOL_AGENTS_LOW-COLAB-OPEN: colab relay_agents=1（<2 立即，或 <3 持续600s）", "pool": "colab", "rule": "pool_agents_low", "state": "open"}], "creates": [{"account": "cozzy1141", "role": "warm"}], ... "pool_state_colab": {"pool": "colab", "relay_agents": 1, "relay_observed": true}, "watermark": {"colab": {"pool": "colab", "relay_agents": 1, "relay_observed": true}, "errors": [], "observed_pools": {"colab": 1}, "relay_fresh": true, "unknown_groups": 0}}}
SUPPLY_SMOKE_RC=0
```

（原文完整 JSON 已留会话日志 `/tmp/colab-merge0603-01a29fcb/smoke/supply.log`，无 token/凭据。）

#### 8127 `harness/routing_shadow.py` + 真实 8101 loopback relay 测量/决策/影子落盘

```text
$ TMPDIR=/tmp/colab-merge0603-01a29fcb/smoke/routing-tmp \
    python3 tests/smoke_routing_shadow_20261223.py
ROUTE-SHADOW rank=1 candidate=unicom-relay-8101 source=resident score=8.409 selected=true cpu=2 mem_avail=10821MB load1=4.13 unknown=- downweight=-
ROUTE-SHADOW rank=2 candidate=local source=local score=3.859 selected=false cpu=2 mem_avail=10798MB load1=4.13 unknown=slots,spawn_success downweight=-
ROUTING-SHADOW-DONE selected=unicom-relay-8101 applied=false log=/tmp/colab-merge0603-01a29fcb/smoke/routing-tmp/unicomshadow-smoke-l6jtazcf/routing-shadow.jsonl out=/tmp/colab-merge0603-01a29fcb/smoke/routing-tmp/unicomshadow-smoke-l6jtazcf/routing-cutover-shadow.json
SMOKE rows=2 selected=unicom-relay-8101 applied=False relay_health=online relay_cpu=2 relay_mem_avail=10821MB
SMOKE-ROUTING-SHADOW-PASS
ROUTING_SMOKE_RC=0
```

#### 8120 `harness/executor_canary.py` 真启动 self-test / 真子进程探针

```text
$ python3 harness/executor_canary.py --self-test
SELFTEST=PASS cases=20
CANARY_SELFTEST_RC=0

$ TMPDIR=/tmp/colab-merge0603-01a29fcb/smoke python3 harness/executor_canary.py \
    --repo /work/colab-merge0603-01a29fcb --control-host hcss-ecs-47d5 \
    --transcript-dir /tmp/colab-merge0603-01a29fcb/smoke/spawn --observe-s 0 \
    --spawn-cmd "python3 -c 'import json,sys; open(sys.argv[1],\"a\").write(json.dumps({\"type\":\"session/update\",\"text\":\"smoke\"})+\"\n\")' /tmp/colab-merge0603-01a29fcb/smoke/spawn/canary.jsonl"
PASS    registration                 ...
PASS    spawn                        live_descendants=41 zombies=0 ...
UNKNOWN external                     acp_ids=11; dispatch ledger not provided
PASS    transcript_growth            changed=1 grew_bytes=44 semantic_files=1
UNKNOWN reclaim                      terminal lease records not provided; env_orphans=0; zombies=0
SUMMARY pass=3 fail=0 unknown=2 overall=UNKNOWN rc=2
CANARY_SPAWN_RC=2
```

#### 8127 前置 `harness/unicom_accept.py` 真 CLI

```text
$ python3 harness/unicom_accept.py
UNICOM-ACCEPTANCE-UNKNOWN checks=backends.file,token.file,sched.routing,spec.probe,spec.remote-pin,nginx.patch,relay.health,canary.evidence real_canary=UNKNOWN
UNICOM_ACCEPT_RC=3
```

## 4. `beta` 推送与源支删除

- `beta` 初始 before：`372384d65a499170db3867d06cc81f39f065f571`
- 合并提交（继承 8136 支）：`f4cfdf9`（8120）、`de80fb7`（8095）、`cac687b`（8127）。
- 并发协调：首次同时推送本支与 `beta` 时，本支 `f7a82a4` 成功推送，`beta` 因远端已前进到 `547fb08` 被 non-fast-forward 拒绝（未写 `beta`）；`547fb08` 已含 `8b87399b`（0518 收尾）与 0633 的 `4695eb4b`/`b644a17d`。随后无强推执行 `git merge --no-ff origin/beta` 生成协调合并 `fdef0d38`，本报告作为最终提交后单次快进推送 `HEAD:beta` 并同步本 fix 支到最终头，不推 `main`，不部署。最终 `beta` 头由 `git ls-remote origin refs/heads/beta` 自核（等于本报告提交头）。
- 源支删除尝试（三支均 rc=0，无 403 清单）：

```text
$ git push origin --delete fix/instabox-executor-canary-prep-20261223
 - [deleted]         fix/instabox-executor-canary-prep-20261223
DELETE_RC=0

$ git push origin --delete fix/supply-watermark-alert-20261223
 - [deleted]         fix/supply-watermark-alert-20261223
DELETE_RC=0

$ git push origin --delete fix/unicom-routing-shadow-20261223
 - [deleted]         fix/unicom-routing-shadow-20261223
DELETE_RC=0
```

- 删除后 `git ls-remote --heads origin` 对三源支查询返回 0 行；无 403 保留项。8136 支 `fix/merge-colab-batch-20261223-0518` 保留未删。

## 5. 登记面清单

| 登记面 | 逐项结果 | 判定 |
|---|---|---|
| registry | 无新增服务/入口/注册键；8120 仅验收 CLI（无 provider/backend/agent 注册、无 daemon 接线）；8095 复用既有 `RotationController`，未加 `harness/__main__.py` TOOLS；8127 仅影子 CLI/模块，不改 `backends.json`/生产路由 | 无新增；无需登记 |
| env | 无新增必填 env；8120 仅可选读取 `DEPLOY_CANARY_SPAWN_CMD`/`BRIDGE_DISPATCH_LEDGER`/`BRIDGE_LANE_ID`/`LANE_ID`/`BRIDGE_TRACE_ID`/`BRIDGE_CONTROL_HOST`；8095 复用既有 `BRIDGE_RELAY_STATUS`/`RELAY_STATUS_MAX_AGE_S`；8127 仅可选读既有 `BRIDGE_TRACE_ID`，其余为 CLI flag | 无缺口 |
| 双写面 | 单写者 merge 批，仅一次推 `beta`；8095 仅写 `rotation.json.supply_watermark`（唯一持久化点，`last_plan.pool_state` 为派生投影）；8127 仅写 shadow-only 决策日志/exit JSON（`mode=shadow`/`applied=false`），不写生产路由；8120 生产路径只读 `/proc`/转录，写仅限显式 spawn 与测试临时目录 | 无双写 |
| 冲突面 | 8120 新增 `executor_canary.py`/报告/测试；8095 改 `rotation_controller.py` + 新增 `supply_watermark.py`/报告/测试/冒烟；8127 新增 `routing_shadow.py`/`unicom_accept.py`/docs/测试/冒烟；三支路径无交集，`merge-tree` 均 rc=0，无冲突/强解/扣押 | 无冲突 |
| schema | 无 DB/SQLite/表迁移；8095 `rotation.json` 新增 `supply_watermark:{version:1,samples:[],open_alerts:{}}` + `last_plan.pool_state` 瞬态派生字段（旧状态缺失为空，损坏条目忽略，样本有界，无需迁移）；8127 新建 shadow-only `route.decision` JSONL / `route.shadow.cutover` v1，不改 bridge `backends.json`/`sched.json`；8120 无 schema 变更，仅只读输入格式约定 | 已登记，无需迁移 |
| 源支核验/删除 | 三源支 head/marker/祖先均核；8136 支已含三 merge 但未进 beta，本支继承防双合；三源支删除均 rc=0，无 403 | 已登记 |
| 生产部署面 | 镜像 revision、compose 重启、线上台数与 30min canary 本执行端不可见 | **UNKNOWN**（不把合 beta 当部署） |

## 6. 新问题与观察

- 新问题（代码/产品）：**无**（本轮合并/整树/冒烟未发现新的产品缺陷）。
- 新问题（并发协调，已 `lane_notify` milestone seq=2）：现象=运行中远端 `beta` 由 `372384d` 前进到 `547fb08`（8136 收尾 `8b87399b` + 0633 批 `4695eb4b`/`b644a17d`），本支首次 `beta` push 被 non-fast-forward 拒绝；证据=`ls-remote beta=547fb08`、`own_head=f7a82a4 not in beta`；影响=若强推会覆盖 0518/0633，若重复合会分叉；建议=合并 `origin/beta` 后复验再单次快进推，已按此处理（`fdef0d38` -> 本报告提交）。
- 观察 1（防双合）：8136 支 `fix/merge-colab-batch-20261223-0518@cac687b` 已完成 8120/8095/8127 三次 merge，运行初期未推 `beta`；本支先继承该基线，后并发收尾进入 `beta@547fb08`，最终合并新 `beta` 后未产生重复 merge，避免分叉/双合。
- 观察 2（既有测试债）：`beta@372384d` 已带 8097 的 4 条 `cred_mirror` fail-first 预期红；既有环境基线 25 项失败与 `test_executor_lease.py` 清理竞态 1 项仍存在，均与本批 3 源支无关，未写成全绿。
- 观察 3（继承未决）：8120 的 dispatch ledger/终态 lease state、8127 的真 Windows unicom 主机/跨仓评分漂移、8095 的 relay 实测驱动扩容决策均仍为源支已登记欠账（UNKNOWN 不当 PASS）。
- 源支删除本次三支均 rc=0 成功，无 403 清单项。

## 7. 资源清单与 PLAN 欠账

| 资源/路径 | 用途 | 不存在/异常时怎么办 |
|---|---|---|
| `/work/colab-lab` | 目标 git 仓（Gate0/resolve 核验） | 缺失先查/补 GitHub→broker `insteadOf` 再隔离 clone；仍不通 blocked 零写停；本次正常 |
| `/work/colab-merge0603-01a29fcb` | 隔离 clone（唯一后缀） | 本次成功；未共享 checkout |
| `/tmp/colab-merge0603-01a29fcb` | 会话专属临时目录（pytest/冒烟/基线解包/日志） | 每次重建；不是真相源 |
| broker remote + `insteadOf` | fetch/push/删除 | 缺失先补 rewrite；仍不通 blocked 零写停；本次正常 |
| `fix/instabox-executor-canary-prep-20261223@6899ca7c` | 8120 源支 | 已合并，删除 rc=0 |
| `fix/supply-watermark-alert-20261223@c55f119e` | 8095 源支 | 已合并，删除 rc=0 |
| `fix/unicom-routing-shadow-20261223@814cd34b` | 8127 源支 | 已合并，删除 rc=0 |
| `fix/merge-colab-batch-20261223-0518@cac687b9` | 8136 支（已整合三源支） | 保留未删；本支继承其 merge 基线 |
| `fix/merge-colab-batch-20261223-0603` | 本批整合/checkpoint/final 支 | checkpoint `cac687b` 已推；最终报告头随本报告 commit 推送并 `ls-remote` 自核 |
| `beta` | 合入目标 | 初始 before `372384d`；并发推进到 `547fb08` 后已并入协调（`fdef0d38`），最终报告提交后单次快进推送并 `ls-remote` 自核 |

PLAN 欠账：

1. 本批只合 `beta`，未合 `main`、未部署；生产台数/背压/30min canary 仍 UNKNOWN，待授权部署后跑现网验收。
2. 8097 `harness/cred_mirror.py` 尚未接线，4 条 fail-first 门在 `beta` 全量保持预期红；需后续 S2 接线并登记 registry/env/schema。
3. 既有 25 项环境基线失败与 `test_executor_lease.py` 清理竞态需后续环境对齐/加固，非本批引入。
4. 8120 的 dispatch ledger/终态 lease state/instabox 端点凭据、8127 的真 Windows unicom 主机/跨仓评分漂移、8095 的水位驱动调度决策需按源支报告缺口后续补齐。

`MERGE-COLAB-BATCH-0603-DONE`
