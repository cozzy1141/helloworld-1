# OA-BETA-VERIFY25 — one-agent beta 复验第 25 轮（CHECHPOINT）

- Task: `fix/oa-beta-verify25-20261221` · final marker `OA-BETA-VERIFY25-DONE`
- Isolated checkout: `/work/one-agent-verify25-20261221`（本分支唯一后缀；从租约 provision 的 `/work/one-agent` 复制后经 broker fetch）
- Session tmp: `/tmp/lane-oa-beta-verify25-20261221/`
- Host: `1da10b127e75`（12 位 hex 不单独作沙箱证明；已正面核对 `/work`、checkout、broker remote、insteadOf、credential helper）
- Beta head: `9805abe29ee16422041de06068a23cda15596217`（`git ls-remote origin refs/heads/beta`）
- Main: `3a8c24422b27be5cdafda9020de4a05da7d85845`
- Gate0: PASS；磁盘 `/work` 可用 107G（≥20G）。

## 已完成（checkpoint）

- 隔离目录与 broker 通路核对；未匿名克隆私仓、未直连 GitHub 认证。
- beta 头祖先核对：verify21 merge `eff4a01` 是 beta 祖先（rc=0）；verify22 报告 `672c102`、verify24 报告 `892d141` 均非 beta 祖先（rc=1，均为纯报告分支）。
- 关键页真启动冒烟（本地 wrangler `127.0.0.1:8831`）：`/`、`/logs.html`、wave3/pi-logger/catalog 资产、favicon、robots、`/api/mcp/_servers`、`/api/logs/health`、`/api/logs/query` 全 200；未知路由 404。
- 真浏览器（Playwright Chromium headless）冒烟：未配 key 提示与「去配置」焦点、填写后 composer 启用、金库入口 0 命中、删除取消/确认、320/390 无横向溢出、console error 0。
- 回归：eval 50/50 PASS；bundle fresh `wave3-app-oImO4-4a.js` sha256 `a1740502ed0f…a4d3`；typecheck rc=0。

## 待办

- 汇总最终报告（含冒烟节、新问题节）并推最终 marker。
