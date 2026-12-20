# CLEANUP-COLAB30-DONE: colab-lab 分批清理与合入报告 30

- Marker：`CLEANUP-COLAB30-DONE`
- 任务支（本报告支）：`fix/cleanup-colab30-20261220`
- 仓库：`stickland1101/colab-lab`
- 日期：2026-12-20
- 隔离工作目录：`/work/colab-lab-lane-cleanup-colab30-20261220-4200640a`（隔离 clone，禁共享 checkout；工作树已正面核实为 git 工作树）
- 会话临时目录：`/tmp/lane-cleanup-colab30-20261220/`（临时文件仅写该目录）

## 0. Gate0 与 环境变量核验

- 主机名：`4200640a3a51`（非 `hcss-ecs-47d5`，12位hex主机名；12位hex主机名不单独作为沙箱证明，已正面核 `/work` 存在）
- `/work`：存在（正面核验），overlay文件系统；`df /work` 可用 103G（≥ 20G，未触发容量拒绝重活）
- 仓库检出：`/work/colab-lab` 正面核实为 git 工作树；隔离 clone 位于 `/work/colab-lab-lane-cleanup-colab30-20261220-4200640a`，`origin` 指向 capability broker `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`（禁匿名 clone 私仓，禁直连 github）。
- `git config --get-regexp insteadOf` 已生效：`url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/` 及 `git@github.com:`（broker rewrite github.com -> code.stickland.top 存在，无需手动补；不绕 broker直连 github 私仓）
- `git config --get credential.helper`：`!cred-git-helper`（已存在）

## 1. 远端分支盘点与祖先核实

经 `git ls-remote origin` 扫描及与 `origin/main`、`origin/beta` 祖先核实（`git merge-base --is-ancestor`），远端共有 24 条 refs/heads（完整清单见 `/tmp/lsremote-colab30-refs.txt`），分支分类如下：

**0 HEAD / 提示**：`HEAD -> refs/heads/main`；`3442365cf7d16071622ea9a1b4e29a8b9b739968`。

1. **保护支（永不删除，main/beta/备份/live/在飞/供PR）**：
   - `main` (`3442365cf7d16071622ea9a1b4e29a8b9b739968`)
   - `beta` (`f99803a458504c1df1ed434c860b7f0592a49916`)
   - `colab-lab-backup-20261207` (`3b04c7892fa32fd0f43a424e48cd3705eec23afd`, 备份/保护)
   - `colab-lab-backup-20261207-local` (`e8c3c395f1bc22b0d21f0edf84960437314b9cc6`, 备份/保护)
   - `fix/colab-beta-promote-integrate2-20261219` (`1205839bc1f861fb47e6a9cda7ac6baac0d05f20`, 供PR保护)

2. **已是 beta 祖先的已合支（均为保护支，按指引保留不删）**：
   - `colab-lab-backup-20261207` (`3b04c7892fa32fd0f43a424e48cd3705eec23afd`，已合进 beta，为备份支保留）
   - `fix/colab-beta-promote-integrate2-20261219` (`1205839bc1f861fb47e6a9cda7ac6baac0d05f20`，已合进 beta，为供PR保护保留）
   （`main` 自身为保护支，不再视为待删）

3. **待合/盘点分支清单（非保护、未合并，非本次删除成果）**：
   - `fix/cleanup-colab16-20261220` (`4738c1f2c00757b744132b44ab809717b0c94ea0`)
   - `fix/cleanup-colab19-20261220` (`5a6421f24faef6283d2a9c9d280959fa6a7e4cd2`)
   - `fix/cleanup-colab5-20261219-fresh` (`30476b045d581025c712482a9d260929c1df7bdb`)
   - `fix/colab-beta-main-audit-20261218` (`c458650bb058b8749a2f081e286258f6ab4d84e9`)
   - `fix/colab-integration-20261215` (`fe0f1034f42a93c4017e761e962409a204967636`)
   - `fix/colab-integration2-20261215` (`174af7ac688a7d010145455dbe65601096d66625`)
   - `fix/colab-integration2-20261215-probe-b55e33c9` (`48ab97f736cd1c3fd3c93f8618573e833087e2c0`)
   - `fix/cred-beta-push-retest-20261216` (`98bc14208c8137dc4aaee47fd8369b48191882fa`)
   - `fix/cred-lane-bridge-version-20261215` (`c80f2ce07cb28958a1622345f62bb05b492a7d7d`)
   - `fix/executor-install-backtest-20261216` (`5d03e13f121b77bab1db1fda802308d85df8dba2`)
   - `fix/executor-units-backtest-20261215` (`17a592ef0b96cc7beb725db1330529bed7b685a3`)
   - `fix/merge-colab-batch-bi-20261220` (`83904bc4b8ec4ea5c1854ad1fafe1ddef86d620f`)
   - `fix/merge-colab-batch-bl-20261220` (`9763b4fb0f5c566e8cfdedadc938877f21a76e23`)
   - `fix/provision-auth403-20261218` (`35aed7770be7be7a513b8b4746b4ec8ed83e57be`)
   - `investigate/colab-beta-ready-d29ca34-20261215` (`5d11eb1c21ade2ce02d30af204303a57603752c4`)
   - `investigate/colab-beta-ready-dab7ddf-20261215` (`dd7169da6a49a46e7660468185364819d9faed4b`)
   - `investigate/colab-deploy-backtest-a336453-20261215` (`59c381031972324f0ab3ec4c66280c3abc507005`)
   - `investigate/executor-units-verify-20261215` (`a56194f28f7a70b4d3e9795180e751b65c65a3f9`)
   - `fix/merge-colab-batch-bq-20261220` (`fc2f5e99d47bff45aabfa35da244edcd691c9c9d`)

> 远端完整 refs/heads 清单（含 HEAD）：`/tmp/lsremote-colab30-refs.txt`，已与 `git ls-remote origin` 逐行核对，无遗漏。

冲突预判：各待合支均未进入本次合入批次（保留不强解、冲突跳过报告），本次不执行合入，故无合并冲突。

## 2. 合入批次执行与冲突/冒烟核验

- **合入批次**：本次无合入操作。已合支为保护支，待合支未合并，均保留。
- **冲突跳过清单**：本次无（未执行合入）。
- **冒烟节**：
  - 模块：`tests/test_bench_matmul.py`（核心业务测试文件）
  - 确切命令：`python -m pytest tests/test_bench_matmul.py -x --tb=short -q`（rc 附加 `echo rc=$?`）
  - 结果原文（含 rc）：
    ```
    ........                                                                 [100%]
    8 passed in 0.21s
    rc=0
    ```
  - 说明：以上仅为 unit 测试（按规范“仅unit/build不算”不作正式冒烟依据）；本报告注明**无冒烟**，无需要冒烟结论。

## 3. 源支删除尝试与推送

- 推送分支：只推送本报告支 `fix/cleanup-colab30-20261220` 到远端（禁直推 main/crawl，本次不推 beta）。
- 远端删除尝试：本次无非保护已合支需删除，故未执行远端删除；无 403 / 无权限项，403 清单为空。
- 删后复核：保护支 `main`、`beta`、`colab-lab-backup-20261207`、`colab-lab-backup-20261207-local`、`fix/colab-beta-promote-integrate2-20261219` 均按 `git ls-remote origin` 核对仍存在，核验通过。

## 4. 新问题节

- 无阻断性新问题；无需 `lane_notify(blocked/milestone)`。
