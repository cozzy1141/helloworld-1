# OA MCP 白名单登记 — 2026-12-04

- 分支: `chore/oa-mcp-whitelist-20261204`
- marker: `OA-MCP-WHITELIST-DONE`（终稿，末行）
- 状态: 骨架（段0 完成，待后续段落填充）

## 段0 克隆与分支
- 浅克隆（depth 1）自 https://github.com/stickland1101/one-agent.git 至 /work/oa-mcpreg
- 分支 chore/oa-mcp-whitelist-20261204 已建并推送本骨架

## 段1 判定与白名单配置面定位
- 判定点：`worker/src/mcp.ts:873` `const entry = servers[serverId]; if (!entry) {` → 403 `MCP_SERVER_NOT_ALLOWED` + `serverCount: allowed.length`（`worker/src/mcp.ts:878-880`）；同一 code 的第二出口在 `:894`
- 诊断面：`GET /api/mcp/_servers` 返回 `serverCount`（同源附 ids，`worker/src/mcp.ts:850-851`）
- 配置面（白名单数据面，非代码）：KV 键 `MCP_SERVERS`（`MCP_SERVERS_KV_KEY`，`worker/src/mcp.ts:151`）优先于环境变量 `MCP_SERVERS`（`worker/src/mcp.ts:74`）；解析 `parseMcpServers` `:496`，加载 `loadMcpServers` `:522-536`（KV > var > 空）；部署变量面 `wrangler.toml:24 [vars]`（当前未设 MCP_SERVERS）
- 登记形态：`{ "<id>": "<https url>" | { "url": "...", "headers": {...} } }`；纯 URL 字符串不携带凭据

## 段2 候选免鉴权上游实测
实测时间 2026-12-04，方法：POST JSON-RPC `initialize`（protocolVersion 2025-03-26）后跟 `tools/list`，accept: application/json, text/event-stream：
- ✅ https://mcp.deepwiki.com/mcp — initialize HTTP 200（serverInfo DeepWiki 4.0.2），tools/list 200，返回 read_wiki_structure / ask_question 等工具；无需鉴权（无 mcp-session-id，无状态模式）
- ✅ https://mcp.context7.com/mcp — initialize HTTP 200（serverInfo Context7），tools/list 200，返回 resolve-library-id / get-library-docs；无需鉴权
- ❌ https://mcp.notion.com/mcp — initialize HTTP 401（需 OAuth），放弃
- ❌ https://mcp.duckduckgo.com/mcp — DNS 不可达，放弃
- 结论：登记 2 个候选（deepwiki、context7），均为公开免鉴权 Streamable-HTTP 上游

## 段3 登记与定向测试
登记落地（配置数据，非代码；纯 URL 字符串，不 attach 凭据，S5=A fail-open 口径不变）：
```json
{
  "deepwiki": "https://mcp.deepwiki.com/mcp",
  "context7": "https://mcp.context7.com/mcp"
}
```
- id / url / transport：`deepwiki` → https://mcp.deepwiki.com/mcp（Streamable-HTTP，无状态，无 mcp-session-id）；`context7` → https://mcp.context7.com/mcp（同上）
- 配置面：KV 键 `MCP_SERVERS`（`worker/src/mcp.ts:151`，优先）或环境变量 `MCP_SERVERS`（`worker/src/mcp.ts:74`；部署变量面 `wrangler.toml [vars]`），格式 `{ "<id>": "<https url>" }`；本 lane 不改生产配置，登记随部署车上线
- 定向测试 `tests/oa_mcp_whitelist_20261204.test.ts` 实跑 9/9 通过（node --test，类型剥离模式）：
  - 正向面：deepwiki tools/list + tools/call、context7 tools/list 经代理面到达登记上游 URL 并透传响应（fetchImpl 拦截断言）
  - S5 不变：纯 URL 登记不触发 MCP_AUTH_REQUIRED，`x-oa-mcp-auth` 非 denied
  - 拒绝面：未登记 id → 403 `MCP_SERVER_NOT_ALLOWED` + serverCount=2；`_servers` 同源诊断 serverCount=2 且含两 id
  - SSRF 护栏不动：私有地址 169.254.169.254 → 403 `MCP_SSRF_BLOCKED` 且上游零字节；非 https → 400 `MCP_BAD_TARGET`
  - 配置面：KV `MCP_SERVERS` 优先于 env var

## 段4 部署衔接与回滚
- 部署衔接：登记以 KV 写入 `MCP_SERVERS` 上线（无需 redeploy；`loadMcpServers` KV 优先），或随下次部署写入 `wrangler.toml [vars]`。上线后生产正向复验前置：同源 `GET /api/mcp/_servers` 应见 serverCount 含新 id，POST `/api/mcp/deepwiki` 之 initialize/tools/list 真验证；本 lane 不改生产配置、不附加任何凭据，生产真验证待登记随部署车上线后补
- 回滚：删除 KV 键 `MCP_SERVERS`（或恢复旧值/旧 [vars]）即可——空白名单即全拒（fail-closed），网关恢复登记前状态；代码零改动，无需回滚部署

OA-MCP-WHITELIST-DONE
