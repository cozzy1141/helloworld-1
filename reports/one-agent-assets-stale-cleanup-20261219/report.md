# one-agent public/assets 陈旧 wave3 bundle 清理（2026-12-19）

- 分支：`fix/one-agent-assets-stale-cleanup-20261219`
- Marker：`OA-ASSETS-STALE-CLEANUP-DONE`
- 基线：`origin/main=666b198`；交叉核对 `origin/beta=e158376`（实取，未推送）
- 隔离 worktree：`/work/oa-assets-20261219-01a28a62`；会话临时目录：`/tmp/oa-assets-20261219-01a28a62`
- 背景：PLAN §7；6093 教训（勿删 beta live 闭包）；前次同类清理 `fix/one-agent-assets-wave3-cleanup-20261218`

## 1. 删前清点（证据先行，未删除）

只读脚本：`audit_assets.py`（引用图/闭包）、`audit_decision.py`（决策）。
原始证据：`evidence-pre-delete.json`。

- main live 闭包：`index.html` 7 个文件、`logs.html` 2 个文件；均不含 `wave3-app-*`。
- main 回滚闭包：`index-839347bd86.js`（上一 live）4 个、`index-bae96fb698.js`（README 回滚入口）4 个；均不含 `wave3-app-*`。
- main 旧 wave3 闭包：根 `wave3-app-BZUnn3qe.js`，19 个文件（18 个 wave3 + `providers/compat/meta.json`）。
- beta `e158376`：63 个 `wave3-app-*`，3 套极大闭包各 26 个（25 wave3 + 1 个 provider JSON）；并集覆盖全部 63 个，`outside_union=[]`。
- CI pin（deploy.yml/.cnb.yml 的 `public/assets/*`）：无 `wave3-app-*`。

决策：删除 16 个（2,185,717 B）；保留 2 个与 beta 三套闭包共享的 chunk
（`wave3-app-openrouter-cost-Dn0t07DV.js`、`wave3-app-sanitize-unicode-cmozpu7l.js`，共 733 B）。
16 个待删文件均满足：不在 main live/回滚闭包、不在 beta 闭包并集、非 CI pin、
`public/assets` 之外无引用、旧闭包之外无 asset 引用。
