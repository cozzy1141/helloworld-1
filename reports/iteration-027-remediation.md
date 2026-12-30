# GAP-027 降级项修复（P1）：审计、补齐与回测

## 1. 审计判定（队列状态已过时，不重做已落地实现）

`reports/upstream-gap-queue.md` 仍把 **GAP-027（多 OAuth / 邮箱绑定 / 自定义 Provider / 登录辅助）** 列为 MISSING。以当前迁移分支实证为准：在干净的 `migration/colab-20261126` clone（HEAD `dd23116`）上，提交 `2ad8178 feat(gap027): unified OAuth, custom providers, bindings and login helpers` 已经落地：

- `src/auth/oauth_supplement.js`：`POST /api/oauth/state`、`GET /api/oauth/:provider` 统一回调、bind / custom provider / 邮箱绑定 / WeChat / Telegram / `login/verify` 等辅助路由；
- `src/auth/step_up.js`、`src/auth/password_encryption.js`；
- `tests/test_gap027_auth_supplement.mjs`（12 项，已在 `package.json` 的 `test:unit` 清单中）；
- `reports/iteration-027-auth-supplement.md`（含采用/不采用判定与 1004/1004 回测记录）。

因此本轮**不重写**已落地模块，只针对上游对照发现的残留接线缺口做最小修复。

## 2. 上游实证对照（`QuantumNous/new-api @185e1e5`）

`router/api-router.go` 中可逐条核对：

| 上游路由 | 位置 | 本地现状 |
| --- | --- | --- |
| `POST /api/oauth/state` | `api-router.go:50` | 已有（flow token 签发） |
| `POST /api/oauth/email/bind/{start,resend,bind}` | `api-router.go:51-53` | 已有 |
| WeChat `/oauth/wechat`、`/oauth/wechat/bind`；Telegram `login` / `bind/start` / `bind/:flow_token` | `api-router.go:56-59` | 已有 |
| `GET /api/oauth/:provider`（统一 GitHub / Discord / OIDC / LinuxDO / Telegram） | `api-router.go:61` | 已有，但 **GitHub 分支有缺口**（见下） |
| `GET /api/user/login/encryption-key`、`POST /api/user/login/verify` | `api-router.go:80`、user 路由 | 已有 |
| root-only `/api/custom-oauth-provider/{discovery,CRUD}` | `api-router.go:237-245` | 已有 |
| 用户/管理员 OAuth 绑定管理 `GET/DELETE /oauth/bindings...` | `api-router.go:148-162` | 已有 |

### 采用 / 不采用

- **采用**：上游的状态令牌（一次性 flow）、统一 provider 回调、custom provider 发现与 root-only CRUD、绑定管理、`login/verify` 语义；这些在 `2ad8178` 中已按上游 wire 落地，本轮保留。
- **不采用**：上游依赖 Redis 的 `UserCriticalRateLimit` / `EmailVerificationRateLimit` 与完整 `x-security-proof` 强校验。沿用上一轮判定：本地以 `verification_codes` 的 60s/10 次节流、既存会话与权限门实现，避免改变既有 1004 条回测的鉴权序列。
- **本轮新增判定**：GitHub **login** 继续交给 legacy HMAC 回调（保留已被回测覆盖的 wire）；只有 `POST /api/oauth/state` 签发的 GitHub **bind / verify** flow 进入统一回调。

## 3. 本轮修复的实证缺口

`POST /api/oauth/state` 可以为 `provider: "github"`、`intent: "bind"` 签发一次性 flow token，但原 `GET /api/oauth/:provider` 把所有 `github` 请求无差别返回 `null`，交给 legacy GitHub-only handler；legacy handler 只处理自身 HMAC `state`，因此这些 flow token **没有任何消费者**。这是队列标为 MISSING 时残留的真实接线缺陷。

修改（代码提交 `e60b873`，rebase 前为 `5383ac8`）：

- `src/auth/oauth_supplement.js`：`GET /api/oauth/:provider` 纳入 `github`，先 `peekFlow(state)`：
  - scope 为 `github` 且 payload `intent !== 'login'` → 进入统一 callback（消费 flow、完成绑定/校验）；
  - 其余（含 legacy login、无 flow）→ 返回 `null`，继续由旧 handler 处理，HMAC 回调行为不变。
- `tests/test_gap027_auth_supplement.mjs` 新增断言：
  - 不支持的 intent 被拒绝；
  - GitHub bind 从 `POST /api/oauth/state` 到统一 callback 的完整链路、一次性 token 重放失败；
  - legacy GitHub login 仍可用；
  - 管理员解绑 custom provider 的审计记录。

只改自己的代码与测试区域；rebase 到 `6ebf3c3`（并行合入的 GAP-011/013/032-033）时无冲突。

## 4. 单测结果

| 命令 | 结果 |
| --- | --- |
| `node tests/test_gap027_auth_supplement.mjs` | **12 passed, 0 failed**（含本轮 4 项新增断言） |
| `python3 tests/test_gap057_route_diff.py` | **6 tests OK** |

两项均已在 `package.json` 的 `test:unit` 清单中（gap027 单测由 `2ad8178` 加入；route-diff 亦在链内）。裸环境下整链 `npm run test:unit` 会先跑到 `tests/test_gap023_pat_wiring.mjs`，因该 E2E 前置要求 `127.0.0.1:8787` 有 Worker 而报 `ECONNREFUSED`；这是既有的环境前置条件，发生在 gap027 项之前，与本轮改动无关，故按项运行本轮相关单测并全部取绿。

## 5. fresh-D1 全量回测（隔离 worktree）

- worktree：`/work/gap027-backtest`（修复提交 `5383ac8`）与最终 rebase 头 `/work/gap027-landing`（`e60b873`）；两者 `node_modules` 均软链 `/work/newapi/node_modules`，不提交。
- 全新库流程：`rm -rf .wrangler` → `wrangler d1 execute newapi-db --local --file schema.sql` → `scripts/migrate.py` 的 `TABLES / MIGRATIONS / INDEXES / DATA_MIGRATIONS / ABILITY_IMPORT_MARKER` **同一语义合并为 46 个 SQL 批次**用一次 `--file` 执行（wrangler 每次冷启动约 15s，合并只为提速，结果与逐步执行一致；`task.poll_failures`、索引与 `migration:*` 标记均已核验）→ `python3 scripts/seed.py --local --reset`。
- `.dev.vars`：`GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`，以及 GAP-020 回测所需 `SSRF_ALLOW_PRIVATE_IP=true`、`SSRF_ALLOWED_PORTS=`（空=不限端口）、`COOKIE_SECURE=false`；空 `JWT_SECRET`。未写入任何真实凭据。
- 首轮（端口 9037，漏配 SSRF 开关）：902/1004，99 项失败全部由 mock 上游 `base_url rejected: port … is not allowed` 级联而来，属配置问题而非代码回归；删库重建并补齐开关后重跑。
- 最终回测：`python3 tests/backtest.py --mode local --base http://127.0.0.1:9057 --no-reseed`（端口 9057 / inspector 9058，rebase 后代码 `e60b873`，全新 D1）→ **1004/1004 passed，0 failed，0 skipped**。回测生成的 `reports/backtest-local.*` 只留在隔离 worktree，提交前已从工作区还原，未混入推送。

## 6. 落地方式

- 在隔离 worktree `/work/gap027-landing` 执行 `git pull --rebase origin migration/colab-20261126`，干净 rebase 到 `6ebf3c3`，仅保留本轮自己的改动；**未合并 main**，未触碰其他会话的区域。
- 推送目标：`migration/colab-20261126`；最终提交 SHA 见会话回复。
- 未提交 `.dev.vars`、`.wrangler`、`node_modules` 或任何真实密钥。

GAP-027-DONE
