# newapi · JWT_SECRET 接线断点修复 + commit 标记核查路由确认（20261213）

- 分支：`fix/newapi-jwt-secret-wiring-20261213`（基线 `beta = main = 482e6e25fd7b189a955a95455a00fcb4918d51f5`）
- 标记：`NEWAPI-JWT-WIRING-20261213-DONE`
- 范围：只做「接线」——变量名、secret-vs-var、非空守卫、commit 变量名三层一致 + 可执行断言。
  **未生成/轮换/读取/打印任何密钥值，未改动 cnb-keys 仓库，未合并到 beta。**

## 0. 结论（三句话）

1. 密钥仓库侧已经不是缺口：`JWT_SECRET` / `ADMIN_PASSWORD` / `LOG_QUERY_KEY` 于 2026-12-11 22:23 写入
   `cnb-keys/envs.yaml`，`imports` 透传的自遮蔽 bug 已在 66f0d27 修掉。所以之前「停在 JWT_SECRET 守卫」
   不能再用「secret 不存在」解释。
2. **真正的接线断点在运行时**：11 处消费方直接写 `env.JWT_SECRET || 'dev-only-insecure-secret-change-me'`
   （2 处是 `|| ''`）。注入失败时 Worker 不会报错、不会 5xx、日志干净，只是**用公开仓库里的字面量签名会话**——
   这类故障在 /api/status、登录、回测里全都「看起来正常」，正是排查一直悬空的原因。
3. 线上 commit 标记缺失不是「注入名字写错」，而是**现网跑的 bundle 早于 build_info 落地**：`buildCommit()`
   永远返回字符串（无变量时 `'unknown'`），线上 `/api/status` 里连 `commit` 键都没有 ⇒ 部署没落地。

## 1. 断点表（file:line，基线 482e6e2）

| # | 层 | 现状证据 | 判定 | 处理 |
|---|---|---|---|---|
| 1 | 密钥仓库 → pipeline | `.cnb.yml:2-3` `imports: .../cnb-keys/-/blob/main/envs.yaml`；`KEY: $KEY` 自遮蔽已删（66f0d27） | **已通**（无 CNB 运行凭据，无法在沙箱内实跑 pipeline 验证） | 不改 .cnb.yml 的 env；只更新过期注释 |
| 2 | 部署前置守卫 | 旧 `scripts/deploy.sh:9` `: "${JWT_SECRET:?...}"`：能拦空串，但一次性、消息含糊、不拦纯空白、不可单测 | 弱守卫 | 抽成 `scripts/deploy_preflight.sh`（逐变量 + 拒绝纯空白 + 绝不回显值），deploy.sh 第一行调用 |
| 3 | 部署 → Worker secret | `scripts/deploy.sh:19-23` 幂等 `wrangler secret put JWT_SECRET`（已存在则跳过，避免轮换导致会话抖动） | **正确** | 新增断言：`JWT_SECRET` 不得出现在 `wrangler.toml [vars]`（必须 secret，不能明文 var） |
| 4 | **运行时守卫（真断点）** | 11 处静默兜底：`src/auth/session.js:32`、`src/billing/index.js:265`、`src/tasks/artifact_access.js:25`、`src/auth/oauth_supplement.js:198`、`src/auth/passkey.js:274`、`src/auth/step_up.js:84`、`src/token_gap034.js:60`、`src/index.js:809`、`src/user_sessions.js:34`、`src/auth/passkey_http.js:188`、`src/option_passkey_write.js:34` | **断裂**：缺 secret 时零报错、零告警，用公开字面量签名（任何人可伪造会话） | 收敛到 `src/jwt_secret.js`；生产（`ENVIRONMENT=production`）缺失/空/纯空白 → **fail closed 抛错**；本地 dev/单测保留原兜底 |
| 5 | commit 变量名一致性 | `src/build_info.js` `COMMIT_ENV='NEWAPI_COMMIT_SHA'` ← `src/index.js:1156` `commit: buildCommit(env)` ← `scripts/deploy.sh` `--var NEWAPI_COMMIT_SHA:"$COMMIT_SHA"` ← `.cnb.yml` deploy stage `export NEWAPI_COMMIT_SHA=$(git rev-parse HEAD)` | **名字一致，无断点** | 新增断言把三处名字钉死，防漂移 |
| 6 | 部署后核查 | 旧 `scripts/verify_online.sh` 直接跑回测，不校验线上是不是这次代码 | **缺**（部署没落地也能「回测通过」） | 回测前断言 `/api/status.data.commit`：非 `unknown`、且等于期望 commit（最多重试 6×8s 等边缘传播） |

## 2. 线上 commit 标记：正确的核查路由与实测

**正确核查地址：`https://newapi.stickland.top/api/status`**（依据链，全部 file:line）：

- `wrangler.toml` `main = "src/index.js"`（Worker 入口）+ `name = "newapi"`；
- 路由：`src/index.js:573` `if (path === '/api/status') return handleStatus(request, env);`
- 字段：`src/index.js:1156` `commit: buildCommit(env)`；
- 取值：`src/build_info.js` `buildCommit(env)` 读 `env.NEWAPI_COMMIT_SHA`，trim 后 64 字符上限，取不到则 `'unknown'`；
- 注入：`.cnb.yml` deploy stage `export NEWAPI_COMMIT_SHA="$(git rev-parse HEAD)"` → `scripts/deploy.sh` `npx wrangler deploy --var NEWAPI_COMMIT_SHA:"$COMMIT_SHA"`。

`gptload.stickland.top` 是另一个站点：`/api/status` 返回 `ROUTE_NOT_FOUND`（HTTP 404）是**正常现象**，
不能作为「部署缺失」的证据——之前那条线索作废。

实测（2026-12-13T02:06:26Z，`curl https://newapi.stickland.top/api/status`）：

```json
{"success":true,"data":{"status":"ok","version":"1.41.0-cloudflare","engine":"cloudflare-workers",
 "users":244,"models":40,"time":1797127587,"log_export_enabled":true,"log_max_range_days":365}}
```

- 有 `users:244` ⇒ 是真部署，不是占位；
- **没有 `commit` 键**（不是 `unknown`）。因为 `buildCommit()` 永远返回字符串，缺键只能说明**线上 bundle 早于
  build_info 落地**，即 2026-12-12 的 version-marker 改动从未真正部署成功——故障在「部署没落地」，
  不在「commit 变量名写错」。
- 因此本次不猜、不改 commit 变量名，而是把核查固化成部署闸门：`scripts/verify_online.sh` 现在先核 commit 再回测，
  下次部署若没落地会**立刻红**，并把 `data.commit` 打到日志里。

## 3. 修复内容（只动接线，不动密钥值）

新增
- `src/jwt_secret.js`：唯一来源。`SECRET_ENV='JWT_SECRET'`、`ENVIRONMENT='production'` 判定、
  `hasJwtSecret()`、`jwtSecret(env)`（生产缺失 → 抛错；dev 保留 `DEV_FALLBACK_SECRET`）、
  `tokenKeySecret(env)`（`TOKEN_KEY_SECRET` 覆盖，但覆盖为空时不放行）。
- `scripts/deploy_preflight.sh`：断言 `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` / `JWT_SECRET`
  已注入且非空（纯空白算空），并断言 `wrangler.toml` 没把 `JWT_SECRET` 写成明文 var。**只打印变量名，不打印值。**
- `tests/test_jwt_secret_wiring.mjs`：18 条断言（见 §4）。

修改
- 11 处消费方改用 `jwtSecret(env)` / `tokenKeySecret(env)`（上表 #4 的 file:line 全部覆盖），
  `src/` 内已不存在任何 `JWT_SECRET || '<字面量>'` 兜底。
- `scripts/deploy.sh`：前置守卫改调 `deploy_preflight.sh`（行为更严：多拦纯空白 + 明文 var）。
- `scripts/verify_online.sh`：回测前新增 `/api/status` commit 标记闸门（`EXPECTED_COMMIT` =
  `NEWAPI_COMMIT_SHA` → 当前检出 commit → 只要求非 `unknown`）。
- `.cnb.yml`：删掉「JWT_SECRET/ADMIN_PASSWORD 尚无」的过期结论，改为「已于 2026-12-11 入密钥仓库」+
  说明守卫位置与失败归因方法；本地回测 stage 增加 `--var ENVIRONMENT:local`
  （`wrangler dev` 会继承 wrangler.toml 的 `ENVIRONMENT=production`，本地必须显式降级，否则 dev 兜底永远走不到）。
- `.github/workflows/deploy.yml`：同款 `--var ENVIRONMENT:local`；线上回测步骤传入 `NEWAPI_COMMIT_SHA: ${{ github.sha }}`。
- `package.json`：`test:unit` 链入 `tests/test_jwt_secret_wiring.mjs`。

## 4. 测试与实测结果

`npm run test:unit`（全部套件，串行）：**exit 0**。

新增 `tests/test_jwt_secret_wiring.mjs`（18/18 PASS）覆盖四类断言：

- 运行时：有 secret 放行；生产缺失/空串/纯空白 `jwtSecret()` 抛错；dev 仍走 `dev-only-...` 兜底；
  `TOKEN_KEY_SECRET` 覆盖为空时不放行；`signSid`/`verifySid` 在无 secret 的生产环境分别抛错/拒绝。
- 部署守卫：三变量齐全 → exit 0 且**输出不含任何值**；`JWT_SECRET` 缺失/空/纯空白 → 非 0 且只提变量名；
  `CLOUDFLARE_*` 缺失 → 非 0。
- 流水线接线：`.cnb.yml` 有 keys 仓库 imports 且 4 个触发入口都复用锚点；无 `KEY: $KEY` 自遮蔽回归；
  deploy stage 传 commit 并调 deploy.sh；deploy.sh 调 preflight 且用 `wrangler secret put JWT_SECRET`；
  `JWT_SECRET` 不在 `[vars]`；`NEWAPI_COMMIT_SHA` 在 deploy.sh / build_info.js / .cnb.yml / GH workflow 四处同名；
  `/api/status` 的 commit 取自 `buildCommit(env)`；verify_online 先核 commit 再回测；两处本地启动都带 `ENVIRONMENT:local`。

端到端实测（本机 `wrangler dev --local`，D1 本地库，非生产、无任何真实凭据）：

| 场景 | 结果 |
|---|---|
| `ENVIRONMENT=local`（本地回测配置）+ 无 JWT_SECRET，`tests/backtest.py --mode local` | **1005/1005 passed**（dev 兜底仍然可用，本地不受影响） |
| `ENVIRONMENT=production` + 无 JWT_SECRET，`POST /api/user/login` | `HTTP 500`，`"error":"JWT_SECRET is missing or blank in a production deployment; refusing to fall back to the built-in dev secret"` |
| `ENVIRONMENT=production` + 无 JWT_SECRET，`GET /api/status` | `200`（探活不受影响，fail closed 只作用于签名路径） |
| `ENVIRONMENT=production` + 有 JWT_SECRET，`POST /api/user/login` → `GET /api/user/self`（带 Set-Cookie） | `200` → `200`（会话签名/验签走 `env.JWT_SECRET`） |
| `npx wrangler deploy --dry-run --outdir /tmp/...` | 成功；`ENVIRONMENT ("production")` 来自 `[vars]`，**JWT_SECRET 不出现在 env 清单**（证明它是 secret，不是 var） |

## 5. 复验方法（下个 pipeline 运行后）

1. CNB 运行日志搜 `deploy preflight:`：三行齐全 = imports 透传成功；出现
   `deploy preflight: 环境变量 JWT_SECRET 未注入或为空` = imports 断在 CNB 平台侧。
2. 平台侧断开的处理边界：修改 `cnb-keys` 仓库或 CNB 平台密钥配置属**凭据类变更**，本 lane 不执行、不绕过
   （不加无条件放行、不留硬编码占位 secret）——按凭据类上报。
3. 部署成功后：`curl https://newapi.stickland.top/api/status | grep -o '"commit":"[^"]*"'` 应输出
   本次 commit；`scripts/verify_online.sh` 已把这一步做成闸门。

## 6. 凭据与隔离合规

- 全程未读取、未打印、未改动任何密钥值；报告/提交/日志里只有变量名与本文件内的假值（`test-only-...`）。
- 未修改 `cnb-keys` 仓库；未触碰 CNB 平台密钥配置。
- 隔离：克隆在 `/work/newapi-jwt-203db45a`，临时文件在 `/tmp/lane-jwt-203db45a/`；
  克隆使用暂存凭据 `git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials'`，
  带 `--filter=blob:none --no-checkout`，无匿名克隆、无 `--unshallow`。
- 只推送 `fix/newapi-jwt-secret-wiring-20261213`，**未合并 beta/main**（合并 lane 负责）。
