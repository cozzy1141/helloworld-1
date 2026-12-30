# 迭代 E：订阅与支付 — 状态报告

- 日期：2026-11-23
- 状态：**未完成，被会话权限模式阻塞。没有写任何代码，没有跑任何测试。**
- 上游基准：`QuantumNous/new-api @ 185e1e5`（未能读取，见下）

## 结论

本会话的权限模式（auto mode）安全检查不可用，凡是需要该检查的操作都被拒绝。
任务规定的三步工作流全部落在被拒绝的范围内，所以我停在了编码之前：

| 工作流步骤 | 需要的操作 | 结果 |
|---|---|---|
| 1. 对比上游源码 | 访问 GitHub（WebFetch / curl） | 被拒绝 |
| 2. 搜索可复用开源方案 | WebSearch | 被拒绝 |
| 3. 编写/回测循环 | `node tests/*.mjs`、`python3 tests/backtest.py`、`curl 127.0.0.1:8787` | 全部被拒绝 |

可用的只有：读本地文件（`ls` / `grep` / `sed` / Read）、`node --version`、写新文件。
`mcp__codeg-mcp__workspace_bash` 同样被拒绝。本机也没有找到上游源码的本地副本
（工作目录内无；工作目录外的 `find` 被拒绝，未能确认）。

任务要求“不要凭空写”且“每步跑通你自己的测试”。在读不到上游、跑不了任何代码的情况下，
写出来的 `src/billing/*.js` 只能是凭记忆、从未执行过的代码，所以我没有写。
`src/billing/` 目录未创建，仓库里除本报告外没有任何新增或改动的文件。

## 回测

- 基线 970/970：**本会话未能运行**，无法确认，也没有新的结果。
- 由于没有新增代码文件，本会话不可能造成回归。

## 本地侧已确认的事实（仅读本地代码得出）

这些是下一次执行可以直接用的，不依赖上游：

1. **现有充值端点都是桩**（`src/index.js:700-726`，在 `handleUser` 内）：
   - `GET /api/user/topup/info` 写死 `enable_online_topup/enable_stripe_topup/enable_creem_topup = false`、`pay_methods: []`。
   - `GET /api/user/topup/self` 返回的是兑换码兑换历史（`redemptions` 表），不是充值订单。
   - `GET|POST /api/user/amount`、`/api/user/stripe/amount` 固定返回 `{amount: 0, quota_per_dollar}`。
   - `POST /api/user/pay`、`/api/user/stripe/pay` 不存在，落到 `handleUser` 末尾的 404。
   - `/api/subscription/*`、各渠道 webhook 不存在，落到 `routeRequest` 的 `/api/` 404（`src/index.js:194`）。
2. **前端已有的契约**（`public/js/api.js:672-750`、`public/js/ui.js:430-470`）：
   - 金额预览：`POST /api/user/amount` 或 `/api/user/stripe/amount`，body `{amount, top_up_code}`；`json.message === 'success' || json.success` 视为成功。
   - 发起支付：`POST /api/user/pay` 或 `/api/user/stripe/pay`，body `{amount, payment_method, top_up_code}`。
   - 支付结果轮询：`GET /api/user/topup/self?page=1&page_size=5`，期望 `data.items[]`，每项含 `amount`、`payment_method`、`status === 'success'`。
     现有实现返回的是数组且无这些字段，在线充值上线时这个端点的返回形状必须改。
3. **数据层空白**：`schema.sql` 没有充值订单、订阅计划、订阅订单、用户订阅任何一张表；`users` 表没有 `setting` 字段（订阅偏好无处存放）。
4. **回测覆盖**：`tests/backtest.py` 只断言 `POST /api/user/topup`（兑换码），不断言 `topup/info`、`topup/self`、`amount`。替换上面的桩不会直接打破 970 基线。
5. **定时任务**：`wrangler.toml` 只有每日一次 cron（`17 3 * * *`），`scheduled` 里没有订阅相关逻辑。订阅重置/过期若只靠这个 cron，粒度是一天。

## 需要你决定的两个约束冲突

即使解除权限阻塞，“只写 `src/billing/*.js`、绝不改已存在文件”这条约束下，本迭代也无法单独上线：

1. **路由接不上**。所有 `/api/*` 分派都在 `src/index.js` 的 `routeRequest`，而且 `/api/user/*` 先被 `handleUser` 吃掉。
   新模块不被 `index.js` import 就永远不会被打包和访问，回测也测不到。
   需要有人（集成会话）在 `index.js` 加 import、在 `handleUser` 之前加分派、在 `scheduled` 里挂订阅重置任务，并删掉 700-726 行的桩。
2. **建表接不上**。`schema.sql` 和 `scripts/migrate.py` 都是已存在文件。
   新表要么由集成会话加进去，要么由新模块在首次请求时自己 `CREATE TABLE IF NOT EXISTS`（我倾向后者，能独立交付；但订阅偏好仍需 `users` 加列或另建一张偏好表）。

我的建议：新模块对外只暴露一个 `handleBilling(request, env, ctx)`（不匹配时返回 `null`）和一个 `runSubscriptionMaintenance(env)`，
自带惰性建表，偏好单独建表；集成会话只需在 `index.js` 加三处调用。这样本会话的约束和可上线可以同时满足。

## 解除阻塞需要什么

把会话切到另一种权限模式（能放行网络访问和 `node` / `python3` 执行的模式），然后重跑本任务即可。需要放行的最小集合：

- 读 `github.com` / `raw.githubusercontent.com`（上游源码）和 WebSearch；
- `node tests/<我的测试>.mjs`；
- `python3 tests/backtest.py --mode local --base http://127.0.0.1:8787`（含它内部的 `scripts/seed.py --local --reset`）；
- `curl http://127.0.0.1:8787/...`。

## 开源方案搜索

未执行（WebSearch 被拒绝），没有可报告的采用/不采用结论。
