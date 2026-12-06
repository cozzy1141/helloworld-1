# OA-GAP-Q4 第6步 — API Testing MCP 后端复验资产

Q4 无新增 HTTP 端点（`worker/**`、`src/index.js`、`wrangler.toml` 对基线
`c0b5e22` 零 diff）。本目录以 API Testing MCP（`@cocaxcode/api-testing-mcp`）
对真实候选 Worker（`wrangler dev --local`，127.0.0.1）既有面做 request/assert
实测：`GET /` 200、`POST /api/proxy` 非法 JSON 400 / missing url 400 /
跨源 403 / 内网或回环上游拒绝 400、未知资产 404。无生产调用、无真实凭据
（合成占位符只出现在被拒请求内、未发往任何上游）。本地 emulation 无 D1
`logs` 表（Worker 记 `D1_ERROR` 警告仍服务），数据库面不验、不假装验。

```bash
npm install --prefix /tmp/oa-gap-q4-mcp @cocaxcode/api-testing-mcp   # 租约内一次性
./node_modules/.bin/wrangler dev --local --port 8793 --ip 127.0.0.1  # 另一终端
ATM_ENTRY=/tmp/oa-gap-q4-mcp/node_modules/@cocaxcode/api-testing-mcp/dist/index.js \
  HOME=/tmp/oa-gap-q4-mcp-home \
  node tests/api-collection/oa-gap-q4-step6/q4-step6-mcp-driver.mjs
```

导出物：`api-testing-atm/collection.json`（6 请求，`{{BASE_URL}}` 占位）、
`api-testing-atm/q4step6.env.json`、`postman/oa-gap-q4-step6-verify.postman_collection.json`、
`mcp-results.json`（7/7 断言结果）。仓库根 `.mcp.json` 声明同一 MCP 服务器
（npx 形式）；driver 通过 stdio 直连租约内安装件以避免重复下载。
注：本资产于会话迁移后在新租约内重建重跑（首次运行结果 7/7，见报告），
collection 内容与迁移前一致（6 请求、占位符）。
