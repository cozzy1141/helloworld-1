# E2b 复现环境记录（被测树 `1fd5fd3f`，wrangler dev = 真 workerd）

## 为什么必须用 workerd
`pumpConvertedSse()` 的空 pull 在 **Node** 下只会让 ReadableStream 再被 pull 一次，
不构成故障；`tests/api-collection/harness/gateway.mjs` 走的是 Node（直接 `worker.fetch`），
因此该 harness 下 E2b 是**完整**的。故障只在 workerd 的「连续空 pull ⇒ 判定 worker 挂死」
规则下暴露，所以复现/回归一律走 `wrangler dev`（真 workerd + 本地 D1）。

## 端口（本 lane 独占，避开 d1verify-r3 已占用的 8787/8811）
- 网关（wrangler dev，真 workerd）：`127.0.0.1:8887`
- mock 上游（`harness/upstream-mock.mjs`，只读复用）：`127.0.0.1:8812`（`/up` 前缀）
- 与 1671 基线口径等价：把 8787→8887、8811→8812 平移，请求体/通道配置一致。

## 复现资产（只读复用，不入库、不修改）
分支 `migration/api-verify-d1-respdir-20261201` 的
`tests/api-collection/d1-verify-20261201.json` 与 `harness/upstream-mock.mjs`，
`git archive` 导出到 `/work/e2b-assets/` 后使用；仓库内 `tests/api-collection/**` 与
`harness/**` 既有内容零改动（本分支不包含这两个路径的任何提交）。

## 播种（本地 D1，`wrangler d1 execute --local`）
- `schema.sql` 全量建表
- users(id=1, role=100) / tokens(unlimited, sha256(key_hash)) / channels
  - channel#1 `openai-wire-e2b` type=1 → `http://127.0.0.1:8812/up`，models `gpt-4o-mini`
  - channel#2 `anthropic-wire-e2b` type=14 → 同上游，models `claude-sonnet-4-20250514`
- abilities('default', 'gpt-4o-mini', 1) / ('default', 'claude-sonnet-4-20250514', 2)
- 测试 key 为当次随机生成的 dummy key（仅存 sha256；不进报告/commit）

## wrangler dev 变量
`--var SSRF_ALLOW_PRIVATE_IP:1 --var SSRF_ALLOWED_PORTS:80,443,8080,8812`
（`src/security/ssrf.js` 默认拒私网+仅 80/443/8080/8443，需放行 127.0.0.1:8812）

## 执行器
`scripts/e2b-stream-pump-probe.mjs`：读 collection JSON，按用例用 **curl 子进程**发请求，
记录 http / bytes / **curl 退出码** / SSE 终止帧标记，输出 JSON（key 已脱敏）。
