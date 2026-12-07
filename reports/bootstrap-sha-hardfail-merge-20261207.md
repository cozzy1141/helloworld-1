# bootstrap sha 失配硬失败守卫合入报告（2026-12-07）

## Seg0 Gate0 / 派发落点 / 前提与回滚点
- 派发：当前会话即 `custom:pi-remote`，运行于 Colab 后端 `colab-h`（bridge serve -name colab-h，roots=/work,/tmp,/content）；未二次派发、未本地兜底。原因：题面要求派发只走 pi-remote；本会话由 bridge 以 pi-remote 派发并在题面工作目录 `/home/collin/colab-lab` 执行。
- Gate0：`mkdir -p ~/.config/git` → `cp /work/credstage/.git-credentials ~/.config/git/credentials` → `chmod 600`，凭据值未输出；`git ls-remote` 显式远端 rc=0。
- 远端（显式给定，未从租约推断）：`https://github.com/stickland1101/colab-lab.git`。
- 实测头逐字一致：main=`6dbaa2a7368a47a56e7af1978c30aa0c18fcd397`；fix=`7a0cd65c39105b544506574fc7184affff879430`；verify=`eee11e687d612b2070900adb4fc157f3fbb9bfcd`。main 未漂移，无 BLOCKED。
- 前提 main 即上述 SHA；回滚点（前提 main 全 SHA）：`6dbaa2a7368a47a56e7af1978c30aa0c18fcd397`。
- 合入分支：`merge/bootstrap-sha-hardfail-20261207`，自前提 main 切出。
- 证据分支保留不删：fix/verify 头如上。

## Seg1 M1 试合入（前提 main 复核，0 冲突）
- 操作：`git checkout -B merge/bootstrap-sha-hardfail-20261207 6dbaa2a7368a47a56e7af1978c30aa0c18fcd397` → `git merge --no-ff origin/fix/bootstrap-sha-hardfail-20261207`；ort 自动合并 rc=0，冲突 0，合入 commit `58b25a2004b8134eea60a3724d14ea2472111298`。
- 合入分支 push rc=0；ls-remote 回读 `refs/heads/merge/bootstrap-sha-hardfail-20261207 58b25a2004b8134eea60a3724d14ea2472111298`。
- 合入树语义核对四件（按前提 main 复核，未假设复验结论自动平移）：
  - ① sha 失配：两条渲染路径均返回 `fatal-sha-mismatch expected=… actual=…`，`ensure_artifacts` 聚合成 `fail(...)` → SystemExit(1)；发生在 `install_pi`/`start_bridge`（kernel: `ensure_bridge`/`ensure_pi`）之前，initialize 前硬失败。
  - ② pin 漂移：manifest pin 改为 `f*64` 后同一 payload 触发 rc=1 且 expected/actual 精确打印，无静默放行。
  - ③ sha 一致：同 payload/同 pin 正常 `downloaded` 并安装到 dest；渲染透传 `required/class` 仍为 False/adapter，适配器 `_is_required_artifact` 判定为真，无回归。
  - ④ credstage：fresh HOME 落位 0600、显式远端 ls-remote rc=0、staging 缺失 RuntimeError→rc=3；接线在 colab 模板与 kernel-blocking main 均在位。
- 前提 main 侧其他语义在位：disk_guard/ENOSPC 接线、gzip 打包、Kaggle dataset mount 修复标记均未被候选覆盖（候选仅改 5 文件，0 冲突）。
- 定向测试：sha 6 passed rc=0；credstage 9 passed rc=0；plug provider 14 passed rc=0。

## Seg2 M2 双侧全量对账（rc / 计数 / 对称差原文）
- 隔离 worktree：premise @ `6dbaa2a7368a47a56e7af1978c30aa0c18fcd397`、merged @ `58b25a2004b8134eea60a3724d14ea2472111298`；同机同解释器 Python 3.13.18 / pytest 8.4.2（双侧实测一致）。
- 命令：`python3 -m pytest tests -q -p no:cacheprovider -rf`；`nohup setsid` 脱离运行，30s 间隔轮询 `.out` 与 `.rc`，两侧完整收尾（premise 431.59s / merged 431.58s）；未注入 sleep/retry、未 Skip、未放宽断言。
- 双侧 rc 与计数：premise rc=1，`25 failed, 1411 passed, 8 skipped`；merged rc=1，`25 failed, 1417 passed, 8 skipped`。passed +6 来自候选新增 6 个确定性用例；failed/skipped 无差异。
- 失败集提取：`grep '^FAILED ' *.out | sed 's/ - .*//' | sort -u` → premise 25 行、merged 25 行。
- 对称差原文：`comm -23 premise.failures merged.failures` → （无输出，0 行）；`comm -13 premise.failures merged.failures` → （无输出，0 行）；`diff -u premise.failures merged.failures` → （无输出，rc=0）。symdiff=0+0=0，门禁达成。
- red 项先分类再结论：见 Seg3；本段不据计数差异下结论。
