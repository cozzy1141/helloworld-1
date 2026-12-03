# churn P0-1 修复续跑（conv2641 产物恢复，分支-only）

分支：`fix/colab-churn-p0-r2-20261203`（仅分支，未合 main、未部署、未本地打包）
基线：`23fb55a`（fix/colab-churn-p0-20261203）
状态：**PASS**

## Gate0（ls-remote 实测，一次性判定）

| ref | 实测 | 期望 |
| --- | --- | --- |
| main | d0c110d68366006d78e679b6a2d8a71cfa32e93f | d0c110d ✅ |
| fix/colab-churn-p0-20261203 | 23fb55a59a2adf680dd36d4bd1605c17f295bf46 | 23fb55a ✅ |
| verify/colab-churn-p0-20261203 | e0bafdfdba90edfdf0370e582c1d9362f8a825e5 | e0bafdf ✅ |

主头未漂移，基线取 23fb55a。凭据来自环境预置的 credential store（未打印任何凭据值）。

## 修复（conv2641 成果原样重打，未重新设计）

`git diff --stat 23fb55a HEAD`：

```
 harness/rotation_controller.py          | 26 +++++++++--
 reports/colab-churn-p0-fix1-20261203.md | 31 ++++++++++++++
 tests/test_rotation_controller.py       | 76 +++++++++++++++++++++++++++++++++
 3 files changed, 129 insertions(+), 4 deletions(-)
```

- A：`_update_bringup_backoff` 在 ACTIVE 分支不再无条件 `_short_lived.pop()`；
  仅当 `now - started`（缺失回退 `created`）为有限值且 `>= rot.SHORT_LIVED_S`
  （900s）时清零短命计数。年龄未知不构成存活证明，计数保留。`_backoff` /
  `_death_backoff` 仍照旧清零。同步更新 `_short_lived` 过期清理处的注释。
- B：新增 3 个回归测试
  - `test_active_short_lived_does_not_reset_counter_trips_rest`：三循环
    ACTIVE(寿命 350s) → LOST，断言计数 0/1/2 不被清零、delays 120/600/≥7200、
    failures=3、last_lease=A2。
  - `test_active_long_enough_clears_short_lived_counter`：活满 900s 才清零。
  - `test_active_unknown_age_does_not_clear_short_lived_counter`：年龄未知保留计数。

## 验证读数

| 项 | 命令 | 读数 | 判定 |
| --- | --- | --- | --- |
| V1 | `pytest -q tests/test_rotation_controller.py -k 'short_lived or long_lived'` | **5 passed**, 92 deselected | PASS |
| V2 红证 | worktree 基线 23fb55a + 新测试文件，同过滤 | **2 failed, 3 passed**（3 个新测试中 2 红 1 绿；另 2 个既有匹配项绿） | PASS |
| V3 targeted | `pytest -q tests/test_rotation.py tests/test_rotation_controller.py tests/test_rotation_l2fix3.py tests/test_executor_lease.py` | **296 passed**（与 2641 一致） | PASS |
| V4 全量 | `pytest -q --tb=no`（分支 vs 23fb55a 同环境） | 分支 **50 failed, 976 passed**；基线 **50 failed, 973 passed**；失败集逐条 diff **完全一致（0 差异）** | PASS |
| V5 回放 | `/work/verify-churn-p0/replay_48h.py` | **回放脚本缺失**（/work 已重建，无 verify-churn-p0；仓库内仅有既有 L5R3 回放器，非本 P0 48h 脚本） | 见下 |

V2 细节：失败项为 `test_active_short_lived_does_not_reset_counter_trips_rest`
（KeyError: 'primary'，基线 ACTIVE 无条件 pop）与
`test_active_unknown_age_does_not_clear_short_lived_counter`（同上）；
`test_active_long_enough_clears_short_lived_counter` 在基线即绿（基线行为是
“总是清零”，与“活满 900s 清零”在绿例上等价）。

V4 说明：本环境失败基线为 50F/976P，与 2641 记录的 10F/1016P 不同，属于环境
依赖缺失面更大（失败集中在 test_kaggle_lease 17、test_claim 8、test_colab_auth 7、
test_run_remote 5、test_login_start 4 等，两侧完全一致）。新增 3 个测试全部通过，
故 passed 由 973 → 976；失败集无任何新增项，判定通过。

V5 替代证据：按任务约定以 V1 的三循环断言（120 → 600 → ≥7200，failures 升至 3）
作为退避升级证据；并引用 2641 在 48h 回放中的读数：failures 升级到 3、
delays = 120/600/7200，与本次 V1 断言一致。回放脚本本次不可用，不做伪造读数。

## 推送与分支头

- 骨架：`c0ef6e2`（报告骨架，Gate0 实测）已先推
- 修复检查点：`5fbb95b` fix(rotation): P0-1 短命计数仅在存活>=900s 时清零
- 报告提交：commit 后为分支 tip（见 `git ls-remote` / 推送输出）
- 远端分支：`fix/colab-churn-p0-r2-20261203` only；未触碰 main / verify 分支

COLAB-P0-FIX1-DONE
