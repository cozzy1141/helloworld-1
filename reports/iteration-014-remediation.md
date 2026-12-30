# GAP-014 降级项修复会话报告（在线充值 Epay / Stripe / Creem / Waffo / Pancake）

- 日期：2026-11-29
- 分支：`migration/colab-20261126`
- 初始基线：`dd23116e079d3e53b61fd38e7989b3f93dc6bce9`（会话开始 fetch 后的远端头）
- 最终基线：`6ebf3c3789de22e7597009748bc4cd2cd0c62cb6`（推送前 `git pull --rebase`
  后的远端头；相对验证时用的 `c17ffa7` 只有并行会话对 `package.json::test:unit`
  追加 GAP-032/033 测试项，未触碰任何 GAP-014 文件）
- 隔离 worktree：`/tmp/gap014-remediation`（功能分支提交后 rebase/push）
- 上游：`QuantumNous/new-api@185e1e51a0110b09098f466cebbdf4633cea2855`，本轮再次抓取
  `router/api-router.go` 与 `controller/topup*.go` 到 `/tmp/gap014-upstream` 逐项核对。

## 0. 步骤 0 与边界

`/work/newapi` 具备 `.git`、`.git/objects`、`wrangler.toml` 与仓库根目录 `schema.sql`
（`scripts/migrate.py`、`scripts/seed.py` 均从根目录读它；仓库没有 `scripts/schema.sql`），
不需要 clone。`wrangler.toml:4` 为 `main = "src/index.js"`，即生产入口只有主 Worker；
`src/billing/verify/gap014_worker.js` / `worker.js` 只是 verifier 测试入口，生产从不加载。

本会话没有修改 GAP-013（订阅/支付）或任何其他 GAP 的源码、测试或报告；隔离 worktree
中的 `reports/backtest-local.{json,md}` 是回测产物，提交前已还原，未覆盖并行会话文件。

## 1. 审计判定与当前分支头实证

`reports/queue-audit-20261129.md:30,73` 将 GAP-014 判为 PARTIAL，理由是：支付逻辑在
`src/billing/payment/*` 和 `src/billing/index.js`，但 `src/index.js:343-361` 仍只放行首批
量，第三方网关/webhook 未挂载；`tests/test_gap014_topup.mjs` 不在 `test:unit`；
`iteration-014-online-topup.md` 末行 `GAP-014-DONE` 与入口不一致。

**审计在它自己的基线上成立，但在当前分支头已经过时。** 逐项复核结果：

| 审计项 | 当前头 `dd23116` 的实证 | 结论 |
| --- | --- | --- |
| 生产 router 挂载 pay/notify/amount/webhook | `git log -S GAP014_BILLING_PATHS` 指向 `a836fcf`（`feat(gap014): mount online top-up payment, notify and webhook routes in production router`，两个基线的共同祖先）。`src/index.js` 导入 `TOPUP_STATUS_PATH`/`handleTopUpStatusRequest`，`routeRequest()` 先分派 `GET /api/user/topup/status`，再把计费路径交给 `handleBilling()`。在 `dd23116` 上由 index 内的 `isGap014BillingPath()` 分派；并行 GAP-013 提交把集合收敛到 `src/billing/activation.js::isFirstBatchBillingPath()`，最终头用 `isBillingActivationPath(path, request.method)` 分派，三个 GAP-014 路径集合均含 pay/notify/amount/四 webhook | 已修复，无需重复改代码 |
| 五家网关可达 | `handleBilling` 在 `src/billing/index.js:942-1024` 分别实现 epay/stripe/creem/waffo/pancake 的 pay、amount、notify、4 个 webhook；签名与订单 CAS 在 `src/billing/payment/*`、`src/billing/topup.js` | 已实现并接主入口 |
| 测试存在且在 `test:unit` | `tests/test_gap014_topup.mjs` 存在且含 26 条断言（含第 26 条生产 router 接线断言）；`package.json::test:unit` 含 `node tests/test_gap014_topup.mjs`（`a836fcf` 同时加入） | 已修复 |
| `iteration-014-online-topup.md` 的 DONE 冲突 | 该报告写于“只新增模块”的阶段：`src/billing/payment/gap014.js` + `src/billing/verify/gap014_worker.js` + 测试，明确写了“Directly editing src/index.js to mount routes — Not adopt”。当时生产 `wrangler.toml main=src/index.js` 仍只有首批量，所以 DONE 只表示模块/verifier 完成，不表示生产可达；审计在 `f91e619` 上指出这一点。随后 `a836fcf` 才把入口补上，审计文本没有随之更新 | 冲突原因明确：报告的范围表述与生产入口不同步 |

**本会话实际修的缺口**：

1. 路由/测试入口在当前头没有缺口，故没有再次改动 `src/index.js`、`package.json`、
   支付模块或 GAP-013 文件（重复添加会与并行会话冲突）。
2. 推送前 `git pull --rebase` 到 `c17ffa7` 时，并行 GAP-013 会话把生产 router 里的
   `GAP014_BILLING_PATHS`/`isGap014BillingPath()` 收敛成共享的 activation gate，
   导致 `tests/test_gap014_topup.mjs` 第 26 条“生产 router 接线”断言从 **25/1** 失败
   （该断言只接受旧的局部变量名）。路由本身仍可达，故没有改生产代码；本会话只把该条
   断言改为同时接受共享 activation gate 或旧的 index-local 集合，并**新增运行时校验**
   `isFirstBatchBillingPath(method, path)` 对每条 GAP-014 路径返回 true（原断言未删、未放宽：
   仍要求 status 分派、全部路径存在、Pancake `:env` 前缀）。修复后 **26/26**。

本会话交付的是对新分支头的重新实证、该条接线断言的兼容性修复、隔离 fresh-D1 回测和本报告。

## 2. 上游路径逐项对照与运行时探测

上游 `router/api-router.go @185e1e5` 的 top-up 路径与当前实现的对应关系（`:env` 为
Pancake 的 test/prod webhook 段）：

| 上游路径 / 方法 | 本地生产入口 | 匿名探测 | 已登录探测 |
| --- | --- | --- | --- |
| `POST /api/user/pay` | `GAP014_BILLING_PATHS` → `handleBilling.startEpay` | 401（未登录，进入 handler） | 200 合规未确认错误 |
| `GET\|POST /api/user/epay/notify` | 同上 → `epayNotify(..., 'topup')`，MD5 验签 | 200 `fail`（签名/参数不合法） | — |
| `POST /api/user/amount` | `FIRST_BATCH_BILLING` → `previewAmount` | 401 | 200 合规未确认错误 |
| `GET\|POST /api/user/stripe/amount` | `FIRST_BATCH_BILLING` → 同上 | 401（GET） | 200 合规未确认错误 |
| `POST /api/user/stripe/pay` | 同上 → `startStripe` | 401 | 200 合规未确认错误 |
| `POST /api/user/creem/pay` | 同上 → `startCreem` | 401 | 200 合规未确认错误 |
| `POST /api/user/waffo/amount`、`/pay` | 同上 → 金额预览 / `startWaffo` | 401 | 200 合规未确认错误 |
| `POST /api/user/waffo-pancake/amount`、`/pay` | 同上 → 金额预览 / `startPancake` | 401 | 200 合规未确认错误 |
| `POST /api/stripe/webhook` | 匿名 → `stripeWebhook`（HMAC `t=,v1=`） | 403（未签名被拒） | — |
| `POST /api/creem/webhook` | 匿名 → `creemWebhook` | 401（未签名被拒） | — |
| `POST /api/waffo/webhook` | 匿名 → `waffoWebhook`（RSA-SHA256） | 200 `{"message":"failed"}`（未签名被拒） | — |
| `POST /api/waffo-pancake/webhook/:env` | 前缀匹配 → `pancakeWebhook`（RSA + env） | 403 `webhook disabled`（未配置被拒） | — |
| 本地新增 `GET /api/user/topup/status?trade_no=…` | 直接 → `handleTopUpStatusRequest` | 401 | 404 `充值订单不存在`（handler 的业务 404，不是路由 miss） |

探测脚本 `/tmp/gap014_probe.py` 对上表 21 条请求逐一检查：生产路由 miss 的固定响应是
`{"success":false,"message":"not found"}`，本次 **0 条**命中；所有路径都进入鉴权/验签/
业务校验。五家网关的 pay/amount 在已登录探测中都执行到合规前置检查（返回 200 + 业务
错误），说明不是 404；真正的网关 checkout、五种签名与幂等结算由单测用注入 fetch 覆盖。

“return” 的说明：上游在 185e1e5 的 **top-up** 组没有 epay return（只有匿名 notify，
以及 GAP-013 的 `GET|POST /api/subscription/epay/return`）。`src/billing/index.js` 有该
订阅回跳 handler，但它属于 GAP-013 的订阅支付范围，本会话不在主 router 中新增该路径，
避免覆盖并行会话。GAP-014 队列定义的全部路径均已在上表。

## 3. 复用上游/已有实现的取舍

| 候选 | 决定 | 理由 |
| --- | --- | --- |
| `src/billing/payment/{epay,stripe,creem,waffo,waffo_pancake}.js` | **采用** | 已有 MD5/HMAC/RSA 验签与官方 checkout 请求构造，且有可注入 fetch；本项只接主 router，不重写协议 |
| `src/billing/topup.js` + `safe_quota.js` | **采用** | `ON CONFLICT(trade_no) DO NOTHING` + `pending→success` CAS 即上游 `model/topup.go` 的幂等与额度上限语义 |
| `src/billing/payment/gap014.js` 的订单守卫/统一结算/状态查询 | **采用** | 已实现 `getMaxTopUpAmount`、`ValidateTopUpQuotaCapacity` 与“验签失败绝不入账” |
| 上游 Go controller 逐行移植 | **不采用** | Go/GORM/gin 不能在 Workers runtime 运行，只移植路由、验签与结算语义 |
| Stripe/Creem/Waffo npm SDK | **不采用** | 会引入真实网络客户端和密钥路径；现有 adapter 已实现官方验签算法并支持离线测试 |
| `src/billing/verify/gap014_worker.js` 作为生产入口 | **不采用** | `wrangler.toml main=src/index.js`；verifier 不在生产加载，这正是审计判定 PARTIAL 的根因 |
| 再次编辑 `src/index.js` / `package.json` | **不采用** | 当前头已包含 `a836fcf` 的同一改动，重复接线属于与 GAP-013 并行会话的无谓冲突 |

## 4. 单测结果

- `node tests/test_gap014_topup.mjs` 在 `dd23116`、`c17ffa7`（断言兼容性修复后）与最终头
  `6ebf3c3` 均为 **26 passed / 0 failed**。覆盖：五网关按上游顺序建
  channel、五笔注入 fetch 的 checkout、钱包容量前置检查、非法金额/渠道/trade_no 与重复单、
  Epay MD5 与 Stripe HMAC 的伪造/过期拒绝、Creem HMAC（含 test-mode 跳过验签拒绝）、
  Waffo/Pancake RSA 伪造拒绝与 env 校验、每家回调重放只入账一次、未付款/失败事件、
  503 网关错误、owner-scoped 状态查询，以及新增的生产 router 接线断言。
- `node --check src/index.js`、`node --check src/billing/payment/gap014.js` 均通过。
- `package.json::test:unit` 已含本项命令；完整 `npm run test:unit` 在本隔离环境中执行到
  `tests/test_gap023_pat_wiring.mjs` 时因 `ECONNREFUSED 127.0.0.1:8787` 中断（该既有测试
  要求外部先起 8787 worker；与 GAP-014 无关，前一轮 remediation 报告也记录过同一前置条件）。
  本项的 26 条断言独立运行全绿，未删任何断言。rebase 后那一次 25/1 失败已在上节归因于并行
  GAP-013 的接线方式重构（不是支付逻辑回归），通过更新本项自己的接线断言消除。

## 5. 隔离 fresh-D1 全量回测

隔离 worktree `/tmp/gap014-remediation`；`node_modules` symlink 到主工作树；独立端口
`8983`（inspector `8988`），独立持久化目录 `.wrangler/state`，未触碰其他会话的 8787、
8891-8894、8937 等实例。`.dev.vars`（仅隔离 worktree、gitignore）含
`GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、
`JWT_SECRET=dev-only-insecure-secret-change-me`（开发伪值）、`PUBLIC_BASE_URL=http://127.0.0.1:8983`、
`SESSION_COOKIE_SECURE=false`、`COOKIE_SECURE=false`，并按 GAP-020 回测前置条件设置
`SSRF_ALLOW_PRIVATE_IP=true`、`SSRF_ALLOWED_PORTS=`（空，允许 mock 上游随机端口）。

全新 D1 流程：`rm -rf .wrangler` → `wrangler d1 execute newapi-db --local --file schema.sql -y`
→ `migrate.py` 迁移 → `python3 scripts/seed.py --local --reset --admin-password 'AdminPass123!'`。
**迁移合并执行（同语义）**：`scripts/migrate.py --local` 会为每条 TABLE/MIGRATION/INDEX/
DATA_MIGRATION 单独启动一次 wrangler CLI，冷启动极慢。本轮沿用 `/tmp/fresh_d1_once.py`：
import `scripts/migrate.py` 的常量，对刚建好的新库做一次 sqlite introspection，只生成缺失的
DDL、一次性数据迁移标记与 abilities 导入，再用**一次** `wrangler d1 execute --local --file`
执行；本轮输出“added columns: 1: task.poll_failures”，与逐条执行等价，未改仓库脚本。

回测命令：

```sh
cd /tmp/gap014-remediation
JWT_SECRET=dev-only-insecure-secret-change-me \
  python3 tests/backtest.py --mode local --base http://127.0.0.1:8983 --no-reseed
```

结果：`dd23116` 与 `c17ffa7`（rebase 后重新 rm -rf .wrangler、重建 D1、重启
独立 worker）两次均为 **1004/1004 passed，exit 0，FAIL 0，SKIP 0**
（日志 `/tmp/gap014-remediation-backtest2.log`、`/tmp/gap014-remediation-backtest3.log`）。
最终头 `6ebf3c3` 相对 `c17ffa7` 只追加 `package.json::test:unit` 条目，不改运行时代码，
且 GAP-014 单测在最终头再次全绿。运行时 HTTP 探测也在 `c17ffa7` 重跑：
21 条 GAP-014 路径 **0 个路由级 404**（`/tmp/gap014-remediation-probe3.log`）。

失败归因：第一次尝试得到 902/1004（99 FAIL、3 SKIP），全部集中在 mock 上游渠道创建
（`base_url rejected: port … is not allowed`）及其后续效应（pxr/embeddings/moderations/
rerank/images/audio/gemini/completions、channel-health、quota reserve 等）。逐项核对后确认
根因是隔离环境漏设 GAP-020 的回测前置变量 `SSRF_ALLOW_PRIVATE_IP` /
`SSRF_ALLOWED_PORTS`（`reports/iteration-h-gap020-wiring.md:102` 明确要求），不是 GAP-014
回归；补齐变量并从零重建 D1 后上述失败全部消失。没有删断言、没有跳过用例。

## 6. 落地与约束

- 本会话改动仅两个文件：新文件 `reports/iteration-014-remediation.md`（本报告）与
  `tests/test_gap014_topup.mjs` 第 26 条断言的接线方式兼容修复（含运行时 gate 校验）。
  `src/index.js`、`package.json`、支付模块与 GAP-013 文件均未修改。
- 提交/推送：在隔离 worktree 中 `git pull --rebase` 到 `c17ffa7` 后只推送这两个文件；
  rebase 无冲突，未覆盖并行会话的 `src/index.js`/`package.json`/GAP-013 改动。提交 SHA
  见会话最终输出。
- 没有合到 `main`，没有提交任何真实网关凭据。
- 回测 worker 已停止；隔离 worktree 与临时 D1 状态不影响并行会话。

GAP-014-DONE
