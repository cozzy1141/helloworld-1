# OA-Wave3-Acceptance · 新 bundle 验收清单

- Marker: `OA-Wave3-Acceptance`
- Date: 2026-11-27 (UTC)
- 对象 bundle: `public/assets/wave3-app-Cvq9KQYX.js` · 310,950 B · md5 `d92761c8cae75ffff75f31f6e56ec481`
- Live bundle（未动）: `tests/fixtures/legacy-index/index-6b43af336f.js` · md5 `062c3ed66686c707853eeedd454ca829`；`public/index.html` 仍引用旧 bundle（`grep -c wave3-app public/index.html` = 0）
- 验收环境：真实 Chromium（Playwright）headless，经隔离本地静态服务加载，**不是** jsdom/静态分析，不碰 live。

## 0. 为什么不用 P0 oracle

P0 oracle（`tests/session_entries_v49_backtest.py`）校验的是**旧 live 产物** `index-6b43af336f.js` 里的 `__piV49*` 字符串补丁面。新 bundle 是独立 React 外壳（Vite 构建、零个 `__piV49*` 标识），P0 对它不适用（实测新 bundle 仅负对照 S1c 通过）。因此本清单是**另定**的独立验收，不复用也不谎称 P0。

## 1. 验收工具链（adopt / reject）

| 工具 | 版本 | License | repo | 结论 / 理由 |
|---|---|---|---|---|
| **Playwright**（`playwright`） | 1.65.1 | Apache-2.0 | https://github.com/microsoft/playwright | **adopt**：真实 Chromium；一等公民的 console / pageerror / requestfailed 捕获；内置截图；API 稳定；与 node 22 兼容 |
| Puppeteer | — | Apache-2.0 | https://github.com/puppeteer/puppeteer | reject：同为真实 Chromium，但此场景 Playwright 的断言/等待/多事件捕获开箱更全，无额外收益 |
| vitest browser mode | — | MIT | https://github.com/vitest-dev/vitest | reject：本质仍需真实浏览器（Playwright/WebdriverIO provider），多一层框架；本任务只要一个独立 E2E 脚本 |
| jsdom / happy-dom | — | MIT | https://github.com/jsdom/jsdom | reject：**非真实浏览器**，无法作 E2E；只用于组件级静态渲染验证（见 §5 的补充手段） |

浏览器：Playwright Chromium build 1255（Chrome for Testing 159.0.8154.6）。OS 依赖经 `npx playwright install-deps chromium` 安装。

## 2. 隔离预览（不碰 live）

- 方式：E2E 脚本内置一个 **仅绑定 127.0.0.1** 的静态服务（`node:http`），`GET /` 从内存返回一份 **预览专用预览 HTML**（不写盘、不覆盖 `public/index.html`），`GET /assets/*` 只读映射到 `public/assets/`。
- 隔离点：① 只监听回环，无公网/隧道；② 预览 HTML 是脚本内字符串，**未写入 `public/`**，`public/index.html` 零改动；③ 不部署 Worker、不建子域名、不改 agent.stickland.top 线上入口。
- 预览地址：`http://127.0.0.1:<随机端口>/`（每次运行临时端口；本次运行见 `eval/acceptance-evidence/results.json#meta.base`）。
- 入口：`<div id="app"></div>` + `<script type="module" src="/assets/wave3-app-Cvq9KQYX.js">`（bundle 为自包含 ESM，无 chunk/外链）。

## 3. 逐项验收（任务 1 的 8 项）

E2E 脚本：`eval/e2e/acceptance.e2e.mjs`；结果：`eval/acceptance-evidence/results.json`；日志：`eval/acceptance-evidence/console.log`。

| # | 项 | 结果 | 证据 / 说明 |
|---|---|---|---|
| 1 | bundle 真实浏览器加载，无未捕获异常、无失败资源 | **PASS** | `1.nav`(200) `1.bundle`(failedRequests=0) `1.noPageError`(0) `1.noFailedReq`(0)；`console.log` |
| 2 | App 外壳挂载：`#app` 有内容非白屏 | **PASS** | `2.mount`：`#app` innerHTML 长度 14,350；`h1`="one-agent · Wave 3 App shell"；banner="预览构建 · public/index.html 未切换"；截图 `01-initial.png` |
| 3 | Wave 1 组件可见/可交互 | **PASS**（6/6） | 见 §3.1 |
| 4 | Wave 2 接线可见 + MCP 默认 read-only 硬门 | **PASS** | 见 §3.2 |
| 5 | 11 种 entry 类型渲染 | **部分**（7 有专门表现 / 4 缺失） | 见 §4 |
| 6 | 与旧 bundle 行为对照 | 见 §6 | 对照表 |
| 7 | console.error / 网络失败清单 | **PASS（空）** | `consoleErrorCount=0`，`pageErrorCount=0`，`failedRequestCount=0` |
| 8 | 诚实 cron UI 文案可见（关页不运行） | **PASS** | `8.cron.honesty`：页面含「页关了不运行」；`05-cron.png` |

### 3.1 Wave 1 组件（每项：如何验证 + 结果）

| 组件 | 可见验证 | 可交互验证 | 结果 |
|---|---|---|---|
| Composer | `[data-testid=composer]` 可见 | 向 `textarea[aria-label=Message]` 输入 + Enter → `session-tree-meta` 条目数 1→2 | PASS |
| SessionTree | `[data-testid=session-tree]` 可见，`tree-node[data-type=message]` ≥1 | 随 Composer 发送实时增长 | PASS |
| TaskPanel | `section[aria-label="Task ledger"]` 可见 | 空台账只读展示（默认 0 task） | PASS（可见） |
| Approval | `[data-testid=approval]` 可见 | 点 `approval-demo` → 出现 `approval-item` → 点 `approval-approve` → `gate-counts` approved +1 | PASS（可交互） |
| DiffPreview | `[data-testid=diff-preview]` 可见 | 默认 options 未注入 `proposedChanges` → 0 文件空态；补充渲染见 §3.3 | PASS（可见）；有内容渲染见 §3.3 |
| Terminal | `[data-testid=terminal]` 可见 | 输入 `echo hi` + Run → 经 `ApprovalController` 门控 → 批准后走到诚实「（未接入执行后端：…）」系统行 | PASS（可交互 + 诚实无后端） |

> 注：Terminal 首轮 E2E 失败（`3.terminal.interactive`），原因是我的用例漏了审批步骤（命令被 `runCommandWithApproval` 门控），**非产品缺陷**；补上「批准待审命令」后重跑通过。已在报告「修了什么」中注明。

### 3.2 Wave 2 接线

| 项 | 验证 | 结果 |
|---|---|---|
| CronPanel | `section[aria-label="Cron schedules"]` 可见；填 title+brief 点 Add plan → 计划行 0→1（`0 plan(s)`→`1 plan(s)`） | PASS（可见+可交互） |
| BudgetGate | `[data-testid=budget-gate]`、`budget-ok`（within budget）可见；点 `budget-demo` → tool calls `0/200`→`1/200`；`gate-counts` 显示审批门计数 | PASS |
| McpToolsPanel | `[data-testid=mcp-tools]` 可见；`mcp-count`="0 tools"；`mcp-empty` 空态可见 | PASS |
| MCP 默认 read-only 硬门 | `McpToolRegistry` 默认 `readOnlyMode:true`（源码 `mcp-registry.ts`），未注入 source → 暴露工具 0；面板正确显示 0 tools + 空态（不静默） | PASS |

### 3.3 DiffPreview 有内容渲染（补充，非浏览器）

浏览器里默认 `proposedChanges=[]`（外壳入口未注入），所以 DiffPreview 在默认 shell 是空态。为证明它能渲染真实 diff，用 `react-dom/server` 渲染 `DiffPreview`（注入 2 个 `FileChange`）：产出 **2 `diff-file` / 2 `diff-hunk` / 5 `diff-line`**，产物 `eval/acceptance-evidence/diff-preview.html`，计数见 `render-probe.json`。

## 4. 会话条目类型渲染（任务 1 第 5 项）— 11 种逐个

11 种 = `src/compaction/entries.ts` 的 `ENTRY_TYPES`。浏览器默认会话仅含 `message`（外壳启动时 append 1 条 system + 1 条 assistant）。为逐类验证渲染，用 `react-dom/server` 渲染 `SessionTree`，注入含全部 11 种类型的会话：**11 个 `tree-node` 全部渲染**（`render-probe.json` nodeCount=11）。逐类「对应表现」：

| # | entry 类型 | SessionTree 专门标记 | 有对应表现？ |
|---|---|---|---|
| 1 | message | `·` | **有** |
| 2 | compaction | `∑`（摘要内联高亮） | **有** |
| 3 | branch_summary | `⑂`（摘要内联） | **有** |
| 4 | custom_message | `✦` | **有** |
| 5 | context_edit | `✎` | **有** |
| 6 | model_change | `⚙` | **有** |
| 7 | session_info | `ℹ` | **有** |
| 8 | thinking_level_change | `?`（回退） | **缺失**（无专门表现，通用 `?` 节点） |
| 9 | label | `?`（回退） | **缺失** |
| 10 | custom | `?`（回退） | **缺失** |
| 11 | system_checkpoint | `?`（回退） | **缺失** |

诚实结论：7 种有专门类型表现；4 种（thinking_level_change / label / custom / system_checkpoint）**无专门表现**，仅以通用 `?` 节点渲染（仍显示、不崩溃、但不区分类型）。按「没有对应表现的写缺失」计：**7 有 / 4 缺失**，不写「11 全通过」。

## 5. 与旧 bundle 行为对照（任务 1 第 6 项）

| 行为面 | 旧 live `index-6b43af336f.js` | 新 `wave3-app-Cvq9KQYX.js` | 变化 |
|---|---|---|---|
| UI 技术 | 预构建产物 + `scripts/patch_*.py` 字符串补丁 | 源码化 React 19 + Vite 独立外壳 | **变了**：新外壳零 `__piV49*` 补丁面 |
| 会话树/审批/diff/终端 | 有（旧交互） | 有（Wave1 组件重挂载，`data-testid` 齐全） | 有 |
| Cron | 旧有调度相关补丁 | `CronPanel`+页内 60s ticker，关页即停（诚实文案可见） | **变了**：显式「关页不运行」声明 |
| 预算/门 | 旧有 budget 补丁 | `BudgetGate` 状态条（tools/tokens/testRuns/wall clock + 审批门计数） | 有（重实现为 React） |
| MCP 工具 | 旧有 P8 代理（入口未接线） | `McpToolRegistry` + `McpToolsPanel`，默认 read-only 硬门；`worker/src/mcp-entry.ts#withMcpProxy` 提供但**未接入 `src/index.js`** | 部分：客户端注册有，服务端入口仍未接线 |
| 执行后端 | 旧运行时 | **无**执行后端：未注入时 Terminal 明示「未接入执行后端」，不执行命令 | **变了**：纯前端/注入式；默认不执行 |
| 首页引用 | `public/index.html` → 旧 bundle | `public/index.html` **仍** → 旧 bundle（新 bundle 未被引用） | 未切 live |

## 6. console.error / 网络失败清单（任务 1 第 7 项）

- console.error：**0** 条。
- 未捕获异常（pageerror）：**0** 条。
- 失败请求（requestfailed）：**0** 条。
- 完整日志：`eval/acceptance-evidence/console.log`（含三段分隔：console / pageErrors / failedRequests）。

## 7. E2E 运行方式（复现）

```
# 一次性依赖（隔离目录，避免影响仓库 node_modules）
mkdir -p /work/oa-e2e && cd /work/oa-e2e && npm init -y && npm i playwright@1.65.1
npx playwright install chromium && npx playwright install-deps chromium
# 运行（仓库根）
cd /work/one-agent && node eval/e2e/acceptance.e2e.mjs
# 组件级 11 类型渲染探针
./node_modules/.bin/esbuild eval/e2e/render-probe.tsx --bundle --platform=node --format=cjs --jsx=automatic --outfile=/tmp/render-probe.cjs && node /tmp/render-probe.cjs
```

结果：24/24 检查通过，exit 0；consoleError/pageError/failedRequest 均 0。证据清单与 md5 见报告。

## 8. 证据文件

见 `eval/acceptance-evidence/`：`01-initial.png` `02-final.png` `03-approval.png` `04-terminal.png` `05-cron.png` `console.log` `results.json` `render-probe.json` `session-tree-11types.html` `diff-preview.html`（md5 见报告 §证据）。