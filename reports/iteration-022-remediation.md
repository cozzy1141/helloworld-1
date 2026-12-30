# Iteration 022 remediation — Passkey / WebAuthn (GAP-022)

## 0. Step 0 环境确认与工作边界

- `/work/newapi`（executor 视图 `/work/newapi`）已含 `.git`、`wrangler.toml`、`schema.sql`、`scripts/`、`src/`、`tests/`，`node v22.23.4`、`python3 3.13.18`；分支 `migration/colab-20261126`，初始远端头 `dd23116e079d3e53b61fd38e7989b3f93dc6bce9`。 credential helper 已指向本地 `store --file`，全程未打印任何凭据；因此未重新 clone。
- 全部改动与验证在独立 worktree `/tmp/gap022-remediation-wt`（分支 `gap022-remediation-wt`，跟踪 `origin/migration/colab-20261126`）完成；共享工作区的并行改动未触碰。
- 上游对照使用已有检出 `/tmp/upstream-new-api`，`HEAD = 185e1e51a0110b09098f466cebbdf4633cea2855`（`git cat-file -t 185e1e5 = commit`），未混入本分支。
- 参考报告：`reports/upstream-gap-queue.md` GAP-022、`reports/iteration-g-passkey.md`、`reports/iteration-022-passkey.md`。控制平面仅做轻量读取；D1/Worker/回测均在 executor 上执行。

## 1. 审计结论

**原状态：partial（报告结论正确）。** 到远端 `dd23116` 为止，`src/auth/passkey*.js`、`src/auth/webauthn.js`、`src/option_passkey_write.js` 与六个 Passkey/WebAuthn 测试文件都已存在，`src/index.js` 也已接入 discoverable login、注册/删除、管理员 reset 与 domains 路由；但 `package.json` 的 `test:unit` 一项 Passkey/WebAuthn 套件都没有，报告尾部的三个缺口仍然真实存在：

1. `/api/user/login/passkey/{begin,finish}`（密码登录后的 Passkey 第二因子）**没有路由**；`src/index.js` 只有 `method=2fa` 分支，且 `/api/user/passkey/login/*` 的 discoverable 流程先占用了同名 URL 空间。
2. `user.passkey_register` / `user.passkey_delete` / `user.security_verify` / `user.reset_passkey` 审计事件只在 `src/auth/passkey_audit.js` 中定义，**没有任何调用方**。
3. `PasskeySettings.Enabled` 只在 `src/auth/passkey_settings.js` 中可读取，但请求链路从未调用；`src/auth/passkey.js` 只使用 `loadPasskeyConfig(env)` 的环境变量默认值。

**修复后：GAP-022 的问题清单已逐项关闭**，并有单测、真实 Worker 冒烟与全新 D1 全量回测证据。未删除任何既有断言，未改动其它 GAP 文件。

## 2. 逐项证据

### 2.1 路由可达性

- 原有（`dd23116`）：`src/index.js` 中 `isPasskeyRoute` 分发 `/api/user/*`（约 523–545 行）、`PUT /api/option/passkey/domains`（约 4290 行），管理员 `DELETE /api/user/:id/reset_passkey` 由同一 HTTP adapter 处理；这些不需要重复实现。
- 缺失：`isLoginPasskeyRoute` / `handleLoginPasskeyRoutes` / `startLoginVerification` 在 `src/index.js` 中零引用，密码登录响应仅返回 `twofa_required`。
- 修复后在独立 Worker（端口 8822）用真实管理员会话冒烟：

| 请求 | 状态 | 判定 |
| --- | --- | --- |
| `GET /api/user/passkey` | 200 | 可达，返回凭据列表（空） |
| `POST /api/user/passkey/register/begin` | 403 `SECURITY_VERIFICATION_REQUIRED` | 可达；被既有 step-up 守卫拦截，符合设计 |
| `POST /api/user/passkey/login/begin` | 200 | 可达（discoverable 登录） |
| `POST /api/user/login/passkey/begin` | 400 `AUTH_FLOW_INVALID` | 可达；无 flow_token 时的正确拒绝，不再是 404 |
| `PUT /api/option/passkey/domains` | 200 | 可达，返回 rp_id/origins 预览与生效值 |
| `DELETE /api/user/2/reset_passkey` | 403 `SECURITY_VERIFICATION_REQUIRED` | 可达；被既有 step-up 守卫拦截，符合设计 |

两因子绑定还验证了单测：`finish` 同时消费 login flow token 与 passkey flow token；TOTP 完成时也会 `consumeLoginVerification`，避免同一 flow token 二次登录。

### 2.2 测试文件与 `test:unit`

六个要求的文件在远端 HEAD 均已存在，但 `test:unit` 中一个都没有（审计时 `grep` 返回 `NONE`）。现已全部加入，并补入新增接线测试：

`test_webauthn.mjs`、`test_passkey_core.mjs`、`test_passkey_domains.mjs`、`test_passkey_flow.mjs`、`test_passkey_login_verification.mjs`、`test_passkey_settings_audit.mjs`、`test_gap022_wiring.mjs`。

`test_passkey_flow.mjs` 原先因 `tests/auth_fake_db.mjs` 依赖仓库缺失的 `external/tools/sql.js` 而导入即失败（审计时 0/21 可执行）；改为复用已有的无依赖 `tests/fake_d1_node_sqlite.mjs`（与 `iteration-022-passkey.md` 的处置一致），未删除任何断言。

### 2.3 与上游 `185e1e5` 的比较及复用取舍

| 上游实现 | 本轮取舍 | 理由 |
| --- | --- | --- |
| `controller/login_verification.go:42/87` `LoginPasskeyBegin/Finish`（5 分钟 `service/login_verification.go:11` 的 `LoginVerificationTTL`、flow token 重放/版本校验） | **复用语义** → `src/auth/passkey_login_verification.js` + `src/index.js` 接线 | 上游用 Gin/Go session；Worker 侧以 D1 flow 行 + 现有 `newapi_session` cookie 发行实现同一契约，单测覆盖 TTL=300、双 token 单次使用、auth_version 绑定 |
| `controller/audit.go:31/40/46/47`、`controller/passkey.go:202/232/463/623`、`middleware/audit.go:47` 的四个事件 | **复用事件名/语义** → `src/auth/passkey_audit.js` 调用接入 HTTP adapter | 上游 `recordUserSecurityAudit` / `recordManageAuditFor` 依赖 GORM；本地写入同一 `admin_audit` 表，缺表时只记失败、不影响仪式 |
| `setting/system_setting/passkey.go` 的 `PasskeySettings.Enabled/RPID/LegacyRPIDs/Origins` 与 `PasskeySettingsSnapshot()` | **复用设置模型与配置快照语义** → `explicitPasskeyEnabled()` + `passkeyConfigForRequest()` | 上游从 `OptionMap` 读；这里从 D1 `options` 读，并把显式值传给两个 adapter；未配置时保留本 Worker 历史默认（`PASSKEY_ENABLED` 未设则启用），避免升级后静默关闭 |
| `@simplewebauthn/server` / `@simplewebauthn/browser`、`passkey_credentials` 表 | **不引入新依赖、不换表**；沿用 `src/auth/webauthn.js` 纯 JS 验证与 `auth_passkeys` 表 | Worker 环境离线且现有 39 项 WebAuthn 单测已覆盖attestation/assertion/origin/counter；换库或换表将破坏既有会话/auth_version 语义 |
| `router/api-router.go:84-85` 的 `CriticalRateLimit` / `DisableCache` | **不直接复用** | 本地已有 `isPasskeyRoute` 的限流/缓存处理与登录限流；重复包裹会改变现有回测行为 |
| Go 的 `gin` handler、`model` 层、`service` 层整体移植 | **弃用** | 运行时与持久化不同（Cloudflare Worker + D1/KV），只借鉴可验证的契约 |

## 3. 本轮实际修改

1. `src/index.js`：在 discoverable adapter 之前分发 `/api/user/login/passkey/{begin,finish}`；成功断言由统一 cookie 发行逻辑建立会话；密码登录返回 `methods/require_verification`；TOTP 与 Passkey 任一完成即销毁另一因子 flow token。
2. `src/auth/passkey_login_verification.js`：允许复用密码登录 flow token；新增导出 `consumeLoginVerification`；HTTP adapter 复用已解析请求体。
3. `src/auth/passkey_http.js`：每次请求取一次 `passkeyConfigForRequest()` 快照，并把配置传给注册/删除/验证 adapter；注册/删除/验证/管理员 reset 四处写审计事件；顺带修正 `basisFromSession` 的遗漏 `await`。
4. `src/auth/passkey_settings.js`：`loadPasskeySettings` 保留原始 `values`；新增 `explicitPasskeyEnabled`，区分“未设置”与显式 `false`。
5. `src/auth/passkey.js`、`src/auth/passkey_domains.js`：尊重传入的 `ctx.passkeyConfig`；`expandDomainSettings` 把配置的 RP ID 计入有效 origin 面（修复 `test_passkey_flow` 中真实断言）。
6. 测试：`test_passkey_flow.mjs` 切换 D1 替身并修正 credential 字段映射/测试装置身份（仍保留原 21 项断言，另加 1 项注册状态断言）；`test_passkey_login_verification.mjs`、`test_passkey_settings_audit.mjs` 补共享 flow token、显式开关断言；新增 `tests/test_gap022_wiring.mjs` 验证路由顺序、配置快照与四类审计接线。
7. `package.json`：将七个套件追加到 `test:unit`。

## 4. 单测结果（逐套件执行，全部 green）

| 套件 | 结果 |
| --- | --- |
| `node tests/test_webauthn.mjs` | 39 passed, 0 failed |
| `node tests/test_passkey_core.mjs` | 13 passed, 0 failed |
| `node tests/test_passkey_domains.mjs` | 20 passed, 0 failed |
| `node tests/test_passkey_flow.mjs` | 21 passed, 0 failed（修复前 15/21，且曾因 `sql.js` 缺失无法导入） |
| `node tests/test_passkey_login_verification.mjs` | 19 passed, 0 failed |
| `node tests/test_passkey_settings_audit.mjs` | 15 passed, 0 failed |
| `node tests/test_gap022_wiring.mjs` | 4 passed, 0 failed |

合计 **131/131**。所有改动的 JS 均通过 `node --check`。
`npm run test:unit` 在本无常驻 Worker 的 shell 会在既有的 `tests/test_gap023_pat_wiring.mjs` 处 `ECONNREFUSED 127.0.0.1:8787`（该用例要求活服务，非本轮改动）；上述相关套件已逐一单独执行且全绿。

## 5. 隔离全量本地回测

- 独立 worktree 中全新 `.wrangler` 状态；`wrangler d1 execute newapi-db --local --file schema.sql -y`。
- **方法学说明（用户已允许）**：`python3 scripts/migrate.py --local` 会对每个列检查单独冷启动一次 wrangler，在当前共享机器上 900s 仍未跑完。改为等价的一次性 `--file` 执行：`pragma_table_info` 逐项核对 `MIGRATIONS` 的 57 列，只有 `task.poll_failures` 未包含在 `schema.sql`，补入该 `ALTER TABLE`；`TABLES`/`INDEXES`（均为 `IF NOT EXISTS`）与两个 options marker 数据迁移按 `scripts/migrate.py` 原样生成到 `/tmp/gap022-migrate-equivalent.sql` 一次执行。语义与原脚本一致，未改动仓库脚本。
- `python3 scripts/seed.py --local --reset`；`.dev.vars` 设 `GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、`EMAIL_MOCK=1`、`JWT_SECRET=dev-only-insecure-secret-change-me`（与回测 oracle 一致），并为本地 mock 上游补充 `SSRF_ALLOW_PRIVATE_IP=true`、`SSRF_ALLOWED_PORTS=`（空 = 不限制端口，与其它隔离回测会话一致）；文件被 `.gitignore` 排除，未提交。
- `wrangler dev --local --ip 127.0.0.1 --port 8822 --inspector-port 9322`（独立端口；未触碰他人进程）；`python3 tests/backtest.py --mode local --base http://127.0.0.1:8822 --no-reseed`。
- 首跑 **902/1004**，99 个失败均因漏配 SSRF 本地端口导致 `base_url rejected: port <random> is not allowed` 及其级联（channel-health/pxr/gemini/completions 等），并伴随大量“离线回显”兜底差异——**环境问题，非代码回归**；补齐 `.dev.vars` 后重启 Worker 并重新 seed，复跑结果 **1004/1004 passed，失败 0，跳过 0**（`reports/backtest-local.json` 为临时产物，已还原，未提交）。无已知问题遗留，无新增回归。

## 6. 提交与同步

- 代码提交：`9425b891373d93966c377fccbb6c07817d32af1c`（`fix(gap022): wire passkey 2FA login, settings and audit events`；rebase 前检查点 `41b89d77`，第二次同步后重放为 `9425b89`）。
- 本报告作为后续提交推送；同步仅针对 `migration/colab-20261126`。`git pull --rebase` 只发生一处 `package.json`（`test:unit`）冲突：保留上游新增的 GAP-003/005/010/020/032/033 等套件，在字符串末尾追加本轮七个套件；第二次同步仍只冲突同一文件，按同样方式解决；无其它冲突。rebase 后再次逐项运行七个相关单测（131/131 全绿），并用全新 `.wrangler` 重做 schema → 等价 migrate → seed → 端口 8822 回测，仍为 **1004/1004**，无新增回归。未合并 `main`，未 force push。最终远端 SHA 见会话收尾输出。
- 未触碰其它 GAP 文件、未删除断言、未提交任何秘密或回测生成物。

GAP-022-DONE
