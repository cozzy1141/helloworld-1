# colab bootstrap 合入报告 (feat/colab-blocking-bootstrap-20261205 → main)

状态：**IN PROGRESS**（骨架已入仓，Gate0(ls-remote) 通过，合入未执行，终稿 marker 待全部门禁闭环后填）

- 显式远端：https://github.com/stickland1101/colab-lab.git （仅此显式远端，未从任何租约文件推断）
- 合入源（题面）：`feat/colab-blocking-bootstrap-20261205` @ `8825da3a`（3459 DONE + 3470 复验 PASS @ `9c1e18e3`）
- 基线 main（题面）：`90c0dde`（3485 kernelerr 合入已落地，Gate0 回读为准）
- 合入预备参照：3531 合入预备 DONE @ `992d3d0`（gated 3485，预备表待 Seg1 对新头重算）
- 合入分支：`merge/colab-bootstrap-20261206`（本骨架分支，基于 `90c0dde`）
- 串行唯一 main 写者：本 lane；保活/H3 合入排本刀后，不抢写者
- 禁令：禁部署、禁拉镜像、禁启 kernel、禁改预算/probe/spec；启用门保持关闭。只合入不部署。

## Seg0 Gate0（骨架回读前）

| 项 | 结果 |
| --- | --- |
| 凭据 | `mkdir -p ~/.config/git && cp /work/credstage/.git-credentials ~/.config/git/credentials && chmod 600 && git config --global credential.helper store` 已执行（值未打印） |
| `timeout 60 git ls-remote <远端> HEAD` | rc=0，回读 `90c0ddedbeb58ba03532560105dba5389413df1b`（与题面 main `90c0dde` 一致） |
| `git ls-remote refs/heads/main feat/...` | main=`90c0dde…`、feat=`8825da3acb34a5047ee1882e212cc5f7bfb71dfc`（与题面一致，详见终稿回读表） |
| 取仓方式 | `git clone --depth 1 --filter=tree:0 --sparse --branch main`（禁 `blob:none`、禁全量 clone） |
| 实际后端与主机名 | remote 优先；后端=GitHub 远端 `github.com/stickland1101/colab-lab.git`；主机名见终稿（运行机 hostname 实测） |
| 数据产物纪律 | 只写 Drive（rclone 配置 `/work/rclone-stage/rclone.conf`、二进制 `/work/rclone-bin-stage/rclone`，写前 `rclone about` 查余量），不写本地数据产物、不进 git（工作克隆/测试日志为过程文件，终稿注明实际处置） |

## Seg1 3531 预备表 × 新头 merge-tree 冲突面重算（待填）

- 待取 3531 预备报告（`merge/bootstrap-mergeprep-20261206` @ `992d3d0`）预备表，逐项对新头 `90c0dde` vs `8825da3a` 的 `git merge-tree` 结果重算：冲突文件/区块、与预备表预期差、处置决策（是否需 rebase、冲突解决策略）。禁改预算/probe/spec，启用门关闭。

## Seg2 Rebase + 合入构造（待填）

- 按 Seg1 决策执行 rebase（若预备表/冲突面要求）或直接 `--no-ff` 合入构造，记录新头/父链/冲突处置；合入源原哈希是否保留为祖先按实际构造如实登记。

## Seg3 双侧全量测试门禁（待填）

- 口径：`pytest -q -p no:randomly`，基线 `90c0dde` 与合入树同解释器/同依赖/同参数同步重跑（基线 25F 口径）；失败集去重排序求对称差，门禁=对称差为零。慢段单文件拆分口径若沿用 3485 合入口径须在此明示并双侧一致。

## Seg4 --no-ff 合入 main + push + ls-remote 回读（待填）

- `--no-ff` 合入后 push 至 `origin/main`（fast-forward 链），推后逐项 `ls-remote` 回读 main/合入分支/feat 头，祖先核验如实登记。

## Seg5 终稿入仓 + 合入后冒烟任务书（待填）

- 本报告终稿随合入入仓并 push 回读；附合入后冒烟任务书（只写任务书不执行：禁部署/禁拉镜像/禁启 kernel/启用门关闭）。
- 终稿 marker：`COLAB-BOOTSTRAP-MERGE-DONE` / `COLAB-BOOTSTRAP-MERGE-PARTIAL`（仅终稿文本有效，骨架无 marker 效力）。
