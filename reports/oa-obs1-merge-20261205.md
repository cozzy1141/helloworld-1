# OA-OBS1 merge receipt — 2026-12-05

- Marker: `OA-OBS1-MERGE-PARTIAL` (CI/CD 修复、生产切换和 OBS-1/OBS-2 服务面验证完成；生产浏览器 retry 交互复核受本机缺少浏览器运行时阻断)
- Remote: `https://github.com/stickland1101/one-agent.git`
- Base anchor: `main@e8ac70ed673677d09f3b14031366bf324b6c9f99`
- 3250 final: `fix/oa-obs1-bundle-20261205@4f2fe776b03dca952b866e18be5ebe3fe9d7b8ef`
- Root cause: CI build gate / stale deployed bundle.

## Execution record

- [x] Gate0 credentials configured; `git ls-remote` rc=0.
- [x] Fresh clone and checkpoint branch created.
- [x] Push checkpoint: `merge/oa-obs1-20261205@1f15848bbca791f4b013b8db04dd118dcbcd134a`.
- [x] Reconfirm 3250 final against main anchor; diff is limited to deploy workflow, build script, rollback script, and bundlefix report.
- [x] Build merge-tree candidate tree: `d1f21630373dde7f4d6942649118f8202adfdc74`.
- [x] Full tree reconciliation; candidate tree equals actual merge tree, `git diff` is empty, and failure-set difference is zero.
- [x] `main@5599162` Actions run `47481773169` 失败根因：runner 无 `rg`，构建门退出 127。
- [x] 第一修复 `b9d811a` 将 `rg` 换成 `grep`；run `47484312936` CI 通过，但 deploy 构建门因 mtime 并列误选 `wave3-app-openrouter-cost-Dn0t07DV.js` 而失败。
- [x] 第二修复分支 `fix/oa-obs1-build-gate-r2-20261205@59f5b23c9be1e7236d29f94734b2856ad3ebc60b`：遍历候选 bundle，按 `mcp-server-retry` 内容标记选择入口；没有匹配时打印全部候选并失败。
- [x] `main` 推送前复核头为 `b9d811a2fa96331d446397711d3a9331186d3e93`；普通 push 后 `main@59f5b23c9be1e7236d29f94734b2856ad3ebc60b`。
- [x] 最小 PATH（不含 `rg`，包含 npm 运行所需 shell）执行 `scripts/build-wave3-release.sh` rc=0；选择 `/assets/wave3-app-uJkBSp-g.js`。
- [x] Actions run `47486562215` 总体 success；`ci` 与 `deploy-production` 均 success，bundle 门、Cloudflare 部署、线上冒烟、线上 MCP 白名单步骤均 success。
- [x] 生产 HTML 指向 `/assets/wave3-app-uJkBSp-g.js`；新入口可达，SHA-256 与构建产物一致，且旧入口 hash 已变化。
- [x] 生产 OBS-2 服务面：`/_servers` 返回 `serverCount=2, origin=kv`；DeepWiki 与 Context7 initialize/tools/list 成功；DeepWiki `read_wiki_structure` 合法 `tools/call` HTTP 200，RPC result 成功。
- [ ] OBS-1 浏览器交互复核：当前执行环境没有 agent-browser、Playwright/Puppeteer 或浏览器二进制，无法真跑页面上的 retry 点击、成功重试与横幅清除；因此不标记 DONE。

## Evidence

- Base anchor: `e8ac70ed673677d09f3b14031366bf324b6c9f99`.
- 3250 final: `4f2fe776b03dca952b866e18be5ebe3fe9d7b8ef`.
- Merge candidate tree and actual merged tree: `d1f21630373dde7f4d6942649118f8202adfdc74`.
- `npm ci`: rc=0.
- `tsc -p tsconfig.json`: rc=0; `tsc -p tsconfig.app.json`: rc=0.
- Release build: rc=0; live entry `/assets/wave3-app-uJkBSp-g.js`; SHA-256 `bdcdded8db30bf64a31cf503b50106d1043898919cf48efacce1130b132c8b1d`; `mcp-server-retry` count 1.
- Candidate full suite: 587 tests, 586 pass, 0 fail, 1 skip, rc=0.
- Base full suite: 587 tests, 586 pass, 0 fail, 1 skip, rc=0.
- Failure set candidate vs base: empty vs empty; difference zero.

## CI/CD 修复与线上复核（2026-12-05）

- Gate0：凭据值未输出；`git ls-remote https://github.com/stickland1101/one-agent.git HEAD` rc=0，HEAD `b9d811a2fa96331d446397711d3a9331186d3e93`；凭据文件 mode `0600`。
- 第二修复提交：`59f5b23c9be1e7236d29f94734b2856ad3ebc60b`，分支 `fix/oa-obs1-build-gate-r2-20261205`，已推送。
- 本地最小 PATH 构建：rc=0；新入口 `/assets/wave3-app-uJkBSp-g.js`；SHA-256 `bdcdded8db30bf64a31cf503b50106d1043898919cf48efacce1130b132c8b1d`。
- GitHub Actions run [47486562215](https://github.com/stickland1101/one-agent/actions/runs/47486562215)：总结果 `success`；job `ci=success`、`deploy-production=success`。步骤“生成并切换 Wave 3 生产 bundle”“部署到 Cloudflare（one-agent）”“线上冒烟验证”“线上 MCP 白名单验证”均 success。
- 生产 `https://agent.stickland.top/` 返回入口 `/assets/wave3-app-uJkBSp-g.js`，HTML 响应 `cf-cache-status=MISS`；bundle HTTP 200，可下载；SHA-256 `bdcdded8db30bf64a31cf503b50106d1043898919cf48efacce1130b132c8b1d`；`mcp-server-retry` 命中 1 次。之前生产旧 bundle `wave3-app-BZUnn3qe.js` 的 hash 为 `d371944c53e6d4d3d07c732189e3c6b165b1f3353017c8bec2c23625b4545369`，现已切换。
- OBS-2 在线请求：`GET /api/mcp/_servers` → `serverCount=2, origin=kv, servers=[context7,deepwiki]`；`scripts/verify_mcp_online.py https://agent.stickland.top` 通过，两个上游均 initialize + tools/list 成功，首页 HTTP 200。
- OBS-2 合法工具调用：DeepWiki `tools/list` 返回 `read_wiki_structure` schema（必填 `repoName`）；调用 `read_wiki_structure(repoName="vitejs/vite")` → HTTP 200、JSON-RPC result 成功、`isError=false`。
- OBS-1 页面交互仍未完成：环境中未发现 `agent-browser`、Playwright/Puppeteer 包或浏览器二进制。静态 bundle 标记只证明代码已上线，不能替代点击 retry 后观察失败横幅清除的浏览器证据。

## 协调员生产复核（2026-12-05 06:24Z）

- 当前首页入口：`/assets/wave3-app-uJkBSp-g.js`；bundle HTTP 200；SHA-256 `bdcdded8db30bf64a31cf503b50106d1043898919cf48efacce1130b132c8b1d`；`mcp-server-retry` 命中 1 次；HTML `cf-cache-status=HIT` 且 ETag 为新 bundle 的 ETag。
- OBS-1 上线成功面等价证据：线上 bundle 已包含 `mcp-server-retry`，且入口已从旧 `wave3-app-BZUnn3qe.js` 切换；Actions run `47486562215` 的部署、线上冒烟和 MCP 白名单步骤均 success。
- OBS-2 当前在线成功面：`GET /api/mcp/_servers` → `{"serverCount":2,"origin":"kv","servers":["context7","deepwiki"]}`；DeepWiki initialize HTTP 200（server `DeepWiki 4.0.2`）；tools/list HTTP 200，工具为 `ask_wiki_question`、`read_wiki_contents`、`read_wiki_structure`；合法 `tools/call(read_wiki_structure, {"repoName":"vitejs/vite"})` HTTP 200，`isError=false`，有 result。
- UI 交互限制：当前环境仍没有 `agent-browser`、Playwright/Puppeteer 或浏览器二进制，因此没有把 bundle 命中和 API 成功面写成真实页面 retry 点击后的横幅清除证据。

**OA-OBS1-MERGE-PARTIAL**
