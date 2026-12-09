# OA MCP 注册表 Wave 2 P8 迭代报告（2026-11-29）

## 0. 基线与边界

- 远端基线：`git ls-remote https://github.com/stickland1101/one-agent.git refs/heads/main` →
  `1d81a8ccfb24025b77bf0f036c3ef3672b1b038c`（动手前核对未变）。
- 工作分支：`oa-mcp-p8-20261129`（从 `1d81a8c` 建分支并推送；不合 main、不部署）。
- 工作目录：`/work/one-agent-mcp-p8`（起初无源码，按要求自行 clone；未触碰控制面 checkout / 其他 lane）。
- 执行边界：纯前端（WebContainer / Pyodide / QuickJS）；Worker 仅做 MCP 代理/网关与 D1 日志；
  不接服务端沙箱；未改 `worker/src/proxy.ts`、provider/模型代码，未改线上 bundle。

## 1. 注册表现状盘点（动手前）

### 1.1 已注册 / 已实现

| 层 | 文件 | 现状 |
| --- | --- | --- |
| 浏览器 MCP 客户端 | `src/mcp/client.ts` | `initialize` + `notifications/initialized`（会话 id、协议协商）、`tools/list`（`nextCursor` 分页，上限 50 页）、`tools/call`、`close`（DELETE）；JSON 与 SSE 响应、超时/取消、JSON-RPC 错误分类。 |
| 工具适配层 | `src/tools/mcpTools.ts` | `mcp__<server>__<tool>` 命名、`annotations.readOnlyHint` 只读硬门、`allowWriteTools`、结果文本化、token 估算、`accountMcpToolUsage` 记账、`combineTools` 去重。 |
| App 注册表 | `src/app/mcp-registry.ts` | `addSource(s)`、`exposed`/`tools`/`failures`、`subscribe`/`getSnapshot`；Wave 7 叠加 localStorage 服务器配置 CRUD、`testConnection`（只经 Worker 握手）、`uiTools()`、写工具审批门禁 `callTool()`。 |
| UI | `src/ui/McpToolsPanel.tsx`、`src/ui/McpServerConfig.tsx` | 工具列表/搜索、只读直调、写操作确认弹窗与结果截断展示、服务器配置/删除二次确认、连接状态。 |
| Worker 网关 | `worker/src/mcp.ts`、`worker/src/mcp-entry.ts`、`src/index.js` | `POST/GET/DELETE /api/mcp/<id>` 与 `/_servers`；id→URL 白名单来自 KV/var；SSRF 拦截、重定向拒绝、限流、body 上限、D1 日志；入口 `withMcpProxy(baseFetch)` 已接线。 |
| 服务器配置来源 | 仓库内/LocalStorage | 仓库无预置 MCP 服务器（白名单为空则全部拒绝）；用户配置保存在浏览器 localStorage `oa.mcp.servers.v1`，仅向 Worker 发送不透明 id。真服务器联调使用测试专用 alias `i4_local` → `http://i4-mcp-fixture.test:18080/mcp`。 |
| 已有联调证据 | `eval/i4-integration-evidence.json`、`tests/fixtures/i4-integration/`、`reports/oa-wave7-mcp-ux/` | I4 用官方 SDK 真 MCP server 跑通握手、3 个工具、只读直调、写确认门禁、密钥不上线；Wave 7 浏览器探针 16/16（其中 MCP 为 stub，非真服务器）。 |

### 1.2 对照 Pi MCP 能力的缺口 → P8 处理

Pi（`docs/mcp.md`、`dist/extensions/mcp/resources.js`）具备而本注册表原先缺失的能力：

| # | 缺口 | P8 处理 |
| --- | --- | --- |
| 1 | `list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource` 三个资源工具；客户端无 `resources/*` 方法 | **已补**：`src/mcp/client.ts` 增加 `listResources`、`listResourceTemplates`、`allResources`、`allResourceTemplates`、`readResource`（分页、超时、取消、会话沿用同一条 Worker 通道）；`src/tools/mcpResources.ts` 复刻 Pi 三个工具名/参数与聚合行为。 |
| 2 | 同名工具 Pi 加哈希后缀；本项目原靠 `combineTools` 静默丢弃先到者 | **已补（防御性）**：`McpToolRegistry` 用 FNV-1a 稳定后缀分配唯一名，刷新时清理旧名；由于 `mcpServerId` 会先规范化 id，现有真服务器不会出现规范名碰撞，故不声称该分支已被真实联调覆盖。 |
| 3 | Pi 的 `exposure` / `toolExposure`；本项目 MCP 工具原先只在 UI 面板可见，`generationTools` 不含 MCP 工具 | **已补**：注册表支持 `exposure` 与精确/`*` 通配覆盖，`agentTools()` 只返回 direct 工具；`src/app/wave3-app.tsx` 的 `generationTools` 改为实时 `combineTools(execute, mcp.agentTools())`，连接后的 MCP 工具下一轮即可被模型调用。只读硬门仍在前面。 |
| 4 | 大结果首尾截断 + 全文旁路 | **已补（浏览器等价物）**：文本超过 20,000 字符保留首尾并标 `…N chars truncated…`，全文放 `details.fullText`（浏览器无 Pi 的临时文件，故用结构化旁路，不伪造文件路径）。图片/二进制因工具契约只有 text block，以 `[image <mime>] base64:…` 呈现，完整 contents 留在 `details.payload`。 |
| 5 | MCP App 资源过滤 | **已补**：过滤 `ui://` 与 `mimeType` 含 `profile=mcp-app` 的资源/模板，并剥离 `_meta` / `icons`。 |
| 6 | 工具列表变更通知刷新、资源瞬时错误重试、日志通知、HTTP 重试、OAuth、stdio | **未做，明确留后续 lane**：不属于本 P8 范围；stdio/OAuth 与“浏览器只经 Worker 代理”的约束边界需产品决策，不在本报告宣称完成。 |

## 2. 本轮实际改动

- `src/mcp/client.ts`：资源协议方法 + `serverCapabilities` getter（不与客户端声明的 `capabilities` 冲突）。
- `src/tools/mcpResources.ts`（新增）：Pi 同名三工具、聚合分页、错误汇总、MCP App 过滤、20KB 截断、文本/二进制渲染。
- `src/app/mcp-registry.ts`：资源源注册与工具重建、`resourceServers`、`agentTools()` / `effectiveExposure()`、稳定碰撞命名。
- `src/app/wave3-app.tsx`：把 `mcp.agentTools()` 实时并入模型工具集；**没有新增任何 UI 元素**（UI 组件零改动）。
- `tests/oa_mcp_p8_resources.test.ts` + `tests/run_oa_mcp_p8_resources.sh`（新增）：客户端资源分页/读取、三工具行为、MCP App 过滤、截断、注册表暴露控制。
- `tests/fixtures/i4-mcp-server/server.mjs`：真 SDK 服务器新增固定资源 `i4://status` 与模板 `i4://notes/{id}`，并声明 `resources` capability。
- `tests/fixtures/i4-integration/harness.ts`：新增 4 项真链路检查；证据同时写 `eval/i4-integration-evidence.json` 与 `reports/oa-mcp-p8/i4-live-evidence.json`。
- Worker 网关/模型 provider 代码未改；未部署。

## 3. 真实 MCP 服务器端到端联调（实测）

运行：`bash tests/fixtures/i4-integration/run.sh`。链路：

`src/mcp/client.ts`（浏览器侧）→ `withMcpProxy` / `worker/src/mcp.ts`（本地 Worker 处理函数）→ 官方 `@modelcontextprotocol/sdk` 独立进程 `127.0.0.1:18080/mcp`。

实际输出摘要（完整 JSON：`reports/oa-mcp-p8/i4-live-evidence.json`）：

```text
PASS [real-mcp-server-process] I4_MCP_READY name=i4-real-mcp-server url=http://127.0.0.1:18080/mcp pid=216373
PASS [client-initialize] serverInfo={"name":"i4-real-mcp-server","version":"1.0.0"} protocolVersion=2025-06-18 session=f83afdcf-…
PASS [client-tools-list] ["get_server_time","echo_text","append_note"]
PASS [client-resources-list] resources/list -> ["i4://status"]; templates -> ["i4://notes/{id}"]
PASS [client-resource-read] i4-resource-status:2026-11-29T12:00:02.583Z + i4-note-resource:p8
PASS [p8-agent-tools-wired] ["mcp__i4_local__get_server_time","mcp__i4_local__echo_text","mcp__i4_local__append_note","list_mcp_resources","list_mcp_resource_templates","read_mcp_resource"]
PASS [p8-resource-tools-live] list/read 均经真代理返回 i4://status 内容与 i4-resource-status:…
PASS [ssrf-guard-probe] literal 127.0.0.1 上游 → HTTP 403 MCP_SSRF_BLOCKED（guard 未改）
PASS [wire-path-only-worker-route] 10 个代理请求全部到 /api/mcp/i4_local，浏览器 URL 无上游地址
PASS [ui-write-blocked-before-confirm] 确认前 0 次 append_note 调用
PASS [ui-write-approved-executes] 确认后 scratch 文件新增对应行
PASS [secret-localstorage-only] 密钥只在 localStorage，不在 DOM / 代理请求
EVIDENCE summary={"passed":28,"failed":0}
```

结论：**28/28 通过，0 失败**；这是真 SDK server + 真 Worker 网关处理函数 + 真浏览器客户端的联调，不是 stub。
测试夹具使用 `allowInsecure` 与 hosts alias 仅为绕过生产 SSRF guard 对字面 loopback 的拦截（guard 本身另做 403 探针确认）。

## 4. 全量测试与门禁（最终实测）

| 命令 | 结果 |
| --- | --- |
| `bash tests/run_oa_wave3_full_suite.sh` | **tests 224 / pass 224 / fail 0 / duration_ms 211831.395548 / exit 0** |
| `./node_modules/.bin/tsc -p tsconfig.json --noEmit` | exit 0 |
| `./node_modules/.bin/tsc -p tsconfig.app.json --noEmit` | exit 0 |
| `bash tests/run_oa_mcp_p8_resources.sh` | tests 5 / pass 5 / fail 0 / exit 0 |
| `bash tests/run_oa_wave7_mcp_ui_backtest.sh`（回归） | tests 6 / pass 6 / fail 0 / exit 0 |
| `bash tests/fixtures/i4-integration/run.sh`（真服务器） | checks 28 / passed 28 / failed 0 / exit 0 |

基线曾为 219/219；本轮 +5 个测试后为 224/224，无回归。

## 5. 提交

- `509c0d2 docs(mcp-p8): inventory MCP registry and Pi parity gaps at baseline`（已 push）
- `f5ca394 feat(mcp-p8): browser MCP resource tools, exposure and collision-safe registry`（已 push）
- 最终证据/报告提交在推送后追加（同一个 `oa-mcp-p8-20261129` 分支）。

## 6. 未做事项（诚实边界）

- 未合 main、未部署、未改网关/模型代码、未触碰其他 lane。
- Pi 的 stdio/OAuth、工具变更通知、日志通知、HTTP 重试留后续 lane；本轮不宣称覆盖。
- 碰撞哈希为防御性实现，未被真服务器触发（服务器 id 先规范化）；报告不把它计为已联调项。

OA-MCP-P8-DONE
