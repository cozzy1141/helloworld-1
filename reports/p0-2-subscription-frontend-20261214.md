# P0-2 · 订阅前端（用户端 + 管理端）

## 范围与前置核对

- 分支：`fix/newapi-fe-subscription-20261214`，从 `origin/beta` 切出。
- 执行前 `git ls-remote` 确认 `main = beta = c7630878b17923d69506e42675ca96728d937340`；分支不合并、不部署，`main`/`beta` 未改动。
- 依据：`investigate/newapi-gap-fe-be-20261214@dff89ee` 的 `reports/newapi-gap-frontend-backend-20261214.md` P0-2 小节；端点契约逐条回到 `src/` 源码核对（见下表），不采用报告中的推测字段。
- 后端端点已存在且已接线，本轮只补前端；`src/` 未修改。

## 后端契约核对（以源码为准）

| 端点 | 源码位置 | 前端用法 |
| --- | --- | --- |
| `GET /api/subscription/plans` | `src/billing/index.js` | 计划卡片；合规未确认时后端返回 `[]` |
| `GET /api/subscription/self` | 同上 | `{billing_preference, subscriptions, all_subscriptions}`，元素形如 `{subscription:{...}}` |
| `PUT /api/subscription/self/preference` | 同上 | 读写 `billing_preference`（`wallet_first` / `subscription_first`） |
| `POST /api/subscription/balance/pay` | 同上 | `{plan_id}` → `{plan_id, order_trade_no, charged_quota, subscription_id}` |
| `POST /api/subscription/{epay,stripe,creem,waffo-pancake}/pay` | `src/billing/index.js` 支付分发 | epay 额外 `payment_method`；跳转 URL 完全取自后端 |
| `GET /api/user/topup/info` | 同上 | `pay_methods`、`payment_compliance_confirmed`、`enable_*_topup` |
| `GET/POST /api/subscription/admin/plans` | `handleSubscriptionAdmin` | 列表 `[{plan}]`；新建 body `{plan:{...}}` |
| `PUT|PATCH /api/subscription/admin/plans/<id>` | 同上 | 更新 / `{enabled:bool}` 启停 |
| `POST /api/subscription/admin/plans/<id>/subscriptions/reset` | 同上 | 计划级重置 |
| `GET|POST /api/subscription/admin/users/<id>/subscriptions` | 同上 | 用户订阅查询 / 绑定 `{plan_id}` |
| `POST /api/subscription/admin/users/<id>/subscriptions/reset` | 同上 | 用户+计划级重置 |
| `POST /api/subscription/admin/user_subscriptions/<id>/invalidate` | 同上 | 立即失效 |
| `DELETE /api/subscription/admin/user_subscriptions/<id>` | 同上 | 删除订阅记录 |

响应封装按 `src/billing/http.js`：普通接口 `{success,message,data}`；支付接口 `paymentOk(data, extra)` → `{message:'success', data, ...extra}`，因此 epay 的 `url` 在顶层、`data` 是查询参数；stripe 为 `data.pay_link`，creem / waffo-pancake 为 `data.checkout_url`。

计划校验规则逐条镜像 `src/billing/subscription.js` 的 `normalizePlanInput`（标题长度、价格区间、时长单位白名单、自定义秒数、限购、总额度、分组白名单、`optionalBool` 的三态 `-1/0/1`），前端只做提前提示，最终仍由后端归一化。

## 改动

新增：

- `public/pages/subscription.html` —— 用户端订阅页（我的订阅 / 计划列表 / 购买弹窗）。页面按 `view-<tab>` 约定注入，单根节点（`ui.js` 只取 `firstElementChild`）。
- `public/js/subscription.js` —— 数据加载、订阅卡与计划卡渲染、支付方式选择与提交。支付方式来自 `topup/info`：在线方式遵循后端合规门槛，余额支付按 `plan.allow_balance_pay` 显隐（`null` 视为允许，与后端默认一致）。跳转只使用后端返回值，不自建支付流程。
- `public/js/admin-subscriptions-logic.js` —— 纯逻辑层：计划表单校验与载荷构建、`planToForm`、`durationText`；浏览器挂 `window.AdminSubscriptionLogic`，Node 可直接 import。
- `public/js/admin-subscriptions.js` —— 管理端：计划列表/新建/编辑/启停/重置，用户订阅查询/绑定/重置/失效/删除；注册 `Admin.views.subscriptions`。
- `tests/test_subscription_frontend.mjs` —— 前端行为与契约测试（35 项）。
- `tests/test_subscription_frontend_live.mjs` —— 可选联调冒烟（需本地 Worker，不可达时 SKIP）。

修改：

- `public/dashboard.html`（导航项 + 脚本）、`public/js/router.js`（`subscription` 路由）、`public/js/ui.js`（`initializeTabData` 钩子）。
- `public/admin.html`（`#view-subscriptions` 页面、计划表单模态框、导航项、脚本）、`public/js/admin-core.js`（`ROUTES` 增加 `subscriptions`）。
- `public/styles/dashboard.css`（`.sub-grid/.sub-list/.sub-card/.sub-price/.sub-meta/.sub-row/.sub-usage-bar/.sub-badge/.sub-summary`，移动端单列）；复用既有 `settings-card`/`modal`/`data-table`/`status-badge`/`empty-state`/`field-hint`。
- `tests/test_admin_frontend.mjs`（纳入新脚本/页面/导航/路由白名单）、`package.json`（`test:unit` 追加 `test_subscription_frontend.mjs`）。

i18n 沿用 `data-i18n-zh/en` 与 `I18n.t(enKey, zhFallback)`：未进入语言包的文案在英文环境回退到英文源串、中文环境用中文源串，不出现空白。

## 验证

单元/前端测试（本地实跑，全部通过）：

| 套件 | 结果 |
| --- | --- |
| `tests/test_subscription_frontend.mjs` | 35 passed, 0 failed |
| `tests/test_admin_frontend.mjs` | 38 passed, 0 failed |
| `tests/test_billing.mjs` | 16 passed, 0 failed |
| `tests/test_subscription_payment_unit.mjs` | 35/35 passed |
| `tests/test_gap055_followups.mjs` | 17 passed, 0 failed |
| `tests/test_gap004_mj_admin.mjs` | 20 passed, 0 failed |
| `tests/test_gap029_2fa_admin.mjs` | 19 passed, 0 failed |
| `tests/test_gap036_model_admin.mjs` | 15 passed, 0 failed |
| `tests/test_dashboard_billing.mjs` | 22 passed, 0 failed, 1 skipped |
| `tests/test_gap040_public_surface.mjs` | 22 passed, 0 failed |
| `tests/test_gap038_option.mjs` / `test_option_registry.mjs` | 11 / 9 passed |
| `tests/test_credential_scan_guard.mjs` | 53 项断言通过 |
| `tests/test_gap034_token.mjs` | 20/20 passed |

`test_subscription_frontend.mjs` 覆盖：三份前端脚本语法、vm 沙箱下的渲染（计划卡、我的订阅去重与排序、用量条、空状态与合规未确认文案）、余额支付成功/失败、epay URL 拼接、stripe `pay_link` 回退、合规门槛、无可用支付方式时禁用提交、刷新与 `/self` 失败提示、页面片段单根节点、动作/id 双向交叉核对、路由与侧栏接线，以及前端校验与后端 `normalizePlanInput` 的双向交叉验证（12 个接受用例 + 10 个拒绝用例 + 三态布尔 + 往返一致）。

真实 Worker 联调（`BASE=http://127.0.0.1:8799`, schema.sql + seed 用户）：24/24 通过 —— 前端生成的计划载荷被后端接受、计划增改/启停对用户端可见性生效、余额购买开通订阅、计费偏好读写、管理端用户订阅查询/重置/计划重置/失效/删除、epay 计划支付返回后端业务错误（前端据此提示，不编造流程）。

## 未覆盖项与原因

1. **语言包未新增 key**：`public/i18n/*.json`（7 份共享同一 key 集，由 `test_gap055_followups` 强制一致）。新文案走英文源串回退，不出现空白；如需本地化，应在多语言批次统一补 key，避免单 lane 改动 7 份字典。
2. **`tests/test_subscription_payment.mjs`（后端支付 e2e）未在此环境跑通**：该套件要求目标 Worker 的本地 D1 已建表、且通过 `PAYMENT_API_BASE` 注入支付商桩。仓库自带的隔离验证器 `tests/verify_subscription_payment.mjs` 在 `beta@c763087` 上快照失败 —— 它只快照 `src/billing`，而 `src/billing/index.js` 已 `import { jwtSecret } from '../jwt_secret.js'`，快照内无法解析该模块（构建报 `Could not resolve "../jwt_secret.js"`）。属于既有验证器与 `beta` 的漂移，与本轮前端改动无关；本轮改用自起 Worker + 前端载荷真实联调替代（见上），后端支付逻辑本身由 `test_billing` 与 `test_subscription_payment_unit.mjs` 覆盖。
3. **在线支付（Stripe/Creem/Waffo Pancake）只验证到"发起支付并跳转"**：真实扣款回调需要支付商账号与公网回调，本地无法端到端验证；前端严格按后端返回的 `pay_link` / `checkout_url` / epay `{url,data}` 跳转，不做任何金额或状态推断。
4. **管理端未做"订单/发票"页**：`GET /api/subscription/orders` 与 `/invoices` 属于 P0-2 之外的后端能力，本轮范围只含计划与用户订阅管理。
