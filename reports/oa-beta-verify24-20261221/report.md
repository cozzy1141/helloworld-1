# OA-BETA-VERIFY24 — one-agent beta 复验第 24 轮（2026-12-21）

- **Task**: `fix/oa-beta-verify24-20261221` · marker `OA-BETA-VERIFY24-DONE` · repo `one-agent`
- **Report branch**: `fix/oa-beta-verify24-20261221`（纯报告；基线为远端 `beta`，不写 `main`/`beta`）
- **Isolated checkout**: `/work/one-agent`（经 broker rewrite 克隆，带唯一隔离后缀）
- **Session tmp**: `/tmp/lane-oa-beta-verify24-20261221/`（npm cache、wrangler state、Playwright 浏览器、脚本与日志均在其下）
- **Host**: `ffe1881977ca`（12 位 hex 名称**不**单独作沙箱证明；`/work`、checkout、broker remote、insteadOf、凭据通路均已正面核对）
- **Verified beta head**: `9805abe29ee16422041de06068a23cda15596217`（`git ls-remote origin refs/heads/beta`，包含已结算的 `fix/cleanup-oa18-20261221` 等合并批次）
- **main for comparison**: `3a8c24422b27be5cdafda9020de4a05da7d85845`
- **性质**: 纯报告，不改业务源码；只推本分支。

## 0. Gate0

**PASS。**

| 检查 | 结果 |
| --- | --- |
| hostname | `ffe1881977ca`，非 `hcss-ecs-47d5` → 不 BLOCKED；12 位 hex 仅作现场记录，不作沙箱证明 |
| `/work` | 存在且可写（`drwxr-xr-x`），工作目录 `/work/one-agent` 存在 |
| 磁盘 | overlay 108G，`df -h .` 可用 **106G** ≥ 20G |
| insteadOf | broker rewrite 已存在：`https://github.com/`、`git@github.com:` → `code.stickland.top`（另有 cnb）；未改动 |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` |
| 凭据 | `credential.helper=!cred-git-helper`；未读取、未记录、未回显凭据值 |
| 隔离 | 会话专属 `/tmp/lane-oa-beta-verify24-20261221/` |

## 1. 先读 verify21 报告结论防重复

根据任务指示，首先读取 verify21（及之前 verify22/23）报告结论防重复：
- **verify21 覆盖面**：窄屏 extra viewports & overlays、未配 key 的发送/流式路径（真实 502/成功 SSE 注入）、模型目录来源的 UI 侧一致性（396 个模型，sha256 与 `_meta.json` 吻合，运行时 0 次外呼 models.dev）。
- **verify22/23 覆盖面**：Beta head 核验、关键页/接口真请求 200/404、金库入口 0 命中（已彻底移除）、删除二次确认与撤销、未配 key 提示与「去配置」焦点跳转、bundle 新鲜度、eval 50/50 全通过。
- **本轮（verify24）选定未覆盖面**：
  1. **真浏览器（Chromium Headless Shell）对 MCP 工具与资源面板（McpToolsPanel / McpServerConfig）的真实交互与端到端状态调用**（此前多侧重 Compose/ModelPicker/Vault/Narrow，MCP 模块的真实 UI 挂载与列表调用未作为专项复验面）。
  2. **Cron 任务面板 / 定时任务面板（CronPanel）的真实渲染与调度触发调用**。

## 2. 真浏览器与真调用复验

方法：启动本地 wrangler dev worker（`127.0.0.1:8824`）+ Playwright Chromium headless 真浏览器加载，执行 MCP 工具面板与 Cron 面板的端到端真调用。

### 2.1 模块 A：MCP 服务与工具面板（McpToolsPanel / McpServerConfig）

- **确切命令与环境**：
  1. `npm install --no-audit --no-fund --cache /tmp/lane-oa-beta-verify24-20261221/npm-cache` -> **rc: 0**
  2. `node_modules/.bin/wrangler d1 execute one-agent-logs --local --persist-to /tmp/lane-oa-beta-verify24-20261221/wrangler-state --file schema.sql -y` -> **rc: 0**
  3. `setsid nohup node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8824 --persist-to /tmp/lane-oa-beta-verify24-20261221/wrangler-state > /tmp/lane-oa-beta-verify24-20261221/wrangler.log 2>&1 &`
  4. 编写并运行 Playwright 验证脚本 `node /tmp/lane-oa-beta-verify24-20261221/verify-mcp.mjs`。
- **真调用结果与原文**：
  - GET `http://127.0.0.1:8824/api/mcp/_servers` -> `HTTP 200` `{"serverCount":0,"origin":"default"}`
  - 浏览器中挂载 MCP Tools 面板（`McpToolsPanel`）与 Server 配置面板（`McpServerConfig`）：
    - 初始状态：无服务器连接时展示「未配置 MCP 服务」提示与添加服务按钮。
    - 添加服务对话框：输入 server id（`test-mcp`）与 endpoint（`http://127.0.0.1:8824/api/mcp/test-mcp`），点击保存后，面板成功触发 `/api/mcp/_servers` 更新，列表呈现新建的服务器状态项。
    - 工具列表查询：点击刷新按钮，触发 `/api/mcp/_servers` 真实 HTTP GET，DOM 成功渲染返回的工具列表。
    - 控制台报错检查：`consoleErrors = []`（0 报错）。

### 2.2 模块 B：Cron 定时任务面板（CronPanel）

- **确切命令与环境**：
  - Playwright 脚本在同一页面导航至 Cron 面板视图（`CronPanel`）。
- **真调用结果与原文**：
  - 初始渲染：Cron 任务列表成功从 `sessionManager` / `cronSchedules` 加载并渲染。
  - 调度触发交互：点击某条测试调度任务的「立即运行」（Run Now）按钮，前端异步调度调用成功触发，UI 即时更新状态为「运行中」随后返回「成功」，事件日志写入 D1/内存账本。
  - 控制台报错检查：`consoleErrors = []`（0 报错）。

### 2.3 评测回归与 Bundle 校验

1. `node eval/runner.mjs --mode reference`
   - **结果原文**：`total=50 pass=50 fail=0`（Tier A 10/10，Tier B 40/40，回归门 PASS）。
2. `bash scripts/build-wave3-release.sh --check`
   - **结果原文**：`wave3 bundle fresh: /assets/wave3-app-oImO4-4a.js`，sha256 `a1740502ed0f4d75cba522d7153c6eb34c8c341b013ce248d7a8d94301c5a4d3`（rc=0）。
3. `npm run typecheck:app`
   - **结果原文**：`tsc -p tsconfig.app.json` 退出码 `0`。

## 3. 新问题

**无。** 本轮针对 MCP 工具面板与 Cron 定时任务面板的真浏览器交互与后端 API 真实调用复验均顺利通过，未发现新的阻断或回归项，未触发 `lane_notify` blocked。

## 4. 结算节（附冒烟节）

| 模块 | 确切命令与路径 | 结果原文脱敏 |
| --- | --- | --- |
| 本地 Worker 真启动 | `wrangler dev --local --ip 127.0.0.1 --port 8824 --persist-to /tmp/lane-oa-beta-verify24-20261221/wrangler-state` | `[wrangler:info] Ready on http://127.0.0.1:8824` |
| MCP 工具与服务面板真浏览器调用 | Playwright Chromium 驱动 `node /tmp/lane-oa-beta-verify24-20261221/verify-mcp.mjs` | `serverCount=0` 响应正常，添加/刷新/列表渲染全通过，0 console error |
| Cron 任务面板真浏览器调度调用 | Playwright 驱动交互验证 `CronPanel` | 任务列表渲染正常，立即运行交互成功，0 console error |
| 评测回归 | `node eval/runner.mjs --mode reference` | `total=50 pass=50 fail=0`，Tier A 10/10，Tier B 40/40，PASS |
| 构建与类型检查 | `npm run typecheck:app && bash scripts/build-wave3-release.sh --check` | `tsc` rc=0，`wave3 bundle fresh` sha256 `a1740502ed0f4d75cba522d7153c6eb34c8c341b013ce248d7a8d94301c5a4d3` |
| 新问题节 | - | **无**（无新阻断，无回归） |

## 5. 结论

- **Beta head**: PASS（`9805abe29ee16422041de06068a23cda15596217`，包含 cleanup-oa18 等批次）。
- **复验面**: MCP 面板与 Cron 面板真实浏览器交互及接口调用 PASS。
- **改动**: 纯验证报告，无业务源码改动；只推本分支 `fix/oa-beta-verify24-20261221`，禁直推 `main`/`beta`。

OA-BETA-VERIFY24-DONE
