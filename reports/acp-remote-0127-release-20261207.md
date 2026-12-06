# bridge acp-remote 0.1.27 发布报告（build + release only）

- 日期：2026-12-07
- 分支：`release/acp-remote-0.1.27-20261207`
- 唯一合法远端（显式）：`https://github.com/stickland1101/bridge.git`（未从租约文件推断）
- 前提 main（基线）：`b82221049f1eaccafe9f37ca42d522410c45d53c`
- 上一版：`0.1.26`（FI + termdisplay + pump 宽限合车，已部署）
- 本车范围：**仅版本号与发布物**。不改守卫语义、不改启用门 / probe / spec 语义（spec 仅更新 acp-remote 版本 / sha 钉子）。控制面部署由监督在 DONE 后执行，本刀不部署。

## 0. Gate0

- 凭据：`~/.config/git/credentials` 与 `~/.git-credentials` 均 600，`credential.helper=store`。
- `GIT_TERMINAL_PROMPT=0 git ls-remote ... refs/heads/main` → rc=0，`b82221049f1eaccafe9f37ca42d522410c45d53c`（== 前提 main，无漂移）。
- `gh auth status` → 可用（账号 stickland1101，Actions 查询就绪）。

（后续各段在完成时回填。）

<!-- SKELETON -->