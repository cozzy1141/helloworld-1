# GAP-038 里程碑 1 — `/api/option/` 全量 key 清单与通用读写

日期：2026-11-26
分支：`migration/colab-20261126`
上游基准：`QuantumNous/new-api@185e1e5`

## 0. 环境偏差（必须先说明）

用户给出的工作目录 `/home/collin/newapi` 在本机不存在；实际仓库位于 `/work/newapi`，
当前分支已经是 `migration/colab-20261126`，因此所有改动都落在 `/work/newapi`。
用户要求复用共享的 `8787` dev server；本轮观察到共享实例实际监听 `127.0.0.1:8795`
（`/tmp/gap037/wrangler-8795.pid`，由其他任务启动），`8787` 无响应。
本轮没有自行启动或杀死任何 wrangler，所有 HTTP 测试与回测都打到 `8795`。
未改 `main`。

## 1. 上游基准与差距

用 sha256 对照 GitHub raw 验证了以下 `185e1e5` 文件与 `/tmp/upstream-new-api` 副本一致：
`controller/option.go`、`model/option.go`、`router/api-router.go`、
`controller/request_policy.go`、`controller/channel_affinity_cache.go`、
`controller/topup_waffo_pancake.go`。

上游 `router/api-router.go:212-233` 中 `/api/option` 组（RootAuth）包括：
`GET /`、`PUT /`、`GET|PATCH /request_policy`、
`GET|DELETE /channel_affinity_cache`、`POST /payment_compliance`、
`POST /rest_model_ratio`、`PUT /passkey/domains`、`GET /model_pricing` 系列、
`POST /rest_model_ratio`、`Waffo Pancake` 五条管理路由。

本地差距：
* `src/index.js::handleOption` 只白名单 `pricing.PRICING_OPTION_KEYS`、
  `modelRateLimit.MODEL_RATE_LIMIT_OPTION_KEYS`、`keyAutoDisable.AUTO_DISABLE_KEY_OPTION_KEYS`，
  其余上游 key 一律 `不支持的配置项`；`GET /` 只返回 11 个 key。
* 没有 `request_policy`、`channel_affinity_cache`、`passkey/domains` 路由接线
  （后两者的实现模块其实已存在但未挂到 router）。
* 私有/公开区分缺失：上游 `GetOptions` 会剔除后缀 `Token/Secret/Key/secret/api_key/private_key`
  的所有 key，本地根本没有任何隐私过滤。

## 2. 开源方案复用调查

| 候选 | 结论 | 理由 |
| --- | --- | --- |
| `QuantumNous/new-api` 自身源码（185e1e5） | **采用为规范** | 逐文件核对 key 清单、默认值、校验分支；用生成器把 `InitOptionMap` + 27 组 `config.GlobalConfig.Register` 转成常量表，而不是手写猜测。 |
| 仓库内已有 `src/auth/passkey_domains.js` / `src/auth/passkey_http.js` | **直接复用** | 已完整实现上游域名校验、PSL 检查、删除确认 HMAC；只补 router 接线，避免第二套逻辑。 |
| 仓库内已有 `model_pricing.js` / `model_rate_limit.js` / `key_auto_disable.js` / `billing/index.js` | **直接复用** | 保持既有 five-key、rate-limit、自动禁用、payment_compliance 语义与返回体不变；回测基线因此零新增回归。 |
| `@waffo/pancake-ts` v0.28.0 / `waffo-com/waffo-pancake-sdk-{ts,go,nextjs}` | **本里程碑不采用** | 其 GraphQL 接口面向 Waffo 商户后台，与上游 Go SDK 的 HMAC 签名 REST 端点形态不同；本轮不涉及 Waffo 路由，里程碑 2 会给出最终采用/不采用结论（倾向复用本地 `src/billing/payment/pem.js` 的 RSA-SHA256 签名，避免新依赖）。 |
| `channel-affinity` 相关开源缓存库 | **不采用** | 上游用进程内 hybrid cache + 规则编译，没有可映射到 Workers KV 的公共实现；本地用 `env.KV` 前缀 `affinity:cache:` 复刻统计/清理接口即可。 |

## 3. 本里程碑实现

新文件（未改既有业务模块，除 router 接线）：

* `src/option_registry.js` — 262 个上游 option key（生成器从上游源码导出，含
  240 public / 22 private），146 个默认字符串值；`loadEffectiveOptions()` 合并默认值、
  D1 `options` 表与 Workers env；`validateOptionWrite()` 做 bool/number/JSON/受保护 key
  校验；`publicOptionRows()` 按上游规则隐藏敏感 key。
* `src/option_request_policy.js` — 上游 `model/request_policy.go` 的 key 列表、默认值、
  编译快照与 PATCH 校验；支持 status-code range 合并（含中文逗号）、affinity 规则正则
  编译与重复 rule_name 检查、channel-test 并发范围 1..32。
* `src/option_affinity_cache.js` — `GET` 统计（`enabled/total/unknown/by_rule_name/
  cache_capacity/cache_algo`）与 `DELETE?all=true|rule_name=...`，只操作 `affinity:cache:` 前缀。
* `src/option_passkey_write.js` — 通用 `PUT /api/option/` 写 `passkey.*` 时复用
  `applyDomainChange`，保持删除确认语义。

`src/index.js` 变更（只接线，不重写既有分支）：
* 新增四个模块 import；
* `GET /api/option/` 返回全部 public key，pricing / rate-limit / key-auto-disable /
  request-policy 的权威值覆盖默认值；
* `PUT|POST /api/option/` 保留原有三类专用处理，其余 key 走通用校验；
  受保护的 `payment_setting.compliance_*` 与 `request_plugin_setting.instances` 拒绝写入；
* 新增 `GET|PATCH /api/option/request_policy`、`GET|DELETE /api/option/channel_affinity_cache`、
  `PUT /api/option/passkey/domains`（复用之前未接线的 passkey handler）；
  `passkey_http.js` 返回的 descriptor 在 router 转成真实 `Response`；
* `POST /api/option/rest_model_ratio`、`model_pricing`、`payment_compliance` 行为未变。

## 4. 测试

新增：
* `tests/test_option_registry.mjs` — 7/7 通过：清单完整性、private key 默认值不泄露、
  类型/JSON/受保护 key 校验、D1 覆盖与派生值、request-policy 编译与非法 PATCH、
  affinity cache 统计/删除、passkey key 归属。命令：`node --test tests/test_option_registry.mjs`。
* `tests/test_gap038_option.mjs` — 7/7 通过：401/403、239 条 public 行且 7 个敏感 key
  不泄露、通用 PUT 与校验、request_policy GET/PATCH、cache GET/DELETE、
  passkey domains 400 契约、既有 pricing/rate-limit/rest_model_ratio 未回归。
  命令：`BASE=http://127.0.0.1:8795 node tests/test_gap038_option.mjs`。
  所有写入均在 finally 中恢复。

完整回测：`python3 /tmp/gap037/backtest_patched.py --mode local --base http://127.0.0.1:8795`
（脚本临时复制到 `tests/` 后运行、运行完删除；`root` 据此解析到仓库）。
使用 patched 版本是因为当前 HEAD 的 `tests/backtest.py` 存在合并遗留：
`hdd` 赋值在 `5ede693` 合并中丢失，原样运行会在 640/650 附近抛 `NameError: hdd`
而根本跑不到汇总；patched 版本只补回一行 `hdd = ...`，与同步基线日志
`/tmp/gap037/baseline-backtest2.log` 使用的脚本相同。

结果：**993/1003 passed**，失败项与同步基线完全一致：
9 条 `pxr: ...` + 1 条 `gemini-stream: fragmented functionCall args reach chat as one call`。
零新增回归。日志：`/tmp/gap038/backtest-m1-full.log`。

## 5. 遗留 / 下一里程碑

* `Waffo Pancake` 五条管理路由仍在 `src/billing/index.js` 返回 501，里程碑 2 实现。
* 上游 `GET /api/option/` 的 `theme.frontend` 被主动忽略；本地清单遵循该行为。
* `GET /api/option/` 中 `billing_setting.billing_mode|billing_expr` 当前展示默认值，
  若里程碑 2 将其持久化需保持与 GAP-037 expression billing 的一致性（勿抢改
  `src/model_pricing.js`，该文件正被并行任务修改）。
