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
