# 迁移分支合并与全量门禁对账（2026-11-30）

## 0. 范围与输入

- 执行仓：`https://github.com/stickland1101/newapi.git`（私有），浅 clone `--depth 50`，只额外 fetch 两条指定分支（未做全量 fetch）。
- 基线：`migration/colab-20261126` @ `ab2df7c10025b64ab17b631ff6528405f34807ad`。
- 合入分支：
  - `migration/gap003-013-20261130` @ `f1f84cb20c4d4edfc6afe6043ea203e312768c2d`
  - `migration/next4-20261130` @ `866a0315905bf250c71436f575c249588e5ebb6b`
- 只推 `migration/colab-20261126`；未合 main、未部署、未 force-push；未改 `tests/backtest.py`、未改 `external/` 快照；未打印任何凭据值。

## 1. 合并 commit 列表与冲突处理

| 顺序 | commit | 说明 |
| --- | --- | --- |
| 基线 | `ab2df7c10025b64ab17b631ff6528405f34807ad` | 远端主迁移分支头 |
| 1 | `cfa4c4b` → `f1f84cb20c4d4edfc6afe6043ea203e312768c2d` | GAP-003 协议归属 + GAP-013 订单/发票回读，随分支整体合入 |
| 2 | `0692fbf41c7eeac04930e5b6486438774ff4d703` | 普通 merge commit（gap003-013 → colab） |
| 3 | `5b800c3` → `866a0315905bf250c71436f575c249588e5ebb6b` | NEXT-4 GAP-030/041/056 lane 回归与报告，随分支整体合入 |
| 4 | `3e13575fdd14ec3ae2f8cb002444a2f9f71ffec4` | 普通 merge commit（next4 → colab） |
| 5 | 本报告 commit | `reports/merge-gate-20261130.md` |

合并方式：`git merge --no-ff --no-commit` → 检查冲突 → 提交；两次均为普通 merge，历史未改写。

冲突：只有 **package.json 的 `test:unit` 串联链** 一处（`CONFLICT (content): Merge conflict in package.json`）。
- 来源：gap 分支从 `75e1574` 分叉，在链中新增 `test_gap003_reaudit.mjs` / `test_gap013_reaudit.mjs`；基线侧 `ab2df7c` 刚恢复 `test_gap029_2fa_admin.mjs`、`test_gap030_user_fields.mjs`，并在更早提交恢复 GAP-005/006、`test_gap007_registry.mjs`、`test_gap005_entry_adapter.mjs`。
- 解决：取基线侧完整链（**保留全部原有套件，一条未删、未跳过**），只在原位插入两条 gap lane 新套件：
  `... test_gap003_plugins.mjs && node tests/test_gap003_reaudit.mjs && ...`；
  `... test_subscription_payment.mjs && node tests/test_gap013_reaudit.mjs && ...`。
  合并后 `package.json` 为合法 JSON，链共 132 条命令。NEXT-4 的 `tests/test_next4_gap030_041_056.mjs` 按其文件头声明是 lane 自持套件，未塞进收口链（不是删除套件）。
- 其他文件（含 `src/billing/activation.js`、`src/tasks/plugins.js`、两份 re-audit、报告）自动合并成功，无手工重构。

基线 → 合并头的实际源码 diff 仅 8 个文件：`package.json`、`src/billing/activation.js`、`src/tasks/plugins.js`、两份新 re-audit 测试、next4 lane 测试与两份报告；**未触及任何 `src/billing/payment/*`、支付 dev vars、`wrangler.toml`、`tests/backtest.py` 或 `external/`**。

## 2. `npm run test:unit` 真实输出摘要（完整输出已存档）

| 运行 | 环境 | RC | 关键真实输出行 | 完整日志 |
| --- | --- | --- | --- | --- |
| 1266 既有记录（`866a031`，next4 lane） | 本地 dev Worker，支付 stub/secrets 未注入 | 1 | `== 41/71 passed, 2 skipped`，30 条 `NOT OK` | `/tmp/next4-testunit-final.log`（本次读取的原始记录） |
| 合并头复现（本次） | 同 1266 条件：独立 Worker `:8999`，`.dev.vars` 仅 mock/JWT/SSRF，无支付 stub/secrets、无 `BILLING_MAINTENANCE_ENABLED` | 1 | `== 44/71 passed, 2 skipped`，27 条 `NOT OK` | `/tmp/gate-20261130/merged-test-unit-1266env.log` |
| 合并头最终门禁（本次） | 补齐 provider stub + secrets + `BILLING_MAINTENANCE_ENABLED` + 独立 `:8971` Worker + `sql.js` 工具依赖 | **0** | `== 71/71 passed, 2 skipped`；链末 `44/44 passed`；0 条 `NOT OK` | `/tmp/gate-20261130/merged-test-unit-final.log` |

最终全链共 2210 条 `ok`、0 条 `NOT OK`；其中新增/恢复套件也全部真跑通过：`GAP-013 re-audit: 6 passed, 0 failed`、GAP-032 离线 `9 passed, 0 failed`、GAP-032/033 e2e 各 `10/10`、`9/9`、`gap029 2fa admin: 19 passed, 0 failed`、`GAP-030: 22 passed, 0 failed`。两条 `skip` 是 suite 内对 `PUBLIC_BASE_URL` 未配置的主动说明（epay 订阅支付），不是本次删套件/跳套件。

## 3. 1266 的 30 条红项逐条定性

判定口径：① 报错原文指向的缺失配置；② 是否与本次 diff 有交集；③ 在补齐环境后同一用例是否在**未改测试代码**的前提下转绿。全部证据取自上述完整日志；本次合并 diff 不含任何支付模块，故除 GAP-013 路由回读项外，红项与 diff 交集为空。

| # | 用例（1266 原文） | 判定 | 证据 / 缺失配置 / 与 diff 交集 |
| --- | --- | --- | --- |
| 1 | `topup info lists configured channels after compliance :: expected [true,true,true], got [true,false,false]` | 环境 | 支付通道开关由 `src/billing/index.js:368-371` 根据各 channel 的 `topUpEnabled()` 计算；缺 `STRIPE_API_SECRET`、`CREEM_WEBHOOK_SECRET`、`WAFFO_API_KEY/WAFFO_PRIVATE_KEY/WAFFO_PUBLIC_KEY`、`PANCAKE_*_TEST`；补齐后 OK。无 diff 交集。 |
| 2 | `topup info advertises every credentialed channel :: epay/stripe/creem on: alipay,wxpay` | 环境 | 同上；`creem` 还需 `option.CreemApiKey` + `CREEM_WEBHOOK_SECRET`（`src/billing/payment/creem.js:88-99`）。补齐后 OK。 |
| 3 | `stripe pay returns a checkout pay_link... :: Stripe 未配置或密钥无效` | 环境 | `src/billing/payment/stripe.js:133-139` 要 `STRIPE_API_SECRET`，可选 `PAYMENT_API_BASE` 切 stub。补齐后 OK。 |
| 4 | `stripe webhook rejects bad / missing signature :: expected 400, got 403` | 环境 | Worker 未拿到 `STRIPE_WEBHOOK_SECRET`（测试侧签名也未注入），校验前置返回 403。补齐后 OK。 |
| 5 | `stripe webhook: complete+paid credits Money x QuotaPerUnit once :: expected 200, got 403` | 环境 | 同 #4，`STRIPE_WEBHOOK_SECRET` 缺失。补齐后 OK。 |
| 6 | `stripe webhook: async_payment_succeeded for a second order :: assertion failed` | 环境 | 同 #4/#5：首笔 webhook 被 403，后续断言无订单可查。补齐后 OK。 |
| 7 | `stripe webhook: expired marks pending as expired... :: expected "expired", got "pending"` | 环境 | 同 #4：webhook 未通过验签，订单状态未推进。补齐后 OK。 |
| 8 | `stripe webhook: unpaid completion does not credit :: expected 200, got 403` | 环境 | 同 #4，`STRIPE_WEBHOOK_SECRET`。补齐后 OK。 |
| 9 | `creem pay opens a checkout with request_id... :: Creem 未配置` | 环境 | `src/billing/payment/creem.js:88-99`：缺 `CREEM_WEBHOOK_SECRET`（与面板写入的 `CreemApiKey` 配套）及 `PAYMENT_API_BASE` stub。补齐后 OK。 |
| 10 | `creem webhook rejects a missing / wrong signature :: expected 401, got 403` | 环境 | 缺 `CREEM_WEBHOOK_SECRET`，校验前置 403。补齐后 OK。 |
| 11 | `creem webhook: paid checkout credits Amount (products Quota) :: expected 200, got 403` | 环境 | 同 #10。补齐后 OK。 |
| 12 | `creem webhook: same-event replay is deduped across orders :: expected 200, got 403` | 环境 | 同 #10。补齐后 OK。 |
| 13 | `creem webhook: processing error returns 5xx... :: status 403` | 环境 | 同 #10：缺验签 secret，拿不到预期 5xx。补齐后 OK。 |
| 14 | `waffo pay creates a redirect order :: Waffo 未配置` | 环境 | `src/billing/payment/waffo.js:60-65`：缺 `WAFFO_API_KEY`、`WAFFO_PRIVATE_KEY`、`WAFFO_PUBLIC_KEY`（及 stub `PAYMENT_API_BASE`）。补齐后 OK。 |
| 15 | `waffo webhook: failure replies carry a merchant-key signature :: unreadable public key` | 环境 | 报错原文直指 `WAFFO_PUBLIC_KEY` 未配置/不可解析。补齐后 OK。 |
| 16 | `waffo webhook: PAY_SUCCESS credits once... :: WAFFO_PRIVATE_KEY is required (the verifier generates it)` | 环境 | 报错原文直接点名测试侧缺失 `WAFFO_PRIVATE_KEY`。补齐后 OK。 |
| 17 | `waffo webhook: ORDER_CLOSE marks the order failed :: WAFFO_PRIVATE_KEY is required...` | 环境 | 同 #16。补齐后 OK。 |
| 18 | `pancake product admin endpoints... :: Waffo Pancake credentials are not configured` | 环境 | `src/billing/payment/waffo_pancake.js:59-64`：缺 `PANCAKE_MERCHANT_ID_TEST` / `PANCAKE_PRIVATE_KEY_TEST` / `PANCAKE_WEBHOOK_PUBLIC_KEY_TEST`（及 `PANCAKE_API_BASE` stub）。补齐后 OK。 |
| 19 | `waffo-pancake pay creates a checkout session... :: Waffo Pancake 未配置` | 环境 | 同 #18。补齐后 OK。 |
| 20 | `waffo-pancake webhook completes the top-up :: WAFFO_PRIVATE_KEY is required...` | 环境 | 测试侧签名密钥缺失（pancake 与 waffo 共用生成的 RSA 对）。补齐后 OK。 |
| 21 | `waffo-pancake webhook: unknown order acknowledged... :: WAFFO_PRIVATE_KEY is required...` | 环境 | 同 #20。补齐后 OK。 |
| 22 | `admin topup list + keyword search :: items/total (2)` | 环境（连带） | 期望的 stripe/creem/waffo 订单因 #3/#9/#14/#19 未创建，列表只剩 2 条；#3-#21 修好后同一用例在**未改代码**下 OK。无 diff 交集。 |
| 23 | `user topup history: 30-day window, newest first... :: newest first` | 环境（连带） | 同上：历史顺序断言依赖各 provider 成功创建的 topup；补齐后 OK。无 diff 交集。 |
| 24 | `stripe subscription pay -> webhook completes subscription order :: Stripe 未配置或密钥无效` | 环境 | 同 #3/#4，缺 `STRIPE_API_SECRET` / `STRIPE_WEBHOOK_SECRET` / stub。补齐后 OK。 |
| 25 | `creem subscription pay -> creem webhook completes subscription order :: Creem webhook 未配置` | 环境 | 同 #9/#10，缺 `CREEM_WEBHOOK_SECRET` / `PAYMENT_API_BASE`。补齐后 OK。 |
| 26 | `waffo-pancake subscription: paid checkout creates subscription :: Waffo Pancake 未配置` | 环境 | 同 #18/#20。补齐后 OK。 |
| 27 | `reset task runs via /api/internal/maintenance (dev var enabled) :: {"success":false,"message":"not found"}` | 环境（旧 Worker 版本）+ 配置 | 1266 的 Worker 未挂载 `POST /api/internal/maintenance`；本次合并头包含 gap013 对 `src/billing/activation.js` 的 11 行改动，明确加入该路径，因此合并后报错变为 `{"success":false,"message":"forbidden"}`（`src/billing/index.js:1342-1349` 要求 `BILLING_MAINTENANCE_ENABLED=true`，且 admin 或 `BILLING_MAINTENANCE_TOKEN`）；补齐 dev var 后 OK。不是真回归。 |
| 28 | `invoice list is paged, newest first... :: {"success":false,"message":"not found"}` | 环境（旧 Worker 版本），已由合并修复 | gap013 的 diff 新增 `GET /api/subscription/orders`、`GET /api/subscription/invoices` 到 `FIRST_BATCH_PATHS`；合并头复现中该用例已 `ok`。不是回归，也不是删测试。 |
| 29 | `invoice lookup by number; other users cannot read it :: Cannot read properties of undefined (reading 'items')` | 环境（旧 Worker 版本），已由合并修复 | 同上 + diff 新增 `GET /api/subscription/invoices/` 前缀；合并头复现中已 `ok`。 |
| 30 | `subscription orders listing scopes to the caller :: assertion failed` | 环境（旧 Worker 版本），已由合并修复 | 同上 `GET /api/subscription/orders`；合并头复现中已 `ok`。 |

**真回归：0 条。** 合并后 1266 条件复现由 30 条降到 27 条（#28-#30 因 gap013 合入转绿；#27 从 404 变为预期中的 forbidden）；剩余 27 条在注入 stub/secrets 后全部转绿，最终完整 `test:unit` RC=0。

## 4. 本机补齐环境的命令（不含任何凭据值）

```bash
cd /tmp/w-merge
ln -s /work/newapi/node_modules node_modules                  # 仓库内仅此 untracked symlink

# Provider stub + secrets（脚本自建 fake provider HTTP server + 一次性 RSA/EPAY/CREEM 值）
SKIP_FULL_BACKTEST=1 node tests/verify_subscription_payment.mjs --server
# 输出形如 BASE=http://127.0.0.1:<port> / WRANGLER_VERIFY_PERSIST=/tmp/ie-verify/d1-<run>
# 同一次输出给出临时 wrangler config 路径；测试侧五个密钥从该 config 的 vars 读取并 export：
#   EPAY_KEY  CREEM_WEBHOOK_SECRET  STRIPE_WEBHOOK_SECRET  WAFFO_PUBLIC_KEY  WAFFO_PRIVATE_KEY
# Worker config 同时注入：PAYMENT_API_BASE、PANCAKE_API_BASE、STRIPE_API_SECRET、
#   STRIPE_WEBHOOK_SECRET、CREEM_WEBHOOK_SECRET、WAFFO_API_KEY、WAFFO_PRIVATE_KEY、
#   WAFFO_PUBLIC_KEY、PANCAKE_MERCHANT_ID_TEST、PANCAKE_PRIVATE_KEY_TEST、
#   PANCAKE_WEBHOOK_PUBLIC_KEY_TEST、EPAY_KEY、BILLING_MAINTENANCE_ENABLED=true

# gap032/gap033 e2e 两个套件固定连 8971（不接受 BASE），需独立全新状态 Worker
npm install sql.js --prefix external/tools --no-save          # auth_fake_db.mjs 的测试工具依赖
mkdir -p /tmp/gate-20261130/state-8971
./node_modules/.bin/wrangler d1 execute newapi-db --local --persist-to /tmp/gate-20261130/state-8971 --file=schema.sql
./node_modules/.bin/wrangler d1 execute newapi-db --local --persist-to /tmp/gate-20261130/state-8971 --file=/tmp/newapi-seed.sql
./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8971 --persist-to /tmp/gate-20261130/state-8971

source <(从上述临时 config 生成 export 的文件)                # 值不落报告、不打印
BASE=<verifier BASE> WRANGLER_VERIFY_PERSIST=<verifier persist> VERIFY_ROOT=/tmp/w-merge npm run test:unit
```

`:8787` 上既有 Worker 的工作目录是 `/tmp/w-next4`（不是 `/work/newapi`），其 D1 需要种子数据才能满足 `--no-reseed` 回测；补齐命令为：

```bash
cd /tmp/w-next4
./node_modules/.bin/wrangler d1 execute newapi-db --local --file=/tmp/w-merge/schema.sql
./node_modules/.bin/wrangler d1 execute newapi-db --local --file=/tmp/newapi-seed.sql
```

## 5. Backtest 结果

要求命令（在合并头 worktree 执行）：`python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8787`

- 首次实跑：`==> 1001/1004 passed`；3 条 FAIL 均为 `redeem welcome code` / `redeem via key alias` / `redemption: seeded codes visible (codes_count=0)`，报错 `兑换码无效`。证据：`:8787` Worker 的 cwd 为 `/tmp/w-next4`，其 D1 `SELECT ... FROM redemptions` 返回 `no such table: redemptions: SQLITE_ERROR`，即本地种子状态缺失，与合并 diff 无关。
- 按 §4 对该 D1 补 schema + seed 后原命令复跑：`==> 1004/1004 passed. reports: /tmp/w-merge/reports/backtest-local.json`（RC=0，FAIL 行为空）。完整输出：`/tmp/gate-20261130/backtest-8787-final.log`。
- 未修改 `tests/backtest.py` 任何期望值；隔离 Worker `:8999` 上同命令亦得到 `==> 1004/1004 passed`（`/tmp/gate-20261130/backtest-8999-reseed.log`）。

## 6. 剩余未解项

无真回归、无未定性红项。设计内的两条 `skip`（`SUBSCRIPTION_EPAY_PAY` 未开启时的 epay 订阅回调）与 1263 基线一致；套件和命令一条未删。未改 main、未部署、未 force-push；push 分批进行且只针对 `migration/colab-20261126`。

NEWAPI-MERGE-GATE-DONE
