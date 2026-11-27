# OA-Wave3 · App 外壳挂载 + 新 bundle + 源码化收尾

- Marker: `OA-Wave3-AppShell`
- Date: 2026-11-27
- Branch (intended): `oa-wave3-app-shell-20261127`（从 `main` HEAD `6df8043` 切出；**未提交 main**）
- Live bundle: 未切换。`public/index.html` 仍引用 `/assets/index-6b43af336f.js`（md5 `062c3ed66686c707853eeedd454ca829`，构建前后一致）。

## 0. App 外壳现状（Task 1）

- **入口页面**：`public/index.html` 第 44 行 `<script type="module" crossorigin src="/assets/index-6b43af336f.js">`，另有 `/assets/pi-tiktoken.js`、`/assets/pi-logger-c5fd8d090d.js`；挂载点 `<div id="app"></div>`。
- **前端产物**：`public/assets/index-*.js` 是预构建产物（历史上有 20+ 个 hash 版本），仓库内**没有**该前端的上游源码；历来通过 `scripts/patch_*.py` 对产物做字符串拼接演进（见 §6）。
- **`src/index.js`**：不是前端入口，而是 Cloudflare Worker 的 esbuild 产物（`// worker/index.js`、`export default { async fetch(request, env, ctx) }`、`handleAsset`），`wrangler.toml` 中 `main = "src/index.js"`；`assets.directory = "./public"`，`run_worker_first = true`。
- **Vite/TS**：仓库原先**没有** Vite 配置；`tsconfig.json` 仅 `include: ["src/**/*.ts"]`（不含 `.tsx`），`package.json` 只有 `wrangler` 依赖。Wave 0/1/2 的 `src/**/*.ts(x)` 从未进入 live bundle，而是通过 `tests/run_oa_wave*_backtest.sh` 直接 `tsc` + `node --test` 验证。
- **本次补齐的最小构建链**：新增 `vite.config.ts`（Vite 5.4.21）+ `tsconfig.app.json`（含 `.tsx`）+ `package.json` 的 `devDependencies`/`build:wave3`/`typecheck:app`。`tsconfig.json` 增加 `allowImportingTsExtensions: true`（`noEmit` 下允许源码里既有的 `.ts` 后缀导入，使 `tsc -p tsconfig.json` 可过）。

## 1. 挂载方式（Task 2）

新增 App 组合层（全部为源码，非产物补丁）：

| 文件 | 作用 |
|---|---|
| `src/app/wave3-app.tsx` | `createWave3Services()` 组装 `SessionManager` / `AgentQueues` / `TaskStore` / `CronStore`+`CronTicker` / `Budget` / `ApprovalController` / `TerminalBuffer` / `McpToolRegistry`；`Wave3App` 渲染全部面板；`mountWave3App(root, options)` 为浏览器入口。 |
| `src/app/main.tsx` | 浏览器入口：`mountWave3App(document.getElementById("app"))`。 |
| `src/app/mcp-registry.ts` | MCP 工具注册：`createMcpTools` + `selectExposedTools`，默认 read-only 硬门；源失败仅记录不抛出。 |
| `src/ui/BudgetGate.tsx` | 预算/门状态条（`BudgetSnapshot` + 审批计数，纯展示）。 |
| `src/ui/McpToolsPanel.tsx` | 已注册 MCP 工具列表 + 失败源展示。 |
| `worker/src/mcp-entry.ts` | P8 跟进：`withMcpProxy(baseFetch)` 把 `/api/mcp/*` 接到 `handleMcpProxy`，其余请求原样透传。**未接入 `src/index.js` 入口**（见 §7）。 |

- **Wave 1 组件**：`Composer`、`SessionTree`、`TaskPanel`、`Approval`、`DiffPreview`、`Terminal` 全部挂载；`Terminal` 的命令经 `ApprovalController` 门控，`onSend` 写入 `SessionManager`（JSONL 树）+ Terminal 缓冲 + 预算 token。
- **Wave 2**：`CronPanel` 挂 `CronStore` + `createCronTicker`（页内 60s ticker，关页即停）；`BudgetGate` 展示预算与审批门；`McpToolRegistry` 做 MCP 工具注册（Streamable HTTP 客户端由 `mountWave3App` 注入，未注入时为 0 工具）。
- **执行后端**：纯前端约束；`executionBackend` 由调用方注入（WebContainer/Pyodide/QuickJS），未注入时 Terminal 明确提示"未接入执行后端"，不执行任何命令。
- **Mock/真实边界**：`TaskStore`/`CronStore` 使用 memory persistence（外壳演示）；MCP 源需真实 Streamable-HTTP 客户端；没有服务端 sandbox、没有 stdio MCP。

## 2. 构建方式与新 bundle（Task 3）

```
npm install                 # devDependencies: react 19.3.1 / react-dom 19.3.1 / vite 5.4.21 / typescript 5.9.3 / pi 1.6.1 / js-tiktoken 1.0.21
npm run build:wave3         # vite build --config vite.config.ts
```

- 新产物：`public/assets/wave3-app-Cvq9KQYX.js`，310,950 B（gzip 96.08 kB）
- md5：`d92761c8cae75ffff75f31f6e56ec481`
- 旧 bundle 未覆盖：`public/assets/index-6b43af336f.js` md5 `062c3ed66686c707853eeedd454ca829`（构建后复核）
- `public/index.html` 未改动（仍引用旧 bundle）。
- 说明：首轮 `npm install --no-save` 会被 npm 按 `package.json` 剪除未声明包（实测丢失 pi/vite/tsc），因此改为将构建依赖写入 `devDependencies`，保证可复现。

## 3. 回测与门禁（Task 4）

| 门禁 | 结果 |
|---|---|
| P0 oracle `tests/session_entries_v49_backtest.py --js public/assets/index-6b43af336f.js --baseline-js public/assets/index-96f833cf00.js` | **67/67 PASS** |
| Wave3 App 回测 `tests/run_oa_wave3_app_backtest.sh` | **6/6 PASS** |
| 全量 TS 套件（`tests/run_oa_wave3_full_suite.sh`：`src/**/*.ts(x)` + `tests/*.test.ts(x)` 编译后 `node --test`） | **190/190 PASS**（Wave2 后 184 + Wave3 新增 6） |
| `tsc -p tsconfig.json`（项目） | exit 0 |
| `tsc -p tsconfig.app.json`（含 `.tsx`） | exit 0 |
| worker `tsc worker/src/*.ts --noEmit ...` | exit 0 |
| Eval `node eval/runner.mjs --mode reference` | **30/30**（Tier A 10/10，Tier B 20/20，gate PASS） |
| 浏览器 E2E | **未运行**（本机无 chromium/chrome/firefox/playwright） |

诚实说明：全量套件用一次性 `tsc` 编译全部测试时，会暴露 4 处**既有**测试文件类型瑕疵（`providers_metering.test.ts` 缺 `at` 字段、两个 `.mjs` 无声明、`worker_proxy.test.ts` 的 D1 mock 形态）。它们不是本次引入，也不在项目 `tsconfig` 范围内；运行时 190/190 全过。逐套件脚本（wave1b/1d/p4/p8/p10）保持原有调用方式不变。

## 4. 复用 OSS 记录（adopt / reject）

| 组件 | 版本 | License | 结论 |
|---|---|---|---|
| React / React-DOM | 19.3.1 | MIT | adopt（UI 运行时） |
| Vite | 5.4.21 | MIT | adopt（新 bundle 构建） |
| TypeScript | 5.9.3 | Apache-2.0 | adopt（类型检查） |
| `@earendil-works/pi-ai` / `pi-agent-core` / `pi-codemode` | 1.6.1 | MIT | adopt（基线版本；仅类型/运行时依赖，未引入 AgentHarness — 1.6.1 不存在） |
| `js-tiktoken` | 1.0.21 | MIT | 沿用（token 估算） |
| `@vitejs/plugin-react` | — | MIT | reject（不需要 fast-refresh；`esbuild.jsx=automatic` 足够） |
| `diff` npm / xterm.js | — | MIT | 沿用 Wave1 决策 reject（自研 LCS diff / 轻量 `<pre>` 终端） |
| OnePagent 代码 | — | **无 LICENSE** | reject（不复制任何代码） |
| ZenFS | — | LGPL-3.0（非 MIT） | reject |

## 5. 变更文件清单

新增：
- `src/app/wave3-app.tsx` · `src/app/main.tsx` · `src/app/mcp-registry.ts`
- `src/ui/BudgetGate.tsx` · `src/ui/McpToolsPanel.tsx`
- `worker/src/mcp-entry.ts`
- `vite.config.ts` · `tsconfig.app.json`
- `tests/oa_wave3_app_backtest.test.tsx` · `tests/run_oa_wave3_app_backtest.sh`
- `tests/run_oa_wave3_full_suite.sh`（全量套件可复现脚本）
- `public/assets/wave3-app-Cvq9KQYX.js`
- `reports/oa-wave3-app-shell/{STATUS.md,md5.txt,report.md}`（checkpoint 副本，随分支提交）

修改：
- `package.json`（`devDependencies` + `build:wave3` / `typecheck:app` 脚本）
- `tsconfig.json`（`allowImportingTsExtensions: true`）

未跟踪/未提交：`node_modules/`（.gitignore）、`.commandcode/`、`.pi/`、`goose-src/`、`openhands/`；`eval/report.reference.json`、`eval/last-report.json` 为本次跑 eval 重新生成，未纳入提交。

## 6. Patch 脚本源码化（Task 5）

- `scripts/patch_*.py` 共 **29** 个，全部以字符串拼接方式修改**预构建产物**（`public/assets/index-*.js`），部分同时改 Worker 产物 `src/index.js`（如 `patch_deploy_v23.py`、`patch_py_warm_v48.py`）。
- 仓库**不含**这些前端产物的上游源码，因此没有可改写的 TS/JS 源文件；把这些补丁"源码化"缺乏前提。
- 结论：**0 个可行源码化**；建议后续取得上游前端源码后用等价模块替代产物补丁。本次 Wave3 的 App 外壳与组件全部**直接以源码（TS/TSX）编写**，不再新增产物补丁，是朝"源码优先"方向的实际一步。
- 未完成清单：29 个 patch 脚本维持现状（不删、不迁），Wave3 未新增任何 patch 脚本。

## 7. P8 routeMcpProxy 入口（单独标注）

- `worker/src/mcp.ts` 已提供 `handleMcpProxy` + `MCP_ROUTE="/api/mcp"`；部署入口 `src/index.js` 仍是旧产物、未接线（P8 报告 §6 已知项）。
- 本会话**未修改** `src/index.js`（入口改动需要单独审批，且无法在本环境对 Worker 入口做运行时验证）。
- 提供**增量**源码接缝 `worker/src/mcp-entry.ts#withMcpProxy`（3 个单测覆盖：非 MCP 透传、OPTIONS 204、`/_servers` 列表）。将入口切换为 `withMcpProxy(fetch)` 属于待批准的独立步骤。

## 8. 回滚

线上无变化（未切 bundle / 未部署 / 未动 main），因此用户侧无需回滚。代码侧回滚：
1. 删除分支 `oa-wave3-app-shell-20261127`（未合并时）；
2. 若已合并，revert 该 merge/commit；
3. 删除新增文件与 `public/assets/wave3-app-Cvq9KQYX.js`，并将 `package.json`、`tsconfig.json` 恢复至 `6df8043` 版本即可（旧 bundle 与 index.html 从未被改动）。

## 9. 提交与同步状态

- 基线（会话前半段已核验）：`main` HEAD = `6df8043`（merge "Merge Wave 0 + Wave 1 + Wave 2 into main"），remote `main` 同 `6df8043`（authed `ls-remote`），live bundle md5 `062c3ed66686c707853eeedd454ca829`。
- 本会话后期 **codeg-mcp（控制面 workspace 通道）断连且无法自愈**：探针显示 `codeg-mcp` 进程的 parent pid 不存在、`/tmp/codeg-delegation-8.sock` 已消失（服务成为孤儿），本地 bridge MCP 端点直接连接返回非 101。因此控制面 git 提交/推送与 checkpoint 落盘**未能执行**。
- 已完成的控制面等价物全部落在执行器工作区（本仓库树内）：代码、构建产物、报告、`reports/oa-wave3-app-shell/{STATUS.md,md5.txt,report.md}` checkpoint 副本。
- 待控制面恢复后执行（基线不变，父提交固定为 `6df8043`）：
  1. 将下列 18 个文件同步到控制面仓库 `one-agent`（路径同前）；
  2. `hash-object -w` 每个文件 → `read-tree 6df8043^{tree}` → `update-index --cacheinfo` → `write-tree` → `commit-tree <tree> -p 6df8043` → `update-ref refs/heads/oa-wave3-app-shell-20261127 <commit>`；
  3. `push origin oa-wave3-app-shell-20261127`，以 `git ls-remote` 校验分支头；
  4. 将报告复制到 `pi-spike-20261125/reports/iteration-oa-wave3-app-shell-20261127.md`，并将 checkpoint 落盘到 `.local/state/bridge/oa-rescue/oa-wave3-app-shell/`，在控制面实测 md5（期望 `d92761c8cae75ffff75f31f6e56ec481`）。
- 未提交 main、未部署、未切换 live bundle（符合约束）。

DONE-BLOCKED（本地构建与全部门禁完成；仅控制面 commit/push/checkpoint 同步因 codeg-mcp 断连被阻断，恢复后按 §9 执行即可）