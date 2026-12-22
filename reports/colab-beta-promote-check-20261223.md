# Colab beta promote check · colab-lab · 2026-12-23

- Lane / 分支：`fix/colab-beta-promote-check-20261223`
- 结算 marker：`COLAB-BETA-PROMOTE-CHECK-DONE`（只在最终结算提交末尾单独一行落）
- 性质：**只读核验 + 报告分支**。未改产品代码，未合/推 `main` 或 `beta`，未删任何分支，未部署；只推本 fix 支。
- 冻结目标：`beta=372384d65a499170db3867d06cc81f39f065f571`，`main=7fd7cee4e69fa1fe91daad43ffea5e8d73258c6a`
- 当前状态：**checkpoint**。Gate0、拓扑、提升三选一、冻结 SHA、定向测试与真冒烟已完成；整树 pytest 正在隔离 `wt-beta@372384d` 上真跑，结果待最终结算提交补入。

## 0. Gate0（正面核验）

| 检查 | 实测 | 结果 |
|---|---|---|
| 落租约宿主、非控制面 | 执行端 `hostname=79f708ac2154`；控制面为 `hcss-ecs-47d5`（`workspace_info.control_host`）。12-hex 主机名不单独作为沙箱证明，另以 workspace 映射（control `/home/collin/colab-lab` ↔ executor `/work/colab-lab`）交叉核对 | PASS（带上述口径） |
| `/work` 存在且目标仓为 git 仓 | `/work/colab-lab` 存在；`git rev-parse --show-toplevel` = `/work/colab-lab` | PASS |
| remote 经 `insteadOf` 指向 broker | 全局 rewrite：GitHub HTTPS/SSH、CNB HTTPS/SSH → `https://code.stickland.top/v1/cred/v1/git/git/...`；`origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`；无匿名直连 `github.com` 私仓 | PASS |
| 磁盘充足 | `df -h /work`：overlay 108G，已用 1.7G，可用 **107G**（>=20G） | PASS |
| 凭据 | 全程 capability broker；本报告/日志/提交不含凭据值 | PASS |
| 隔离 | 独立 clone `/work/colab-promotecheck-20261223`（唯一后缀，未用共享 checkout）；会话临时目录 `/tmp/colab-promotecheck-20261223`；`wt-beta` detached at `origin/beta=372384d`，`wt-report` 为本支 | PASS |

未使用 `--no-filter`/`--unshallow`/`--find-object`，未做批量 blob 比对；仅按需读取报告小段并运行验收命令。

## 1. 基线（`ls-remote`，只读）

```text
$ git ls-remote --heads origin 'refs/heads/main' 'refs/heads/beta' 'refs/heads/fix/colab-beta-promote-check*'
372384d65a499170db3867d06cc81f39f065f571	refs/heads/beta
8d151b612bb95a0272f4dbe2d82a3e7f92a1c956	refs/heads/fix/colab-beta-promote-check-20261221
a90659dc537df4de2027b00b1f38daf1aaf9b87b	refs/heads/fix/colab-beta-promote-check-20261222
7fd7cee4e69fa1fe91daad43ffea5e8d73258c6a	refs/heads/main
```

| 分支 | 头 | 说明 |
|---|---|---|
| `beta` | `372384d65a499170db3867d06cc81f39f065f571` | `docs(reports): merge batch 0418 (MERGE-COLAB-BATCH-0418-DONE)` |
| `main` | `7fd7cee4e69fa1fe91daad43ffea5e8d73258c6a` | `Merge pull request #19 from stickland1101/beta` |
| 本支 | 任务开始时不存在 | 从 `origin/main=7fd7cee` 新建，只推本支 |

## 2. 拓扑 / beta 领先数 / 最老未提

```text
$ git merge-base origin/main origin/beta
7fd7cee4e69fa1fe91daad43ffea5e8d73258c6a
$ git merge-base --is-ancestor origin/main origin/beta ; echo rc=$?
rc=0
$ git merge-base --is-ancestor origin/beta origin/main ; echo rc=$?
rc=1
$ git rev-list --left-right --count origin/main...origin/beta
0	12
$ git log --reverse --format='%h %ad %s' --date=short origin/beta ^origin/main | head -1
9f076a6 2026-12-22 fix(rotation): clear stale stagger bypass when rate limit drops floor top-up (RELAY-SUPPLY-THINNING-R2-DONE)
```

- **beta 领先 main：12 个提交；main 独有：0**。`main` 是 `beta` 的严格祖先，`beta -> main` 可 **fast-forward**。
- **最老未提提交：`9f076a6`**（2026-12-22，`RELAY-SUPPLY-THINNING-R2-DONE`）。
- 树：`main^{tree}=7aa35eaddf03490921a687d9347ccab88d9173e8`，`beta^{tree}=547bd6d7e5b5c37373b3adbdeb601c536c09aae8`（不等，确有内容）。
- 差异面：15 文件，+2601/−3；按目录 2 `harness`（`rotation.py`、`rotation_controller.py`）、5 `tests`、7 `reports`、1 `docs`。
- beta-only 提交内 marker：`RELAY-SUPPLY-THINNING-R2-DONE`、`COLAB-BETA-PROMOTE-PREP-DONE`、`MERGE-COLAB-BATCH-0303-DONE`、`CRED-TRAFFIC-S2-MIRROR-GATE-DONE`、`LEASE-SUPPLY-REFILL-CLOSURE-DONE`、`MERGE-COLAB-BATCH-0418-DONE`。

## 3. 提升三选一 + 冻结 SHA 口径

| 选项 | 判定 | 理由 |
|---|---|---|
| **整提（beta → main，fast-forward）** | **YES（推荐）** | `main` 是 `beta` 严格祖先，`0 12`，无冲突；整提保留 12 个提交、测试、报告与已合拓扑 |
| cherry-pick 单挑 | NO | 12 个提交含 4 个 merge 胶水提交；单挑会丢测试/报告与拓扑，增加冲突与漏改风险 |
| 作废 | NO | 含真实 rotation 修复 `9f076a6`、`23cfe2a` 及新增回归/冒烟，不是纯报告积压 |

**冻结 SHA 口径（仅本次核验）**：

- `beta = 372384d65a499170db3867d06cc81f39f065f571`
- `main = 7fd7cee4e69fa1fe91daad43ffea5e8d73258c6a`
- merge-base = `7fd7cee4e69fa1fe91daad43ffea5e8d73258c6a`（= main）
- beta 树 = `547bd6d7e5b5c37373b3adbdeb601c536c09aae8`
- 回滚点 = `main=7fd7cee4e69fa1fe91daad43ffea5e8d73258c6a`（本 lane 不改 main）
- 口径：冻结 SHA 只对上述两个头有效。`8136` merge 批（8120/8095/8127）在飞，`beta` 可能被推进；合并前必须重新 `ls-remote` 并重算 `main...beta`，不得把本报告结论套到新头。
- canary 判据（若整提触发部署）：先 1 台 canary，通过后最多 2–3 台，不全量；canary 上真启动进程 rc=0、连续 3 次重启成功、健康端点 200；至少 1 次真实 lease/rotation 或真实 CLI 关键路径（unit/build 不算），观察 30 分钟无新增 ERROR；任一项失败即回滚到 `7fd7cee`。
- 本 lane **不执行合并**；合并/PR 由主会话或 merge lane 完成，本报告只是“已结算待合”。

## 4. 验收（隔离 `wt-beta@372384d` 真跑）

### 4.1 定向回归

```text
$ cd /work/colab-promotecheck-20261223/wt-beta
$ TMPDIR=/tmp/colab-promotecheck-20261223/tmp PYTHONPYCACHEPREFIX=/tmp/colab-promotecheck-20261223/pycache \
  PYTHONPATH=.:harness python3 -m pytest -q -p no:cacheprovider \
  tests/test_rotation.py tests/test_rotation_controller.py tests/test_rotation_dual_lease.py \
  tests/test_rotation_executor_events.py tests/test_rotation_portfix.py tests/test_rotation_proxy_target.py \
  tests/test_rotation_reachability.py tests/test_rotation_tiers.py tests/test_supply_policy.py \
  tests/test_relay_supply_thinning_r2_20261223.py tests/test_lease_supply_refill_closure_20261223.py \
  tests/test_cred_traffic_s2_mirror_gate_20261223.py
4 failed, 493 passed, 8 subtests passed in 14.33s
TARGET_RC=1
```

4 条失败均在 `tests/test_cred_traffic_s2_mirror_gate_20261223.py`（`test_gate_mirror_freshness`、`test_gate_single_repo_isolation`、`test_gate_revocation_unreadable`、`test_gate_traffic_comparison`），原文：`Failed: S2 contract missing: harness/cred_mirror.py is not wired yet (ModuleNotFoundError: No module named 'cred_mirror')`。该测试由 beta-only 提交 `2ffee60` 引入，属 **fail-first 合同门**（配套 `docs/cred-traffic-s2-mirror-gate-20261223.md`），不是本 lane 改动导致的回归；红色如实保留，不洗成 PASS。

### 4.2 修改/相关模块真实冒烟（非仅 unit/build）

模块：`harness/rotation.py` + `harness/rotation_controller.py`（真启动 `RotationController.tick()`、临时部署目录真实落盘，不碰生产状态；输出账号已脱敏）。

| 脚本 | 确切命令 | rc / 关键原文 |
|---|---|---|
| relay supply thinning r2 | `cd wt-beta && PYTHONPATH=.:harness python3 tests/smoke_relay_supply_thinning_r2_20261223.py` | `SMOKE1_RC=0`；首行 `SMOKE_OK`；`actions=["Alert"]`；`alerts=["create_rate_limited"]`；`creates=[]`；`creates_last_hour=8/max_creates_per_hour=8`；`pool_state.serviceable=1/min_serving=2/gap=1/top_up_blocked="rate_limited"`；`plan_reason` 明说 rate limited 且不含“错峰放行” |
| lease supply refill closure | `cd wt-beta && PYTHONPATH=.:harness python3 tests/smoke_lease_supply_refill_closure_20261223.py` | `SMOKE2_RC=0`；首行 `SMOKE_OK`；`failure_backoff.bringup_backoff={"a":{"failures":1,"until":4000060.0}}`；`water_level_refill.create=[["c","colab-g","pool"]]`；`pool_state.gap=1/min_serving=2/serviceable=1/unreachable=1` |

### 4.3 只读 CLI 真跑

待最终提交补：在隔离树真跑只读 CLI（`harness/env_report.py`，输出仅写会话 `/tmp`），记录确切命令与脱敏 rc。

### 4.4 整树门（全量 pytest）

**进行中**：已后台启动

```text
$ TMPDIR=/tmp/colab-promotecheck-20261223/tmp PYTHONPYCACHEPREFIX=/tmp/colab-promotecheck-20261223/pycache \
  PYTHONPATH=.:harness python3 -m pytest -q -p no:cacheprovider -rf --durations=10 tests
# log: /tmp/colab-promotecheck-20261223/full-pytest.log
```

目标为 `wt-beta@372384d`。完成后在最终结算提交给出 passed/failed/skipped、rc、失败清单与红分类（对照任务提到的 `8116` 记 31 红口径；本报告只认本轮实测，不照抄旧数）。当前不把 partial 当完成。

## 5. 登记面清单（逐项）

| 登记面 | 本 lane 内容/位置 | 状态/理由 |
|---|---|---|
| registry | 无 | 纯核验/报告，不改 registry、不注册资源 |
| env | 无 | 不新增/修改环境变量或部署配置；仅测试进程使用会话级 `TMPDIR`/`PYTHONPYCACHEPREFIX` |
| 双写面（dual-write） | 无 | 无代码改动，不新增双写路径/开关 |
| 冲突面 | `8136` merge 批（8120/8095/8127）在飞，可能推进 `beta`；本 lane 只读冻结头、只新增独立报告、只推独立 fix 支；共享面仅 broker remote/只读远端头，无共享 checkout、无本地写冲突；`8136` 内部态本执行端不可见 → **UNKNOWN** | 无代码/工作区冲突面；不冒充已核对 8136 |
| schema | 无 | 不改数据结构/迁移/协议 |
| shadow | 无 | 无 shadow 代码改动；既有 shadow 出口不在本 lane 修改 |
| 推送/受保护分支 | 只推 `fix/colab-beta-promote-check-20261223` | 不推 `main`/`beta`，不删分支 |

## 6. 新问题与观察

- 新问题：**无**（截至 checkpoint）。已知红色：`test_cred_traffic_s2_mirror_gate_20261223.py` 4 条 fail-first 合同门因 `harness/cred_mirror.py` 未接线而红；属 beta 已有提交 `2ffee60` 的预期门，不是本 lane 引入，最终分类见 §4.4。
- `8136` merge 批在飞，`beta` 可能移动；本报告冻结 SHA 只对 `372384d`/`7fd7cee` 有效，合并前需重核。
- 生产部署/canary/现网状态本执行端不可见 → **UNKNOWN**。

## 7. 资源清单与 PLAN 欠账

| 资源/路径 | 用途 | 本次 |
|---|---|---|
| `/work/colab-lab` | Gate0 目标 git 仓 | 存在，PASS |
| broker remote + `insteadOf` | clone/fetch/推送本支 | 正常 |
| `/work/colab-promotecheck-20261223` | 隔离 clone + worktrees | 已建 |
| `wt-beta` / `wt-report` | beta 只读验收树 / 报告支 | 已建（beta detached at `372384d`） |
| `/tmp/colab-promotecheck-20261223` | 测试临时目录/日志/隔离 HOME | 已建 |
| docker / 生产部署 / canary | 镜像构建与现网验收 | UNKNOWN，本 lane 未部署 |

PLAN 欠账：
1. 整树 pytest 完成后补最终分类与总数（对照 `8116` 的 31 红口径，只认实测）。
2. `cred_mirror` fail-first 合同门仍红：需对应实现 lane 接线后转绿，或明确长期接受为已知红。
3. `8136` merge 批的内部元数据不可见（UNKNOWN），其推进 `beta` 后的提升判断需重算。
4. 合并/PR 与部署 canary 不在本 lane；本报告“已结算待合”。
