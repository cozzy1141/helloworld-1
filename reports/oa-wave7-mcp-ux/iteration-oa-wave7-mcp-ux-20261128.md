# OA Wave 7 — MCP UX（第 4 路）迭代报告

日期：2026-11-28（UTC） · 工作目录：`/work/one-agent`（远端 Colab 同步副本，无 git；分支/提交/推送由协调员处理）

## 1. 改动文件（只限授权范围）

| 文件 | 说明 |
| --- | --- |
| `src/mcp/serverConfig.ts`（新增） | localStorage 服务器配置存储、校验、id 规范化、错误分类（timeout/http/handshake/network/invalid）、UI 契约类型；鉴权值只进 localStorage，不渲染、不发送、不记录。 |
| `src/app/mcp-registry.ts`（改） | 在只读硬护栏上叠加 UI 能力：配置增删改（删除需 `confirmed:true`）、`/api/mcp/<id>` 握手测试、工具目录（含写工具但只供 UI）、`callTool` 写操作审批门禁、共享单例 `getSharedMcpRegistry()`；默认全局 `fetch` 显式绑定，修复浏览器 `Illegal invocation`。 |
| `src/ui/McpServerConfig.tsx`（新增） | 服务器增删改表单、二次确认删除、连接测试/状态展示、Streamable-HTTP-only 文案；鉴权值密码框 + 掩码。 |
| `src/ui/McpToolsPanel.tsx`（改） | 工具名称/描述/服务器渲染、搜索过滤、只读直调、写操作确认弹窗（展示工具/服务器/参数）、调用中/失败/截断+展开结果；内部挂载配置 UI，不改 Wave3 挂载代码。 |
| `tests/mcp_ui.test.ts`（新增） | 6 个回测用例，覆盖 CRUD/持久化、三类失败文案、代理握手无密钥外发、只读直调、写操作拦截、工具列表/搜索、结果截断。 |
| `tests/run_oa_wave7_mcp_ui_backtest.sh`（新增） | 仿 Wave3 harness 的 tsc→node --test 脚本。 |
| `reports/oa-wave7-mcp-ux/e2e-mcp-probe.mjs`（新增） | 独立浏览器 E2E 探针（不在 `eval/e2e/`），内置最小 MCP stub（initialize / tools/list / tools/call）。 |
| `reports/oa-wave7-mcp-ux/mcp-ux-e2e.json` / `.log` / `mcp-ux-e2e.png`（生成） | E2E 证据。 |
| `reports/oa-wave7-mcp-ux/md5.txt` / 本报告 | 检查点与验收记录。 |

未改：`src/app/wave3-app.tsx`、`src/providers/*`、`src/tools/*`、`eval/*`、`scripts/patch_*.py`、`public/index.html`、`public/assets/` 既有 bundle、`worker/*`。Eval 报告文件运行前后备份并恢复（本路的恢复动作已完成；共享工作区里并行的 Eval/E2E 路随后可能再次生成这些报告）；bundle 构建前后备份并恢复（工作区仍为 21 个 `wave3-app-*` 资产）。

## 2. 实测验收数字

| 验收项 | 实测 | 证据/备注 |
| --- | --- | --- |
| MCP UI 回测 | **6/6 PASS** | `tests/run_oa_wave7_mcp_ui_backtest.sh`；`tests/mcp_ui.test.ts` |
| `npx tsc -p tsconfig.json` | **exit 0** | 最终复跑 |
| `npm run typecheck:app` | **exit 0** | 最终复跑 |
| worker tsc（含 `--skipLibCheck --allowImportingTsExtensions --types node --lib ES2022,DOM`） | **exit 0** | 最终复跑 |
| Wave3 App 回测 | **6/6 PASS**，exit 0 | 新增面板未破坏原挂载 |
| 全量 TS 套件 | **214/214 PASS**，exit 0 | `bash tests/run_oa_wave3_full_suite.sh` 最终复跑；首次跑为 213/214（Pyodide stdout hook 输出 `6*7` 而非 `42` 的环境性抖动），复跑全绿；4 处既有测试文件类型警告 TS7016/TS2345/TS2322 未追（步骤 8 先例） |
| P0 旧 bundle | **67/67 PASS** | `session_entries_v49_backtest.py --js index-6b43af336f.js --baseline-js index-96f833cf00.js` |
| eval reference | **50/50 PASS**，exit 0 | runner 实为 50 项（A 10/10 + B 40/40），非题面所述 30；首次跑 48/50（B23/B29 生成抖动），复跑全绿；`report.reference.json`/`last-report.json` 已恢复 |
| 浏览器 E2E（原有脚本，新 bundle） | **41 PASS / 0 FAIL / 5 SKIP**（46 项） | `OA_E2E_BUNDLE=assets/wave3-app-Dp6pdQwr.js node eval/e2e/acceptance.e2e.mjs`；4.mcp.visible / 4.mcp.gate / 7.mcp.readonly.noCallControls 均 PASS；5 个 SKIP 是 Wave 6 TODO |
| 浏览器 E2E（原有脚本，默认旧 bundle） | 38 PASS / 1 FAIL / 7 SKIP | 唯一失败 `6.usage.panel.sessionTotals`（旧 bundle 无 Wave 6 usage 数字），非 MCP UX 改动；新 bundle 上该项 PASS |
| MCP UX E2E 探针（本报告目录） | **16/16 PASS** | 见 `mcp-ux-e2e.json`：握手经 `/api/mcp/demo`、2 个工具列出、搜索（名称/描述）、只读直调、写操作弹窗取消=0 调用/确认=1 调用、HTTP 403 文案、删除二次确认、DOM/请求无 `test-token`、无页面异常 |
| bundle 编译 | `npm run build:wave3` exit 0 | 第 1 次产物 `wave3-app-DrawPpLz.js`（哈希未变，md5 `0913c8eaa02fe5328f4f77a5a8b51b79`，901344 B）；修复 fetch 绑定后第 2 次产物 `wave3-app-Dp6pdQwr.js`（md5 `2e92458b5d624c785030281b3650f5cb`，901376 B）。产物副本存 `/tmp/oa-wave7-newbundle2`，工作区资产已恢复 |

E2E 的 MCP stub 只实现 `initialize`（含 `Mcp-Session-Id`）、`tools/list`、`tools/call`（`notifications/initialized` 返回 202），返回固定工具 `read_file`（readOnlyHint=true）/`write_file`（false）和固定文本；不接真实服务器、不使用真实密钥（仅 `test-token` 假值）。

## 3. 设计说明与未完成项

- **鉴权头边界**：浏览器端配置里的鉴权值只存 localStorage，不写入代码/测试/报告，也**不会**由页面发给 Worker（`worker/src/mcp.ts` 明确丢弃浏览器 Authorization/Cookie，只使用其白名单中的上游 headers）。要让上游真正收到鉴权头，需在 Worker KV/var 的 `MCP_SERVERS` 里配置对应 server 的 headers；这是现有代理契约，本路未改 worker 文件。UI 文案已写明该边界。
- **只读硬护栏**：agent-facing `exposed`/`tools` 仍由 `selectExposedTools` 的 `readOnlyMode=true` 默认过滤写工具；UI 目录中的写工具只用于人工显式审批调用，`callTool()` 无 `approved:true` 时不会发出 RPC。
- **未做**：跨设备同步/服务端配置存储（按要求只做 localStorage）；真实 MCP 服务器联调（按要求 E2E 只用 stub）；Wave 6 的 5 个 E2E SKIP 属另一路。
- 首次 eval/全量 suite 的抖动已在复跑中消失，保留原始记录以便 coordinator 判断，不将其归因于 MCP UX 改动。

最后验收结论：MCP UI 6/6、全量 TS 214/214、P0 67/67、eval 50/50、E2E 新 bundle 41 PASS/0 FAIL + MCP 探针 16/16；tsc 三项 exit 0。
