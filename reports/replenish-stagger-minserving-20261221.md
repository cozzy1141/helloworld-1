# Colab 补位错峰修复：低于 min_serving 时错峰不挡补位（2026-12-21）

- Lane：`fix/colab-replenish-stagger-minserving-20261221`
- Marker：`COLAB-REPLENISH-STAGGER-DONE`
- Repo：`colab-lab`
- 隔离目录：`/work/colab-stagger-1447`
- 会话临时：`/tmp/lane-stagger-1447/`
- 基线：`beta` = `aa5e1762f6bfff27452b7721f26ba6a92a5d0850`（`git ls-remote origin refs/heads/beta` 实核）；`main` = `9af86124c9705bd07076aa38851394d3dedfccd3`。本分支从 `main`（已含旧 beta `f5a4004`）切出；beta 后续两个提交是 docs-only，未合入本分支。
- 部署：**未部署**。只推本分支；部署等整提窗口后由 keeper 排。部署验收 = `active>=4` 且 `relay>=4` 持续 30min。
- 凭据：capability broker；凭据值不进日志/报告/提交。

## 0. Gate0

| 条件 | 实际值 | 结论 |
| --- | --- | --- |
| 主机名不是控制面 `hcss-ecs-47d5` | `a3f1fe7753d7` | 通过 |
| `/work` 存在 | 存在，可用约 105G | 通过 |
| 目标仓是 git 仓 | `/work/colab-lab` 为 git 仓 | 通过 |
| remote 经 insteadOf 指向 broker | `https://github.com/` → `https://code.stickland.top/.../github/` | 通过 |
| 磁盘充足 | `df` 4% used，105G avail | 通过 |

隔离 clone 为普通 clone；未使用 `--no-filter`、`--unshallow`、`--find-object` 或批量 blob 取回。

## 1. 定位与失败夹具（先失败，后转绿）

`rg` 定位：`harness/rotation.py::_capacity_actions` 在 `want_warm` 时先算
`_warm_stagger_remaining`，只要 `wait_s>0` 就 `return []`，**没有看 `serving < floor`**。
这正是现网 14:50 的 `min_serving unmet 2/4（缺口 2）` + `warm 错峰等待 438s`。

失败夹具：`tests/test_rotation.py::StaggerPlanTest::test_stagger_released_below_min_serving`
（8 账号 → floor=4；2 条可服务租约 `started=NOW-1362` → 错峰剩余 438s）。

在基线代码上真跑（仅暂退 `harness/rotation.py` 的修复、保留测试）：

```
$ python3 -m pytest tests/test_rotation.py::StaggerPlanTest::test_stagger_released_below_min_serving -q
...
>       self.assertNotEqual(p.pool_state.get("top_up_blocked"), "stagger")
E       AssertionError: 'stagger' == 'stagger'

tests/test_rotation.py:1872: AssertionError
=========================== short test summary info ============================
FAILED tests/test_rotation.py::StaggerPlanTest::test_stagger_released_below_min_serving
1 failed in 1.24s
rc=1
```

修复后同一夹具：PASS（见 §4）。

## 2. 修复内容

`harness/rotation.py`：

1. `_capacity_actions`：`want_warm` 且错峰 `wait_s>0` 时再判下限：
   - `serving < floor`：**不 return**，写 `pool_state.stagger_bypass="below_min_serving"`、
     `stagger_bypass_detail="serviceable X < min_serving Y（缺口 Z），错峰等待 Ns 不挡补位"`、
     `stagger_wait_s=N`，继续走原有 `pick_account` 创建 warm；
   - `serving >= floor`：保持原行为（`top_up_blocked="stagger"`，本轮不补）。
2. `_finalize_pool_reason`：低于下限且确实发出了 warm 创建时，reason 追加
   `，错峰放行（低于 min_serving 先补缺口）`；输入/缺口/等待秒数在 `pool_state` 里
   （随 `last_plan` 落盘，可直接巡检）。
3. `_warm_stagger_remaining` docstring 同步：错峰只是达标后的相位优化。

未新增任何估算帽：选号仍走 `pick_account` 的既有资格门（bringup/death/short-claim 退避、
冷却、starts/时长预算、档位、`max_creates_per_hour` 创建速率熔断、`max_parallel_bringups`）。

## 3. 同批核查

1. **`bringup_backoff` 是否锁死可用账号**：代码逐账号生效（`_eligibility` 只查该账号的
   `backoff_until`），无全局锁；新增回归
   `tests/test_rotation.py::RotationPlanTest::test_backoff_accounts_do_not_lock_free_accounts`
   （3 个账号退避、其余空闲 → 仍选退避外账号）PASS。现网 14:50 快照只有“3 账号”计数、
   没有逐账号资格明细，**该快照是否恰好锁死全池 = UNKNOWN**；未发现代码层全局锁缺陷。
2. **warm 单槽是否串行挡第二台**：代码里 fresh `STARTING` warm 会挡第二条 bring-up，
   最多到 `bringup_grace_s`（默认 120s），之后可并行到 `max_parallel_bringups`。
   试过“低于下限时绕过该 grace”，但 `test_rotation_l2fix3`/`l2fix4` 的 successor 回放
   校准立刻变化（successor 最小延迟 6s < 断言 60s；ratio 0.9560 vs 0.9048），故**已回退**。
   现网快照无 `starting`，**live 影响 = UNKNOWN**，本路不改该语义。

## 4. PASS_TO_PASS（逐条）

| 条目 | 用例 | 结果 |
| --- | --- | --- |
| 达标错峰仍生效 | `StaggerPlanTest::test_stagger_still_applies_at_min_serving`（4/4，wait=438s，`top_up_blocked=stagger`）、`test_young_active_delays_warm_creation`（3/3）、`test_stagger_uses_newest_serving_lease_as_anchor`（3/3） | PASS |
| 503 退避 | `test_bringup_backoff_counted_20261220.py`（退避只计一次、不续期）、`test_rotation_l2fix3.py::BackoffLayeringTest`、`test_backoff_and_starts_pressure_skip_to_next_account`、`test_short_lived_failure_uses_exponential_bringup_backoff` | PASS |
| starts 预算 | `test_rotation_l2fix4.py` 预算组（manual starts/weekly/explicit min_serving/capacity math）、`test_sched_budget_priority.py`、`test_rotation.py::test_starts_24h`、`test_budget_exhausted_*` | PASS |
| successor | `test_kaggle_successor_link.py`（15 passed）、`test_rotation_l2fix3.py` successor 组、`test_rotation.py::test_failed_successor_cancels_draining` 等 | PASS |

相关包合计：

```
$ python3 -m pytest tests/test_rotation.py tests/test_rotation_controller.py tests/test_supply_policy.py \
  tests/test_bringup_backoff_counted_20261220.py tests/test_rotation_reachability.py \
  tests/test_rotation_l2fix3.py tests/test_rotation_l2fix4.py tests/test_sched_budget_priority.py \
  tests/test_pool_scaleout_optimizations.py tests/test_rotation_proxy_target.py tests/test_rotation_dual_lease.py -q
505 passed, 8 subtests passed in 33.61s
pytest_rc=0

$ python3 -m pytest tests/test_rotation.py -q
113 passed, 8 subtests passed in 1.34s
pytest_rc=0
```

Kaggle/successor 相关：`test_kaggle_stagger.py` 21、`test_kaggle_stagger_phase_20261215.py` 7、
`test_kaggle_stagger_plan_20261218.py` 4、`test_kaggle_stagger_sim.py` 2、
`test_kaggle_lead_stagger_20261215.py` 11、`test_kaggle_successor_link.py` 15，全部 PASS。

## 5. 冒烟（真跑决策入口）

模块：`harness/rotation_controller.py::RotationController.tick`（dry-run，合成 9 账号、
`min_serving=4`、`stagger_s=1800`）。

```
$ python3 tests/smoke_replenish_stagger_minserving_20261221.py
SMOKE_OK
{"2of4_pool_state": {"gap": 2, "max_serving": 8, "min_serving": 4, "serviceable": 2,
 "stagger_bypass": "below_min_serving",
 "stagger_bypass_detail": "serviceable 2 < min_serving 4（缺口 2），错峰等待 438s 不挡补位",
 "stagger_wait_s": 438.0, "top_up": "warm", "top_up_blocked": null, ...},
 "2of4_reason": "healthy, remaining=20000s + min_serving unmet 2/4（缺口 2）, warm 创建中，错峰放行（低于 min_serving 先补缺口）",
 "4of4_pool_state": {"gap": 0, ..., "serviceable": 4, "stagger_wait_s": 438.0,
 "top_up_blocked": "stagger", ...},
 "4of4_reason": "healthy, remaining=20000s + warm absent, 未补位原因: 错峰等待（warm 错峰等待 438s（避免与 active 同生同死））",
 "cooling_pool_state": {"gap": 3, ..., "serviceable": 1, "top_up_blocked": "backoff", ...},
 "cooling_reason": "healthy, remaining=20000s + min_serving unmet 1/4（缺口 3）, 未补位原因: backoff（近期失败/冷却中）"}
rc=0
```

三态：2/4 放行补 warm；4/4 错峰照旧；全冷却如实报 backoff 且不产生创建动作。

## 6. 全流程节（资源 / 异常 / 欠账）

- 碰的资源：`harness/rotation.py`、`tests/test_rotation.py`、新增
  `tests/smoke_replenish_stagger_minserving_20261221.py`、origin 上的本 lane 分支、
  lane inbox 通知。
- 不存在/空/旧/坏时怎么办：
  - 隔离目录在会话迁移后一度不存在 → 重新 clone 到 `/work/colab-stagger-1447`，分支重建，
    未强 apply 任何旧 patch；
  - `/tmp/lane-stagger-1447/` 迁移后丢失 → 本地重建（仅会话临时，不入提交）；
  - beta 头从 `f5a4004` 前进到 `aa5e176` → 重新 `ls-remote` 实核并写本报告；本分支基 `main`
    `9af8612`（已含 `f5a4004`），beta 新增两个 docs-only 提交未合入；
  - 现网 14:50 rotation 日志原文由任务提供，工作区没有该日志 → 只引用原文、不伪造；
    冒烟用同参数的合成状态（438s）验证；
  - 旧错峰用例编码的是“低于下限也等待”的旧语义 → 改为 3/3 达标场景继续验证错峰，
    另加 2/4 放行与 4/4 达标用例。
- 欠账：部署（keeper 在整提窗口后做，验收 `active>=4` 且 `relay>=4` 持续 30min）；
  warm fresh-starting 120s 串行对线上的影响 UNKNOWN；现网 3 个 bringup_backoff 账号
  是否锁死全池 UNKNOWN（无逐账号明细）。

## 7. 新问题

- `beta` 在本次作业期间前进（`f5a4004` → `aa5e176`，docs-only）；本分支未合并它，
  后续整提时按 keeper 窗口处理。
- 低于下限并行 bring-up 的试验性放宽会改变 successor 回放校准，已回退；若后续要治
  “fresh warm 120s 串行”，必须连同 successor 校准一起评审，不能只改决策。

## 8. 护栏

未合并 `beta`/`main`，未部署，未进本班；未触碰 7483/7454/7482/7461/7494 merge-queue、
7495 promoter、7491 defaults、7487 configload 载荷同文件；只推本分支。
