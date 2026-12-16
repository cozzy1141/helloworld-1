# cred-multirepo-v3-0433 结算报告

状态：隔离 checkout checkpoint。后续只快进 `fix/cred-multirepo-v2-20261217`，不推 `main` 或 `beta`。

- Gate0：executor `39a59e4a2ac5`，正面验证 `/work` 存在；`/work` 和 `/tmp` 可用约 106 GiB。共享 `/work/bridge` 无 `.git`，未写共享目录。
- 使用专属 HOME 的 GitHub → broker rewrite 和已有 capability helper（未读取、输出或提交密钥），`--single-branch --branch main --depth=1 --filter=tree:0` clone；隔离 worktree 基于 `a25c80792c9c1c192459c2d7d9f36fec0c833e28`。
- 修改范围：broker 的逐仓 capability、grant 与 relay 删除边界；不改放置调度、checkout gate 或迁移调度。

## 新问题

- 将 `BRIDGE_CRED_URL` 基址当作 Git 前缀会收到 404（非授权拒绝）。按已知 gateway 入口 `${BRIDGE_CRED_URL%/}/v1/git/git/github/` 配合仅在此入口使用的 `cred-git-helper`，clone 已恢复；建议 executor 明确提供 canonical Git 前缀/引导。
