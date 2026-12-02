# MCP S5=A 独立复验 — 可复跑资产

本目录是测试 lane `oa-mcp-s5-verify-20261202` 的独立断言与 API Testing MCP 产物。
所有 token/上游凭据均为**合成占位符**，不含真实密钥。

## 1. 进程内独立断言（V3 绿侧矩阵 / V2 红基线）

```bash
# 绿侧：对被测头 169d135 的 worker/src/mcp.ts 跑 9 条独立断言
bash tests/api-collection/run_s5_verify_green.sh

# 红基线：用 git show 1048ba0:worker/src/mcp.ts 在 /tmp 临时树跑 3 条旧行为断言
bash tests/api-collection/run_s5_verify_baseline.sh
```

## 2. 真实 Worker + API Testing MCP（V5，一键）

```bash
npm install --prefix /tmp/s5v-mcp @cocaxcode/api-testing-mcp   # 一次性
bash tests/api-collection/run_s5_verify_http.sh                # 默认 :8801
```

脚本会：编译最小 `withMcpProxy` 入口 → `wrangler dev --local` → 就绪轮询 →
用 `@cocaxcode/api-testing-mcp`（stdio 单实例）执行 request/assert/flow_run/
diff_responses/load_test → 导出 collection → 停服务并证明端口关闭。

## 3. 导出的 collection

- 原生格式：`tests/api-collection/api-testing-atm/collection.json`（5 个 request）
- 环境：`tests/api-collection/api-testing-atm/s5verify.env.json`（`{{GATEWAY_TOKEN}}` 等占位符）
- Postman v2.1：`tests/api-collection/postman/oa-mcp-s5-a-verify.postman_collection.json`

上游使用 `https://httpbin.org/headers` 回显请求头，因此「配置凭据是否被附加」在真实
HTTP 响应体里可直接观察（`Authorization: Bearer S5-VERIFY-UPSTREAM-PLACEHOLDER`）。

## 边界

- DB 效果 **CANNOT-TELL**：本地 `wrangler dev --local` 无 D1 binding，日志写入回退为
  `D1_LOG_NO_DB` 警告；本 lane 不宣称 DB 一致。
- 上游为公网 httpbin，若网络不可达则 V5.2/V5.4 会失败（进程内 V3 不受影响）。
