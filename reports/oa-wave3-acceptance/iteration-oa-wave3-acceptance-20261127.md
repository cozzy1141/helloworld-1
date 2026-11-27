# OA-Wave3-Acceptance · 新 bundle 浏览器验收报告

- Marker: `OA-Wave3-Acceptance`
- Date: 2026-11-27 (UTC)
- 任务对象：为 Wave 3 新 bundle `public/assets/wave3-app-Cvq9KQYX.js` 定独立验收 + 真实浏览器 E2E + 回测复核
- 实际落点后端：**executor 工作区**（本会话在 executor 上；控制面路径 `/home/collin/...` 经 bridge `path_map /home/collin→/work` 映射到 `/work/...`）。远端执行端 `root@8.219.203.228` 已死（SSH 超时），Colab 租约 `colab-c 91e89c04128e` 活跃但本任务为纯前端静态验收，未消耗 Colab。
- 最终标记：见文末。

## 0. 起点核对（Step 0）

在 `/work/one-agent`（= 控制面 `/home/collin/one-agent` 的 executor 映射侧）实测：

| 不变量 | 期望 | 实测 | 结论 |
|---|---|---|---|
| 新 bundle | `public/assets/wave3-app-Cvq9KQYX.js` 310,950 B md5 `d92761c8…ec481` | 310,950 B · md5 `d92761c8cae75ffff75f31f6e56ec481` | **MATCH** |
| 旧 live bundle | `index-6b43af336f.js` md5 `062c3ed6…a829` 未变 | md5 `062c3ed66686c707853eeedd454ca829` | **MATCH** |
| `public/index.html` 仍引用旧 bundle | `grep -c wave3-app` = 0 | 0 | **MATCH** |
| `src/index.js` 未动 | —— | md5 `60d901a75d39a07a3f1032926b0614a7`（101,086 B，Wave3 §7 明确未改） | **一致** |
| 基线 `index-96f833cf00.js`（P0 baseline） | 存在 | md5 `c1ecb9acba15e51ccc348609fd980cf1` | 存在 |
| 分支 `oa-wave3-app-shell-20261127` HEAD `770abbc`；main `6df8043` | 可 git 核对 | **无法核对**：访问到的任何路径都无 `.git` 仓库；`770abbc` 全盘不可见 | **BLOCKED** |

**关于 git HEAD**：上一轮 Wave3 报告 §9 与本目录 STATUS.md 已记录——Wave3 做完了本地构建与全部门禁，但“控制面 commit/push sync BLOCKED（codeg-mcp 断连，socket 消失）”，**从未真正产生过 `770abbc` 这个 commit**；§9 明确把“创建 `oa-wave3-app-shell-20261127` 分支并提交”列为控制面恢复后由协调员执行的步骤。本会话 `codeg-mcp` 再次断连，`find .git` 仅命中 `codex-smoke-home` 的插件仓库，`grep 770abbc` 绝迹。因此 Step 0 的 git 子项**无法核对**，据实标注，不谎称通过、不伪造 HEAD。

## 1. 独立验收标准（不复用 P0 oracle）

新 bundle 是独立 React 外壳、零 `__piV49*` 标识，P0 oracle（校验旧 live 产物 `__piV49*` 补丁面）**对它不适用**。本报告另定 8 项验收，详见 `eval/acceptance-wave3.md`。逐项结论：

| # | 验收项 | 结果 | 证据 |
|---|---|---|---|
| 1 | 真实浏览器加载，无未捕获异常 / 无失败资源 | **PASS** | results.json `1.*`；console.log |
| 2 | App 外壳挂载（`#app` 非白屏） | **PASS** | `#app` innerHTML 14,350 字符；`01-initial.png` |
| 3 | Wave1 六组件可见/可交互 | **PASS 6/6** | §3 表；`03-approval.png` `04-terminal.png` |
| 4 | Wave2 接线（Cron/Budget/MCP 默认 read-only 硬门） | **PASS** | `05-cron.png`；`4.mcp.gate` |
| 5 | 11 种 entry 类型渲染 | **部分：7 有 / 4 缺失** | `render-probe.json`；§4 |
| 6 | 与旧 bundle 行为对照 | 见 §5 | 对照表 |
| 7 | console.error / 网络失败清单 | **空**（0/0/0） | console.log |
| 8 | 诚实 cron 文案可见（关页不运行） | **PASS** | `8.cron.honesty` |

## 2. 隔离预览（不碰 live）

- 预览方式：E2E 脚本内置 **仅监听 127.0.0.1** 的静态服务（`node:http`）。`GET /` 返回脚本内联的**预览专用 HTML**（**不写盘、不覆盖 `public/index.html`**）；`GET /assets/*` 只读映射 `public/assets/`。
- 隔离：① 仅回环绑定，无公网/隧道；② 预览 HTML 未落盘到 `public/`，`public/index.html` 零改动；③ 不部署 Worker、不建子域名、不改 agent.stickland.top 线上入口。
- 预览地址：`http://127.0.0.1:<运行期随机端口>/`（结果见 `results.json#meta.base`）。
- 选它的理由：最轻、最隔离；bundle 是自包含 ESM（无 chunk/外链），单文件即可加载；避免 `wrangler dev`/隧道这类会触碰网络的方案。

## 3. E2E 用例与结果（真实 Chromium / Playwright 1.65.1）

脚本 `eval/e2e/acceptance.e2e.mjs`，**24/24 通过，exit 0**，console.error 0 / pageerror 0 / requestfailed 0。

| 分组 | 用例（要点） | 结果 |
|---|---|---|
| 加载 | 页面 200、bundle 200、无 pageerror、无失败请求 | PASS |
| 挂载 | `[data-testid=wave3-app]` 出现、h1 文案、预览 banner | PASS |
| Composer | 可见；输入 + Enter → `session-tree-meta` 条目 1→2 | PASS |
| SessionTree | 可见；`tree-node[data-type=message]` ≥1 | PASS |
| TaskPanel | `section[aria-label="Task ledger"]` 可见 | PASS |
| Approval | 可见；`approval-demo`→`approval-item`→批准→`gate-counts` 更新 | PASS |
| DiffPreview | 面板可见（默认 0 `proposedChanges` 空态） | PASS |
| Terminal | 可见；`echo hi`+Run→审批门→批准后走诚实「未接入执行后端」 | PASS |
| BudgetGate | 可见+`budget-ok`；`budget-demo`→tools `0/200→1/200`；gate 计数 | PASS |
| CronPanel | 可见；Add plan→计划 0→1；含「页关了不运行」 | PASS |
| McpToolsPanel | 可见；`0 tools` + `mcp-empty`（默认 read-only 硬门，无 source） | PASS |

**修了什么（诚实记录）**：首轮 23/24，唯一失败 `3.terminal.interactive`。根因是**我的用例漏了审批步骤**——Terminal 命令经 `runCommandWithApproval(ApprovalController)` 门控（mode=ask），未批准前不会走到 onSubmit。**非产品缺陷**。补“批准待审命令”后重跑 24/24。

## 4. 11 种 entry 类型渲染（任务 1 第 5 项）

11 种 = `src/compaction/entries.ts#ENTRY_TYPES`。用 `react-dom/server` 渲染 `SessionTree`，注入含全部 11 类的会话：**11 个 tree-node 全部渲染**（`render-probe.json` nodeCount=11）。逐类：

| entry 类型 | 专门标记 | 对应表现 |
|---|---|---|
| message / compaction / branch_summary / custom_message / context_edit / model_change / session_info | `· ∑ ⑂ ✦ ✎ ⚙ ℹ` | **有（7）** |
| thinking_level_change / label / custom / system_checkpoint | `?`（回退） | **缺失（4）** |

结论：**7 有 / 4 缺失**。后 4 类只以通用 `?` 节点渲染（显示但不区分类型），按“没有对应表现写缺失”计。浏览器默认会话仅含 `message`（外壳启动 append 的 system+assistant），故浏览器里只实测到 message；11 类渲染由组件级 server-render 补齐并如实标注为“非浏览器”。

## 5. 与旧 bundle 行为对照

| 行为面 | 旧 `index-6b43af336f.js` | 新 `wave3-app-Cvq9KQYX.js` | 变化 |
|---|---|---|---|
| UI 技术 | 预构建产物 + `patch_*.py` 补丁 | 源码化 React19+Vite 外壳 | **变了**（新外壳零 `__piV49*`） |
| 会话树/审批/diff/终端 | 旧交互 | Wave1 组件重挂（testid 齐全） | 有 |
| Cron | 旧补丁 | `CronPanel`+页内 60s ticker，关页即停（文案可见） | **变了**（显式诚实声明） |
| 预算/门 | 旧 budget 补丁 | `BudgetGate` 状态条 + 审批门计数 | 有（React 重实现） |
| MCP | 旧 P8 代理入口未接线 | 客户端 `McpToolRegistry` 注册（默认 read-only）；`worker/src/mcp-entry.ts#withMcpProxy` 提供但**未接 `src/index.js`** | 部分缺口仍在 |
| 执行后端 | 旧运行时 | **无**；未注入即明示「未接入执行后端」 | **变了**（纯前端/注入式） |
| 首页引用 | → 旧 bundle | `public/index.html` **仍** → 旧 bundle | 未切 live |

## 6. console.error / 网络失败（任务 1 第 7 项）

console.error=0，pageerror=0，requestfailed=0。完整清单 `eval/acceptance-evidence/console.log`。

## 7. 工具链采用/不采用

Playwright 1.65.1（Apache-2.0，github.com/microsoft/playwright）**adopt**；Puppeteer（Apache-2.0）reject（本场景无优势）；vitest browser mode（MIT）reject（多一层框架）；jsdom/happy-dom（MIT）reject 作 E2E（非真实浏览器，仅用于 §4 组件渲染）。浏览器 Chromium build 1255（Chrome for Testing 159.0.8154.6），OS 依赖经 `playwright install-deps` 安装。

## 8. 回测复核（task 4，实测数）

| 门禁 | 期望 | 实测 |
|---|---|---|
| P0 oracle 旧 bundle（`--js index-6b43af336f.js --baseline-js index-96f833cf00.js`） | 67/67 | **67/67 PASS（exit 0）** |
| 全量 TS 套件 `tests/run_oa_wave3_full_suite.sh` | 190/190 | **190/190（fail 0，exit 0）** |
| `tsc -p tsconfig.json`（项目） | exit 0 | **exit 0** |
| `tsc -p tsconfig.app.json`（含 .tsx） | exit 0 | **exit 0** |
| worker `tsc worker/src/*.ts --allowImportingTsExtensions` | exit 0 | **exit 0**（不带该 flag 报 TS5097，按此 flag 复测通过） |
| `node eval/runner.mjs --mode reference` | Tier A 10/10 + B 20/20 gate PASS | **Tier A 10/10 + Tier B 20/20，regression gate PASS（exit 0）** |
| `tests/run_oa_wave3_app_backtest.sh` | 6/6 | **6/6（fail 0，exit 0）** |

明细日志：`eval/acceptance-evidence/backtests.log`。

## 9. 失败项与原因

- 无产品级失败项。E2E 首轮 1 项失败为**用例漏审批步骤**，已修并复跑通过（见 §3）。
- 验收发现的产品**缺口（非失败，如实列出）**：4 类入口 entry 无专门渲染表现（§4）；`worker/src/mcp-entry.ts#withMcpProxy` 未接入 `src/index.js`（§5）。

## 10. 未完成项

1. **git 分支/HEAD `770abbc` 无法核对**：环境无任何 `.git` 仓库，`770abbc` 不存在；继承 Wave3 的 commit/push 阻断（Wave3 §9）。
2. **报告/checkpoint 未能同步回控制面并核对 md5**：`codeg-mcp` 本会话再次断连（与 Wave3 同因）。所有交付物落在 executor workspace（= 控制面仓库的 path_map 映射侧）及 `.local/state/bridge/oa-rescue/oa-wave3-acceptance/` 暂存，待控制面恢复后 `bridge sync` 上行并核对（md5 见 §12）。
3. 11 类中的 4 类（thinking_level_change/label/custom/system_checkpoint）无专门 UI 表现——属外壳当前实现范围，非本次可修补项（需产品层面新增渲染）。

## 11. 回滚方法

线上零变化（未切 bundle、未部署、未动 main、未动 `public/index.html`、未改 live）。代码侧回滚：删除新增的 `eval/acceptance-wave3.md`、`eval/e2e/*`、`eval/acceptance-evidence/*` 即可；bundle 与 `public/index.html` 从未改动，无需回滚。

## 12. 证据清单 + md5

目录 `eval/acceptance-evidence/`：

```
394f70060622253fabbe84e9ab709b40  01-initial.png
c115625233725008ab8645ebce631360  02-final.png
a7e8119927d1d994a724c93954842104  03-approval.png
6369ac2a857fd545f4b2452fe8c77f6d  04-terminal.png
c115625233725008ab8645ebce631360  05-cron.png
68c380e01aee3f6ba35522f7bbeac9bc  backtests.log
9b11526bbf845e5c539d4af2b1f8d391  console.log
89e56cb8b9baeb7671f94c19c1fd54bd  diff-preview.html
f95f96bbdcfd4a101f9687dc1719c3a9  render-probe.json
b1eba3b6a8fe760980d805486e6f6c00  results.json
28f507098cf1f68d0cf66780b3719cb9  session-tree-11types.html
```

（`05-cron.png` 与 `02-final.png` 内容一致，因 cron 面板在终态页内，未单独再截。）

新增源码/脚本 md5：

```
096c3216ecd5d6d0d3589cc2141d4993  eval/acceptance-wave3.md
7d23121bde0f9c5553cfeec29074006d  eval/e2e/acceptance.e2e.mjs
db552aec24f93047e11afa96d2cea8dc  eval/e2e/render-probe.tsx
9b2a651ba7a0a34b3ce1bb96ea93ce20  eval/e2e/backtests.sh
df66436115e12afc64f7e3319af5e70d  reports/iteration-oa-wave3-acceptance-20261127.md（填值前）
```

## 结论

- **验收结论（对 bundle 本身）**：新 bundle `wave3-app-Cvq9KQYX.js` 在真实 Chromium 中**正常挂载运行**，Wave1/Wave2 组件可见并可交互，诚实 cron 文案可见，**无 console.error / 无未捕获异常 / 无失败请求**；11 类 entry 渲染 7 有/4 缺失；回测复核见 §8。
- **交付阻断（基础设施）**：git HEAD `770abbc` 无法核对（无仓库）+ 报告/checkpoint 无法同步回控制面核对 md5（codeg-mcp 断连）。

## 最终标记

**DONE-BLOCKED**

### 已完成（全部实测，非声称）
- Step 0 文件级不变量 **全部 MATCH**：新 bundle 310,950 B / md5 `d92761c8cae75ffff75f31f6e56ec481`；旧 live `index-6b43af336f.js` md5 `062c3ed66686c707853eeedd454ca829` 未变；`public/index.html` 仍引用旧 bundle（`wave3-app` 引用=0）；`src/index.js` md5 `60d901a75d39a07a3f1032926b0614a7` 未变；qoder adapter `@qodercn-ai/qoderclicn` 1.1.99。
- 任务 1：独立验收清单 `eval/acceptance-wave3.md` 已写（8 项 + 11 类表 + 行为对照 + console 清单 + 工具采用表），**未复用 P0 oracle**。
- 任务 2：隔离预览完成（127.0.0.1 内置静态服务；预览 HTML 不落盘、不覆盖 `public/index.html`、不部署、不碰 live）。
- 任务 3：真实 Chromium + Playwright 1.65.1，**E2E 24/24 PASS，exit 0**，console.error/pageerror/requestfailed 全 0；证据 PNG + 日志 + md5 齐全。
- 任务 4：回测复核全绿——P0 67/67、全量 TS 190/190、tsc project/app/worker 均 exit 0、eval Tier A 10/10 + B 20/20 gate PASS、Wave3 App 6/6。

### 阻断（基础设施，均据实不伪造）
1. **git 分支/HEAD `770abbc` 无法核对**：环境无 `.git` 仓库，`770abbc` 全盘不可见；与 Wave3 §9 一致——该 commit 从未在控制面真正产生，需协调员在控制面恢复后建分支并提交。
2. **交付物未同步回控制面核对 md5**：`codeg-mcp` 本会话断连（`workspace_control_bash` 调用报 “MCP server 'codeg-mcp' is not connected”），executor 远端 SSH 死、无其它上行通道。所有交付物已落在 executor workspace（= 控制面 `path_map /home/collin→/work` 的映射侧）及 `.local/state/bridge/oa-rescue/oa-wave3-acceptance/` 暂存，md5 见 §12。

### 恢复后一行收尾（协调员）
控制面恢复 `codeg-mcp` 后执行：`bridge sync`（或 `workspace_sync`）上行 → 在控制面 `md5sum` 核对 §12 清单一致 → 建分支 `oa-wave3-app-shell-20261127` 于 `770abbc`/对应提交。验收本身不需重跑（已全绿）。