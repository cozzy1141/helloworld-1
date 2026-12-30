# GAP-020 降级项修复报告：接线安全套件（2026-11-29）

## 1. 审计判定与结论

`reports/queue-audit-20261129.md` 将 GAP-020 判为 **MISSING**：`src/index.js` 未见 `withSecurity` / `validateChannelBaseUrl` 引用，`tests/test_security.mjs` 不在 `test:unit`，`reports/iteration-h-gap020-wiring.md` 末行非 DONE。

复核结论：**审计的“接线缺失”是基于旧快照的误判**；入口与渠道 base URL 闸门早已落在当前分支头（`e812c18` 是 HEAD `50b1081` 的祖先）。真正实证缺失的只有两项：`tests/test_security.mjs` 未纳入 `test:unit`，以及 `iteration-h-gap020-wiring.md` 末行未收口。本轮只补这两项，不重复造轮子、不重写审计、不碰并行 GAP-056 的文件。

## 2. 上游对照（QuantumNous/new-api @ `185e1e5`）与复用决策

| 能力 | 上游实证 | 采用 / 不采用 |
| --- | --- | --- |
| CORS | `middleware/cors.go`：`AllowAllOrigins=true` + `AllowCredentials=true` | **不采用上游通配+凭证组合**（会把任意站点变成可信源）；复用仓库已有的 `src/security/cors.js` allowlist，语义取 Cloudflare Workers CORS 示例 / Hono `cors()`：`*` 不与 credentials 共存，`Vary: Origin`。 |
| Cookie | `common/session_cookie.go::InitSessionCookieSettings`：`SESSION_COOKIE_SECURE=true` 必须配 https 的 `SESSION_COOKIE_TRUSTED_URL`，否则启动失败；`service/auth_session.go` 写 `HttpOnly`/`SameSite=Strict`/`Secure=SessionCookieSecure` | **复用** `src/security/cookie.js::resolveSessionCookieSettings` / `hardenSetCookies`（逐项对齐解析规则与 Secure 判定），未另写解析器。 |
| CSRF Origin | `middleware/auth_origin.go::SessionCookieOriginGuard`：仅用于 `/api/user/auth/{refresh,logout}`，secure 关闭时直接放行，开启时要求单一 Origin = 自身或受信 origin，否则 `403 AUTH_ORIGIN_FORBIDDEN`，并注明不得装在 relay 路由 | **复用** `src/security/csrf.js` 的同 envelope 与同源/受信判定；本地按兼容模式覆盖 `/api/`，relay 不校验，保留 curl/SDK 兼容边界。 |
| 请求体 | `common/init.go:192,194`：`MAX_REQUEST_BODY_MB=128`、`ANONYMOUS_REQUEST_BODY_LIMIT_KB=512`；`middleware/request_body_limit.go` **按路由**判匿名，不看认证头 | **复用** `src/security/body_limit.js` 的上游数值与路由白名单；凭证真实性由 `makeAuthenticator()` 用真实 D1/session 查询判定（伪造 `Authorization` 不抬高匿名上限），符合 GAP-020“陷阱”要求。 |
| SSRF | `setting/system_setting/fetch_setting.go`：默认防护开、私网拒、域名/IP 黑名单、端口 80/443/8080/8443、域名启用 IP 过滤；`service/http_client.go:154-160` 明确**不**给 relay/provider base URL 挂 SSRF dialer（运维可控、可合法指向私网） | **复用** `src/security/ssrf.js` 的上述运行期口径；渠道 base URL 闸门比上游更严，但保留 GAP-020 原文验收项（被盗管理员会话可把 `base_url` 指向元数据 IP），并在报告中如实标注该差异。 |
| JS 生态包 | Hono 非本项目的手写 Worker 路由；`ipaddr.js` / `private-ip` 依赖 Node `net/dns`，Workers 不可用且需改 `package.json` | **不采用**；直接复用已有 `src/security/*`，零新依赖。 |

## 3. 逐项实证（当前分支头 `50b1081`）

1. **入口包裹**：`git show HEAD:src/index.js | grep -n ...` → `:152` 导入 `withSecurity/makeAuthenticator/validateChannelBaseUrl`，`:340` 为 `export default withSecurity(worker, { authenticate: makeAuthenticator({ lookupToken: (env, key) => db.getTokenByKey(env.DB, key, env.KV) }) })`，`worker` 的 `fetch` 与 `scheduled` 由 `withSecurity()` 展开保留（`src/security/index.js::withSecurity`）。`wrangler.toml:4` 的 `main = "src/index.js"` 即该导出。**已在位，未重复修改。**
2. **渠道 base URL**：`HEAD:src/index.js:1973`（`relayBaseUrl()`，4 处 relay 调用点）与 `:2010`（`normalizeChannel()` 写库前）均调用 `validateChannelBaseUrl`；`HEAD:src/relay/pipeline.js:27,137` 在每次上游 fetch 前再校验。**已在位，未重复修改。**
3. **测试文件与 `test:unit`**：`tests/test_security.mjs` 在 HEAD 中存在且为 committed；`git show HEAD:package.json | grep -c tests/test_security.mjs` = **0**（实证缺失）。本轮在 `test:unit` 末尾追加 `&& node tests/test_security.mjs`，复核值 = **1**。`tests/test_gap020_security.mjs` 未作为本轮证据，也未修改。
4. **测试通过**：`node tests/test_security.mjs` → **297 passed, 0 failed**（exit 0）。
5. **报告末行**：`git show HEAD:reports/iteration-h-gap020-wiring.md | tail -1` = `- 未改任何已有文件；未 commit。`；本轮追加 §9 后末行 = `GAP-020-DONE`。

## 4. 实际修改

- `package.json`：`test:unit` 末尾追加 `node tests/test_security.mjs`（唯一功能性改动）。
- `reports/iteration-h-gap020-wiring.md`：追加 §9 复核记录，末行改为 `GAP-020-DONE`（保留原文 §1–§8）。
- `reports/iteration-020-remediation.md`：本报告（新增）。
- 未改 `src/index.js`、`src/security/*`、`src/relay/pipeline.js`（已验证在位）；未改 GAP-056 的 `src/quota_data.js`、`src/backup.js`、`src/ops_metrics.js`、`tests/test_gap056_data_ops.mjs` 等并行会话文件；共享工作区的未提交改动未被带入隔离 worktree，也未被覆盖。

## 5. 单测结果

| 项目 | 命令（在隔离 worktree `/tmp/gap020-remediation-wt`） | 结果 |
| --- | --- | --- |
| 安全套件（本项对应单测） | `node tests/test_security.mjs`（在 `50b1081` 与每次 rebase 后的最终代码上各跑一次） | **297 passed / 0 failed**，exit 0 |
| `test:unit` 新增项之前的套件（rebase 后代码） | `BASE=http://127.0.0.1:8984 npm run test:unit` | 61 个套件汇总为 `passed, 0 failed`，无安全相关失败 |
| 全链路 `npm run test:unit` | 同上 | 唯一失败在 `tests/test_gap029_2fa_admin.mjs`：`after disable: issued v2 sessions are revoked and same-second v1 cookies are stale` 的 1 条时序断言（18 passed / 1 failed，单独重跑同样失败）。该断言属 GAP-029 既存的前置问题，与 `package.json` 追加测试项无关，本轮不碰。rebase 前在 `50b1081` 上链子更早被 `test_gap034_token.mjs` 阻塞（当时 HEAD 缺 GAP-052 的 `tokenAutoGroups` import，rebase 后已由并行会话提交补齐）。新增的 `test_security.mjs` 位于链尾，单独运行全绿。 |

## 6. 隔离 fresh-D1 全量回测

- 隔离 worktree：`git worktree add -b gap020-remediation /tmp/gap020-remediation-wt HEAD`，全新 `.wrangler/state`，`node_modules` 用符号链接；`reports/backtest-local.*` 只在隔离副本生成并已还原，不带入提交。
- `.dev.vars` 键（值未打印）：`GITHUB_CLIENT_ID`、`GITHUB_CLIENT_SECRET`、`GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、`JWT_SECRET`（与回测 oracle 默认一致）、`SSRF_ALLOW_PRIVATE_IP=true`、`SSRF_ALLOWED_PORTS=`（空）、`COOKIE_SECURE=false`。
- 全新 D1：`wrangler d1 execute newapi-db --local --file schema.sql -y` → `python3 scripts/seed.py --local --reset`（中间按惯例把 `scripts/migrate.py` 的 10 条 `TABLES`、31 条 `INDEXES`、1 条 `DATA_MIGRATIONS`（`migration:redemption_status_v3`）及其标记、ability 导入标记合并成一次 `--file /tmp/gap020-merged-migrate.sql` 执行，共 46 条。先用 SQLite `PRAGMA table_info` 核对 57 条 `MIGRATIONS`：56 列已由全新 schema.sql 提供，唯一需要补的 `task.poll_failures` 以一条 `ALTER TABLE` 放进同一文件；执行后复查无缺失列——与 `python3 scripts/migrate.py --local` 同语义，避免上百次 wrangler 冷启动）。
- 服务：`wrangler dev --local --ip 127.0.0.1 --port 8983`（`50b1081` 首轮）/ `8985`（第一次 rebase 后）/ `8986`（含并行会话的 GAP-013/014/032/033 提交）/ `8987`（最终 rebase 后）；独立端口，未使用/干扰 8787 或其他会话实例。单测连跑使用 8984，跑完后已重新 `--reset` 播种再回测。
- 命令：`python3 tests/backtest.py --mode local --base http://127.0.0.1:8987 --no-reseed`（前三轮为 8983 / 8985 / 8986）
- 结果：四轮均为 **1004/1004 passed，0 failed，0 skipped**，exit 0；零 FAIL 行、零新增回归。失败项分类：无。

## 7. 落地

- 在隔离 worktree 中提交（仅本报告、`package.json`、`iteration-h-gap020-wiring.md`），随后 `git fetch origin && git pull --rebase origin migration/colab-20261126`，只处理自己区域的冲突，最后推送到 `migration/colab-20261126`；不合并 main。提交 SHA 见最终消息 / `git log`。

GAP-020-DONE
