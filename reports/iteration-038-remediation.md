# GAP-038 收尾整改 — Option 全量 / 请求策略 / 亲和缓存

日期：2026-11-29
分支：`migration/colab-20261126`
上游基准：`QuantumNous/new-api@185e1e5`（本地比对副本 `/tmp/upstream-new-api-038`，已 `git checkout 185e1e5`）
本任务范围：仅 `GAP-038`，未修改其他 lane/GAP 的源码、测试或报告。

## 0. 会话前置与环境偏差

* 用户给出的 `/home/collin/newapi` 在本机不存在；实际仓库是 `/work/newapi`。
* 用户给出的 `/home/collin/upstream-new-api`、`/work/upstream-new-api` 不存在；本轮重新克隆到 `/tmp/upstream-new-api-038` 并固定在 `185e1e5`。
* 会话开始时先执行 `git fetch origin && git checkout migration/colab-20261126 && git pull --ff-only origin migration/colab-20261126`，从 `e812c18` 快进到 `a753982`（42 个新提交）。工作期间其他 lane 继续在同一分支提交（最新到 `5e1e4c6`），本任务只在自己的文件集合上提交并推送。
* 为避免与其他 lane 争用共享 Worker，隔离回测 Worker：`wrangler dev --local --persist-to /tmp/gap038-state --port 8821 --ip 127.0.0.1`，测试库用 `/tmp/gap038/seed.py --local --reset --persist-to ...` 重置。仓库根 `.dev.vars` 为未跟踪的本地测试配置（OAuth/邮件 mock + 私网放行），未提交。
* 并发注意：GAP-041 的一次 `git commit -a` 曾把本任务尚未提交的 `src/index.js` GAP-038 hunk 一并带入其提交 `07c8142`；本任务随后在 `src/index.js` 补了一条归属注释，并在自己的 `4063992`（`fix(gap038): ...`）中把该文件重新纳入 GAP-038 提交。未重写或 cherry-pick 其他 lane 的历史。

## 1. 上游路由与本地实现逐项对比

上游 `router/api-router.go:212-233`（`optionRoute.Use(middleware.RootAuth())`）与 `controller/option.go`、`controller/request_policy.go`、`controller/channel_affinity_cache.go` 逐接口结论：

| 接口 | 上游 `185e1e5` 语义/字段 | 会前本地状态 | 差异与本次处理 |
| --- | --- | --- | --- |
| `GET /api/option/` | `GetOptions`：遍历 `OptionMap`，显式跳过 `theme.frontend`、`billing_setting.billing_mode`、`billing_setting.billing_expr`、`ResendKeyConfigured`；按 `Token/Secret/Key/secret/api_key/private_key` 后缀剔除敏感 key；再追加派生值：三个 JSON map（`billing_mode`、`billing_expr`、`CompletionRatioMeta`）与 `ResendKeyConfigured` 字符串 | 已返回 241 条 public 行，敏感行隐藏；但 `CompletionRatioMeta` 被 `publicOptionRows()` 主动跳过，`billing_mode|expr` 固定为 `{}`，与上游“有效配置副本”不符 | **补齐**：`derivedOptionDisplayValues()` 从 `getModelPricingSnapshot()` 的已配置值生成两个 map，并用 GAP-037 的 `resolveCompletionRatio()` 生成 `CompletionRatioMeta`；`publicOptionRows()` 不再跳过该派生行。现返回 242 行，`CompletionRatioMeta` 含 44 个模型条目 |
| `PUT /api/option/` | `UpdateOption`：按 key 分支做类型归一化、支付合规/请求插件保护、若干 OAuth/任务 URL 专属校验，写入 `options` 表 | 通用 `validateOptionWrite()` 已覆盖 265 key、bool/number/JSON 校验、受保护 key 与 passkey 委派；既有 pricing/rate-limit/key-disable 专用路径保持权威 | 语义等价，继续复用；未抢改 GAP-037 的 pricing 模块。上游逐 key 的 OAuth/TaskPublicAddress 专属错误文案不在本 lane 的验收范围，未引入新分支 |
| `GET /api/option/request_policy` | `GetRequestPolicy` → `{success:true,data:{options: model.CurrentRequestPolicy().Options}}`，使用上游原始 key 名 | 已由 `buildRequestPolicy()` + `requestPolicyOptionRows()` 输出，字段齐全 | 无差异，保留 |
| `PATCH /api/option/request_policy` | `UpdateRequestPolicy` 接收 `options: map[string]string`，失败 400 且原样回显错误；`monitor_setting.channel_test_mode` 仅接受 `scheduled_all/auto_ban_only/passive_recovery`；affinity `session_mode` 仅 `''/inherit/off/prefer/strict` | 写校验接受 `scheduled_round_robin`，规则还接受 `sticky/rotate`，与上游 mode 枚举不一致 | **补齐**：写入时按上游严格枚举校验；读取/编译仍兼容旧行（`LEGACY_*`），避免破坏 GAP-050/051 已落库的 affinity 配置 |
| `GET /api/option/channel_affinity_cache` | `GetChannelAffinityCacheStats`：`enabled/total/unknown/by_rule_name/cache_capacity/cache_algo`，`by_rule_name` 只统计 `include_rule_name=true` 的规则 | 路由已接 `channel_affinity.js`，字段齐全；本地把全部规则都计入 `by_rule_name`（默认两条规则，上游默认为空） | 字段兼容，保留 GAP-051 的本地统计口径；差异写入报告，不修改其他 lane 的模块 |
| `DELETE /api/option/channel_affinity_cache` | `all=true` 全清；否则 `rule_name`，缺失时 400 `Missing parameter rule_name, or use all=true to clear everything`；未知规则或 `include_rule_name=false` 会 400 | 选择器缺失时返回 `all=true or rule_name is required`；按 KV 前缀清除，任意名称均可清 | **补齐错误文案**（router 与 `option_affinity_cache.js` 同步）；保留 Workers KV 前缀清理（上游是进程内 hybrid cache，无法一一映射）。未知规则仍按前缀清理，属已记录差异 |
| `POST /api/option/payment_compliance` | `ConfirmPaymentCompliance`，`confirmed:true` 后启用支付/邀请奖励 | 已存在且黑盒验证 `confirmed:true` 契约 | 无差异，复用 |
| `POST /api/option/rest_model_ratio` | `ResetModelRatio` 重置 ratio 配置 | 已存在且返回 `success:true` | 无差异，复用 |
| `PUT /api/option/passkey/domains` | `UpdatePasskeyDomains`：三字段校验 + 删除确认 | 已复用 `auth/passkey_domains.js` / `passkey_http.js`，通用 `passkey.*` 写也委派同一校验器 | 无差异，复用 |
| `GET /model_pricing*` / `PATCH /model_pricing` / `POST /model_pricing/{convert,preview}` | model pricing 系列 | GAP-037 已有 `model_pricing_admin.js` 等实现 | **不改动**，避免跨 lane 回归 |
| Waffo Pancake 五条管理路由 | GraphQL + RSA-SHA256 签名 REST 管理端 | 里程碑 2 已用 `src/billing/waffo_pancake_admin.js` + 仓库内 `pem.js` 实现并黑盒验证 | 无差异，复用 |

### 全量 key 清单复核

用脚本从上游 `model/option.go` 的 `OptionMap[...]` 字面量与 27 组 `config.GlobalConfig.Register` 结构 tag 抽取到 230 个确定 key；`ChatLink/ChatLink2` 在 `185e1e5` 中已注释掉，不计入有效 key。本地 `OPTION_KEYS=265`、`PUBLIC=242`、`PRIVATE=23`、`OPTION_DEFAULTS=149`；多出的条目是 CF 兼容别名、历史遗留 key 与 3 个派生 key，反向检查“上游存在而本地缺失”为 0，敏感后缀检查错配为 0。

## 2. 复用 / 不采用决策

| 候选 | 决策 | 理由 |
| --- | --- | --- |
| `QuantumNous/new-api@185e1e5` 源码 | 采用为规范 | 路由、默认值、派生值与错误文案的来源；key 表用生成器导出而非手写 |
| `src/auth/passkey_domains.js`、`src/auth/passkey_http.js` | 直接复用 | 已实现 PSL 校验与删除确认 HMAC，只需路由接线 |
| `src/model_pricing.js`、`model_pricing_admin.js`、`model_rate_limit.js`、`key_auto_disable.js`、`billing/index.js` | 直接复用 | 保持 GAP-037 等 lane 的既有语义与回测稳定；`CompletionRatioMeta` 只调用其 resolver，不重写 |
| `src/billing/payment/pem.js` + 本地 signedPost | 采用，拒绝引入 `@waffo/pancake-ts` SDK | Workers 无新依赖，WebCrypto 已精确复刻 Go RSASSA-PKCS1-v1_5-SHA256 |
| 通用开源 channel-affinity 缓存库 | 不采用 | 上游是进程内 hybrid cache + 规则编译；Workers 侧 `env.KV` 前缀方案已通过 GAP-051 回测 |
| 在上游 `UpdateOption` 中逐 key 复刻 OAuth/TaskPublicAddress 错误分支 | 本轮不采用 | 属其他 lane 的专属配置项；本轮只对齐全量读写、策略与缓存契约，避免扩大冲突面 |

## 3. 本轮改动（仅 GAP-038 文件）

* `src/index.js`：新增 `derivedOptionDisplayValues()`；`GET /` 据此生成 `billing_setting.billing_mode`、`billing_setting.billing_expr`、`CompletionRatioMeta`；缓存删除缺参错误文案对齐上游。
* `src/option_registry.js`：`publicOptionRows()` 不再跳过派生 `CompletionRatioMeta`。
* `src/option_request_policy.js`：按上游收紧 `MonitorChannelTestMode` 与规则 `session_mode` 的写入枚举；保留旧值的只读兼容，避免影响 GAP-050/051。
* `src/option_affinity_cache.js`：缺参错误文案改为上游原句。
* `tests/test_gap038_option.mjs`：新增派生 map 断言、`auto_ban_only` 写入与旧 mode 拒绝断言、DELETE 错误文案断言。
* `tests/test_option_registry.mjs`：新增 monitor/rule 模式写校验与旧值兼容测试、缓存错误文案测试。
* `package.json`：`test:unit` 追加 `node tests/test_gap038_option.mjs` 与 `node --test tests/test_option_registry.mjs`。

## 4. 测试证据

* `BASE=http://127.0.0.1:8821 node tests/test_gap038_option.mjs`：**10/10 通过**（写入均在 finally 回滚）。
* `node --test tests/test_option_registry.mjs`：**9/9 通过**。
* `BASE=http://127.0.0.1:8821 bash -c 'node tests/test_gap038_option.mjs && node --test tests/test_option_registry.mjs && node tests/test_safe_quota.mjs'`：整条链退出码 0；日志 `/tmp/gap038/unit-gap038-chain.log`。
* `BASE=http://127.0.0.1:8821 npm run test:unit`：已执行。该脚本在到达新追加的两项之前，被当前分支头已有的其他 lane 失败阻断：`tests/test_gap002_refund.mjs`（`settlement subtracts the held quota`）、`tests/test_gap029_2fa_admin.mjs`（`200 !== 401`）、`tests/test_subscription_payment.mjs`（D1 fixture）。用 `git stash` 暂存本任务全部改动后在纯 HEAD 上复跑前两项，**失败完全一致**（`/tmp/gap038/gap002-head.log`、`/tmp/gap038/gap029-head.log`），证明与本任务无关；本任务未修改这些 GAP 的代码或测试。GAP-038 两项在 `test:unit` 同款命令下单独与串联均通过。

## 5. 完整回测证据

同一隔离 Worker、同一 `tests/backtest.py`、同分支头基线与整改后对比：

| 轮次 | 命令 | 结果 | 日志 |
| --- | --- | --- | --- |
| 改动前基线 | `python3 tests/backtest.py --mode local --base http://127.0.0.1:8821 --no-reseed` | **1004/1004**，失败项集合为空 | `/tmp/gap038/baseline.log` |
| 改动后第 1 次 | 同上（reset 后重跑） | 1003/1004；唯一失败 `autokey: last key disables the channel`（channel status=1） | `/tmp/gap038/post.log` |
| 改动后复跑 | 同上（再次 reset） | **1004/1004**，失败项集合为空 | `/tmp/gap038/post2.log` |

`autokey` 用例依赖 3 次 401 后自动禁用计时/轮询顺序；基线通过、整改后一次偶发失败、同代码复跑通过。本次改动只触及 `GET /api/option/` 的派生展示行与 PATCH 枚举校验，不写 auto-disable 状态，故判定为环境时序抖动而非新增回归；**最终失败项与同头基线重跑完全一致（均为 0）**。两轮跑完后已 `git checkout -- reports/backtest-local.json reports/backtest-local.md`，未把回测产物混入 GAP-038 提交。

## 6. 提交记录（均含 GAP-038）

1. `4063992 fix(gap038): align option display values and upstream validation; wire two suites into test:unit` — 已 `git push origin migration/colab-20261126`。
2. 本报告为第二批提交，推送后分支头更新。

## 7. 结论

`GET/PUT /`、`GET/PATCH /request_policy`、`GET/DELETE /channel_affinity_cache` 以及 passkey、支付合规、rest_model_ratio、model pricing、Waffo Pancake 全部 Option 路由均已按上游 `185e1e5` 复核并实现或确认复用；全量 key 清单、隐私过滤、派生显示值、写入枚举与错误文案的剩余差异已补齐。GAP-038 测试入 `test:unit` 并通过，完整回测与同头基线一致（1004/1004）。

GAP-038-DONE
