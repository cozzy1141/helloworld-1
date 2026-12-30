# GAP-038 里程碑 2 — Waffo Pancake 管理接口与收尾验收

日期：2026-11-26
分支：`migration/colab-20261126`
上游基准：`QuantumNous/new-api@185e1e5`

## 1. 覆盖的剩余路由

上游 `router/api-router.go:212-233` 中本里程碑补齐的五条 Waffo Pancake 管理路由：

| 上游 handler | 本地路由 | 语义 |
| --- | --- | --- |
| `ListWaffoPancakeCatalog` | `GET /api/option/waffo-pancake/catalog` | GraphQL `stores(limit:100)`，过滤非 active 的 product，query 参数可作为临时凭证 |
| `CreateWaffoPancakePair` | `POST /api/option/waffo-pancake/pair` | 一次创建 Store + OnetimeProduct + publish；product 失败时返回 `orphan_store=true` 与已建 store |
| `SaveWaffoPancake` | `POST /api/option/waffo-pancake/save` | 五个字段一次事务写回；空 private key 视为“保持原值” |
| `CreateWaffoPancakeSubscriptionProduct` | `POST /api/option/waffo-pancake/subscription-product` | 用保存的 store/凭证创建并发布订阅方案 product |
| `ListWaffoPancakeSubscriptionProductOptions` | `GET /api/option/waffo-pancake/subscription-product-options` | 只返回已保存 store 下的 active product |

`POST /api/option/payment_compliance` 与 `POST /api/option/rest_model_ratio` 已在里程碑 1 前存在；
本轮黑盒测试显式验证了它们的上游契约（`confirmed:true` → `v1`；ratio reset 返回 `success:true`）。

## 2. 开源方案采用 / 拒绝的最终结论

* **采用（复用仓库内）**：`src/billing/payment/pem.js` 的 `importPrivateRsa` + `signSha256Rsa`。
  `@waffo/pancake-ts` v0.28.0（以及 `waffo-com/waffo-pancake-sdk-{ts,go,nextjs}`）虽然提供
  相同的 GraphQL/action 接口，但引入 npm/Go SDK 会给 Workers 带来新的依赖与打包复杂度；
  `pem.js` 已经用 WebCrypto 精确复刻 Go RSASSA-PKCS1-v1_5-SHA256 签名，因此只新写约 200 行
  resource 封装，签名协议零新增依赖。
* **采用（复用仓库内）**：`src/auth/passkey_domains.js`（通用 `PUT passkey.*`）、
  `src/billing/http.js` 的 `paymentOk/paymentError`（与上游 `{message,data}` 包络一致）、
  `src/billing/index.js` 的 `audit`。
* **拒绝**：直接抄 Go SDK 到仓库。其依赖注入/`context` 模型与 Workers fetch 不匹配，
  且仅五个 operator 接口需要覆盖；用本地 signedPost 更容易注入 mocked fetch 做测试。
* **拒绝**：继续沿用旧的 `GET /api/option/waffo-pancake/catalog` stub
  （`api.waffo-pancake.com/v1/products`，失败静默返回 `[]`）。它与上游 SDK 的
  `api.waffo.ai/v1/graphql` 签名接口不兼容，已替换为真实实现。

## 3. 实现细节

新增 `src/billing/waffo_pancake_admin.js`：
* `signedPost()` 生成与 SDK 一致的请求头：`X-Merchant-Id`、`X-Timestamp`、
  `X-Signature = base64(RSASSA-PKCS1-v1_5-SHA256("POST\npath\ntimestamp\nbase64(sha256(body))"))`。
* `resolveAdminCreds()` 复刻上游“body 有值优先，否则用持久化凭证”的规则；
  空 merchant/private key 抛出上游原句 `Waffo Pancake credentials are not configured`。
* `listCatalog()` 过滤 inactive product；`createPair()` 捕获 product 失败并返回孤儿 store 标记；
  `saveConfig()` 使用 `DB.batch()` 原子写五个 option；`createSubscriptionProduct()` 与
  `subscriptionProductOptions()` 使用保存的 store 与凭证。

`src/billing/index.js`：删除旧 catalog stub，把五条路由接到新模块；错误响应逐条对齐上游
（`Failed to fetch the catalog`、`Failed to save configuration`、`Plan name cannot be empty`、
`Plan price cannot be empty`、`Waffo Pancake is not fully configured. ...`）。
`fetchImpl` 可注入，因此单元测试不发真实网络请求。

## 4. 测试与验收

* `node --test tests/test_option_registry.mjs tests/test_waffo_pancake_admin.mjs`：**15/15** 通过。
  其中新增 8 个 Waffo 单测覆盖凭证解析、GraphQL 过滤、孤儿 store、原子保存/空密钥保持、
  订阅 product create+publish、store 过滤、缺失凭证零网络调用、RSA 规范化签名可验证。
* `BASE=http://127.0.0.1:8795 node tests/test_gap038_option.mjs`：**10/10** 通过
  （新增 passkey 通用写入、payment_compliance、五条 Waffo 路由的黑盒断言；
  所有写入在 `finally` 恢复，已确认 `passkey.rp_id` 回到空值）。
* 完整回测：`python3 tests/backtest-gap038-temp.py --mode local --base http://127.0.0.1:8795`
  （临时复制 `/tmp/gap037/backtest_patched.py`，与同步基线同一补丁版本，运行后删除）。
  结果：**993/1003 passed**，失败项与同步基线逐条一致：
  9 条 `pxr: ...` + 1 条 `gemini-stream: fragmented functionCall args reach chat as one call`。
  零新增回归。日志：`/tmp/gap038/backtest-m2-full.log`。

## 5. 环境与工作树说明（与里程碑 1 相同）

* `/home/collin/newapi` 不存在；实际仓库 `/work/newapi`。
* 共享 worker 实际在 `127.0.0.1:8795`（而非用户描述的 `8787`）；未启动或杀死任何 wrangler。
* 仓库自带的 `tests/backtest.py` 仍有合并遗留的 `hdd` NameError（位于 4107-4114 行附近），
  原样运行无法产出汇总；回测使用同步基线的 patched 副本，只补回该赋值。
* 工作树中存在并行任务的未提交文件（`src/gap037*.js`、`src/generated_pricing_catalog.js`、
  `src/vendor/`、`tests/test_gap037.mjs`、`scripts/generate_pricing_catalog.py`、
  `package.json` 的 test:unit 增项、`src/model_pricing.js`、`reports/backtest-local.*` 等）。
  GAP-038 提交只暂存本任务新增/修改的文件：`src/option_*.js`、`src/billing/waffo_pancake_admin.js`、
  `src/billing/index.js`、`src/index.js` 中 GAP-038 相关 hunk、三份测试与本两份报告。

## 6. GAP-038 结论

上游 option 全量清单（263 key / 241 public / 22 private）、通用读写与隐私过滤、
`request_policy`、`channel_affinity_cache`、`passkey/domains`、`payment_compliance`、
`rest_model_ratio` 与 Waffo Pancake 五条管理路由均已在 Cloudflare Workers 构建中实现或验证；
单元测试、黑盒测试与完整回测全部达到约定基线。
