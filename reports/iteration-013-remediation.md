# GAP-013 修复会话报告（订阅 / 用户订阅 / 偏好 / 支付）

## 1. 审计判定与逐项实证

起点：隔离 worktree `/tmp/gap013-wt` @ 远端分支头 `35c580d`（主工作树
`/work/newapi` 有大量其他会话脏改动，未在其中开发）。上游基准为
QuantumNous/new-api `185e1e51a0110b09098f466cebbdf4633cea2855`（完整 clone
于 `/tmp/upstream-new-api`）。

`reports/queue-audit-20261129.md:29` 判 GAP-013 为 **PARTIAL**：入口
`src/index.js:344-357` 只采用首批量路径；`src/billing/activation.js` 的
013b/013c 路径集合没有被入口采用；`POST /api/user/pay`、webhook 等仍 404；
`test_gap013a_wiring.mjs`、`test_subscription_payment*.mjs` 不在 `test:unit`；
已有迭代报告末行非 DONE。队列 `reports/upstream-gap-queue.md:72` 要求逐项修复。

实证结果（修复前，在隔离 dev `:8871` 上探测，管理员会话 / 无签名请求）：

| 上游路由（`api-router.go:89-90,180-187,208-211`） | 修复前本地表现 | 判定 |
| --- | --- | --- |
| `POST /api/user/pay`、用户侧 Stripe/Creem/Waffo/Pancake pay 与 amount、Epay notify | 200 业务拒绝（未确认合规 / 参数错误），不是 404 | 013b/013c 用户侧路径已由旧 `GAP014_BILLING_PATHS` 副本偶然放行 |
| `POST /api/subscription/epay/pay`、`/stripe/pay`、`/creem/pay`、`/waffo-pancake/pay` | **404 `not found`** | 013b/013c 订阅侧路径未被入口采用（审计成立） |
| `GET /api/subscription/epay/notify`、`GET /api/subscription/epay/return` | **404**（return 跟随重定向后落到 404） | 订阅回调/返回路径缺失 |
| `POST /api/stripe/webhook`、`/creem/webhook` | 403（签名门禁生效） | 用户侧 webhook 可达 |
| `POST /api/waffo/webhook`、`/api/waffo-pancake/webhook/test` | 200 `failed` / 403 `webhook disabled` | 网关回调可达，业务拒绝符合未配置预期 |
| `package.json` 的 `test:unit` | 不含 013 的四个测试 | 审计成立 |

结论：handler 早就在 `src/billing/index.js`，缺的是 **入口采用唯一事实源**；
不能只修用户侧，否则订阅侧支付和 Epay 回调仍是 404。

## 2. 只修缺失的部分

1. `src/index.js`：删除索引本地的 `FIRST_BATCH_BILLING` / `GAP014_BILLING_PATHS`
   两份路径副本，改为
   `import { isFirstBatchBillingPath as isBillingActivationPath } from './billing/activation.js'`
   并在 `handleUser` / `handleOption` 之前用
   `isBillingActivationPath(path, request.method)` 一次分派全部 013a/013b/013c
   路径（注意 gate 参数是 `(path, method)`）。`POST /api/user/topup` 仍留在
   `handleUser`（兑换码），`/api/user/topup/status` 仍由 `gap014.js` 单独分派。
   同步修正了两处已过时的“第三方网关保持 404”注释。
2. `src/billing/activation.js`：`/api/subscription/admin` 精确命中后继续沿用
   `ADMIN_PREFIX`，避免把 `/api/subscription/admin` 本身误判为管理组之外；
   更新文件头注释为完整的 013a/013b/013c 路由说明。
3. `package.json`：`test:unit` 末尾追加
   `test_gap013a_wiring.mjs`、`test_subscription_payment_unit.mjs`、
   `test_subscription_payment.mjs`。
4. `tests/test_gap013a_wiring.mjs`：原第 1 项断言“第三方路由保持 404”，现改为
   逐条断言 013b/013c 的 22 条路径（含订阅侧 pay/notify/return、四类 webhook）
   **不得 404、不得 success**；GET 不带 body；Epay return 使用 `redirect: 'manual'`
   以免跟随到终点误判；重复运行时的兑换码拒绝文案兼容 backtest 已消费种子码
   的情况。未删除任何断言。
5. `src/billing/index.js` + `tests/verify_subscription_payment.mjs` +
   `tests/test_subscription_payment.mjs`：支付套件在 verifier 中暴露一处与
   **GAP-038** 的漂移——Pancake 管理 catalog 从旧 501 stub 变成真实签名 GraphQL
   调用，但 verifier 的 provider stub 没有 `/v1/graphql`，且管理路由没有沿用
   支付通道的 `PANCAKE_API_BASE` 测试覆盖。修复为：管理路由传入
   `baseUrl: env.PANCAKE_API_BASE`（生产未设该变量，行为不变），provider stub
   增加 `/v1/graphql` 响应，套件用 verifier 注入的同一组凭据查询 catalog，
   并把过时的 `success === true` / `status === 501` 断言更新为当前
   `{message:'success', data.stores}` 与“不完整保存被拒绝”的等价断言。
   这是测试夹具/旧断言对齐，不是放宽支付断言，也没有改动其他 GAP 的产品文件。

修复后同一探针：`POST /api/user/pay` 等业务拒绝保持；订阅侧四条 pay 由
404 变为 200 业务拒绝（未配置/参数错误）；`GET /api/subscription/epay/notify`
→ 200 `fail`；`GET /api/subscription/epay/return` → 302；四个 webhook 仍按
签名/配置给出 403、200 `failed` 或 `webhook disabled`，无 404。

## 3. 逐项单测（均单独运行，exit 0）

| 项目 | 命令 | 结果 | 日志 |
| --- | --- | --- | --- |
| 013a + 013b/013c 入口接线 | `BASE=http://127.0.0.1:8872 node tests/test_gap013a_wiring.mjs` | **7/7 passed** | `/tmp/gap013-final-wiring2.log` |
| 订阅/支付单元 | `node tests/test_subscription_payment_unit.mjs` | **35/35 passed** | `/tmp/gap013-final-unit.log` |
| 支付端到端（verifier 自起隔离 wrangler + provider stub） | `SKIP_FULL_BACKTEST=1 RUN_FROM_REPO=1 node tests/verify_subscription_payment.mjs` | **71/71 passed，2 skipped**（无 `PUBLIC_BASE_URL` 时 Epay 绝对回调地址的既定跳过门），exit 0 | `/tmp/gap013-verifier5.log` |

`test_subscription_payment.mjs` 依赖 verifier 注入的 mock provider/签名密钥，
所以通过 `verify_subscription_payment.mjs` 执行；它和另外两项都已写入
`test:unit` 链。完整 `npm run test:unit` 在本机还包含要求外部 `:8787` 实例的
其他 GAP 用例（既有情况，不在本次范围），未改动这些用例。

## 4. 全新 D1 全量回测（隔离 worktree）

- 端口 **8872**，persist 目录 `/tmp/gap013-state-fresh`，inspector 9372；未使用
  或重启其他会话的 wrangler 实例。运行前已停掉本会话自己的 `:8871` dev。
- `.dev.vars`（gitignored，仅隔离 worktree）含
  `GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、
  伪 `GITHUB_CLIENT_SECRET`、`JWT_SECRET=dev-only-insecure-secret-change-me`；
  按本地回测惯例另加 `SSRF_ALLOW_PRIVATE_IP=true`、空 `SSRF_ALLOWED_PORTS`、
  `COOKIE_SECURE=false`。未打印任何真实凭据。
- 全新库：`schema.sql` → 迁移 → `python3 scripts/seed.py --local --reset`。
  仓库实际把 D1 schema 放在根目录 `schema.sql`（不存在 `scripts/schema.sql`），
  故按工作区实际文件执行；三步分别 59 / 46 / 14 条 SQL，全部成功。
- **迁移合并执行（同语义）**：`scripts/migrate.py --local` 会对每条
  TABLE / MIGRATION / INDEX / DATA_MIGRATION 分别冷启动一次 wrangler CLI。
  按既有惯例用 `/tmp/gen-merged-migrate.py` 读取 `migrate.py` 自身常量，并对
  新库做 sqlite introspection，仅生成缺失的 DDL、一次性数据迁移标记和
  abilities 导入，共 46 条语句写入 `/tmp/gap013-migrate-merged.sql`，再用
  **一次** `wrangler d1 execute newapi-db --local --persist-to
  /tmp/gap013-state-fresh --file /tmp/gap013-migrate-merged.sql -y` 执行；
  与逐条执行等价。
- 回测命令：`python3 tests/backtest.py --mode local --base
  http://127.0.0.1:8872 --no-reseed`，**exit 0，`==> 1004/1004 passed`**，
  FAIL 计数 0。日志 `/tmp/gap013-final-backtest.log`。
- 首轮曾得到 902/1004，原因是隔离 `.dev.vars` 缺 SSRF 放行项（回测 mock
  上游端口被拒），补齐配置后从**全新库**重跑得到 1004/1004；不是代码回归。
  回测生成的 `reports/backtest-local.{json,md}` 已从提交中还原，未覆盖主工作树
  或其他会话报告。

## 5. 落地与约束

- 本次仅改：`src/index.js`、`src/billing/activation.js`、`src/billing/index.js`、
  `package.json`、`tests/test_gap013a_wiring.mjs`、
  `tests/test_subscription_payment.mjs`、`tests/verify_subscription_payment.mjs`
  与本报告；未动其他 GAP 文件，未删断言，未合并 main。
- 隔离 worktree 内 `git pull --rebase` 后仅推送上述改动到
  `origin migration/colab-20261126`；提交 SHA 见下。
- 上游路由参照：`router/api-router.go:64,69,89-90,180-187,208-211`
  @ `185e1e5`。

提交（rebase 后）：**见推送记录**。

GAP-013-DONE
