# bridge acp-remote 0.1.28 发布报告（build + release only）

- 日期：2026-12-07
- 分支：`release/acp-remote-0.1.28-20261207`
- 唯一合法远端（显式）：`https://github.com/stickland1101/bridge`（未从租约文件推断）
- 前提 main（派发/开工实读一致）：`e9d269a0554f5d9192934a7459725ad9eea5dda4`
- 上一版：`0.1.27`（发布车 `reports/acp-remote-0127-release-20261207.md`）
- 本车范围：仅升版 + 构建 + 发布 + 报告；携带已合入 main 的错误路径假关修复（merge `c19f4870c6b5c1071a7a8c457e069046c4c7324a`，候选 `6e18641a2b096d205c7800f6e4ad8a1e06a0b46b`，第6步复验 PASS `838ab2f65b801ec91c5ac9a3412e6461f41b29ab`）。不改守卫语义/启用门/probe/spec 语义；控制面部署与冒烟由监督在 DONE 后执行，本刀不部署、不重启生产容器。

## 0. Gate0

- 凭据：`mkdir -p ~/.config/git` → `cp /work/credstage/.git-credentials ~/.config/git/credentials` → `chmod 600`；`credential.helper=store`。
- `GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/stickland1101/bridge refs/heads/main` → rc=0，`e9d269a0554f5d9192934a7459725ad9eea5dda4`（== 派发前提 main，无漂移）。
- `gh auth status`（使用 credential token，仅报状态）→ rc=0，`github.com` / 账号 `stickland1101` / `GH_TOKEN` / Active account=true；未打印 token 值。

## 1. S0 骨架

- 从开工实读 main `e9d269a` 建分支 `release/acp-remote-0.1.28-20261207`（worktree `/work/bridge-release-0128`）。
- 骨架报告先行提交并推送；回读结果见下方“骨架回读”追加段。

<!-- SECTIONS-BELOW -->
