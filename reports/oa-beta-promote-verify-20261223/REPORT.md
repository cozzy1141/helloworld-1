# OA-BETA-PROMOTE-VERIFY checkpoint — beta c8b737d 晋升 main 前核验

- **Lane**: `fix/oa-beta-promote-verify-20261223`；状态：checkpoint（核验进行中，待补整树门/冒烟/定版建议）。
- **Repo**: `one-agent`；隔离目录 `/work/oa-promoteverify-2e9df31b`；会话专属 tmp `/tmp/oa-promoteverify-2e9df31b`。
- **核对对象**: `beta` = `c8b737ddd28845e0be9a71a617470bf55cdf0063`；`main` = `88aca4dcee33c28e2fc1761f135926958a6f29ee`。

## 0. Gate0 正面核对

- 宿主/工作区：`/work/one-agent` 为 git 仓；`df -BG /work` 可用 104G（≥20G）；租约环境 `BRIDGE_CRED_LEASE=lease-cred-one-agent-20261216`、`BRIDGE_CRED_URL=https://code.stickland.top/v1/cred`（token 脱敏）。
- remote/insteadOf：`/work/one-agent` remote 指向 `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git`；`git config --get-regexp insteadOf` 存在 GitHub→broker、CNB→broker rewrite；凭据走 `cred-git-helper` capability，未入日志/报告。
- 隔离克隆：经 broker 克隆（`--filter=blob:none`，未用 `--no-filter/--unshallow/--find-object`）；未写入共享 checkout。

## 1. 祖先/独有/冲突预判（初步）

- `git merge-base origin/main origin/beta` = `88aca4d`（即 main 是 beta 的祖先）。
- `git rev-list --left-right --count origin/main...origin/beta` = `0 18`（beta 独有 18 提交，main 无 beta 外独有提交）。
- `git merge-tree --write-tree origin/main origin/beta` rc=0，结果树 `f4f331192b7f618b8ee42d476d43f8b415846e6b` 等于 `origin/beta^{tree}`；当前 main 上整提 beta 为 fast-forward / 零冲突。
- 变更面：71 文件（65 新增、6 修改），产品代码仅 `src/app/wave3-app.tsx`、`src/execution/capability-snapshot.ts`、`src/ui/CronPanel.tsx`、`scripts/hooks/pre-push`、`public/index.html` + `public/assets/*`；其余为测试与 reports。

## 2. 整树门/冒烟/登记面/新问题/定版建议

核验进行中，见后续提交补齐。
