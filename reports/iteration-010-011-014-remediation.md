# GAP-010 / GAP-011 / GAP-014 — P0 降级项修复报告

- 日期：2026-11-29
- 分支：`migration/colab-20261126`（隔离 worktree `/tmp/gap-p0-wt`，基线
  `b7846d2bb47d2b142b8a062b142810bdadcac5ff`，即含 `reports/queue-audit-20261129.md`
  的分支头）
- 上游基线：`QuantumNous/new-api@185e1e51a0110b09098f466cebbdf4633cea2855`
  （独立 fetch 到 `/tmp/gap014-upstream` 后逐文件对照）
- 工作区步骤 0：主工作树 `/work/newapi` 有 `.git`、`wrangler.toml`、根目录
  `schema.sql`（仓库的 `scripts/migrate.py`/`scripts/seed.py` 均从仓库根目录读取
  `schema.sql`；不存在 `scripts/schema.sql`，无需 clone）。
- 范围：只改 `package.json`、`src/index.js`、`tests/test_gap014_topup.mjs` 和本报告；
  没有改其他 GAP 的文件，没有删断言，没有改 `main`。

## 0. 审计判定与实证方法

`reports/queue-audit-20261129.md` 第 1/2 节把三项判为 PARTIAL：

| 项 | 审计理由 | 本次实证结论 |
| --- | --- | --- |
| GAP-010 | 实现已接入 `src/index.js`；`tests/test_gap010_responses_ws.mjs` 不在 `test:unit` | 属实：接线已在位，缺的是 CI 入口 |
| GAP-011 | 实现已接入 `src/index.js`；`tests/test_playground.mjs` 不在 `test:unit` | 属实：接线已在位，缺的是 CI 入口 |
| GAP-014 | 支付逻辑在 `src/billing/*`，但 `src/index.js` 只放行首批量；`tests/test_gap014_topup.mjs` 不在 `test:unit` | 属实：三项中唯一真正缺接线的项；另两个测试也不在入口 |

实证手段：按上游 commit 核对路由/controller；在分支头 `git grep` 查 import 与
dispatch；查 `package.json` 的 `test:unit`；逐项运行单测；修完后在隔离 worktree
用全新 D1 跑全量回测，并用 `wrangler dev` 对关键路由做 HTTP 探测（见 §4）。

## 1. GAP-010 · `/v1/responses` WebSocket

- **上游对应**：`router/relay-router.go` 的 `relayV1Router.GET("/responses",
  controller.ResponsesWebSocket)`；`controller/responses_websocket.go` 在握手后
  才通过内部 runner 对每个 `response.create` 跑普通 TokenAuth +
  ModelRequestRateLimit；`relay/responses_websocket.go` 负责 wsManager 与事件。
- **分支头实证（DONE 声明并非空话）**：
  - `src/index.js` 导入 `handleResponsesUpgrade`/`isResponsesWebSocketUpgrade`；
    `routeRequest()` 在 GAP-003 任务协议路由之前认领 `GET /v1/responses`；
    `handleV1()` 中另有 `handleResponsesUpgrade(...)` 分派（首个 create 才选渠道/计费）。
  - `src/responses_ws.js` 存在且实现握手、stream 关联、取消、终态结算与跨 wire 转换。
  - `tests/test_gap010_responses_ws.mjs` 存在，分支头运行 **23 passed / 0 failed**。
  - 审计指出的真实缺口：`package.json::test:unit` 没有这条命令。
- **修了什么**：只在 `test:unit` 的 `test_realtime_ws_gap009.mjs` 后加入
  `node tests/test_gap010_responses_ws.mjs`；未动 WS 实现。
- **单测**：修复后 `node tests/test_gap010_responses_ws.mjs` → 23/23；`npm run test:unit`
  的 GAP-010 段可达。
- **回测**：修复后的第一次 fresh-D1 全量回测 **1004/1004**（退出码 0），
  无新增失败；详见 §4。
- **运行时探测**：`GET /v1/responses`（无升级头、无 key）返回 401 而不是任务路由的
  405/404，说明请求已进入 `handleV1` 的 responses 分派；非升级 GET 的 426 与
  升级握手行为由 23 条单测覆盖。

## 2. GAP-011 · `/pg/chat/completions` Playground

- **上游对应**：`router/relay-router.go` 的 `/pg` 组（`SystemPerformanceCheck` +
  `UserAuth` + `Distribute`，**不挂** `ModelRequestRateLimit`）；
  `controller/playground.go` 拒绝 access token、以登录用户构造虚拟 token 后调用
  `Relay`。
- **分支头实证**：
  - `src/index.js` 导入 `{ handlePlaygroundRequest, PLAYGROUND_PATH }`，
    `routeRequest()` 有 `if (path === PLAYGROUND_PATH)` 分派；`handleV1()` 的
    `isRelayPost && !authOverride` 保持 `/pg` 跳过模型请求限流。
  - `src/playground.js` 实现会话鉴权/PAT 拒绝/虚拟 token/校验，前端页面与路由已提交。
  - `tests/test_playground.mjs` 存在且含静态接线断言，分支头运行 **18/18**。
  - 审计指出的真实缺口：`test:unit` 没有这条命令。
- **修了什么**：只在 `test:unit` 中加入 `node tests/test_playground.mjs`。
- **单测**：修复后 18/18。
- **回测**：修复后的第二次 fresh-D1 全量回测 **1004/1004**。
- **运行时探测**：`POST /pg/chat/completions` 无会话返回 401（OpenAI 形状），
  证明路由可达；虚拟 token 与计费链路由单测 + 回测既有 `/v1` 回归共同覆盖。

## 3. GAP-014 · 在线充值（Epay / Stripe / Creem / Waffo / Pancake）

- **上游对应**：`router/api-router.go` 的 `/api/user/pay`、`/api/user/epay/notify`
  （GET+POST）、`/api/user/{stripe,creem,waffo,waffo-pancake}/pay|amount`、
  `/api/user/amount`、四个匿名 webhook，以及 `controller/topup*.go` 的签名校验、
  `trade_no` 幂等和钱包上限校验。
- **审计判定实证（修复前）**：
  - `wrangler.toml` 的 `main = "src/index.js"`；`src/billing/verify/gap014_worker.js`
    和 `src/billing/verify/worker.js` 只是测试用 verifier 入口，生产从不引用。
  - `src/index.js` 的 `FIRST_BATCH_BILLING` 只放行 plans/self/amount 等首批路径，
    `POST /api/user/pay`、notify、四个 webhook 在 prod 落到 404；
    `handleBilling` 对这些路径的实现其实已经写好（GAP-013bc 复用）。
  - `src/billing/payment/gap014.js` 的 `handleTopUpStatusRequest` 只被 verifier 挂载。
  - `tests/test_gap014_topup.mjs` 存在且分支头运行 **25/25**，但不在 `test:unit`。
  - 因此迭代报告末尾的 `GAP-014-DONE` 与入口不一致：实现写了，生产没挂载。
- **修了什么**（只接线，不重写支付逻辑）：
  1. `src/index.js` 导入 `TOPUP_STATUS_PATH`/`handleTopUpStatusRequest`，
     在 `routeRequest()` 中把 `GET /api/user/topup/status` 交给 gap014 模块；
  2. 新增 `GAP014_BILLING_PATHS` + `isGap014BillingPath()`，把上游 top-up 的
     pay/notify/amount/webhook 路径交给已有 `handleBilling`（含五家网关验签、
     `trade_no` CAS 幂等、额度上限）；`waffo-pancake/webhook/:env` 按前缀匹配；
     不改 `FIRST_BATCH_BILLING`、不改 GAP-013 的订阅路径；
  3. `tests/test_gap014_topup.mjs` 增加一条**新增**断言，读取 `src/index.js`
     验证 import、status 分派、路径集合和 webhook 前缀确已挂载（原有 25 条断言全保留）；
  4. `package.json::test:unit` 加入 `node tests/test_gap014_topup.mjs`。
- **单测**：`node tests/test_gap014_topup.mjs` → **26 passed / 0 failed**
  （其中 26 为新增接线断言）；`node --check src/index.js` 通过。
- **回测**：修复后的第三次 fresh-D1 全量回测 **1004/1004**。
- **运行时探测**：`GET /api/user/topup/status?trade_no=NOPE`（无会话）→ 401；
  `POST /api/user/pay`（无会话）→ 401；`POST /api/stripe/webhook`（未签名）→ 403；
  `POST /api/waffo-pancake/webhook/test`（未签名）→ 403。修复前这些路径为 404，
  现在均进入真实 handler 并被鉴权/验签拒绝，证明挂载可达且失败闭合。

## 4. 单测与隔离全量回测（逐项）

每项修复后单独起全新 D1 跑一次，命令与结果：

| 修复项 | 单测 | 回测端口 | 结果 | 回测日志 |
| --- | --- | --- | --- | --- |
| GAP-010 | 23/23 | 8851 | **1004/1004**，exit 0 | `/tmp/gap-p0-010-backtest.log` |
| GAP-011 | 18/18 | 8852 | **1004/1004**，exit 0 | `/tmp/gap-p0-011-backtest.log` |
| GAP-014 | 26/26 | 8853 | **1004/1004**，exit 0 | `/tmp/gap-p0-014-backtest.log` |
| rebase 到 `62ec4b7` 后的最终组合 | 23/23 + 18/18 + 26/26 | 8855 | **1004/1004**，exit 0 | `/tmp/gap-p0-final-backtest.log` |

`npm run test:unit` 整链在本机还包含 `tests/test_gap023_pat_wiring.mjs`，它要求
外部在 `127.0.0.1:8787` 起了 wrangler 实例，未起时以 `ECONNREFUSED` 退出；这是
其他 GAP 的既有用例，不在本次范围，未改动。本次三项单测逐条运行均为全绿。

回测命令：`python3 tests/backtest.py --mode local --base http://127.0.0.1:<port>
--no-reseed`；三次均输出 `==> 1004/1004 passed`，FAIL 计数 0。无新回归，也没有
需要归因的失败（基线本身就是全绿）。

隔离方法（每次完全相同）：

1. 从分支头建 detached 之后的功能分支 worktree `/tmp/gap-p0-wt`，`node_modules`
   用 symlink 指向主工作树（新 clone 未安装依赖时的惯例）。
2. `rm -rf .wrangler` 后全新 D1：`wrangler d1 execute newapi-db --local --file
   schema.sql -y` → 迁移 → `python3 scripts/seed.py --local --reset`。
3. **迁移合并执行（同语义）**：`scripts/migrate.py --local` 会对每个 TABLE/MIGRATION/
   INDEX/DATA_MIGRATION 单独调用一次 wrangler CLI，冷启动极慢。按惯例用
   `/tmp/gen-merged-migrate.py` 读取 `migrate.py` 自身的常量并对新库做 sqlite
   introspection，生成等价 SQL（只含缺失的 DDL、一次性数据迁移标记和 abilities 导入），
   再用**一次** `wrangler d1 execute newapi-db --local --file <merged.sql> -y` 执行；
   生成的 SQL 已逐次留在 `/tmp/gap-p0-0{10,11,14}-migrate.sql`。
4. `.dev.vars`（仅位于隔离 worktree，gitignore）含
   `GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、
   伪 `GITHUB_CLIENT_SECRET` 与 `JWT_SECRET=dev-only-insecure-secret-change-me`。
5. `wrangler dev --local --ip 127.0.0.1 --port <上表端口>`，不使用/不重启其他会话
   的实例；回测产生的 `reports/backtest-local.*` 已复制到 `/tmp/gap-p0-*` 后还原，
   没有覆盖主工作树或其他会话的报告。

## 5. 落地与约束

- 修复提交（rebase 前 → rebase 后）：
  - GAP-010 test:unit：`54c31d1` → `bd236d0`；
  - GAP-011 test:unit：`c226107` → `6912ff3`；
  - GAP-014 接线 + 断言 + test:unit：`67263b4` → `a836fcf`；
  - 本报告提交为本次推送的最后一个提交（SHA 见任务的落地输出）。
- 推送前在隔离 worktree 执行 `git pull --rebase`：远端已从 `b7846d2` 前进到
  `62ec4b7`（并行会话的 GAP-027/GAP-023 提交）。三处冲突都在 `package.json`
  的同一行 `test:unit`；每次以远端行保留并行会话新增的 `test_gap027_auth_supplement`、
  `test_gap028_rate_limits` 等条目，再只插入本项的一条测试命令，未覆盖他人改动。
  `src/index.js` 由 rebase 自动合并，合并后重新核对 GAP-010/011/014 分派并
  跑过三项单测与最终全量回测。主工作树中其他会话的未提交 public 文件从未暂存。
- 没有提交密钥、没有碰 `main`、没有改其他 GAP 的代码/报告。

GAP-010-011-014-REMEDIATION-DONE
