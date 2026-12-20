# branch-cleanup31 判定报告

## 环境（Gate0 正面条件已满足）
- 隔离目录：/work/bridge-cleanup31-1248（唯一后缀，会话专属）
- 仓库：/work/bridge-cleanup31-1248（git，branch main）
- remote：https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git（已经 insteadOf 指向 code.stickland.top broker；未直连 github.com）
- 磁盘：/work 95G 可用（≥20G）
- 克隆：全量（非 shallow，未使用 --no-filter/--unshallow/--find-object）

## ls-remote 全清单
共 118 个远程分支（见 branches_cleanup31.txt）。保护分支：main、beta（均保留）。无 backup/live 分支；无在飞/供PR 分支识别出。

## 逐支祖先判定（已合并到 main/beta 的祖先才可删）
判定规则：分支 tip 是否为 refs/remotes/origin/main 或 refs/remotes/origin/beta 的祖先。

结果：
- main：是 main 的祖先 → 保护（保留）
- beta：是 beta 的祖先 → 保护（保留）
- 其余 116 个分支：均不是 main/beta 的祖先 → 不可删除，列入 不明保留列清单

## 删除动作
- 可删除候选：无（除 main/beta 外无祖先分支；且按约定 禁删分支，未执行任何删除）
- 403 记录：无（未尝试删除）

## 本分支推送
- 创建并推送：fix/branch-cleanup31-20261220（来自 main HEAD）
- 禁直推 main/beta：未触碰
