# Colab redo · billing baseline + 013a/013bc/041a/041b 验收报告

- 分支：`migration/colab-20261126`（未快进、未推送 `main`）
- 起点：`e631364`（Wave 9 index.js 验收报告）
- 本次提交（各自独立提交、独立推送）：
  - `ee98d0f` 041a: safeQuota module + wiring
  - `72d0b1f` 013a-billing: activation gate + billing fixes
  - `ef43d79` 013bc: payment gateways, redirect validation, pagination + suite alignment
  - `f3b8751` 041b: clamp admin quota grants and manual completion via safeQuota
- 环境：Node `v22.23.4`，wrangler `4.168.0`，Python 3.13；上游 `QuantumNous/new-api @ 185e1e5`（检出 `/tmp/upstream-new-api`）。
- 隔离运行时：本会话独占端口 `8793`（`/tmp/wrf-billing-final`），基线对照独占 `8794`（`/tmp/wrf-billing-base`，`git worktree` 于 `e631364`）；均未使用 8787，验收后已停止。
- 约束：只改 `src/billing/*`、`tests/test_safe_quota.mjs`、`tests/test_subscription_payment.mjs`、`tests/verify_subscription_payment.mjs` 和本报告；未碰 `src/index.js`、`schema.sql`、`scripts/migrate.py`、`src/auth/*`、`src/tasks/*`、`src/responses.js`、`src/protocol_convert.js`、`tests/backtest.py`。未打印/提交任何凭据。每次推送前执行 `git pull --rebase origin migration/colab-20261126`，无 force push。

## A. 041a — `safeQuota` 模块与接入（`ee98d0f`）

新增 `src/billing/safe_quota.js`：导出 `MAX_WALLET_QUOTA`（`2^53-1`）、`QUOTA_REASON`、`safeQuota`（饱和/截断，绝不写 NaN 或负值）、`safeQuotaSub`（检查式扣减）、`safeQuotaAdd`（钱包上限检查）、`deductUserQuota`（`UPDATE … WHERE quota >= ?` 原子扣减），对齐上游 `common/quota_math.go`、`model/quota_reserve.go`、`model/topup.go`。

接入 `src/billing.js`、`src/billing/topup.js`、`src/billing/payment/creem.js`、`src/billing/payment/invoice.js` 的所有额度写入/预览边界。`tests/test_safe_quota.mjs`（node:sqlite D1 适配器）从 29 条扩展到 34 条，**34/34 通过**。

## B. 013a-billing — 激活门与计费修复（`72d0b1f`）

- 新建 `src/billing/activation.js::isFirstBatchBillingPath(path, method)`，方法敏感的显式路径集，供宿主路由在不改 `src/index.js` 的前提下逐片开启。
- `src/billing/index.js`：以 `ownsBillingPath()` 取代未定义的 `own` 回退（原先会导致 500）；`currentUser()` 支持 v2 HMAC 会话 cookie + `auth_sessions`/`auth_user_versions` 校验，v1 作为回退；`POST /api/option/payment_compliance` 限定管理员；`groupRatioFrom()` 兼容 `TopUpGroupRatio`、上游 `GroupRatio` 与本地 `group_ratio`。
- 验证：node --check OK；路径探测 13 true / 8 false、失败 0；单测 35/35。

## C. 013bc — Epay / Stripe / Creem / Waffo 全量接入（`ef43d79`）

### 激活路径

`activation.js` 扩展为 013b（`/api/user/pay`、Epay notify、`/api/subscription/epay/{pay,notify,return}`）与 013c（四个网关的 user/subscription pay、amount 预览、三个 webhook 与 `/api/waffo-pancake/webhook/:env` 前缀）；`/api/user/topup` 仍只开 GET（POST 归属兑换码）。`index.js` 同时导出 `isBillingPath()` 包装。

### 与上游对齐的修复

| 项 | 上游行为 | 本次处理 |
|---|---|---|
| Stripe 跳转 URL | `ValidateRedirectURL`：仅 http(s)，受信域名精确/子域匹配 | 新增 `trustedRedirectHost()`，非法 `success_url`/`cancel_url` 返回 400 |
| 金额下限 | `RequestAmount` 拒绝 `<= 0.01` | `previewAmount` 改为 `money <= 0.01` 拒绝 |
| Epay notify | 验签后非成功事件也回 `success`；需支付方式和商户配置齐备 | 补 `payMethods` 门，验签后统一回 `success` |
| Waffo Pancake 签名头 | 两种头拼写均可能出现 | 同时接受 `x-waffo-signature` / `waffo-pancake-signature` |
| 分页 | `GetPageQuery`：`p`/`page_size` + `ps`/`size`，默认 10，上限 100 | 重写 `parsePagination()`，修正空值塌缩为 1 页的缺陷 |
| 合规 | 未确认时支付/订阅/兑换/邀请奖励停用 | 测试端在登录后确认，并在负向探针中临时清除后恢复 |

未改动 `payment/{epay,stripe,creem,waffo,waffo_pancake}.js` 的协议实现；复用既有签名/HMAC/CAS 幂等逻辑。

### 验证

- `node --check src/billing/{index,activation,util}.js` OK；路径探测与 `trustedRedirectHost` 探针 OK。
- `node tests/test_subscription_payment_unit.mjs` **35/35**；`node tests/test_safe_quota.mjs` **34/34**。
- `HTTP_TIMEOUT_MS=60000 SKIP_FULL_BACKTEST=1 node tests/verify_subscription_payment.mjs`：**71/71 passed，2 skipped**，`verifier suite exit 0`。运行器注入测试环境密钥（仅 env 名，不打印值）；测试侧修正了 Epay 签名大小写、Creem 产品 ID/额度（不乘 `QuotaPerUnit`）、订阅排序、支付错误响应体等预期，并为 `wrangler dev` 陈旧连接加入仅对 `TypeError` 重试。

## D. 041b — 管理端额度写入（`f3b8751`）

- `safe_quota.js` 新增 `adminQuotaChange(balance, delta)`：正数为授予（饱和于 `MaxWalletQuota`），负数为检查式扣减（`safeQuotaSub`），返回实际写入的带符号 `applied`。
- `handleSubscriptionAdmin()`：计划创建/更新的 `total_amount` 统一经 `adminGrantQuota()`（负数/非数拒绝、超大值饱和）；计划/用户重置的审计计数经 `safeQuota`，并用 `safeQuotaSub(matched, reset)` 计算非负值 `skipped`。
- `adminCompleteTopUp()`：补单前按订单额度做一次 `adminQuotaChange` 预检，写入日志/审计/响应前用 `safeQuota` 归一化 credited quota。
- 新增单测覆盖授予、扣减、余额不足、饱和和非有限值；live 套件新增负额度/非数字额度拒绝与超大额度饱和探针。34/34、35/35、71/71（2 skipped）全部通过。

## 全量回测（隔离实例）

### 结果

| 运行 | 结果 | 失败集合 |
|---|---|---|
| 当前工作树（8793，首次） | **993/1003** | 9 × pxr + 1 × gemini-stream |
| 当前工作树（8793，重跑 + 重放种子） | **993/1003** | 与上一条逐条相同 |
| 起点 `e631364` 基线（8794，worktree） | **993/1003** | 与当前工作树逐条相同 |

失败清单（10 条，全部在本次未授权的 `src/responses.js` / `src/protocol_convert.js` 路径）：

```
pxr: previous_response_id reaches a same-wire Responses channel
pxr: Responses object echoes previous_response_id
pxr: chained request is billed once (consume log written)
pxr: stateless cross-wire conversion rejects previous_response_id (400)
pxr: the same cross-wire call without the reference reaches the channel
pxr: rejected stateful conversion writes no consume log
pxr: soft error is rendered in the client protocol envelope
pxr: unpriced model admitted when its channel names it (no offline echo)
pxr: unpriced model request is billed
gemini-stream: fragmented functionCall args reach chat as one call
```

### 与既定目标 974/981 的差异（不冒称达标）

- 本快照的 `tests/backtest.py` 为 1003 条用例（起点 `e631364` 与 HEAD 一致），不是 981 条；按约束未修改该文件。
- 该文件第 4108 行存在基线缺陷：`hdd` 从未赋值直接触发 `NameError`，导致原样执行 `python3 tests/backtest.py --mode local --base http://127.0.0.1:8793` 在 10 条失败之后中断（无汇总）。为取得完整计数，使用上一轮报告的临时副本 `/tmp/backtest_patched.py`，仅在副本中补上缺失的 `h_good` 详情查询与 `hdd = …` 绑定（不改任何被测逻辑），并以 `--no-reseed` 配合显式 `wrangler d1 execute … --file=/tmp/newapi-seed.sql` 运行。
- 实测失败为 9 pxr + 1 gemini-stream，**没有出现 3 条 cookie-oracle 失败**；因此无法在本快照上复现“974/981、仅 3 cookie + 3 pxr + 1 gemini”的计数。两次重跑 + 同脚本的起点基线对照均为 993/1003、失败集合逐条相同，说明本次 A–D 没有引入回测回归。
- 结论：**全量回测未达到 974/981 的绝对计数目标**；可确认的是相对起点零回归，且所有失败均落在本次明确禁止修改的 Responses / Gemini 流式路径。若后续会话修好 `src/responses.js` / `src/protocol_convert.js` 或更新 `tests/backtest.py` 的用例集，需在其基线上重跑再对比。

## 备注

- B-IDX 并行拥有 `src/index.js`、`schema.sql`、`scripts/migrate.py`、`src/auth/*`、`src/tasks/*`、`src/token_gap034.js`；其推送通过 `git pull --rebase` 纳入，但未进入本会话任一提交。
- 测试密钥只通过 `tests/verify_subscription_payment.mjs` 注入 env，报告与提交中均未出现具体值。
- 隔离 wrangler（8793/8794）与临时 worktree 在报告完成后清理，不遗留占用端口的进程。
