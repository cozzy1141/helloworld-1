MERGE-BRIDGE-CI-DONE

# Bridge merge lane CI（合并 CH 结算支 -> beta）

- Lane：`fix/merge-bridge-batch-ci-20261220`；Trace：`7d918c84`
- Marker：`MERGE-BRIDGE-CI-DONE`
- 目标：核对 CH 结算分支头/冒烟节，祖先/独有核后合入 `beta`，仅 push `beta` 一次；不推 `main`
- 隔离目录：`/work/bridge-ci-20261220-7d918c84`
- 会话临时目录：`/tmp/lane-merge-bridge-batch-ci-20261220-7d918c84`
- 远端：`https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git`（经 `insteadOf` 指向 broker；未匿名直连 GitHub）

## 1. Gate0

- `/work/bridge` 是 git 仓；`origin` 为 broker URL；`git config --get-regexp insteadOf` 显示 `github.com` / `git@github.com:` -> broker，`cnb.cool` -> broker。
- `df -h /work`：可用约 `105G`，>= 20G。
- 主机名 `868aaa08ad02` 为 12 位 hex，未单独作为沙箱证明；以租约环境、隔离目录与 broker 远端为准。

## 2. CH 结算支核对

| 项 | 值 |
|---|---|
| CH 远端头（ls-remote） | `31d9832864630172c7e795e04c9ce0fbd17e35d2` |
| 合前 `beta` 头 | `e24edb682c6896f0c0db1298a8a8a554f0b5f108` |
| `beta` 是否为 CH 祖先 | YES（`git merge-base --is-ancestor origin/beta origin/fix/merge-bridge-batch-ch-20261219` rc=0） |
| CH 独有提交数 | 1（`31d9832 docs(report): settle MERGE-BRIDGE-CH-DONE (batch CH -> beta)`） |
| CH 独有变更 | `A reports/merge-bridge-batch-ch-20261219.md` |
| CH 冒烟节 | 报告 §4 在目标头 `e24edb6` 真构建/关键包/真实 dash 启动，原文 `冒烟综合判定：**PASS**` |

无待合冲突内容；CH 支只比 `beta` 多 1 个报告提交。

## 3. 状态

CHECKPOINT：CH 结算支已核对，待合并、合后冒烟、push `beta` 一次与源支删除尝试。
