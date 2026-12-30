# 上游 new-api 差距待办队列（upstream-gap-queue）

- 上游基准：`QuantumNous/new-api` @ **`185e1e5`**（`chore(deps): 升级 moego 至 v0.1.0-alpha.5 并统一正则库`）。
  commit 存在，已 clone 到 `/tmp/upstream-new-api` 并 checkout，未放进本仓库。
- 本地：newapi-cloudflare v1.39.0-cloudflare；`src/index.js` 5,693 行；回测基线 970/970（reports/backtest-local.md）。
- 生成日期：2026-11-23。
- 核实方式：逐行读上游 `router/*.go`（api / relay / task / video / dashboard / channel / authz / task-plugin-protocol / web）、
  `constant/channel.go`、`relay/channel/*` 目录、`middleware/*`；本地侧读 `src/index.js` 全文 + `schema.sql` +
  `src/channels/*` `src/tasks/*` `src/video/*` `src/security/*` 的导出，并用 grep 确认 import 关系。
- 每项 `GAP-xxx` 可独立分发一个会话。开工前先读该项的「上游」「本地落点」「开工 / 验收」。

---

## 0. 先读：本地“已写好但没接线”的代码（多项差距的真实根因）

旧 todo（`reports/upstream-gap-todo.md`）把下列能力标为“缺失”，实际上**代码已在仓库里，只是没有任何地方 import**（本次 grep 核实）：

| 模块 | 证据 | 未接线的后果 |
| --- | --- | --- |
| `src/channels/azure.js`（导出 `AZURE_ADAPTER`） | `src/channel_adapter.js::adapterForChannelType` 只认 1/14/24，其余返回 `null` | type 3 渠道永远不可选 |
| `src/channels/bedrock.js`（`BEDROCK_ADAPTER`，含 SigV4、eventstream 解码） | 同上 | type 33 |
| `src/channels/ollama.js`、`src/channels/cohere.js` | 同上 | type 4 / 34 |
| `src/tasks/*`、`src/video/*` | `src/index.js` 中 grep `tasks/`、`video/`、`routeTaskRequest` **零命中** | `/v1/tasks/*`、`/v1/video/*`、`/v1/videos/*` 全部 404 |
| `src/security/*`（cors/csrf/cookie/body_limit/ssrf + `withSecurity`） | `src/index.js` grep `security/` 零命中；`security/index.js:3` 自述 “nothing is wired” | CORS 反射、Cookie 无 Secure、无 CSRF、无 SSRF 全部仍在线 |
| `tests/test_security.mjs`、`tests/test_tasks_video.mjs` | 均**不在** `package.json` 的 `test:unit` 链中；iteration-h / iteration-d 报告自述**从未运行过** | 状态未知，可能无法运行 |

旧 todo 中下列项**本地已经实现**（逐个在 `src/index.js` 找到），已从队列移除：
`/api/user/2fa/*`、`/api/user/checkin`、`/api/redemption/*` 全组、`/api/channel/test(:id)`、`/api/channel/update_balance(:id)`
（含批量与自动禁用/启用）、`/api/channel/multi_key/manage`、`/api/channel/status/batch`、`/api/group/*`、
`/api/option/model_rate_limit`、`/api/log/self/stat`、`/api/log/stat`、`/api/log/{,self/}export`、`/api/log/cleanup[/preview]`、
`/api/data/{,users,self,flow,flow/self}`、`/api/usage/token`、`/api/log/token`、`/v1/completions`、`/v1/moderations`、
`/v1/rerank`、`/v1/audio/{speech,transcriptions,translations}`、`/v1/images/edits`、`/v1beta/openai/models`、
`/v1/models/{model}`、`/v1/engines/{model}/embeddings`、`/v1/alpha/search` 与 `/v1/tools/*`（`src/tool_proxy.js`）。

---

## P0 — 核心可用性

### GAP-001 · 任务/视频路由接线（解锁旧 todo 的 6 个 P0 项）
- **缺失**：`routeTaskRequest()` 从未被调用。
- **上游**：`router/task-router.go`——`POST /v1/tasks/:key`、`GET /v1/tasks/:key`、`GET /v1/tasks/:key/artifacts`、
  `GET|HEAD /v1/tasks/:key/artifacts/:artifact_key/content`（内容下载用 `TokenOrTaskArtifactAccessAuth`）；
  `router/video-router.go`——`POST /v1/video/generations`、`GET /v1/video/generations/:task_id`、`POST /v1/videos/:video_id/remix`。
- **本地**：`src/tasks/routes.js`（`routeTaskRequest`，非本组路径返回 `null`，文件头 9-17 行给了接线代码）、
  `src/video/routes.js`、`src/tasks/http.js`、`src/tasks/schema.sql`。
- **开工**：在 `src/index.js::routeRequest()` 的 `/v1*` 分支前插入
  `const r = await routeTaskRequest(request, env, ctx, { requestId }); if (r) return r;`；
  把 `src/tasks/schema.sql` 的 DDL 合入 `schema.sql` 与 `scripts/migrate.py`（该脚本按 (table, column) 增量 ALTER）；
  把 `tests/test_tasks_video.mjs` 加入 `test:unit`（需 Node ≥ 22.5 的 `node:sqlite`）并跑通。
- **需补**：上游内容下载允许**不带 sk-key**、用签名 `artifact_key` 访问——检查 `tasks/http.js::artifactResponse` 是否支持签名 URL；
  支持 `HEAD`。
- **验收**：`node tests/test_tasks_video.mjs` 全绿；本地回测新增任务用例、无回归。

### GAP-002 · 任务轮询 cron、超时/失败退款
- **上游**：`service/task_polling.go`（轮询、超时、失败退款）、`relay/relay_task.go`、`controller/task.go`。
- **本地**：`src/tasks/service.js` 注释称含“轮询、超时、失败退款、cron 入口”，但 `scheduled()` 未调用；
  `wrangler.toml` cron 只有 `"17 3 * * *"`。
- **开工**：`scheduled()` 调用轮询入口；`wrangler.toml` 增加分钟级 cron（如 `"*/1 * * * *"`），用 `options` 存上次运行时间防重叠；
  超时/失败把 `billing_state` 置 `refunded` 并写日志。
- **验收**：本地 D1：提交 → 轮询成功结算 / 超时退款 / 失败退款三条路径。

### GAP-003 · 任务插件协议族（openai_image / openai_responses / openai_video 全操作 / google Veo）
- **上游**：`router/task-plugin-protocol-router.go` 依 `pluginruntime.HostProtocols()` 注册 `openai_responses.create|retrieve`、
  `openai_image.generate|edit`、`openai_video.create|retrieve|content`；`relay-router.go` 中 `/v1/images/generations`、`/v1/images/edits`
  先由插件协议认领、未认领模型回落普通 Relay；`/v1beta/...:predictLongRunning` 先派发给声明它的 google 插件。
- **本地**：`src/tasks/plugins.js` 只有 `openai_video`；`:predictLongRunning` 在 `src/gemini.js` 走 `unimplemented`（501）。
- **依赖**：GAP-001/002。**验收**：每协议提交/查询/内容各一条 e2e；Veo 走任务。

### GAP-004 · Midjourney 整组（`/mj/*`、`/:mode/mj/*`、管理视图）
- **上游**：`router/relay-router.go::registerMjRouterGroup`：`GET /mj/image/:id`（免 key）；
  `POST /mj/submit/{action,shorten,modal,imagine,change,simple-change,describe,blend,edits,video}`、
  `GET /mj/task/:id/fetch`、`GET /mj/task/:id/image-seed`、`POST /mj/task/list-by-condition`、
  `POST /mj/insight-face/swap`、`POST /mj/submit/upload-discord-images`；同一组挂在 `/:mode/mj/*`；
  管理 `GET /api/mj/`、`GET /api/mj/self`。代理实现 `relay/mjproxy` + `dto.Midjourney*`。
- **本地**：完全缺失（渠道类型 2/5 已在 `channel_types.js` 列为不兼容）。
- **开工建议拆 3 个会话**：提交代理 / 任务轮询与计费（复用 `task` 表）/ 管理视图 + 前端。

### GAP-005 · 渠道适配器注册表：接入 Azure / Bedrock / Ollama / Cohere
- **缺失**：四类适配器已写好，但 `adapterForChannelType` 不返回它们，`channelSelectPlan` 也不会选中这些类型。
- **上游**：`relay/channel/adapter.go::GetAdaptor(channelType)`；`relay/channel/{aws,ollama,cohere}/adaptor.go`、`openai` 的 Azure 分支。
- **本地落点**：`src/channel_adapter.js`、`src/channel_types.js`（`OPENAI_INCOMPATIBLE_CHANNEL_TYPES`、`channelSelectPlan`）。
- **开工**：建 `REGISTRY = {3: AZURE_ADAPTER, 4: OLLAMA_ADAPTER, 33: BEDROCK_ADAPTER, 34: COHERE_ADAPTER}`；
  `channelSelectPlan` 把已注册类型纳入 native。渠道级选项（Azure `api_version`、Bedrock `region`）**没有列可存**，
  需先或同时做 GAP-025 的 `setting` 字段。
- **验收**：每类一个 `tests/test_channel_<x>.mjs`（mock 上游校验 URL/头/体）并加入 `test:unit`。
- **可复用**：Bedrock SigV4 与 eventstream 已在 `channels/bedrock.js` 内自实现（纯 WebCrypto），无需新依赖。

### GAP-006 · Vertex AI 渠道（type 41）
- **上游**：`relay/channel/vertex/{adaptor,service_account,url_builder}.go`。
- **开工**：服务账号 JWT（RS256，WebCrypto `importKey('pkcs8')`）→ OAuth token，缓存 KV（TTL = expires_in − 60）；
  publisher model URL。依赖 GAP-025 存 project/region。

### GAP-007 · 非 OpenAI 兼容厂商的原生协议批次
- **上游**：`relay/channel/` 下 `ali`（embedding、rerank、web_search）、`baidu`、`baidu_v2`、`xunfei`、`tencent`、`dify`、`coze`、
  `replicate`、`cloudflare`、`xinference`、`mokaai`，以及视频类 `jimeng`/`kling`/`vidu`/`doubao`/`sora`（走任务插件）。
- **本地**：全部缺失，表现为“渠道建了不可用”。
- **拆分**：每会话 2–3 个厂商，复用 `src/channels/common.js`。

### GAP-008 · AdvancedCustom 模板渠道 + 请求/响应插件 + 任务插件管理 API
- **上游**：`relay/channel/advancedcustom/{adaptor,rerank}.go`；`/api/plugin/task/*`（列表/上传/图标/版本/激活/状态/dryrun/
  runtime/status/marketplace/sources）、`PUT /api/request_plugin/instances`（root）、`GET /api/request_plugin/instances`（admin）、
  `POST /api/request_plugin/dry_run`、`GET /api/task_plugin_options`；插件运行于 `pkg/jsplugin`（Goja）。
- **开工**：Workers 不能用 Goja。**先做产品决策**：(a) `quickjs-emscripten`（WASM，可在 Workers 运行，注意 CPU 预算）；
  (b) 声明式 JSONPath 模板（`jsonpath-plus`），不支持任意 JS，覆盖大多数高级自定义渠道场景。建议先 (b)。
  插件管理 API 面很大，可先做“列表 + 激活 + 状态”。

### GAP-009 · `/v1/realtime` WebSocket
- **上游**：`router/relay-router.go` `GET /v1/realtime`（`RelayFormatOpenAIRealtime`，TokenAuth → ModelRequestRateLimit → Distribute）。
- **开工**：`Upgrade: websocket` 时上游 `fetch` 带 Upgrade 头，`response.webSocket.accept()` 与客户端 `WebSocketPair` 双向转发；
  结算写 `logs`。验收：`tests/backtest.py` 加 WS 用例（Python `websockets`）。

### GAP-010 · `/v1/responses` WebSocket 模式
- **上游**：`GET /v1/responses` → `controller.ResponsesWebSocket`（首个 `response.create` 后才选渠道，每个事件走普通限流）。
- **依赖** GAP-009；事件转换复用 `src/protocol_convert.js`。

### GAP-011 · `/pg/chat/completions` Playground
- **上游**：`router/relay-router.go` `POST /pg/chat/completions`，`UserAuth`（session）+ `Distribute`（不限流）。
- **开工**：用 `currentUser` 鉴权，计费照常走用户余额；前端 Playground 页见 GAP-055。

### GAP-012 · 旧版 dashboard 计费兼容端点
- **上游**：`router/dashboard.go`——`GET /dashboard/billing/subscription`、`/v1/dashboard/billing/subscription`、
  `GET /dashboard/billing/usage`、`/v1/dashboard/billing/usage`（TokenAuth + CORS，OpenAI 旧格式）。

### GAP-013 · 订阅计划、用户订阅、订阅偏好、订阅支付
- **上游**：`/api/subscription`（UserAuth）：`GET /plans`、`GET /self`、`PUT /self/preference`、
  `POST /balance/pay`、`/epay/pay`、`/stripe/pay`、`/creem/pay`、`/waffo-pancake/pay`；
  管理 `/api/subscription/admin/*`：plans 列表/创建/更新/`PATCH :id` 状态、`POST /bind`、`POST /plans/:id/subscriptions/reset`、
  `GET|POST /users/:id/subscriptions`、`POST /users/:id/subscriptions/reset`、`POST /user_subscriptions/:id/invalidate`、
  `DELETE /user_subscriptions/:id`；无鉴权回调 `/api/subscription/epay/notify`、`/api/subscription/epay/return`（GET+POST）。
- **本地**：完全缺失（`reports/iteration-e-subscription.md`：未写代码）。
- **开工**：表 `subscription_plan`、`user_subscription`（含 preference）；结算顺序照上游 controller。
  第一批只做 `plans`、`self`、`preference`、`balance/pay`（余额支付，无第三方），验证计费链路后再接支付。

### GAP-014 · 在线充值（Epay / Stripe / Creem / Waffo / Waffo Pancake）
- **上游**：`/api/user/pay`、`POST|GET /api/user/epay/notify`、`/api/user/stripe/pay`、`/api/user/stripe/amount`、`/api/user/creem/pay`、
  `/api/user/waffo/amount`、`/api/user/waffo/pay`、`/api/user/waffo-pancake/amount`、`/api/user/waffo-pancake/pay`、
  `POST /api/user/amount`；webhook `/api/stripe/webhook`、`/api/creem/webhook`、`/api/waffo/webhook`、`/api/waffo-pancake/webhook/:env`。
- **本地**：`/api/user/topup/info`（`index.js:700`）恒报全部关闭；`/api/user/amount`（`index.js:722`）恒返回 0。
- **开工**：表 `topup`（订单）；回调按 `trade_no` 条件更新幂等加额度；Stripe webhook 验签可用 WebCrypto HMAC（`t=…,v1=…`），
  Epay 为 MD5 签名。上生产前做合规检查。管理端订单 API 见 GAP-033。

---

## P1 — 运营、安全与数据治理

### GAP-020 · 接线安全套件（CORS / Cookie / CSRF / SSRF / 请求体）
- **上游**：`middleware/cors.go`、`middleware/auth_origin.go`（`SessionCookieOriginGuard` 只用于 `/api/user/auth/{refresh,logout}`，
  `SessionCookieSecure` 关闭时不校验）、`middleware/request_body_limit.go`、SSRF 保护文件 [上游文件名待核实]。
- **本地**：`src/security/*` 全部写好未接线；`src/lib.js:192::corsHeaders()` 反射任意 Origin + `allow-credentials: true`；
  `src/lib.js:167` Cookie 无 `Secure`；`normalizeChannel()`（`index.js:1139`）不校验 `base_url`。
- **开工**（照 `reports/iteration-h-security.md` §4）：`export default withSecurity({fetch, scheduled})`；
  `normalizeChannel` 与 relay 读取 `channel.base_url` 处调用 `validateChannelBaseUrl`；`node tests/test_security.mjs` 修绿并加入 `test:unit`；
  回测前设置 `SSRF_ALLOW_PRIVATE_IP=true`、`COOKIE_SECURE=false`（见该报告 §4.3）。
- **陷阱**：请求体上限不能按“有无 Authorization 头”判匿名（伪造即绕过），要用 `verifySession`/token 查询判定。

### GAP-021 · 会话管理、`auth_version`、refresh/logout
- **上游**：`POST /api/user/auth/refresh`、`POST /api/user/auth/logout`；`GET /api/user/sessions`、`DELETE /api/user/sessions/:sid`、
  `POST /api/user/sessions/revoke-others`。
- **本地**：无状态 HMAC cookie（`lib.js:81`），改密后旧会话仍有效、无法撤销任何设备。
- **开工**：D1 `sessions(sid,user_id,ip,ua,created_at,last_active,revoked)`；`signSession` 加 `sid`+`av`；
  `currentUser` 校验；改密 `users.auth_version++`；热路径走 KV 缓存（GAP-050）。

### GAP-022 · Passkey / WebAuthn
- **上游**：`/api/user/login/passkey/{begin,finish}`、`/api/user/passkey/login/{begin,finish}`、`GET /api/user/passkey`、
  `POST /api/user/passkey/{register,verify}/{begin,finish}`、`DELETE /api/user/passkey`、`DELETE /api/user/:id/reset_passkey`、
  `PUT /api/option/passkey/domains`。
- **可复用**：`@simplewebauthn/server` + `@simplewebauthn/browser`（WebCrypto，Workers 兼容）；表 `passkey_credentials`。

### GAP-023 · 访问令牌（Access Token）与 scope
- **上游**：`/api/user/access_tokens`（GET、`/catalog`、`/scopes`、POST、PATCH `:id`、DELETE `:id`、`DELETE /legacy`）；
  `middleware/access_token_routes.go` + `/api` 全局 `AccessTokenAudit()`；scope 与 Casbin 权限一一对应
  （`router/channel-router.go::handlePermissionRoute` 的 `DeclareAccessTokenPermissionRoute`）。
- **本地**：`readOnlyKeyAuth` 仅覆盖 `/api/usage/token`、`/api/log/token`。

### GAP-024 · RBAC（authz + Casbin）、`/api/authz/catalog`、step-up
- **上游**：`GET /api/authz/catalog`（AdminAuth）；`service/authz`；`middleware.RequirePermission`；
  `GET /api/verify/methods`、`POST /api/verify`；`POST /api/channel/:id/key` = `RootAuth + CriticalRateLimit + SecureVerificationRequired`。
- **本地**：只有 `role >= 10`。开工：D1 策略 + `requirePermission` 替换 `requireAdmin`；step-up 用短时 HMAC proof。
- **注意**：`@casbin/casbin` 依赖 Node `fs`，不能直接用；自写求值器或评估其核心包在 Workers 的可运行性。

### GAP-025 · 渠道模型字段补齐
- **上游**：`model/channel.go` 的 `Channel`（`tag`、`auto_ban`、`status_code_mapping`、`param_override`、`header_override`、
  `setting`、`settings`、`other`、`other_info`、`channel_info`、`used_quota`、`openai_organization`、`test_time` 等；以该文件为准）。
- **本地**：`schema.sql` channels 表 + `normalizeChannel()` + `db.js::CHANNEL_UPDATABLE` 三处都要改。
- **顺序**：`tag`/`setting`（GAP-005/006 依赖）→ `auto_ban`/`status_code_mapping` → 其余；`used_quota` 累加抽公共函数（与 GAP-054 合并）。

### GAP-026 · 渠道运维 API 批
按上游 `router/channel-router.go` 的 `channelPermissionRoutes` 逐条对照（以下均缺失）：
`GET /priority/order`、`POST /priority/reorder`、`GET /ops`、`GET /models`、`GET /models_enabled`、`GET /default_base_urls`、
`GET /tag/models`、`GET /update_balance/task/:task_id`、`DELETE /disabled`、`POST /batch`、`POST /fix`、
`POST /tag/disabled`、`POST /tag/enabled`、`PUT /tag`、`POST /batch/tag`、`GET /fetch_models/:id`、`POST /fetch_models`、
`POST /upstream_updates/{detect,detect_all,apply,apply_all}`、`POST /copy/:id`、`POST /:id/key`（root + step-up）、
`POST /:id/codex/refresh`、`GET /:id/codex/usage`、`GET /:id/codex/usage/reset-credits`、`POST /:id/codex/usage/reset`、
`POST /:id/plugin_login`、`/:id/plugin_login/continue`、`/plugin_login/callback`、`GET /:id/plugin_credentials`、
`POST /ollama/pull`、`/ollama/pull/stream`、`DELETE /ollama/delete`、`GET /ollama/version/:id`、`GET /:id/vllm/status`、`GET /:id/sglang/status`。
**拆分**：每会话 5–8 个；全部写 `admin_audit`。

### GAP-027 · 认证补充（多 OAuth、邮箱绑定、自定义 Provider、登录辅助）
- **上游**：`GET /api/oauth/:provider`（GitHub/Discord/OIDC/LinuxDO/Telegram 统一）；`GET /api/oauth/wechat`、`POST /api/oauth/wechat/bind`；
  `GET /api/oauth/telegram/login`、`POST /api/oauth/telegram/bind/start`、`GET /api/oauth/telegram/bind/:flow_token`；
  `POST /api/oauth/state`（本地是 GET）；`POST /api/oauth/email/bind/{start,resend}`、`POST /api/oauth/email/bind`；
  `/api/custom-oauth-provider` CRUD + `POST /discovery`（root）；`GET /api/user/oauth/bindings`、
  `DELETE /api/user/oauth/bindings/:provider_id`；admin `GET/DELETE /api/user/:id/oauth/bindings[/:provider_id]`、
  `DELETE /api/user/:id/bindings/:binding_type`；`GET /api/user/login/encryption-key`、`POST /api/user/login/verify`。
- **本地**：仅 GitHub（`index.js:2181`）。

### GAP-028 · Turnstile、用户级操作限流、邮箱限流、搜索限流
- **上游**：`turnstile-check.go` 挂在 `/api/verification`、`/reset_password`、`/user/{register,login}`、`checkin`；
  `email-verification-rate-limit.go`；`UserCriticalRateLimit("security-verification"|"account-security"|"access-token"|"aff-transfer")`；
  `SearchRateLimit()` 挂在 token/log 搜索。
- **本地**：只有 `authFailureGate` 与邮箱 10/60s。

### GAP-029 · 管理员账号安全：`GET /api/user/2fa/stats`、`DELETE /api/user/:id/2fa`（依赖 GAP-022 的 reset_passkey）

### GAP-030 · 自助账号：`DELETE /api/user/self`、`PUT /api/user/setting`、`GET /api/user/aff`、`GET /api/user/self/groups`
- 用户字段：`display_name`、`remark`、`setting`、`inviter_id`、`last_login_at`、`auth_version`、`deleted_at`、各 OAuth 身份列。

### GAP-031 · 日志字段扩展（`use_time` / `is_stream` / `ip` / `other`）
- **上游**：`model/log.go`。**本地**：`schema.sql` logs 无这些列。
- **开工**：迁移加列；在全部 `bill()`/`addLog` 调用点写入（先做 GAP-054 收敛，否则要改 12 处）。

### GAP-032 · 日志/审计/任务查询补充
- `GET /api/log/self/search`、`GET /api/log/search`（本地已有，与 `/api/log/` 同）、`GET /api/audit`（admin，权限 `AuditRead`）、
  `GET /api/audit/self`、`GET /api/log/channel_affinity_usage_cache`、`GET /api/task/self`、`GET /api/task`、
  `GET /api/task/:task_id/artifacts`。

### GAP-033 · 用户管理补充：`GET /api/user/topup`、`POST /api/user/topup/complete`（依赖 GAP-014）、OAuth 绑定管理（GAP-027）

### GAP-034 · 令牌补充
- `GET /api/token/search`、`GET /api/token/auto-groups`、`GET /api/token/:id`、`POST /api/token/:id/key`、`POST /api/token/batch`、
  `POST /api/token/batch/keys`；`PUT /api/token/` 上游是全量更新（本地为路径 `:id`，需兼容）；字段 `accessed_time`、
  `cross_group_retry`、`model_limits_enabled`；`TokenOperationAudit()`。

### GAP-035 · 令牌模型白名单判定统一（本地逻辑不一致）
- `src/index.js` 的 embeddings `:4034`、moderations `:4262`、rerank `:4448`、images/edits `:4645`、images `:4801`、audio `:5072`
  用 `token.model_limits.split(',').includes(model)`；chat/messages/gemini 用 `tokenModelAllowsModel`。
  白名单写成 `"gpt-4o, claude-3"` 时后者六条路径会拒绝合法模型。统一后补单测。

### GAP-036 · 模型 / 厂商 / 部署 / 预填分组 管理 API
- `/api/models/*`（`sync_upstream/preview`、`sync_upstream`、`delete`、`missing`、CRUD）、`/api/vendors/*`（含 `operations/*`）、
  `/api/deployments/*`（IoNet 外部服务，先评估是否实现）、`/api/prefill_group/*`。

### GAP-037 · 定价与倍率
- `GET /api/ratio_config`；`/api/ratio_sync/{channels,fetch}`；`/api/option/model_pricing`（GET/PATCH）、`/issues`、`/convert`、`/preview`。
- 子项：定价目录自动生成（从 `setting/ratio_setting/model_ratio.go`）；ratio_sync；missing models；
  阶梯/表达式计费（**禁用 `eval`**，用 `jsep` + 自写求值器）；违规扣费。

### GAP-038 · `/api/option/` 全量（`GET /`、`PUT /`、`GET|PATCH /request_policy`、`GET|DELETE /channel_affinity_cache`、
`POST /payment_compliance`、`POST /rest_model_ratio`、`PUT /passkey/domains`、Waffo Pancake 系列）
- 本地 `handleOption`（`index.js:2462`）只认 pricing/rate-limit/key-auto-disable 三个白名单。按上游 option key 全量列出并区分公开/私有。

### GAP-039 · 系统任务 / 系统信息 / 性能接口
- `/api/system-task/*`、`/api/system-info/*`、`/api/performance/*`。先出“Workers 可等价 / 不适用”清单再实现。

### GAP-040 · 公开信息与首页
- `/api/setup`（GET/POST）、`/api/status/test`、`/api/models`（UserAuth）、`/api/notice`、`/api/user-agreement`、`/api/privacy-policy`、
  `/api/about`、`/api/home_page_content`、`/api/uptime/status`、`/api/rankings`、`/api/perf-metrics[/summary]`、
  `/api/data/perf-metrics/summary`。
- **安全**：`/api/setup` 必须拒绝在已存在 root 用户的 D1 上运行（安装劫持）。

### GAP-041 · 额度安全上限：抽 `safeQuota()` 在预留/结算/改额度处统一饱和（上游 `common.MaxQuota` + int64）

---

## P2 — 性能、可扩展与体验

### GAP-050 · 热路径缓存与选路索引
- `src/db.js:1037::selectChannel` 每次全表拉渠道再在 JS 过滤；pricing/ratios 每请求多次查 D1。
- 做 `abilities(group,model,channel_id,enabled,priority,weight)` 表（上游 `model/ability.go`）与索引查询；KV 缓存 token→user、options、
  渠道列表，写路径显式删键（封禁需立即生效）。

### GAP-051 · 渠道亲和（上游 `setting/channel_affinity.go`）及 `/api/log/channel_affinity_usage_cache`、`/api/option/channel_affinity_cache`

### GAP-052 · 自动分组、跨组重试、`auto` 分组、`TokenAutoGroups`

### GAP-053 · 定时任务体系（当前 cron 仅 `17 3 * * *`，`scheduled()` 只清限流表）

### GAP-054 · `src/index.js` 拆分与 relay 骨架收敛
- 5,693 行；embeddings/moderations/rerank/audio/images/completions 各自复制“选渠道→映射→多密钥→预扣→结算→日志→回执”约 150 行。
  抽 `runRelayPipeline()`，按协议拆文件，行为不变、回测不降。

### GAP-055 · 前端
- 先核对 `public/pages/*.html` 与 `public/js/router.js`（本次未读 public 目录，上游 `web/src/pages/*` 可作页面清单）。
  子项：渠道/用户/兑换码/设置/安全中心/模型定价与元数据/任务与 MJ/订阅与充值/Setup 向导/公告协议页；Playground（GAP-011）；
  i18n（上游 7 种语言）；主题；看板改为流式。

### GAP-056 · 数据与运维
- `quota_data` 预聚合（`/api/data/*` 现实时聚合 logs）；性能指标；D1 → R2 定时备份与恢复演练；
  `tests/test_security.mjs`、`tests/test_tasks_video.mjs` 从未运行，需补进 `test:unit` / CI。

### GAP-057 · 上游路由差异自动比对
- 脚本解析上游 `router/*.go` 的 `router.(GET|POST|…)("/path")` 与本地 `src/index.js` 路由字符串，产出差异表（本次已手工完成，见第 3 节对照）。

---

## 第 3 节 · 上游路由对照（`185e1e5`，本地状态）

**`/v1`（relay-router.go）**：`GET /v1/models`、`GET /v1/models/:model`（本地有）；**`GET /v1/responses`(WS) 缺**；
**`GET /v1/realtime`(WS) 缺**；`POST /v1/{messages,completions,chat/completions,responses/compact,alpha/search,tools/search,tools/fetch,
embeddings,audio/*,rerank,models/*path,moderations,engines/:model/embeddings}`（本地有）；`/v1/images/{generations,edits}`（本地有，上游可由任务插件认领）；
上游未实现（本地可保持 501/501）：`GET /v1/files|/v1/files/:id/content`、`POST /v1/files`、`DELETE /v1/files/:id`、
`POST /v1/fine-tunes`、`POST /v1/fine-tunes/:id/cancel`、`GET /v1/fine-tunes[/:id|/:id/events]`、`DELETE /v1/models/:model`、`POST /v1/images/variations`。
**`/pg/chat/completions` 缺**。**`/mj/*` 全缺**。**`/v1beta/models/*path`**（含 `:predictLongRunning`）本地仅 chat/embed/list，countTokens 404（与上游一致）。
**任务**：`/v1/tasks/*` 已写未接线；**`/v1/videos/:video_id/remix`**、`/v1/video/generations*` 已写未接线。
**dashboard**：4 个 `/dashboard|/v1/dashboard/billing/{subscription,usage}` 缺。
**`/api`**：见 GAP-013~GAP-041 各条所列路径，全部缺失；本地已有项见第 0 节。

## 第 4 节 · 上游渠道类型全表（`constant/channel.go`）

0 Unknown · 1 OpenAI · 2 Midjourney · 3 Azure · 4 Ollama · 5 MidjourneyPlus · 6 OpenAIMax · 7 OhMyGPT · 8 Custom · 9 AILS ·
10 AIProxy · 11 PaLM · 12 API2GPT · 13 AIGC2D · 14 Anthropic · 15 Baidu · 16 Zhipu · 17 Ali · 18 Xunfei · 19 360 · 20 OpenRouter ·
21 AIProxyLibrary · 22 FastGPT · 23 Tencent · 24 Gemini · 25 Moonshot · 26 Zhipu_v4 · 27 Perplexity · 31 LingYiWanWu · 33 Aws ·
34 Cohere · 35 MiniMax · 36 SunoAPI · 37 Dify · 38 Jina · 39 Cloudflare · 40 SiliconFlow · 41 VertexAi · 42 Mistral · 43 DeepSeek ·
44 MokaAI · 45 VolcEngine · 46 BaiduV2 · 47 Xinference · 48 Xai · 49 Coze · 50 Kling · 51 Jimeng · 52 Vidu · 53 Submodel ·
54 DoubaoVideo · 55 Sora · 56 Replicate · 57 Codex · 58 AdvancedCustom · 59 Sub2API · 60 NewAPI · 61 TaskPlugin · 62 VLLM · 63 SGLang

本地现状：适配器真正可用仅 1（OpenAI 兼容大类）+ 14（Anthropic）+ 24（Gemini）；`channels/` 下另有 3/4/33/34 四份代码待注册（GAP-005）。

## 统计

共 **44** 项：P0 **14**（GAP-001~014）、P1 **22**（GAP-020~041）、P2 **8**（GAP-050~057）。其中 GAP-004/007/026 建议按会话再拆分执行。
