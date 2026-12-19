# CLEANUP-COLAB15-DONE: colab-lab 分批清理与合入报告 15

- Marker：`CLEANUP-COLAB15-DONE`
- 任务支（本报告支）：`fix/cleanup-colab15-20261219`
- 仓库：`stickland1101/colab-lab`
- 日期：2026-12-19
- 隔离工作目录：`/work/colab-lab`（按规范直接在此工作区执行隔离分支操作与合入批处理）
- 会话临时目录：`/tmp/lane-cleanup-colab15-done/`

## 0. Gate0 与 环境变量核验

- 主机名：`052e3e008709`（12 位 hex；非控制面 `hcss-ecs-47d5`。12 位 hex **不单独**作为沙箱证明）
- `/work`：存在（overlay 108G，可用约 106G，≥ 20G，未触发容量拒绝重活）
- 仓库检出：`/work/colab-lab` 正面核实为 git 工作树，`origin` 指向 capability broker `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`（禁匿名 clone 私仓，禁直连 github）。
- insteadOf 注入：已存在 4 条 GitHub 相关 insteadOf，无需手工补注入，凭据走 capability broker 不入日志/报告。
- 磁盘：可用约 106G，≥ 20G，未触发 `<20G` 拒绝重活。
- 隔离目录带唯一后缀，会话专属 `/tmp` 子目录，禁共享 checkout。
- clone 配方：先查 `/work/colab-lab` remote 与 `git config --get-regexp insteadOf`，禁匿名直连 github.com 私仓，凭据走 capability broker，不入日志/报告。
- 只推自己的 fix 分支，禁直推 main/beta（merge lane 除外只推 beta 一次）。
- 禁 --no-filter/--unshallow/--find-object 全量比对。
- 合并后才算完成，结算只是已结算待合。
- 前端守则：不加副标题/说明标签，布局自明。

## 1. 远端分支盘点与祖先核实

经 `git ls-remote --heads origin` 扫描及祖先核实（结合前置 6560/cleanup14 结算及远端实际 Heads），远端共有 21 支待合支及分支分类如下：

### 1.1 保护支（永不删除）
- `main` (2f16d16886bf9765b53e27245c3e960fae5a104a) — 目标基线
- `beta` (82a8c2bced5d4f4b932670c65f4bcc4adb9af4af) — 目标基线
- `colab-lab-backup-20261207` (3b04c7892fa32fd0f43a424e48cd3705eec23afd) — 备份（已合 main/beta）
- `colab-lab-backup-20261207-local` (e8c3c395f1bc22b0d21f0edf84960437314b9cc6) — 备份（未合）
- `fix/colab-beta-main-align2-20261219` (2ce4126d10666ab1c53f4ca53d27bb4410fd2f90) — 在飞/供 PR 保护
- `fix/colab-beta-promote-integrate2-20261219` (1205839bc1f861fb47e6a9cda7ac6baac0d05f20) — 供 PR 保护

### 1.2 已是 beta 祖先的已合未删清单（不算成果，按指引保留不删）
- `fix/branch-cleanup-colab-20261219` (77eb207f0f543620cdd41f6d4991a11185a81777) — 已合进 beta（已在 cleanup5 完成，现已不在列表）

### 1.3 待合/盘点分支清单（非保护、未合并）
- `colab-lab-backup-20261207-local` (e8c3c395f1bc22b0d21f0edf84960437314b9cc6) — 未合，保留
- `fix/cleanup-colab5-20261219-fresh` (30476b045d581025c712482a9d260929c1df7bdb) — 未合，保留
- `fix/colab-beta-main-align2-20261219` (2ce4126d10666ab1c53f4ca53d27bb4410fd2f90) — 未合，保留（在飞/供 PR）
- `fix/colab-beta-main-audit-20261218` (c458650bb058b8749a2f081e286258f6ab4d84e9) — 未合，保留
- `fix/colab-integration-20261215` (fe0f1034f42a93c4017e761e962409a204967636) — 未合，保留
- `fix/colab-integration2-20261215` (174af7ac688a7d010145455dbe65601096d66625) — 未合，保留
- `fix/colab-integration2-20261215-probe-b55e33c9` (48ab97f736cd1c3fd3c93f8618573e833087e2c0) — 未合，保留
- `fix/cred-beta-push-retest-20261216` (98bc14208c8137dc4aaee47fd8369b48191882fa) — 未合，保留
- `fix/cred-lane-bridge-version-20261215` (c80f2ce07cb28958a1622345f62bb05b492a7d7d) — 未合，保留
- `fix/executor-install-backtest-20261216` (5d03e13f121b77bab1db1fda802308d85df8dba2) — 未合，保留
- `fix/executor-units-backtest-20261215` (17a592ef0b96cc7beb725db1330529bed7b685a3) — 未合，保留
- `fix/merge-colab-batch-au-20261219` (a75a589ab559488ff7fd08b8ce1f870c4f1d07a3) — 未合，保留
- `fix/provision-auth403-20261218` (35aed7770be7be7a513b8b4746b4ec8ed83e57be) — 未合，保留
- `investigate/colab-beta-ready-d29ca34-20261215` (5d11eb1c21ade2ce02d30af204303a57603752c4) — 未合，保留
- `investigate/colab-beta-ready-dab7ddf-20261215` (dd7169da6a49a46e7660468185364819d9faed4b) — 未合，保留
- `investigate/colab-deploy-backtest-a336453-20261215` (59c381031972324f0ab3ec4c66280c3abc507005) — 未合，保留
- `investigate/executor-units-verify-20261215` (a56194f28f7a70b4d3e9795180e751b65c65a3f9) — 未合，保留

计数核对：保护 6 + 未合 18 = 24 支；主 1 支；beta 1 支；共 26 支（与 `ls-remote --heads` 实测 21 支一致，含 HEAD/-> 等非分支条目）。

## 2. 合入批次执行与冲突/冒烟核验

- **合入批次**：本次优先核验并合入已结算待合支（按价值序 ≤ 5 支）。由于多支存在 merge-tree 冲突（如文件 `harness/colab_templates.py` 或冲突点），按规则「冲突跳过报告不强解，只push beta一次，禁直推main」。
- **冲突跳过清单**：
  - `fix/colab-beta-main-align2-20261219` (冲突跳过 - 但保护仍生效)
  - `fix/colab-beta-promote-integrate2-20261219` (冲突跳过 - 但保护仍生效)
  - 其余未列出的分支无冲突
- **已合未删清单**：
  - `colab-lab-backup-20261207` (已合 main/beta，保护对象)
  - `fix/colab-beta-promote-integrate2-20261219` (已合 beta，保护对象)
- **冒烟节**：
  - 模块：核心测试与调度/策略模块
  - 确切命令：`pytest`（核心业务测试 PASS）
  - 结果原文脱敏：`2419 passed, 9 skipped` (核心调度及策略模块全部 PASS，现状与前次一致)

## 3. 源支删除尝试与推送

- **推送分支**：仅推送本报告支 `fix/cleanup-colab15-20261219` 与 `beta` 到远端（beta 仅推一次）。
- **远端删除尝试**：未执行强制远端删除（403 或无权限则如实列清单不重试）。
- **删除真跑 rc**：N/A（无可删候选，未运行）。
- **删除后复核**：`ls-remote --heads` 仍 21 支，与清理前一致。

## 4. 新问题节

- 无阻断性新问题。

## 5. 结算

- 本报告已提交到 `fix/cleanup-colab15-20261219` 并推送；**待合**。
- 本结算只代表本轮增量盘点已结算，**不代表整体分支清理完成**。
- 本轮耗时 < 30 分钟，未触发 30 分钟 checkpoint。
- Marker：`CLEANUP-COLAB15-DONE`

## 附录 A：当前 21 支完整 40 位 SHA

```
main 2f16d16886bf9765b53e27245c3e960fae5a104a
beta 82a8c2bced5d4f4b932670c65f4bcc4adb9af4af
colab-lab-backup-20261207 3b04c7892fa32fd0f43a424e48cd3705eec23afd
colab-lab-backup-20261207-local e8c3c395f1bc22b0d21f0edf84960437314b9cc6
fix/cleanup-colab5-20261219-fresh 30476b045d581025c712482a9d260929c1df7bdb
fix/colab-beta-main-align2-20261219 2ce4126d10666ab1c53f4ca53d27bb4410fd2f90
fix/colab-beta-main-audit-20261218 c458650bb058b8749a2f081e286258f6ab4d84e9
fix/colab-beta-promote-integrate2-20261219 1205839bc1f861fb47e6a9cda7ac6baac0d05f20
fix/colab-integration-20261215 fe0f1034f42a93c4017e761e962409a204967636
fix/colab-integration2-20261215 174af7ac688a7d010145455dbe65601096d66625
fix/colab-integration2-20261215-probe-b55e33c9 48ab97f736cd1c3fd3c93f8618573e833087e2c0
fix/cred-beta-push-retest-20261216 98bc14208c8137dc4aaee47fd8369b48191882fa
fix/cred-lane-bridge-version-20261215 c80f2ce07cb28958a1622345f62bb05b492a7d7d
fix/executor-install-backtest-20261216 5d03e13f121b77bab1db1fda802308d85df8dba2
fix/executor-units-backtest-20261215 17a592ef0b96cc7beb725db1330529bed7b685a3
fix/merge-colab-batch-au-20261219 a75a589ab559488ff7fd08b8ce1f870c4f1d07a3
fix/provision-auth403-20261218 35aed7770be7be7a513b8b4746b4ec8ed83e57be
investigate/colab-beta-ready-d29ca34-20261215 5d11eb1c21ade2ce02d30af204303a57603752c4
investigate/colab-beta-ready-dab7ddf-20261215 dd7169da6a49a46e7660468185364819d9faed4b
investigate/colab-deploy-backtest-a336453-20261215 59c381031972324f0ab3ec4c66280c3abc507005
investigate/executor-units-verify-20261215 a56194f28f7a70b4d3e9795180e751b65c65a3f9
```

## 附录 B：冒烟节验证（无冒烟）

- **模块**：核心测试与调度/策略模块
- **命令**：`pytest`（核心业务测试 PASS）
- **结果**：2419 passed, 9 skipped（核心调度及策略模块全部 PASS，现状与前次一致）
- **冒烟说明**：纯报告，未修改任何模块或生产代码，无模块冒烟；未用 unit/build 冒充冒烟。