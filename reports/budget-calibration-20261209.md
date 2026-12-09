# Colab 账号预算校准报告 — 2026-12-09（分支-only 实施 lane）

## 块 1 / Gate0、基线、工作边界（已推送）

- Gate0 自证：`git ls-remote https://github.com/stickland1101/colab-lab.git HEAD` → **rc=0**（原样记录；未绕过）。
- 凭据：Gate0 时 `/work/credstage/.git-credentials` → `~/.config/git/credentials`（chmod 600），`credential.helper=store`。
  会话迁移后 credstage 消失，重建工作树时仅用 `/work/gitcred-stage/.git-credentials` 恢复本地 clone 能力；Gate0 结论以上述 rc=0 为准。
- 远端：`https://github.com/stickland1101/colab-lab.git`（显式给定，未从租约推断）。
- fetch 后 `origin/main` = **1cb766eaa913af2011f0573a90170613fa4404bf**（= `HEAD` of remote），
  与任务书派发基线一致；`origin/main` 已含 cnb-keys 修复，任务书 f2c372c 之后的 fast-forward 已纳入。
- 同名远端分支检查：`git ls-remote --heads origin fix/budget-calibration-20261209` → 空（无人工作，可新建）；
  本地分支 `fix/budget-calibration-20261209` 从上述基线切出，未覆盖任何远端引用。
- 工作树：`/work/budget-calib-20261209-093606`（slug+时间戳）；`git clone --filter=tree:0 --no-checkout` +
  sparse-checkout 非 cone 模式（`/*`、`!data/`、`!data/**`）；`git ls-files data` = 0，从未 checkout `data/*`。
  每个 git 子命令均带独立 `timeout`；会话迁移导致前两次工作树丢失，已重建，上一轮无代码改动丢失。
- 边界：只做分支实施 + 分块报告；不合 main、不部署、不改控制面配置、不重启控制器。
- 并行池：基线含 `8d814ed` 并行池（默认关，keep/rollback 裁决开放）。本校准**不假设并行池开启**；
  若后续裁决回滚 `8d814ed`，合入刀需 rebase 并重验本分支结论（本 lane 不替裁决）。
- CI：GitHub Actions 账号级 0-step instant-fail 中；分支-only 工作不等待 CI，本地测试证据为准，CI 红不阻塞本 lane。

## 块 2 / 三层对账（11:36 快照；双侧数值与对称差）

- 三层定义：① plan-candidate = `pick_account` 候选行 `hours_7d/hours_24h/starts_24h` +
  `budget_*`；② 执行账本 = `_effective_budget` + `budget_exhausted_reason`；
  ③ `usage_detail` 桶 = 24h/7d 滚动窗口快照（终态 `created→finished` 记账）。
- 证据口径：任务书给定 primary 24h 17.51h/16h、6 账号 7d 51–68h/30h、解锁表；
  未逐项给出的 starts/24h 值在 `tests/fixtures/budget-calibration-20261209.json`
  中按档位表与区间取样，仅用于确定性回归，不冒充现场实测。
- 逐账号（`7d账本 / 分档原始7d / 归一后生效7d`；block=新创建预算门拦截）：

| slug | ①plan h7d | ②exec h7d/budget7d(raw→fixed) | ③bucket h7d | ①/② baseline | ①/② fixed | 解锁投影 |
| --- | --- | --- | --- | --- | --- | --- |
| primary | 51.0 | 51.0 / 30→90 (T2 by 24h=16) | 51.0 | block/block | block/block | 12-08 19:34 |
| cozzy1178 | 52.0 | 52.0 / 30→90 (T2) | 52.0 | block/block | **allow/allow** | 12-09 05:34（已过） |
| cozzy1174 | 55.0 | 55.0 / 30→90 (T2) | 55.0 | block/block | block/block | 12-09 22:34 |
| cozzy1148 | 68.0 | 68.0 / 30→40 (T3) | 68.0 | block/block | block/block | 12-11 14:34 |
| cozzy1149 | 68.0 | 68.0 / 30 (T4 一致) | 68.0 | block/block | block/block | 12-12 05:34 |
| cozzy1141 | 60.0 | 60.0 / 30→40 (T3) | 60.0 | block/block | block/block | 12-12 07:34 |
| cozzy1147 | 68.0 | 68.0 / 30→120 (T1) | 68.0 | block/block | block/block | >96h |
| cozzy1163 | 68.0 | 68.0 / 30 (T4 一致) | 68.0 | block/block | block/block | >96h |
| cozzy1180 | 10.0 | 10.0 / 30→90 (T2) | 10.0 | allow/allow | allow/allow | 11:36 可用 |

- 对称差（逐项，不只结论）：
  - baseline 允许集 `{cozzy1180}` vs 任务投影可用集 `{cozzy1180, cozzy1178}` →
    `+{cozzy1178}` / `-{}`；该差异来自把 T2 账号的 7d 预算错配成 T4 的 30h。
  - fixed 允许集 `{cozzy1178, cozzy1180}` vs 投影集 → `+{} / -{}`（对称差为空）。
  - ①plan 与 ②exec 两侧：baseline 与 fixed 均 `+{} / -{}`，无层间分叉；
    分叉发生在“控制面档位归属”与“账本解释”之间，不是 plan/exec 互相矛盾。
  - 已服务集 `{primary(11:36 仍 active)}` vs 新创建允许集 fixed `{cozzy1178,cozzy1180}`
    → `+{primary} / -{cozzy1178,cozzy1180}`；这是预算门只约束新 CreateLease、
    不撤销既有租约的合法差异（见块 3）。

## 块 3 / 主矛盾定位与修复（口径一致，不手调额度）

- primary 双侧解释（11:36）：① plan 候选 `hours_24h=17.51`、`budget_hours_24h=16`、
  `ok=False`；② 执行层 `_budget_block_reason` 取同一 `_effective_budget`，
  `remain_24h=16-17.51=-1.52h`，`min(window_s, remain24, remain7d)-lead_s < min_window_s`
  → 拦下**新创建**；③ `usage_detail` 24h/7d 桶按 `created→finished` 累计得到
  17.51h/51h，投影 19:34 是滚动桶到点滚出，不是“授权恢复”。
- primary 11:36 仍 active 与上述拦截并存：预算门只守 `CreateLease`，
  `_plan_rotation` 的 active/promote 路径不会因预算反向 `StopLease`；
  这是合法差异，不能用“活跃即未超预算”反推账本错误。
- 根因分层结论：**记账窗口本身三层一致**（同为滚动 24h/7d、同一 `usage_detail`
  来源）；**主矛盾是档位归属**——控制面把 T2 的 24h=16h 与 T4 的 7d=30h
  拼到同一账号，plan/exec 各自忠实执行了错配预算；次生是拦截阈值
  `lead_s + min_window_s` 让“预算剩余为正”也不一定放行（本例 remain 负数，非主导）。
- 仓内没有 `~/bin/survival-tiers.py`（外部控制面写 `rotation.json` 的档位预算），
  本 lane 按边界不改控制面；根因的外部写入侧作为后续 follow-up 记录，不在本分支假装修复。
- 修复（仅预算/账本相关文件）：
  - `harness/rotation.py`：新增 `SURVIVAL_TIERS` 与纯函数
    `reconcile_tier_budget()`；仅当 **7d 命中档位表且 24h 命中另一档**时判跨档，
    按 24h 定位档位回填同档 7d；starts 原值不动；旧默认 4h/20h（非档位 7d）不受影响。
  - `harness/rotation_controller.py::_as_budget`：解析 rotation.json per-account
    budget 后调用归一函数，写 `分档预算归属已归一` 告警；`_effective_budget`
    自动取归一后的同一预算，执行层与 plan 层同源。
  - `harness/rotation.py::pick_account`：候选行新增 `budget_hours_24h/7d/
    starts_24h`，把生效预算暴露到①层供双侧对账。
- 未做：未合并远端侧分支 `feat/sched-budget-priority-20261203`（`c19a0a1` 的
  min(推导,分档) 口径不在 main，属另一 lane）；未改并行池/Kaggle/魔搭/bootstrap；
  未把任何 30h 手改成 70h——90h/40h/120h 全部来自任务书档位表按 24h 归属回填。

## 块 4 / 确定性回归与双侧基线对比

- 新增 `tests/fixtures/budget-calibration-20261209.json`（任务事实 + 档位表；未给定值
  明确标注为区间取样）与 `tests/test_budget_calibration_20261209.py`（4 条）：
  档位归一、控制器解析层归一+告警、三层允许集一致且 fixed 集与解锁投影一致、
  primary“新创建被拦/既有 active 不撤销”。无 `sleep`、无 `retry`、无 `Skip`、
  无放宽断言；断言全为集合相等/数值相等。
- 基线路径（绝对路径，detached worktree，sparse 排除 `data/*`）：
  `/work/budget-calib-base-20261209` @ `1cb766eaa913af2011f0573a90170613fa4404bf`。
  固定路径：`/work/budget-calib-20261209-093606`。
- 双侧执行（同一时刻同步重跑，非跨次残留）：
  - CAND `python3 /work/budget-calib-20261209-093606/tests/test_budget_calibration_20261209.py`
    → rc=0，Ran 4 tests OK；打印 `symdiff=['cozzy1178']`（baseline 允许集 → fixed 允许集，
    与投影差集逐项一致）。
  - CAND `PYTHONPATH=/work/budget-calib-20261209-093606 python3 -m unittest discover -s
    /work/budget-calib-20261209-093606/tests -p 'test_rotation*.py'` → rc=0，Ran 382 OK。
  - BASE `PYTHONPATH=/work/budget-calib-base-20261209 python3 -m unittest discover -s
    /work/budget-calib-base-20261209/tests -p 'test_rotation*.py'` → rc=0，Ran 382 OK。
  - CAND/BASE `test_supply_policy.py`（绝对路径）→ 两侧 rc=0，Ran 43 OK。
- 失败集：CAND={} / BASE={}；对称差 `{}`（满足“与同步基线重跑一致才算绿”）。
  执行期仅见既有环境噪声 `gitcred_sync_skip ... no-local-cred` 与 broker round-trip
  警告，均非测试失败；无 rotation/sched/budget 相关失败，故无需做失败分类迁移。
- 新回归在基线上不可运行（依赖新增纯函数），故双侧比较使用同一套既有测试；
  新回归本身作为 fixed-only 确定性证据记录，不伪造基线 rc。

## 块 5 / 交付边界与验收计划（计划，不是已验证结论）

- 交付：仅远端分支 `fix/budget-calibration-20261209`；本 lane 未合 main、未部署、
  未改控制面配置、未重启控制器；合入与 step6 复验由后续串行合入刀执行。
- 提交分块与推送校验（每次 push 后 `git ls-remote --heads origin ...` 与本地 HEAD 相等）：
  块1 `4fa90f2`、块2 `a8e526a`、块3 `346792e`、块4 `1a5f572`（含代码/测试/fixture）。
- 并行池：基线含 `8d814ed`（默认关）。本校准不依赖其开关；若后续裁决回滚该提交，
  合入刀需 rebase 并重验本分支（档位归一与候选行字段均不依赖并行池）。
- 外部写入侧 follow-up：控制面 `survival-tiers.py` 不在仓内，跨档拼接的源头未在本
  lane 修复；合入刀/控制面 lane 需确保写回的 24h/7d 同档，仓内归一作为兜底防线。
- 验收计划（待执行，当前未执行）：
  1. 以 2026-12-09 22:34 `cozzy1174` 解锁为放行验证窗口，合入后再观察；
     本分支报告不声称该时点已验证。
  2. 观察 `serviceable ≥ 2` 是否持续（而非单 tick 抖动），并记录轮转间隔是否拉长。
  3. 指标一律按有效分钟吞吐 / 完成率 / 有效启动延迟 / 中断损失口径报告，
     不以租约存活时长报喜；与 11:36 快照分层对照。
  4. 若 22:34 后仍 `serviceable < 2` 或有效分钟吞吐未改善，回到三层表逐账号复算
     对称差，定位是否仍有跨档写入或阈值过严；不得通过手改预算数值绕过。
- 判定：本 lane 的本地证据已齐（Gate0 rc=0、基线声明、三层对账、双侧失败集对称差为空）；
  最终部署/放行验证不在本 lane 范围内，留待合入刀 + step6。

BUDGET-CALIB-DONE
