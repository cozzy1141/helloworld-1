# 迭代 GAP-013a：订阅接线（第一批）+ GAP-014 余额/预览 — 完成报告

- 日期：2026-11-25
- 会话：newapi 迁移 #7
- 上游基准：`QuantumNous/new-api @ 185e1e5`（执行端 `/tmp/upstream-new-api`，`router/api-router.go` + `controller/{subscription,topup,payment_compliance}.go`）
- 分支：`migration/exec-20261124`（未 commit）
- 范围：只做 GAP-013a（余额支付，无第三方）与 GAP-014 的余额/预览部分；**未做** 013b/013c（Epay/Stripe/Creem/Waffo）、未做 041b、未碰握手/setup 路由。

## 0. 结论摘要

| 项 | 结果 |
|---|---|
| 订阅/充值接线 | 完成：`/api/subscription/*`（首批四项 + 管理端）与 `/api/user/topup/{info,self,complete}`、`GET /api/user/topup`、`/api/user/{amount,stripe/amount}` 已在 `handleUser` 之前分派给 `src/billing/index.js` |
| 第三方支付 | **保持关闭**：所有 gateway pay/notify/webhook 仍返回 404（GAP-013b/013c） |
| `handleUser` 桩 | 已删除 `topup/info`、`topup/self`、`amount`、`stripe/amount` 四个桩；`POST /api/user/topup`（兑换码）保留 |
| cron | `scheduled` 的分钟触发调用 `runScheduled(env, ctx)`（对齐上游 1 分钟 tick） |
| 建表 | isolate 首请求经 `ensureAuthSchemaOnce` 调 `ensureBillingSchema`；billing 请求自身也会惰性建表 |
| 单测 | `test_subscription_payment_unit` **35/35** |
| 新增 live e2e | `tests/test_gap013a_wiring.mjs` **7/7**（真实路由，非 verifier wrapper） |
| 回测 | **974/981**，与基线完全一致；7 条失败均为已知项（3 cookie/oauth+self uid、3 pxr、1 gemini-stream） |
| `test_subscription_payment` live | **已可运行**（此前因表未建跑不起来）：隔离 verifier 39/71 + 2 skip；产品 :8787 26/71 + 2 skip（第三方与发票/订单列表按设计 404）。失败集中在第三方与套件自身的顺序/契约假设，见 §5.3 |

## 1. 上游对照表

上游路由（`router/api-router.go`）与本模块（`src/billing/index.js`）的对应关系。本次产品实际放行的标 ✅，留待后续的标 ⏸。

| 上游路由 | 上游 controller | 本地实现 | 本批 |
|---|---|---|---|
| `GET /api/subscription/plans` | `GetSubscriptionPlans` | `handleBilling` → `subs.listPlans`（未确认合规时返回 `[]`） | ✅ |
| `GET /api/subscription/self` | `GetSubscriptionSelf` | `billing_preference` + `subscriptions` + `all_subscriptions` | ✅ |
| `PUT /api/subscription/self/preference` | `UpdateSubscriptionPreference` | `subs.normalizeBillingPreference` + `user_settings` | ✅ |
| `POST /api/subscription/balance/pay` | `SubscriptionRequestBalancePay` | `subs.purchaseWithBalance`（原子扣减、限购、免费计划） | ✅ |
| `POST /api/subscription/{epay,stripe,creem,waffo-pancake}/pay` | `SubscriptionRequest*` | `startSubscriptionEpay` / `subscriptionPay` | ⏸ 013b/013c |
| `GET/POST /api/subscription/epay/{notify,return}` | `SubscriptionEpay*` | `epayNotify` / `epaySubscriptionReturn` | ⏸ 013b |
| `GET /api/subscription/admin/plans` | `AdminListSubscriptionPlans` | `handleSubscriptionAdmin` | ✅（建计划所需） |
| `POST /api/subscription/admin/plans` | `AdminCreateSubscriptionPlan` | 同上 | ✅（**差异**：上游要求合规确认，本地未设门槛，见 §6） |
| `PUT/PATCH /api/subscription/admin/plans/:id` | `AdminUpdateSubscriptionPlan(Status)` | 同上 | ✅ |
| `POST /api/subscription/admin/bind` | `AdminBindSubscription` | 同上 | ✅ |
| `POST /api/subscription/admin/plans/:id/subscriptions/reset` | `AdminResetPlanSubscriptions` | 同上 | ✅ |
| `GET/POST /api/subscription/admin/users/:id/subscriptions` | `AdminList/CreateUserSubscription` | 同上 | ✅ |
| `POST /api/subscription/admin/users/:id/subscriptions/reset` | `AdminResetUserSubscriptionsByPlan` | 同上 | ✅ |
| `POST/DELETE /api/subscription/admin/user_subscriptions/:id[/invalidate]` | `AdminInvalidate/DeleteUserSubscription` | 同上 | ✅ |
| `GET /api/user/topup/info` | `GetTopUpInfo` | `topUpInfo`（渠道清单、合规状态、折扣、偏好） | ✅ |
| `GET /api/user/topup/self` | `GetUserTopUps` | `topup.listUserTopUps`（30 天窗口、分页信封） | ✅ |
| `POST /api/user/amount` | `RequestAmount` | `previewAmount`（min、组倍率、折扣、Price） | ✅ |
| `POST /api/user/stripe/amount` | `RequestStripeAmount` | `previewAmount(kind=stripe)`（min/max、StripeUnitPrice） | ✅ |
| `GET /api/user/topup` | `GetAllTopUps` | `topup.listAllTopUps` | ✅ |
| `POST /api/user/topup/complete` | `AdminCompleteTopUp` | `adminCompleteTopUp`（补单，幂等） | ✅ |
| `POST /api/user/topup` | `TopUp`（兑换码） | **仍在 `handleUser`**，未被 billing 吞掉 | ✅（原路径） |
| `POST /api/user/{pay,stripe/pay,creem/pay,waffo/pay,waffo-pancake/pay}`、`.../amount` | `Request*` | 模块已实现 | ⏸ 013b/013c |
| `POST /api/{stripe,creem,waffo}/webhook`、`/api/waffo-pancake/webhook/:env` | webhook | `stripeWebhook` 等 | ⏸ 013c |
| `POST /api/option/payment_compliance` | `ConfirmPaymentCompliance`（RootAuth） | `handleBilling`（**本批补了 admin 校验**） | ✅ |
| `GET/POST/PUT /api/option/payment_config`、`/api/option/waffo-pancake/*` | 本地扩展 | `handleBilling`（admin） | ✅（配置，不发起支付） |

口径说明：上游 `AdminCreateSubscriptionPlan` 里也有 `requirePaymentCompliance`；本地模块没有这一门槛，且既有 35/35 单测与 live 套件都按“先建计划、后确认合规”的顺序编写。本批保持模块行为不变，作为已记录的差异留待 013b 统一（见 §6）。

## 2. 复用与取舍

| 候选 | 结论 | 理由 |
|---|---|---|
| 既有 `src/billing/*`（约 3,860 行 + `payment/*` 1,010 行） | **采用** | 已对齐上游 controller/model 列名与协议；35/35 单测；本批只做接线与三处集成修正 |
| Stripe / Creem 官方 SDK | **不引入** | Workers 无 Node `crypto`/`fs`；SDK 体量大且只用得到 Checkout + HMAC 验签，模块已用 `fetch` + WebCrypto 自实现 |
| Epay MD5 / Waffo RSA 第三方库 | **不引入** | 协议简单，模块内已实现且有独立单测（`payment/{epay,pem,stripe,creem,waffo,waffo_pancake}.js`） |
| 引入新的订阅/计费框架 | **不引入** | 上游语义（余额优先/订阅优先、重置周期、组升降级）与本地表结构已一一对应，重写只会增加迁移风险 |
| 在 `src/index.js` 里重写路由表 | **不采用** | 沿用模块自述契约：`handleBilling` 非本路由返回 `null`，宿主只加一次分派 |
| 把 billing 表复制进 `schema.sql` | **不采用** | `src/billing/schema.js` 是唯一事实源（与 `src/tasks/schema.sql` 同一模式），`ensureBillingSchema` 幂等；重复 SQL 会漂移。因此本批未改 `schema.sql` / `scripts/migrate.py` / `src/db.js` |

## 3. 改动文件清单

| 文件 | 改动 |
|---|---|
| `src/billing/activation.js`（新增） | 013a 首批启用面 `isFirstBatchBillingPath(path, method)`；注释列明未启用的第三方路径。`/api/user/topup` 按方法区分（GET 管理端归 billing，POST 兑换码归 `handleUser`） |
| `src/billing/index.js` | ① `ownsBillingPath()` 取代未定义的 `own`（原代码走到该行会抛 `ReferenceError`，`handleBilling` 无法对非本路由返回 `null`）；② `currentUser()` 支持 GAP-021b v2 会话 cookie（`<64hex>.<HMAC("auth-session\n"+sid)>`，校验 revoked/expired/auth_version），保留 v1 兼容；③ `payment_compliance` 补 admin 校验（对齐上游 RootAuth）；④ `groupRatioFrom()` 兼容本地 `group_ratio` 选项键（上游 `GroupRatio` 仍优先） |
| `src/index.js` | 仅订阅/充值路由段：新增 billing import；`ensureAuthSchemaOnce` 增加 `ensureBillingSchema`；分钟 cron 调用 `runBillingScheduled`；`handleUser` 之前分派首批路径；`handleOption` 放行 `isOptionPath`；删除 4 个桩（`topup/info`、`topup/self`、`amount`、`stripe/amount`）。未动握手/setup、任务、安全、session 等其他会话的代码段 |
| `tests/test_gap013a_wiring.mjs`（新增） | 真实路由 live e2e：第三方 404、四项 + 预览 + 管理端、兑换码仍归 `handleUser`、匿名 401、option 路径 admin 校验；自建探针计划并在结束时清理 |
| `reports/iteration-013a-subscription.md` | 本报告 |

未改：`tests/backtest.py`、`src/responses.js`、`src/protocol_convert.js`、`src/auth/session.js`、`src/security/*`、`src/dashboard_billing*.js`、`src/tasks/*`、握手/setup 路由、041b 管理端改额度路径。

磁盘现状校正：任务描述里的“`handleUser` 700–726 行桩”是上一版行号；当前文件因并行改动已移位，实际四个桩在 `topup/info`/`topup/self`/`amount`/`stripe/amount`（约 1010–1036 行），已按语义删除。回测运行刷新了 `reports/backtest-local.{json,md}`（974/981，未 commit），这是测试脚本的既有行为。

## 4. 产品启用面（本批）

启用的路径（精确匹配见 `src/billing/activation.js`）：

- `GET /api/subscription/plans`
- `GET /api/subscription/self`
- `PUT /api/subscription/self/preference`
- `POST /api/subscription/balance/pay`
- `* /api/subscription/admin/*`（建计划/绑订阅/重置/失效/删除——没有它无法创建四项所依赖的计划）
- `GET /api/user/topup/info`、`GET /api/user/topup/self`
- `GET /api/user/topup`（管理员订单列表）、`POST /api/user/topup/complete`（补单）
- `GET/POST /api/user/amount`、`GET/POST /api/user/stripe/amount`（仅预览，不创建订单）
- `POST /api/option/payment_compliance`（经 `handleOption` → `isOptionPath` 放行，admin）

明确不启用：`/api/user/pay`、`/api/user/{stripe,creem,waffo,waffo-pancake}/pay`、`/api/subscription/{epay,stripe,creem,waffo-pancake}/pay`、全部 notify/webhook、`/api/internal/maintenance`。它们当前的行为仍是路由未命中（404），不会创建订单或改动额度。

## 5. 测试与回测

### 5.1 单元测试

```
node tests/test_subscription_payment_unit.mjs   ->  == 35/35 passed
```

### 5.2 新增 live e2e（真实路由，:8787）

```
node tests/test_gap013a_wiring.mjs              ->  == 7/7 passed
```

覆盖：第三方 8 条路径 404；`topup/info` 由 billing 返回；admin 建计划 → 用户可见 → 付费计划余额扣减（`before-after == charged_quota`）→ `self` → preference 归一；`amount`/`stripe/amount` 预览；`topup/self` 信封；admin 订单列表；`POST /api/user/topup` 仍由 `handleUser` 处理（返回“兑换码无效”而非 404）；`/api/option/payment_config` 非 admin 403；六条订阅/预览路径匿名 401。

手工补充验证（:8787，v2 cookie）：

- `GET /api/subscription/plans`：admin/demo 200，匿名 401；
- `POST /api/subscription/stripe/pay`、`POST /api/user/pay`、`POST /api/user/stripe/pay`、`POST /api/user/waffo/amount`、`POST /api/subscription/epay/pay`：均 404；
- `group_ratio` 集成修正：同一用户 `default` 预览 `10.00`，切到 `vip`（1.2）后 `12.00`。

### 5.3 `test_subscription_payment` live

此前跑不起来的根因已消除：首请求会建表，billing 也能验证 GAP-021b 的 v2 会话 cookie。两种跑法：

| 跑法 | 结果 | 说明 |
|---|---|---|
| `SKIP_FULL_BACKTEST=1 node tests/verify_subscription_payment.mjs`（隔离 verifier，wrapper 挂全量 billing） | 39/71 + 2 skip | 失败全部落在第三方章节与套件自身假设，见下。该次跑在 `group_ratio` 兼容修正之前；修正后 :8787 上同一断言 `10.80` 已通过 |
| 共享 :8787（产品 013a 启用面；先按运行时正常状态确认合规） | 26/71 + 2 skip | 管理端订阅 6/6、计划校验/组校验/权限、金额预览（含组倍率 10.80）通过；第三方与发票/订单列表按设计 404；余额扣减被套件自身的额度断言挡住（500,000 初始额度却断言扣 2,500,000） |

套件还有一个内部顺序矛盾：第 2 节余额购买要求在第 4 节“确认合规”之前成功，只有预确认合规才成立；而预确认后又打破第 4 节“确认前渠道全关”的断言。因此该套件当前不能作为首批的干净 oracle；首批验收以 §5.2 的专用 e2e 为准。

失败分类（均为既有问题，非本次接线引入）：

1. **第三方支付（013b/013c，明确不在本批）**：Stripe webhook 400（verifier 的 `STRIPE_WEBHOOK_SECRET` 与套件随机 secret 不一致）、Creem product/签名、Waffo Pancake 签名、Epay notify 金额、订阅 gateway pay 等。
2. **套件自身断言/顺序问题**：`duration_value` 对显式 30 天计划断言为 1；demo 初始额度 500,000 却断言扣 2,500,000；`paymentError` 信封把合规文案放 `data` 而套件断言 `message`；`/api/internal/maintenance` 套件匿名调用但模块要求 admin/token；admin 订单 keyword 过滤等。
3. **verifier 配置与套件假设冲突**：verifier 提供了 Waffo 密钥，套件却断言“无 Waffo 凭据”；provider stub 的 Stripe URL 形状与套件断言不一致。

首启批次本身由 §5.2 的专用 e2e 覆盖，结论不受上述套件问题影响。

### 5.4 完整回测（本批硬验收）

```
python3 tests/backtest.py --mode local --base http://127.0.0.1:8787
==> 974/981 passed
```

与任务给出的基线 974/981 完全一致。7 条失败为已知项：

- 3 条回测 oracle 硬编码旧 cookie 格式（`oracle verifies session signature`、`oauth callback: oracle verifies session`、`self uid == oracle uid`）
- 3 条 pxr
- 1 条 `gemini-stream`

没有新增 FAIL。

## 6. 发现的既有问题（未在本批修改）

1. `src/billing/index.js` 原本引用未定义的 `own`：任何走到“未匹配路由”的请求都会抛 `ReferenceError`（被 catch 成 500），模块无法按自述对非本路由返回 `null`。本次已修（`ownsBillingPath`）。
2. 模块的 `currentUser` 只认 v1 旧 cookie；GAP-021b 上线后所有登录都是 v2（`<sid>.<sig>`），若不修，接线后所有订阅接口都会 401。本次在模块内镜像 `src/auth/session.js` 的校验（不 import 宿主模块，保持 verifier 快照可独立运行）。
3. `groupRatioFrom` 只读上游驼峰 `GroupRatio`，而本构建 `/api/group/ratio` 写的是 `group_ratio`，导致所有分组按 1 计费。本次加兼容回退。
4. 上游 `AdminCreateSubscriptionPlan` 要求合规确认，本地未设门槛（既有单测/live 套件依赖“先建计划”）。建议 013b 一并统一，并同步调整套件顺序。
5. `test_subscription_payment` 的若干断言与模块契约/verifier 配置不一致（§5.3），需要单独修套件；本批未改 `tests/`。
6. `/api/internal/maintenance` 即使在 `BILLING_MAINTENANCE_ENABLED=true` 下也要求 admin 或内部 token，而套件匿名调用；本批没有把它放进产品启用面，定时任务走 cron。

## 7. 并行协作与清理

- 只改 `src/index.js` 的订阅/充值路由段；每次编辑前重新读取目标区域，未覆盖另一会话（GAP-016+040）的握手/setup 改动。
- 未启动长期隔离 dev；`verify_subscription_payment.mjs` 的隔离实例已由其自身按进程组回收（日志 `verifier group 5325 gone`）。
- 共享 :8787 上创建的探针计划、订阅/订单、临时 `group_ratio` 与合规 option 已清理（最后计数：`subscription_plans=0`、`user_subscriptions=0`、`PaymentCompliance* options=0`）。
- 未 commit。
