# SNT-3 哨兵接线 · 合入报告（串行 main-writer lane）

> lane：`lab` 合入任务（本轮 colab-lab 唯一写 main 者）
> 合入分支：`merge/snt3-wiring-20261205`（新建，基线 = 合入前主头）
> 状态：进行中（见末行 marker）

## seg0 · 起点自证（Gate0）

### 0.1 显式远端 + 凭据自证

- **显式远端**（禁止从租约文件推断）：
  `https://github.com/stickland1101/colab-lab.git`
- 凭据可达：`~/.config/git/credentials`（0600，可读，未打印明文）；
  `~/.git-credentials` 不存在，按「任一可达」规则以 `~/.config/git/credentials` 为准。
- `mkdir -p ~/.config/git` 后自证：

```
$ GIT_TERMINAL_PROMPT=0 git -c credential.helper="store --file=$HOME/.config/git/credentials" \
    ls-remote https://github.com/stickland1101/colab-lab.git HEAD
168c5a9ccf3224051d6981b0954d0c4151f4f26a	HEAD
rc=0
```

### 0.2 克隆后三头回读（实测，非推断）

| 头 | 实测 SHA | 预期 | 结论 |
|----|----------|------|------|
| `main` | `168c5a9ccf3224051d6981b0954d0c4151f4f26a` | `168c5a9` | **一致，基线未前移** |
| `feat/snt3-wiring-20261205` | `231986bdfce61cddcf1e0e40241c6db472fd6e23` | `231986bd` | **一致（SNT3-WIRING-DONE）** |
| `merge/snt3-wiring-20261205` | 远端原本不存在 → 本 lane 新建 | 新建 | 本块首推后回读（见 0.4） |

### 0.3 预定 rebase 点 / 回滚点 / 旧分支处理

- **预定 rebase 点**：`feat/snt3-wiring-20261205 @231986bd` rebase 到
  `main @168c5a9c`（即本合入分支起点）。原分支 `feat` 分支自身**不改写**，
  rebase 产物只落在 `merge/snt3-wiring-20261205`。
- **回滚点（合入前主头）**：`168c5a9ccf3224051d6981b0954d0c4151f4f26a`
  —— 合入后的第一父链必须含此提交，回滚即 `git reset --hard 168c5a9c`。
- **旧分支 `snt3-merge-20261205 @390f0a0` 不作合入基线**：仅为合入预演骨架，
  落后 main 82 个提交；本次以 main 直出的 `merge/snt3-wiring-20261205` 为准。

### 0.4 启用门保持关闭（本 lane 声明）

本合入**不触碰**启用门逻辑，逐项结论待终稿复核，声明先行：

1. `floor.include_leased_pools` 保持关闭，本合入不改该开关与其读取逻辑；
2. `evaluate_supply` 默认 `enabled=False` 不变；
3. 储备不计入 floor 的既有语义不变；
4. 接线只写 shadow/生存日志：不扣预算、不进全局计数、不建租约。

### 0.5 本轮约束

- 只动接线相关文件与报告；不改 rotation/supply 策略语义；不改 SNT-2/SNT-4 实现文件。
- Docker/GHCR 由监督执行：本 lane 不打包、不部署、不本地构建镜像；
  终稿注明待监督拉 GHCR 镜像。
- 分块提交、逐块推送并回读远端头；末行 marker 为物理最后一行。

## seg1 · rebase 至现 main（冲突逐项）

**rebase 形态**：`feat/snt3-wiring-20261205 @231986bd` rebase 到 `main @168c5a9c`
（原 merge-base `1e662f9d`；`feat` 分支自身不改写，产物只落合入分支）。6 提交全部重放，
**2 处冲突**，均在 import 块：

| # | 文件 | 冲突性质 | 解决方式 |
|---|------|----------|----------|
| 1 | `harness/kaggle_lease.py` | 文本重叠、语义正交：main 侧 SNT-1 在 `import config` 后加 `import survival_log`，feat 侧接线加 `import sentinel`，同一插入点 | 双侧保留：`import sentinel` / `import survival_log`（字典序） |
| 2 | `harness/modelscope_lease.py` | 同上（同一插入点，SNT-1 vs 接线 import） | 同上，双侧保留 |

**自动合并区（无冲突）的语义保留核查**（Kaggle 供给代码重叠风险专项）：

- main 侧 SNT-1 埋点全在位：kaggle `register_start/death/queued/running/active/alive/draining/successor`，
  modelscope `register_start/wake/death/active/alive/queued/draining/successor`；
- feat 侧哨兵接线全在位：`_sentinel_marker/_apply_sentinel/_settle_lost_sentinel/_sentinel_slot`、
  `kaggle_sentinel_mode`、`not rec.get("skip_drain")` 排空守卫、`_drain_exempt_ids` + MarkDraining 守卫；
- main 侧 Kaggle 供给改动未被覆盖：`DEFAULT_REGISTER_TIMEOUT_S/QUEUE_TIMEOUT_S/CLAIM_TTL_S = 7200`、
  后继补位 `any → all`（单槽退役后整账号仍可补位）—— 两者与接线文件面重叠但改动点不重叠，均实测在位。

**rebase 前后 SHA 映射**（`1e662f9..feat` → `main..rebase`）：

| 旧 | 新 | 提交 |
|----|----|------|
| `cbfe52d` | `202c6ea` | docs: add snt3 wiring lane checkpoint |
| `4906e8c` | `fc95194` | feat: wire sentinel policy into kaggle lease ticks |
| `9ea8e4a` | `ffa9c38` | feat: wire record mode into modelscope lease events |
| `73f01b5` | `91a5bfd` | checkpoint: report skeleton + push-chain proof |
| `e6dbb8d` | `a04798b` | feat: colab drain-exempt recognized by rotation plan |
| `231986b` | `3ec8298` | docs: finalize bilateral reconciliation report |
| — | `440f9c8` | **fix: V3 调和（去旁路文件，见 seg2）** |

**冲突解决后定向自证**（rebase 产物）：

```
env PYTHONPATH=harness python3 -m pytest -q --tb=short -p no:cacheprovider \
  tests/test_sentinel.py tests/test_kaggle_lease.py tests/test_modelscope_lease.py \
  tests/test_rotation.py tests/test_rotation_controller.py
315 passed in 24.26s
```

## seg2 · V3 调和落点（3219 V3 PARTIAL 项，逐项核查）

**核查范围**：`git diff 1e662f9..origin/feat/snt3-wiring-20261205` 中全部带
`sentinel.`/日志写入的新增行（接线引入的所有事件记录路径）。

| # | 接线点（文件:函数） | 核查证据 | 结论 |
|---|--------------------|----------|------|
| 1 | `harness/modelscope_lease.py:ModelscopeLeaseController._record_sentinel_event` | 原实现调 `sentinel.regime_event(None,"record",…)` / `sentinel.record_event(None,event=…)`；`sentinel.record_event` 在 `path=None` 时按 `COLAB_LAB_SENTINEL_EVENT_LOG` 写**旁路 JSONL**，该 env 未设时事件**静默丢弃** | **旁路 → 已改**：直调 `survival_log.record("modelscope", account, lease_id, name, data, ts=now)` |
| 2 | 事件名映射（同一函数） | `regime` → `SENTINEL_EVENT_REGIME`，`data={regime:"record", mode, pi_version, sentinel:true}`；`lost` → `SENTINEL_EVENT_LOST`，`data={cause:"sentinel_lost", lost:true, successor_needed:false, mode, pi_version, sentinel:true}` | 沿用 SNT-1 `event`/`data{}` 契约；**不用** `EVENT_DEATH`，因 `_retire(lost=True)` 已写 death 行，避免死亡计数重复 |
| 3 | `modelscope_lease.py:ModelscopeLeaseController._settle_lost_sentinel` | record 模式置 `successor_needed=False` 后调 `_record_sentinel_event(rec, marker, "lost", now)` | 随 #1 统一走 `survival_log.record`（覆盖 wake_exhausted/budget_exhausted/wake_failed/platform_*/register_timeout 共 6 条死亡路径） |
| 4 | `modelscope_lease.py:ModelscopeLeaseController.start_lease` | 起租处调 `_record_sentinel_event(rec, marker, "regime", now)` | 随 #1 统一走 `survival_log.record` |
| 5 | `harness/kaggle_lease.py:KaggleLeaseController._apply_sentinel / _settle_lost_sentinel / _sentinel_slot / kaggle_sentinel_mode` | 核查：**无任何日志写入**（只改 rec 内存字段 + `store.upsert`）；Kaggle 事件已由 main SNT-1 埋点经 `survival_log.record` 发出（register_start/death/queued/running/active/alive/draining/successor，行号见 grep 自证） | **本就统一入口**，不改 |
| 6 | `harness/rotation.py:_drain_exempt_ids / _plan_rotation` 守卫；`harness/rotation_controller.py:_lease_views` | 纯决策/只读回字段（`sentinel/skip_drain`），无日志写入 | **无旁路**，不改 |
| 7 | `harness/sentinel.py:record_event / regime_event` | 保留给离线单测；`grep -rn "record_event\|regime_event" --include=*.py harness/` → 生产代码 **0 调用点**（仅本模块定义 + modelscope docstring 注释）；docstring 已标注 legacy、生产接线点不得再用 | 不新造并行通道 |

**空 marker 语义不变（本次未触碰）**：改动只换事件落盘通道；
`normalize_marker` / `is_sentinel` / `drain_exempt` / `marker_lease` 行为未改。
空或缺 marker ⇒ `_sentinel_row()` 返回 `None` ⇒ 不产生任何事件行 ⇒ 与接线前逐字等价。

**定向自证**（V3 后）：

```
env PYTHONPATH=harness python3 -m pytest -q -p no:cacheprovider \
  tests/test_modelscope_lease.py::TakeoverTest
7 passed in 1.11s
```

其中 `test_sentinel_regime_event_lands_in_survival_log` 与
`test_record_marker_logs_loss_and_disables_successor` 断言：事件落生存日志、
`validate_event(row) == []`（SNT-1 schema 契约齐备）、且
`COLAB_LAB_SENTINEL_EVENT_LOG` **旁路文件未被创建**。

**未激活声明**：本块未激活任何真实哨兵、未启动任何 kernel、未部署。

## seg3 · rebase 重放修正 + merge-tree 复演

**容器迁移重放说明（如实记录）**：seg1 的 rebase 产物与候选树为上一容器内本地对象，
会话迁移（旧租约传输中断）后本地工作树被清空、远端仅存已推的 `merge/snt3-wiring-20261205`
（`5728a56`，seg0–seg2 在位）。本轮**按同一解法重放** rebase（同一显式远端、同一
`feat @231986bd` → `main @168c5a9c`，同样 2 处 import 冲突、同解法），故 SHA 与 seg1 表不同：

| 旧（feat 原链） | seg1 首轮重放 | **本轮最终重放（以此为准）** | 提交 |
|----|----|----|------|
| `cbfe52d` | `202c6ea` | `cdc81d0` | docs: add snt3 wiring lane checkpoint |
| `4906e8c` | `fc95194` | `6712146` | feat: wire sentinel policy into kaggle lease ticks |
| `9ea8e4a` | `ffa9c38` | `33de938` | feat: wire record mode into modelscope lease events |
| `73f01b5` | `91a5bfd` | `e670718` | checkpoint: report skeleton + push-chain proof |
| `e6dbb8d` | `a04798b` | `94fc5d0` | feat: colab drain-exempt recognized by rotation plan |
| `231986b` | `3ec8298` | `12c164d` | docs: finalize bilateral reconciliation report |
| — | `440f9c8` | `7553f41` | **fix: V3 调和（seg2 落点）** |

冲突项与解法、Kaggle 供给重叠核查结论**不变**（见 seg1）：`harness/kaggle_lease.py`、
`harness/modelscope_lease.py` 各 1 处 import 块文本重叠冲突，双侧保留
`import sentinel` / `import survival_log`；main 侧 7200s 超时折回与后继补位 `any→all`
保持不变，feat 侧 `skip_drain` 守卫与哨兵接线保持不变。

重放后同口径定向自证（rebase + V3 产物）：

```
env PYTHONPATH=harness python3 -m pytest -q --tb=short -p no:cacheprovider \
  tests/test_sentinel.py tests/test_kaggle_lease.py tests/test_modelscope_lease.py \
  tests/test_rotation.py tests/test_rotation_controller.py
315 passed in 23.72s
```

### 3.1 merge-tree 复演（零冲突）

```
$ git merge-tree --write-tree main rebase/snt3-wiring
d6c464cea772a56179e14b78ca4095cd76881f90
rc=0        # 零冲突
```

**候选树哈希（写死供复核）**：`d6c464cea772a56179e14b78ca4095cd76881f90`。
两次独立容器内执行（首轮容器 / 本轮容器）得到**同一树哈希**，且与实际
`--no-ff` 合入提交的树逐位相等：

```
$ git merge --no-ff -m "scratch: candidate merge rehearsal" rebase/snt3-wiring
cand_commit      = 5d97d0174002dc38784a98a4bc2921912c5047ed
cand_tree        = d6c464cea772a56179e14b78ca4095cd76881f90   # == merge-tree 候选树
first_parent     = 168c5a9ccf3224051d6981b0954d0c4151f4f26a   # 回滚点
second_parent    = 7553f41168f0b0a59359f7370f0d7b032de8d691   # rebase 后 feat 头
```

候选树 `d6c464c` 与现 main 的**完整改动面**（仅接线相关 + 报告 + 测试）：

```
 harness/kaggle_lease.py         |  42 ++++++++++++-
 harness/modelscope_lease.py     |  68 +++++++++++++++++++++
 harness/rotation.py             |  52 +++++++++++++++-
 harness/rotation_controller.py  |   3 +
 harness/sentinel.py             |  41 +++++++++++--
 reports/snt3-wiring-20261205.md | 127 ++++++++++++++++++++++++++++++++++++++++
 tests/test_kaggle_lease.py      |  39 ++++++++++++
 tests/test_modelscope_lease.py  |  76 ++++++++++++++++++
 tests/test_rotation.py          |  84 ++++++++++++++++++++
 9 files changed, 526 insertions(+), 6 deletions(-)
```

供给/启用门相关实现文件（`harness/supply_policy.py`、`harness/sched.py`、
`harness/admin_pools.py`、`harness/hazard.py`、`harness/recalibrate.py`）**改动为空**
——即本合入未触碰 SNT-2/SNT-4 实现与 supply/floor 策略语义。

## seg4 · 双侧全量对账（对称差 0）+ 启用门 4 项

### 4.1 对账口径（同一环境同一命令）

二轮容器迁移后，rebase 再次幂等重放（第三轮，SHA 见 4.4），候选树仍为
`d6c464cea772a56179e14b78ca4095cd76881f90`（**三次独立执行得到同一树哈希**）。
两侧各自独立工作树、`--detach` 到对应提交，命令完全相同：

```
# A 侧（现 main）
cd <wt-main>  && env PYTHONPATH=harness python3 -m pytest -q --tb=no --junitxml=/tmp/snt3-main-side.xml
# B 侧（候选树）
cd <wt-cand>  && env PYTHONPATH=harness python3 -m pytest -q --tb=no --junitxml=/tmp/snt3-cand-side.xml
```

环境：Python 3.13.18 / pytest 8.4.2，`PYTHONPATH=harness`。

### 4.2 计数与失败集机器化比较（按 `classname::test_name`）

| 侧 | tests | failures | errors | passed |
|----|-------|----------|--------|--------|
| A 现 main `168c5a9` | 1261 | 25 | 0 | 1236 |
| B 候选树 `d6c464c` | 1268 | 25 | 0 | 1243 |

```
A(main)  tests=(1261, 25, 0, 0) cases=1261 failset=25
B(cand)  tests=(1268, 25, 0, 0) cases=1268 failset=25
A-only (0):
B-only (0):
SYMMETRIC_DIFFERENCE=0
```

**失败集逐条同名同序**（`identical order: True`），25 条均为环境预存（`ModuleNotFound` 类：
缺 `httpx`/`playwright` 等宿主依赖），与本合入无关；分布：
`test_colab_auth.GetCredentialsTest` 7、`test_run_remote.MainTest` 5、`test_login_start.PkceTest` 4、
`test_login_finish.MainArgsTest` 3、`test_env_report.CollectHostTest` 2、`test_remote_runner.RunCodeTest` 2、
`test_admin_app.AdminHTTPTest` 1、`test_config.NamedAccessorsTest` 1。

### 4.3 计数差 +7 逐项归类（新增测试归属，无既有用例增减）

`tests 1261 → 1268`，`passed 1236 → 1243`，差 **+7**，全部为接线新增用例（消失用例 0 条）：

| 归属 | 数量 | 用例 |
|------|------|------|
| `tests/test_kaggle_lease.py` | +3 | `test_marker_hit_applies_policy_and_allows_lost_takeover`、`test_marker_enables_slot_two_placeholder`、`test_empty_sentinel_marker_keeps_existing_drain_behavior` |
| `tests/test_modelscope_lease.py::TakeoverTest` | +2 | `test_record_marker_logs_loss_and_disables_successor`、`test_sentinel_regime_event_lands_in_survival_log` |
| `tests/test_rotation.py::DrainExemptWiringTest` | +2 | `test_marker_hit_exempts_drain_and_historical_field_does_not`、`test_empty_marker_matches_missing_marker_baseline` |

### 4.4 接线定向测试复跑（候选侧）

```
env PYTHONPATH=harness python3 -m pytest -q -p no:cacheprovider \
  tests/test_sentinel.py tests/test_kaggle_lease.py tests/test_modelscope_lease.py \
  tests/test_rotation.py tests/test_rotation_controller.py
315 passed in 11.01s          # 五个接线相关文件全绿

env PYTHONPATH=harness python3 -m pytest -q -p no:cacheprovider \
  tests/test_sentinel.py tests/test_modelscope_lease.py tests/test_kaggle_lease.py \
  tests/test_rotation.py -k "sentinel or marker"
26 passed, 192 deselected
```

与**实现期基线 21 passed** 的差为 **+5**：实现期新增用例 2 条（`19+2=21`），
本轮同选择集 `19+7=26`，多出的 5 条即 4.3 表中 kaggle +3、rotation +2；
既有 19 条 SNT-1 sentinel 用例一条未减（4.2 对称差 0 佐证）。

### 4.5 启用门 4 项逐项核对（结论：全部保持关闭/不变）

| # | 门 | 核查命令与结果 | 结论 |
|---|----|----------------|------|
| ① | `floor.include_leased_pools` 保持关闭且不改其读取逻辑 | `grep -rn "include_leased_pools" --include=*.py harness/ \| wc -l` → **0**（该键只存在于 supervisor `sched.json` 与历史报告，代码侧无读取点→本合入不可能改动它） | 关闭不变 |
| ② | `evaluate_supply` 默认 `enabled=False` 不变 | `harness/supply_policy.py:742 def evaluate_supply(…, enabled: bool = False, …)`；`git diff main <cand> -- harness/supply_policy.py` → **空** | 不变 |
| ③ | 储备不计入 floor 语义不变 | `SupplyState.gross_gap = floor - serviceable - in_flight`（`supply_policy.py:528-529`，储备/Colab 另作补货来源）；`supply_policy.py` 整体 diff 为空 | 不变 |
| ④ | 接线只写 shadow/生存日志：不扣预算、不进全局计数、不建租约 | `git diff main <cand> -- harness/ \| grep "^+" \| grep -cE "budget\.\|consume\(\|start_lease\(\|create_lease\|metrics\.\|COUNTER"` → **0**；接线只改 `rec` 内存字段 + `store.upsert` + `survival_log.record` | 符合 |

补充：`harness/sched.py`、`harness/admin_pools.py`、`harness/hazard.py`、`harness/recalibrate.py`
diff 均为空 —— 本合入未触碰启用门逻辑与 SNT-2/SNT-4 实现。

### 4.6 第三轮（最终落地）rebase SHA

| 旧（feat 原链） | **最终重放（以此为准）** | 提交 |
|----|----|------|
| `cbfe52d` | `b1ec87a` | docs: add snt3 wiring lane checkpoint |
| `4906e8c` | `2d8f909` | feat: wire sentinel policy into kaggle lease ticks |
| `9ea8e4a` | `b4c805c` | feat: wire record mode into modelscope lease events |
| `73f01b5` | `dfe4ed1` | checkpoint: report skeleton + push-chain proof |
| `e6dbb8d` | `0585b54` | feat: colab drain-exempt recognized by rotation plan |
| `231986b` | `6057f61` | docs: finalize bilateral reconciliation report |
| — | `720e560` | **fix: V3 调和（seg2 落点）** |

（seg1/seg3 表中的 SHA 是前两轮容器的重放产物；三轮合入的**树内容逐位相同**，
`d6c464c` 三次一致即证。以本节为最终准据。）

## seg5 · 合入结果（--no-ff）与终稿结论

### 5.1 合入提交

```
$ git checkout merge/snt3-wiring-20261205
$ git merge --no-ff rebase/snt3-wiring
merge_commit = f5c69d878481fe9fa319e14d97e5fdbd5fc95769
tree         = 2106b39b87df54eee037046f46e9b970d5c6c06d
parent1      = 0dff5cfe853708faae993342d7b343a9b1075384   # 合入分支（首父链 → 168c5a9 回滚点）
parent2      = 720e56054c083b19b0ca4cee096f21fa5601977c   # rebase 后 feat 头
```

首父链自顶向下：`f5c69d8 → 0dff5cf(seg4b) → 99b505d(seg4a) → f697ae9(seg3) → 5728a56(seg2)
→ dec6060(seg1) → e534f25(seg0) → 168c5a9(回滚点)` —— **回滚点在第一父链内**，可直线回退。

合入树与候选树的关系（精确核对）：

```
$ git diff --stat d6c464c f5c69d8          # 候选树 → 合入树
 reports/snt3-wiring-merge-20261205.md | 296 ++++++++++++++++++++++++++++++++++
 1 file changed, 296 insertions(+)
$ git diff --stat d6c464c f5c69d8 -- harness/ tests/
（空）
```

即：合入树 = 候选树 `d6c464c` + 合并报告一份；**代码/测试面 0 差异**，
故 4.2 的双侧对账结论对合入后 main 直接成立（下方 5.2 再做整树复跑佐证）。

### 5.2 合入后整树复跑（与现 main 对账，第三次独立验证）

```
# 合入树 f5c69d8 独立工作树，命令与 4.1 完全相同
env PYTHONPATH=harness python3 -m pytest -q --tb=no --junitxml=/tmp/snt3-merged-side.xml
25 failed, 1243 passed in 198.64s (0:03:18)

A(main 168c5a9)  tests=1261 failset=25
B(merged f5c69d8) tests=1268 failset=25
A-only (0):   B-only (0):   SYMMETRIC_DIFFERENCE=0
cand failset == merged failset : True（25 条逐条同名同序）
```

### 5.3 结论汇总

| 项 | 结果 |
|----|------|
| rebase | `feat @231986b` → `main @168c5a9`，2 处 import 冲突（kaggle/modelscope），双侧保留 `sentinel`+`survival_log`（seg1/seg3/4.6） |
| V3 调和 | 接线事件**全部**经 SNT-1 `survival_log.record`；唯一旁路点 `modelscope_lease._record_sentinel_event` 已改写、旧旁路文件不再产生（seg2 逐项 + 两条用例断言 `bypass.exists()==False`） |
| merge-tree | `--write-tree` 零冲突，候选树 `d6c464c`；三轮容器独立执行**同一树哈希** |
| 双侧对账 | 对称差 **0**（两次：候选树、合入树），失败集 25 条环境预存、同名同序；计数差 +7 全部为接线新增用例 |
| 接线定向 | 五文件 `315 passed`；`-k "sentinel or marker"` 26 passed（基线 21 → +5，见 4.3/4.4） |
| 启用门 | ①`floor.include_leased_pools` 关闭且代码侧无读取点 ②`evaluate_supply(enabled=False)` 不变 ③储备不计 floor 不变 ④接线只写 shadow/生存日志（新增行 `budget./consume(/start_lease(/create_lease/metrics./COUNTER` 命中 0） |
| 未触碰 | `supply_policy.py`/`sched.py`/`admin_pools.py`/`hazard.py`/`recalibrate.py` diff 为空；未改 SNT-2/SNT-4 实现；未改 rotation/supply 策略语义 |
| 哨兵状态 | **未激活**哨兵、**未启动** kernel、**未部署**、未写真实租约 |
| 回滚点 | `168c5a9ccf3224051d6981b0954d0c4151f4f26a`（回滚：`git push --force-with-lease origin 168c5a9:main`，或 revert 合入提交） |
| 待监督 | 镜像构建/GHCR 推送/拉 GHCR 部署由**监督执行**；本 lane 未打包、未 build、未部署 |

**改动面（候选树 vs main，9 文件 +526/−6）**：`harness/{kaggle_lease,modelscope_lease,rotation,
rotation_controller,sentinel}.py`、`tests/{test_kaggle_lease,test_modelscope_lease,test_rotation}.py`、
`reports/snt3-wiring-20261205.md`。

**空 marker 语义未变**：`normalize_marker` / `is_sentinel` / `drain_exempt` / `marker_lease`
行为未改；空或缺 marker ⇒ `_sentinel_row()` 返回 `None` ⇒ 零事件行，与接线前逐字等价。

SNT3-MERGE-DONE
