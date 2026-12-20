# OA beta 复验 32：MCP 已配置服务器端到端（浏览器面板 + Worker 代理）

- 任务分支：`fix/oa-beta-verify32-20261221`
- marker：`OA-BETA-VERIFY32-DONE`
- 判定：**PASS**（切片真页面/真操作冒烟通过；发现并修复 1 个 MCP 重连缺陷）
- 隔离工作区：`/work/one-agent-fix-oa-beta-verify32-20261221`
- 本会话 tmp：`/tmp/oa-verify32-20261220230553-19707`
- 执行主机：`fcb60708248d`（控制面主机为 `hcss-ecs-47d5`）

## 0. Gate0

| 检查 | 实际结果 | 判定 |
| --- | --- | --- |
| hostname | `fcb60708248d`（12 hex），不是 `hcss-ecs-47d5` | 不把 12-hex 当沙箱证明，继续正验证 |
| `/work` 存在 | 存在；`df -h /work` → `overlay 108G 4.0G 104G 4% /`，≥20G | PASS |
| 目标仓库 checkout | `/work/one-agent` 为真实 git checkout | PASS |
| broker rewrite | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git`；`git config --get-regexp url.*.insteadOf` 有 github.com / git@github.com / cnb.cool 三条改写 | PASS |
| credential helper | `credential.helper=!cred-git-helper`；`git credential fill` 返回 `username=x-access-token`（password 已脱敏） | PASS |
| 取仓库方式 | 从 lease 供应的 `/work/one-agent` `cp -a` 到隔离目录，未匿名 clone 私有仓库 | PASS |
| 推送范围 | 只推 `fix/oa-beta-verify32-20261221`；未直推 `main` | PASS |

说明：本机 `.git/config` 无用户身份，提交前仅在本隔离仓库设置 `user.name=oa-verify32`、`user.email=oa-verify32@local`。

## 1. 去重与切片选择

起点 `origin/beta` = `4dfb11f5`。已合入的复验覆盖：

| 轮次 | 已覆盖内容 | 本次是否重做 |
| --- | --- | --- |
| verify28 | 390px 窄屏 UI、日志查看器 | 否 |
| verify29 | 窄屏、vault 入口缺失、删除确认、eval | 否 |
| verify30 | 会话树 navigate/fork、多会话恢复（`aac116b`，已结算） | 否 |
| verify31 | 在飞（开始时远端无 ref；结束时可见 `60c5b52`） | **否，未读取、未重做** |

MCP 此前只在“未配置服务器”的空状态被检查过。本轮选 **MCP 已配置服务器切片**：设置面板真实添加/搜索/审批/调用/重载/重连/删除，以及 Worker 的 MCP Streamable-HTTP 代理（allowlist、真实上游 DeepWiki）。该切片未被上述轮次覆盖。

## 2. 环境与真启动

- `node -v` → `v22.23.5`；`npm -v` → `11.21.3`
- `npm ci` → rc=0（201 packages；仅 install-scripts 未执行警告）
- Playwright 1.66.1 + chromium 安装到会话 tmp
- 本地 D1 初始化：
  `./node_modules/.bin/wrangler d1 execute one-agent-logs --local --persist-to "$SESS/wrangler-state" --file schema.sql` → rc=0
- 真实 Worker 启动：
  `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8851 --persist-to "$SESS/wrangler-state" --var 'MCP_SERVERS:{"verify32":"https://mcp.deepwiki.com/mcp"}'`
  → `Ready on http://127.0.0.1:8851`

## 3. 真页面 / 真 API

| 请求 | 结果 |
| --- | --- |
| `GET /` | 200，返回应用 HTML |
| `GET /logs.html` | 200 |
| `GET /api/mcp/_servers` | 200 `{"serverCount":1,"origin":"env"}` |
| `GET /api/logs/health` | 200 |
| `GET /no-such-route` | 404 |
| `POST /api/mcp/verify32`（真实 `initialize`） | 200，`text/event-stream`；响应头 `x-oa-mcp: worker`、`x-oa-mcp-server: verify32`；上游 `serverInfo: {"name":"DeepWiki","version":"4.0.2"}`，`protocolVersion: 2025-06-18` |
| `POST /api/mcp/verify32`（真实 `tools/call` `read_wiki_structure`, repo `facebook/react`） | 200；返回真实 DeepWiki 目录内容（React Repository Overview / Core Reconciler Architecture / Hooks Implementation …） |

## 4. 浏览器真操作冒烟

确切命令（`$SESS=/tmp/oa-verify32-20261220230553-19707`）：

```bash
cd "$SESS/browser-tools" && \
PLAYWRIGHT_BROWSERS_PATH="$SESS/ms-playwright" \
OUT_DIR="$SESS/evidence-final2" BASE_URL=http://127.0.0.1:8851 \
node smoke.mjs
```

结果：**rc=0**。关键输出（脱敏原文）：

```text
status after add: 已连接
mcp count after add: 3 tools
tool names: ["mcp__verify32__ask_wiki_question","mcp__verify32__read_wiki_contents","mcp__verify32__read_wiki_structure"]
search 'wiki' tools: 3
search no-match empty: 没有匹配的工具。
approval modal tool: 写操作审批
工具：mcp__verify32__read_wiki_structure
after cancel results: 0
call result status: ok
call result text: Available pages for facebook/react: ...
after reload status: idle | 未测试
after reload count: 0 tools
after 连接测试 status: 已连接
after 连接测试 count: 3 tools
after 连接测试 tool names: ["mcp__verify32__ask_wiki_question","mcp__verify32__read_wiki_contents","mcp__verify32__read_wiki_structure"]
after delete config empty: 尚未配置服务器。
subtitle elements: 0
pageErrors: []
consoleErrors: [ ... 8 × "405 (Method Not Allowed)" ... ]
```

- 写工具审批：取消时 0 条结果；确认后真实调用返回 `ok` 与真实内容。
- 刷新后配置仍在、状态回到 `idle`；点“连接测试”后目录恢复 3 个工具（修复后）。
- 修复前同一脚本的复现（red）：

```text
after reload status: idle | 未测试
after reload count: 0 tools
after 连接测试 status: 已连接
after 连接测试 count: 0 tools
after 连接测试 tool names: []
```

证据截图见 §9（审批弹窗、真实调用结果、重连后 3 工具）。

## 5. 发现并修复的缺陷

**现象**：刷新后持久化的 MCP 配置显示“已连接”，但工具目录仍为 0；点“连接测试”/“重试”只握手，不重新拉取工具列表。

**根因**：`McpServerConfig` 的两个按钮调用 `registry.testConnection()`，它只做 `initialize` 握手并置状态，不执行 `tools/list`；刷新后没有自动连接，目录因此为空。registry 本身已有 `refreshServer()`（握手 + 列工具 + 注册 source）。

**修复**：

- `src/mcp/serverConfig.ts`：`McpUiRegistryApi` 增加可选 `refreshServer?(server: string): Promise<UiMcpTool[]>`。
- `src/ui/McpServerConfig.tsx`：新增 `reconnect(id)`（优先 `refreshServer`，旧 registry 回退 `testConnection`），“连接测试”和失败“重试”共用。
- 未新增任何 subtitle/explainer 文案。

**构建**：`bash scripts/build-wave3-release.sh` → rc=0；entry `wave3-app-B76kEYzI.js`；sha256 `268bab176a2ca41c7ae1e4823e90dbd064cf63096b2d76027ddfcc29387f8461`；`npm run check:bundle-fresh` → rc=0。

## 6. 回归

| 项 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `npm run typecheck:app` | rc=0 |
| MCP UI 单测 | `esbuild tests/mcp_ui.test.ts --bundle --format=cjs --platform=node --jsx=automatic --outfile=$SESS/tests/mcp_ui.test.cjs` 后 `node --test $SESS/tests/mcp_ui.test.cjs` | rc=0，`# tests 8 / # pass 8 / # fail 0` |
| bundle 新鲜度 | `npm run check:bundle-fresh` | rc=0 |

（esbuild 直接产出 ESM 时 react-dom 的 CJS `require("util")` 会失败，故用 CJS 打包运行；这是测试装载方式，不改源码。）

## 7. 新问题

1. **已修复**：持久化 MCP 配置重连后“已连接但 0 工具”（§5）。
2. **非阻断观察（未修）**：客户端连接后会对 `/api/mcp/verify32` 发起 GET（通知流），上游 DeepWiki 返回 405，浏览器控制台因此出现 405 记录并重试；真实 `initialize`、`tools/list`、`tools/call` 均 200，功能不受影响。属上游能力差异，非本轮改动引入。
3. **非阻断工具观察**：大 pack 推送时 git 先发一个 4 字节（`0000`）探测 POST，broker 以 400（空 receive-pack 命令列表）拒绝，push 报错且分支不落地；把 `http.postBuffer` 提到大于请求体后一次推送成功（`git -c http.postBuffer=268435456 push ...` → rc=0，`* [new branch]`）。与应用无关，记录给后续 lane。

## 8. UI 规则

- `subtitle elements: 0`（`[class*="subtitle"]` 实测为 0）。
- 聊天头部只有操作按钮，无 subtitle 文案。
- 本轮未新增 subtitle/explainer 标签。

## 9. 证据

`reports/oa-beta-verify32-20261221/`：

| 文件 | 说明 | sha256（前 16） |
| --- | --- | --- |
| `evidence/01-approval.png` | 写工具审批弹窗 | `5b3a9651e9913c7d` |
| `evidence/02-call-result.png` | 真实工具调用结果 | `7548a9df382fd32b` |
| `evidence/03-after-reload-test.png` | 刷新后连接测试恢复 3 工具 | `8be84f3bd5204b9f` |
| `smoke.mjs` | 本轮浏览器冒烟脚本 | `308db6a9d5cbb664` |

日志（不入库，`*.log` 被忽略）在会话 tmp：`smoke-prefix.log`、`smoke-final2.log`、`q6-mcp-ui-final.log`、`typecheck-final.log`、`build.log`、`wrangler.log`。

## 10. 结论与分支

- beta 起点/终点：`4dfb11f5`（本轮期间未变）；`main` = `3a8c244`（未触碰）。
- verify30：`aac116b7`（已结算）；verify31：`60c5b52e`（在飞，未触碰）。
- 本分支：`fix/oa-beta-verify32-20261221`，checkpoint `479f711`，本报告提交 `789d305`（分支 head；推送需 `-c http.postBuffer=268435456`，见 §7.3）。
- 结论：MCP 已配置服务器切片通过真启动 + 真浏览器操作 + 真实 MCP 上游调用验证；修复后重连可恢复工具目录。

OA-BETA-VERIFY32-DONE
