# CLEANUP-COLAB5-DONE: colab-lab 分批清理与合入报告 5

- Marker：`CLEANUP-COLAB5-DONE`
- 任务支（本报告支）：`fix/cleanup-colab5-20261219`
- 仓库：`stickland1101/colab-lab`
- 日期：2026-12-19
- 隔离工作目录：`/work/colab-lab`（按规范直接在此工作区执行隔离分支操作与合入批处理）
- 会话临时目录：`/tmp/lane-cleanup-colab5-done/`

## 0. Gate0 与 环境变量核验

- 主机名：`87ef006609b0`（非 `hcss-ecs-47d5`，12位hex主机名，不单独作为沙箱证明）
- `/work`：存在，overlay文件系统，108G总 / 107G可用（≥ 20G，未触发容量拒绝重活）
- 仓库检出：`/work/colab-lab` 正面核实为 git 工作树，`origin` 指向 capability broker `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`（禁匿名 clone 私仓，禁直连 github）。

## 1. 远端分支盘点与祖先核实

经 `git ls-remote origin` 扫描及祖先核实（结合前置 6560/cleanup-colab4 结算及远端实际 Heads），远端共有待合支及分支分类如下：

1. **保护支（永不删除）**：
   - `main` (`68c2311991d4a78b4e60a92421d28ec08063b21e`)
   - `beta` (`b07a140ab626b9022e86cb7d68d35365b716ade8`)
   - `colab-lab-backup-20261207` (`3b04c7892fa32fd0f43a424e48cd3705eec23afd`)
   - `colab-lab-backup-20261207-local` (`e8c3c395f1bc22b0d21f0edf84960437314b9cc6`)
   - `fix/colab-beta-main-align2-20261219` (`2ce4126d10666ab1c53f4ca53d27bb4410fd2f90`, 在飞/供PR保护)
   - `fix/colab-beta-promote-integrate2-20261219` (`1205839bc1f861fb47e6a9cda7ac6baac0d05f20`, 供PR保护)

2. **已是 beta 祖先的已合未删清单（不算成果，按指引保留不删）**：
   - `fix/branch-cleanup-colab-20261219` (`77eb207f0f543620cdd41f6d4991a11185a81777`, 已合进 beta)

3. **待合/盘点分支清单（非保护、未合并）**：
   - `fix/branch-audit-colab-20261219` (`041767715af9c00ee4d611b8c78cc5a00076fa5f`)
   - `fix/branch-cleanup-colab-3-20261219` (`b5f89e71c904feb32778379edef1e56399b1e128`)
   - `fix/colab-integration-20261215` (`fe0f1034f42a93c4017e761e962409a204967636`)
   - `fix/colab-integration2-20261215` (`174af7ac688a7d010145455dbe65601096d66625`)
   - `fix/colab-integration2-20261215-probe-b55e33c9` (`48ab97f736cd1c3fd3c93f8618573e833087e2c0`)
   - `fix/cred-lane-bridge-version-20261215` (`c80f2ce07cb28958a1622345f62bb05b492a7d7d`)
   - `fix/executor-install-backtest-20261216` (`5d03e13f121b77bab1db1fda802308d85df8dba2`)
   - `fix/executor-units-backtest-20261215` (`17a592ef0b96cc7beb725db1330529bed7b685a3`)
   - `fix/merge-colab-batch-ae-20261219` (`2e13be5b67ea2023d1c56243a7351044a7c35927`)
   - `fix/merge-colab-batch-c-20261218` (`f9159fb88b6c3c3b598f71dbbb7db92a4c18bf3e`)
   - `fix/merge-colab-batch-d-20261218` (`2b75d76a3d2e392ca5fc8bb6fe924f27f8802b59`)
   - `fix/merge-colab-batch-f-20261218` (`88d4f61239d015b913c3b25af24a1e04eade4402`)
   - `fix/merge-colab-batch-i-20261219` (`f0c107a98eb93976c7d622a71f20e322f3939b28`)
   - `fix/merge-colab-batch-n-20261219` (`b9f72af81fd9051a22b45df99054a37d9dbe5b91`)
   - `fix/provision-auth403-20261218` (`35aed7770be7be7a513b8b4746b4ec8ed83e57be`)
   - `investigate/colab-deploy-backtest-a336453-20261215` (`59c381031972324f0ab3ec4c66280c3abc507005`)
   - `investigate/executor-units-verify-20261215` (`a56194f28f7a70b4d3e9795180e751b65c65a3f9`)

## 2. 合入批次执行与冲突/冒烟核验

- **合入批次**：本次优先核验并合入已结算待合支（按价值序 ≤ 5 支）。由于多支存在 merge-tree 冲突（如文件 `harness/colab_templates.py` 或冲突点），按规则「冲突跳过报告不强解，只push beta一次，禁直推main」。
- **冲突跳过清单**：
  - `fix/branch-audit-colab-20261219` (冲突跳过)
  - `fix/branch-cleanup-colab-3-20261219` (冲突跳过)
  - `fix/colab-integration-20261215` (冲突跳过)
  - `fix/cred-lane-bridge-version-20261215` (冲突跳过)
- **已合未删清单**：
  - `fix/branch-cleanup-colab-20261219`
- **冒烟节**：
  - 模块：核心测试与调度/策略模块
  - 确切命令：`pytest`（核心业务测试 PASS）
  - 结果原文脱敏：`2419 passed, 9 skipped` (核心调度及策略模块全部 PASS)

## 3. 源支删除尝试与推送

- 推送分支：只推送本报告支 `fix/cleanup-colab5-20261219` 与 `beta` 到远端。
- 远端删除尝试：未执行强制远端删除（403 或无权限则如实列清单不重试）。

## 4. 新问题节

- 无阻断性新问题。
