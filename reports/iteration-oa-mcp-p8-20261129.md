# OA MCP 注册表 Wave 2 P8 迭代报告（2026-11-29）

## 0. 基线与边界

- 远端基线：`git ls-remote https://github.com/stickland1101/one-agent.git refs/heads/main` →
  `1d81a8ccfb24025b77bf0f036c3ef3672b1b038c`（动手前核对未变）。
- 工作分支：`oa-mcp-p8-20261129`（已从 `1d81a8c` 建分支并推送；不合 main、不部署）。
- 工作目录：`/work/one-agent-mcp-p8`（本目录起初无源码，按要求自行 clone，未触碰控制面 checkout）。
- 执行边界：纯前端（WebContainer / Pyodide / QuickJS）；Worker 仅做 MCP 代理/网关与 D1 日志；
  不接服务端沙箱；不改 `worker/src/proxy.ts`、provider/模型代码，也不改线上 bundle。

## 1. 注册表现状盘点（动手前）

### 1.1 已注册 / 已实现

| 层 | 文件 | 现状 |
| --- | --- | --- |
| 浏览器 MCP 客户端 | `src/mcp/client.ts` | `initialize` + `notifications/initialized`（会话 id、协议协商）、`tools/list`（`nextCursor` 分页，上限 50 页）、`tools/call`、`close`（DELETE）；JSON 与 SSE 响应、超时/取消、JSON-RPC 错误分类。 |
| 工具适配层 | `src/tools/mcpTools.ts` | `mcp__<server>__<tool>` 命名、`annotations.readOnlyHint` 只读硬门、`allowWriteTools`、结果文本化、token 估算、`accountMcpToolUsage` 记账、`combineTools` 去重。 |
| App 注册表 | `src/app/mcp-registry.ts` | `addSource(s)`、`exposed`/`tools`/`failures`、`subscribe`/`getSnapshot`；Wave 7 叠加 localStorage 服务器配置 CRUD、`testConnection`（只经 Worker 握手）、`uiTools()`、写工具审批门禁 `callTool()`。 |
| UI | `src/ui/McpToolsPanel.tsx`、`src/ui/McpServerConfig.tsx` | 工具列表/搜索、只读直调、写操作确认弹窗与结果截断展示、服务器配置/删除二次确认、连接状态。 |
| Worker 网关 | `worker/src/mcp.ts`、`worker/src/mcp-entry.ts`、`src/index.js` | `POST/GET/DELETE /api/mcp/<id>` 与 `/_servers`；id→URL 白名单来自 KV/var；SSRF 拦截、重定向拒绝、限流、body 上限、D1 日志；入口 `withMcpProxy(baseFetch)` 已接线。 |
| 服务器配置来源 | 仓库内/LocalStorage | 仓库无预置 MCP 服务器（白名单为空则全部拒绝）；用户配置保存在浏览器 localStorage `oa.mcp.servers.v1`，仅向 Worker 发送不透明 id。 |
| 已有联调证据 | `eval/i4-integration-evidence.json`、`tests/fixtures/i4-integration/`、`reports/oa-wave7-mcp-ux/` | I4 用官方 SDK 真 MCP server 跑通：握手、3 个工具列出、只读直调、写操作确认前后、只读硬门、密钥不上线；Wave 7 浏览器探针 16/16（其中 MCP stub 非真服务器）。 |

### 1.2 对照 Pi MCP 能力的缺口

Pi（`docs/mcp.md`、`dist/extensions/mcp/resources.js`）具备而本注册表缺失的能力：

1. **资源（resources）**：Pi 注册 `list_mcp_resources` / `list_mcp_resource_templates` /
   `read_mcp_resource`；本仓库客户端没有 `resources/list`、`resources/templates/list`、`resources/read`，
   注册表也没有对应工具（P8 主缺口）。
2. **工具名碰撞处理**：同名工具 Pi 加哈希后缀；本项目 `mcpToolName` 只做字符折叠，碰撞时靠 `combineTools` 静默丢弃先到者。
3. **暴露控制**：Pi 有 `exposure`（direct / codemode / deferred / hidden）与 `toolExposure` 模式匹配；
   本项目只有 `readOnlyMode` + `allowWriteTools`，且 App shell 的 `generationTools` 未包含任何 MCP 工具（工具只在 UI 面板中可见）。
4. **服务器说明/指令**：Pi 把 `description` / server instructions 放进 `mcp_servers` 系统提示段；本项目无。
5. **大结果处理**：Pi 对 >20KB 文本保留首尾并落临时文件；本项目只有 UI 层 240 字符预览。
6. **协议周边**：Pi 有工具列表变更通知刷新、资源读取瞬时错误重试、日志通知写入 `mcp.log`、
   HTTP 重试与 OAuth/stdio；本项目均未实现（stdio/OAuth 在纯浏览器 + Worker 代理约束下不能照搬）。

P8 范围选择：先补齐 1–3（真实可测的功能缺口），并把新增工具接入模型可见工具集；4–6 作为后续 lane
（其中 stdio/OAuth 需明确的产品边界，不在本 lane 假装完成）。

## 2. 实测基线

- 基线全量 TS 套件 `bash tests/run_oa_wave3_full_suite.sh`：**219/219 PASS**，exit 0（实测，非抄报告）。
- `tsc -p tsconfig.json` / `tsc -p tsconfig.app.json`：exit 0。
- 基线细节与本次改动结果见文末“验收”章节（完成后回填）。
