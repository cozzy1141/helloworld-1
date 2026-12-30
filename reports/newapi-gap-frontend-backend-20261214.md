# newapi-cloudflare × upstream new-api 前后端功能差距矩阵（2026-12-14）

> 只读审计产物。本报告不修改业务代码、不合 beta/main、不部署。
> 审计分支：`investigate/newapi-gap-fe-be-20261214`
>
> **状态更新（2026-12-14，`fix/newapi-channel-types-20261214`）**：本文 §0 第 3 条 / §4 的
> 「12 型被前端错标 unsupported」描述的是 `7bec748^` 的表值。`7bec748`
> （`fix(admin): align channel type table with backend adapters (P1-5)`，2026-12-13 17:10 UTC，
> 已在 beta）已把 `public/js/admin-logic.js` 的 `CHANNEL_TYPES` 重建为后端真值（12 型改为
> `native`，另加 17/44/47/58），并加入 `tests/test_channel_type_frontend_lock.mjs`。
> 逐型复核与“生产解析链双向锁”见 `reports/newapi-channel-types-audit-20261214.md`：
> 12 型现均 consistent，无需二次改表。

## 0. 结论摘要

1. **后端 API 面已接近对齐**：上游 337 条 Gin 注册路由（`router/` 下 8 个路由文件）中，除 `waffo-pancake` 商户上架 5 条、`POST /v1/models/*path`、以及上游自己也返回 501 的 `files`/`fine-tunes` 之外，cloudflare 侧都有对应实现（多数通过 `handleX(request, env, path, url)` 内的 `sub`/`rest` 字面量分发，而非完整路径字符串）。
2. **真正的差距集中在三块**：① **插件生态**（任务/请求转换插件内置实现 3+0 vs 11+6）；② **渠道类型适配矩阵**（原生适配 18 型 vs 上游 60+ 型全职适配）；③ **前端**（原生 JS 面板 16 个 HTML/9 个用户 tab/6 个管理分区 vs React 控制台 71 个路由文件/39 个系统设置子页）。
3. **前后端不一致（新发现，非上游差距）**：管理端渠道类型下拉表把后端**已有原生适配器**的类型标成 `unsupported`（`public/js/admin-logic.js:70-95` vs `src/channels/native_adapters.js:822-836`），会误导管理员认为 3/4/33/34/37/39/41/46/49 等类型不可用。
4. **旧报告（`reports/upstream-gap-queue.md`，基准 `185e1e5`）的"118 条未接线路由"结论在当前头已基本失效**：`deployments`/`vendors`/`models`/`subscription/admin`/`plugin/task`/`waffo-pancake`(部分)/`system-info`/`system-task`/`mj submit`/`remix`/`artifacts` 等现均已接线（见 §3 证据）。
5. 相对旧基准 `185e1e5`，上游在 2026-11-23 之后 **57 个提交、314 个文件（+16542/−7152）**，其中新增 40 个文件、删除 0。新增能力里对 CF 侧影响最大的是：插件只读 HTTP 路由与按渠道开关、插件市场更新、Responses→Anthropic 转换器、模型广场排序、低额度提醒。

---

## 1. 审计口径与可复现证据

### 1.1 Gate0

| 项 | 结果 | 证据 |
|---|---|---|
| hostname 非控制面 | 通过（`0db2d6397dcc` ≠ `hcss-ecs-47d5`） | `hostname` |
| `/work` 可写 | 通过 | 隔离目录创建成功 |
| A 侧凭据 | 存在，**未读取内容** | 以 staged 凭据克隆成功 |
| B 侧 | 匿名克隆公开仓 | 成功 |

隔离目录：A = `/work/newapi-gap-fe-be-20261214`，B = `/work/newapi-upstream-gap-20261214`，中间产物 = `/tmp/lane-newapi-gap-fe-be/`。

### 1.2 实测头（基准以此为准）

| 侧 | 仓库 | 头 SHA | 说明 |
|---|---|---|---|
| A | `stickland1101/newapi` | `c7630878b17923d69506e42675ca96728d937340` | `main` 与 `beta` 同 SHA；审计分支从此切出 |
| B | `QuantumNous/new-api` | `eb34206a16231ab7ba2ad86c1f9390fd446b0ead` | `fix(web): preserve price sync pagination...` |

### 1.3 判定五分（本报告用法）

| 判定 | 含义 |
|---|---|
| 已对齐 | 上游有、CF 侧有等价实现（实现方式可不同），用户可见行为一致 |
| 部分实现 | 有能力但缺子集/被 501 拦/语义降级（如 CF 运行时无磁盘缓存而以 no-op 应答） |
| 缺失 | 上游有、CF 侧无任何实现 |
| CF独有 | CF 侧有、上游无（运行时特化或合并式 API） |
| 上游已删除 | 旧基准有、上游在当前头已移除（本轮 **0 条**：`185e1e5..HEAD` 无 `D` 状态文件） |

### 1.4 方法与被推翻的两次误判

- **错误方法**：直接对 B 的 286 条归一化路径做整串 grep 匹配 A 源码 → 得到"104 条未匹配"，其中绝大多数是**归一化 artifact + A 的子路径分发**（`/api/deployments/settings`、`/api/models/delete`、`/api/subscription/admin/plans` 等在 A 里是 `rest === 'settings'`、`rest === 'delete'`、`sub === 'plans'` 分支）。
- **修正方法**：① 用 handler 内 `sub`/`rest`/`seg` 字面量比对；② 两级字符串检查（family+leaf、tail 2 段）缩小候选，再逐条人工复核候选的 handler 分支体。
- **复核结果**：候选从 104 → 72 → **实际缺失 8 条端点**（`waffo-pancake` 5 + `POST /v1/models/*path` + `files`/`fine-tunes` 3 条上游 NotImplemented 等价）。
- 本报告所有结论均在**当前两头源码**上重新核实，旧 `reports/upstream-gap-queue.md` 仅作线索。

---

## 2. 上游漂移（`185e1e5` → `eb34206a1`）

| 指标 | 值 |
|---|---|
| 提交数 | 57 |
| 文件变更 | 314（+16542 / −7152） |
| 新增文件 | 40（Go 侧 `pkg/jsplugin/*`、`pluginkit/*`、`controller/plugin_read.go`、`model/quota_reminder.go`；Web 侧 `features/task-plugins/lib/marketplace-install.ts`、`features/system-update/*`、`channels/components/plugin-channel-routes.tsx` 等） |
| 删除文件 | 0 |

对 CF 侧有实际影响的漂移项（代表性）：

| 漂移 | 上游证据 | 对 A 侧含义 |
|---|---|---|
| 插件只读 HTTP 路由 | `controller/plugin_read.go`（新增） | A 侧 `plugin_registry_gap008.js` 已有读路径，基本跟上 |
| 插件按渠道开关 | `pluginkit/route_toggle.go` 相关测试 `pluginkit/route_toggle_test.go` | A 侧无"插件×渠道"启用粒度 → 差距扩大 |
| 插件市场更新 | `web/src/features/task-plugins/components/marketplace-updates-dialog.tsx`（新增） | A 侧市场写操作仍 501（`src/index.js:5118` `gap008Deferred`） |
| Responses→Anthropic 转换器 | `relaykit/relayconvert/...`（新增测试） | A 侧 `src/channel_adapter.js` 有 `CONVERTERS` 注册表，需确认覆盖 |
| 模型广场排序/按用量 | `web/src/features/models/components/dialogs/model-square-order-dialog.tsx`（新增） | A 侧模型广场无排序 UI |
| 低额度提醒 | `model/quota_reminder.go`（新增） | A 侧完全无实现 → 缺失 |
| gpt-6.3 系列 | `feat(openai): gpt-6.3-astra` | 模型清单类，跟随上游 `vendors.json` 同步即可 |

---

## 3. 后端矩阵（按功能条目）

证据列格式：`B: 文件:行`；`A: 文件:行`。

| # | 条目 | 判定 | B 证据 | A 证据 | 用户可见影响 | 严重度 | 工作量 | 依赖 |
|---|---|---|---|---|---|---|---|---|
| 1 | 注册/登录/会话刷新 | 已对齐 | `router/api-router.go:76-83` | `src/index.js:561-568,1266-1290` | 一致 | — | — | — |
| 2 | 登录二次校验 `/login/verify` + 会话管理 | 已对齐 | `api-router.go:83,95-97` | `src/index.js:1266-1290`、`src/users/session_*.js` | 一致 | — | — | — |
| 3 | 2FA（TOTP + 备用码 + 管理员统计） | 已对齐 | `api-router.go:82,138-143,170-171` | `src/index.js:1440-1558` | 一致 | — | — | — |
| 4 | Passkey（登录/注册/验证/删除/重置） | 已对齐 | `api-router.go:84-87,115-120,168` | `src/auth/passkey_http.js`、`src/auth/passkey_session_proof.js`、`src/auth/webauthn.js` | 一致 | — | — | — |
| 5 | Access Token(PAT) + scope 目录 | 已对齐 | `api-router.go:104-113` | `src/auth/access_token.js:195-198`、`src/index.js:1427` | 一致 | — | — | — |
| 6 | 自定义 OAuth Provider（含 discovery） | 已对齐 | `api-router.go` `/api/custom_oauth_provider/*` | `src/auth/oauth_supplement.js:786-800,1098-1107` | 一致 | — | — | — |
| 7 | 第三方 OAuth 登录/绑定 | 已对齐 | `api-router.go:51-59`（email/telegram 等） | `src/auth/oauth_supplement.js`（telegram/wechat/discord/linuxdo/oidc/github） | 一致 | — | — | — |
| 8 | 邮箱验证/绑定/找回密码 | 已对齐 | `api-router.go:51-53` | `src/index.js:4436-4446`、`src/verification.js` | 一致（投递通道见 #56） | — | — | — |
| 9 | Token 管理（CRUD/search/auto-groups/批量删除/批量看 key） | 已对齐 | `api-router.go:292-305` | `src/index.js:3680+`（`/api/token/batch/keys`、`/auto-groups`、`/search`） | 一致 | — | — | — |
| 10 | 每日签到 | 已对齐 | `api-router.go:152-153` | `src/index.js:1562-1600`、`src/option_registry.js:166-168` | 一致 | — | — | — |
| 11 | 邀请码 / aff_transfer | 已对齐 | `api-router.go:121,144` | `src/index.js`（`aff`、`aff_transfer`）、`public/pages/aff.html` | 一致 | — | — | — |
| 12 | 用户管理（admin） | 已对齐 | `api-router.go:158-171` | `src/index.js:1613-1660`（GAP-030 字段检索、软删） | 一致 | — | — | — |
| 13 | 渠道 CRUD/批量/标签/搜索 | 已对齐 | `api-router.go` `/api/channel/*` | `src/index.js` handleChannel、`src/channels/*` | 一致 | — | — | — |
| 14 | 渠道测试/余额/多密钥/上游模型更新 | 已对齐 | `api-router.go` `/api/channel/test|balance|key|update` | `src/index.js` handleChannel、`src/channel_keys.js` | 一致 | — | — | — |
| 15 | 渠道运维（优先级/自动禁用/亲和/代理） | 部分实现 | `api-router.go` channel affinity 路由 | `src/index.js`（权重/自动禁用）、`src/channels/affinity*.js`（部分） | 高并发下的选路行为不完全一致 | P2 | M | 无 |
| 16 | 渠道类型适配矩阵 | 部分实现 | `constant/channel.go`（0–63） | `src/channels/native_adapters.js:822-836`（18 型）、`src/channel_types.js:59-88`（不兼容名单） | 50+ 类型中多数只能按 OpenAI 透传或不可选 | P1 | L | #17-#31、账单 |
| 17 | chat/completions/edits/moderations/completions | 已对齐 | `router/relay-router.go:97-135` | `src/index.js:6180-6216` | 一致 | — | — | — |
| 18 | Responses（含 compact、WebSocket） | 已对齐 | `relay-router.go:78,110` | `src/index.js:6181-6183`、`src/relay/responses*.js` | 一致 | — | — | — |
| 19 | Claude `/v1/messages` | 已对齐 | `relay-router.go:97` | `src/index.js:6180` | 一致 | — | — | — |
| 20 | Gemini `/v1beta/*`（含 `:countTokens`） | 已对齐 | `relay-router.go:204-218` | `src/index.js:6218-6236`、`src/gemini.js:117-156` | 一致 | — | — | — |
| 21 | Embeddings / `/v1/engines/:model/embeddings` | 已对齐 | `relay-router.go:135,156` | `src/index.js`（`isEmbeddings`、`parseEnginesEmbeddingPath`） | 一致 | — | — | — |
| 22 | Rerank（Cohere/Jina 兼容） | 已对齐 | `relay-router.go:151` | `src/index.js`（`isRerank`） | 一致 | — | — | — |
| 23 | 图像生成/编辑 | 已对齐 | `relay-router.go:165-168` | `src/index.js`（`isImages`、`isImageEdits`） | 一致 | — | — | — |
| 24 | `/v1/images/variations` | 部分实现 | `relay-router.go:169`（上游亦 `RelayNotImplemented`） | `src/index.js:6486-6489`（501 显式拒绝） | 双方都不可用，提示文案不同 | P2 | S | 无 |
| 25 | 音频 speech/transcriptions/translations | 已对齐 | `relay-router.go:140-146` | `src/index.js`（`isAudio`） | 一致 | — | — | — |
| 26 | Realtime WebSocket | 已对齐 | `relay-router.go:85` | `src/index.js`（realtime WS 分支） | 一致 | — | — | — |
| 27 | DeepSeek tools / alpha search | 已对齐 | `relay-router.go:115-123` | `src/tool_proxy.js:13-15` | 一致 | — | — | — |
| 28 | 模型发现（`GET /v1/models`、`/v1beta/openai/models`、`/v1/models/:model`） | 部分实现 | `relay-router.go:25-59,159` | `src/index.js:6225-6236`（GET 分支齐；**缺** `POST /v1/models/*path`） | 把 Gemini 挂在 OpenAI base URL 上的 SDK 会 404 | P2 | S | 无 |
| 29 | `files` / `fine-tunes` | 已对齐 | `relay-router.go:170-178`（全部 `RelayNotImplemented`） | A 无路由 → 404 | 上游 501 + `api_not_implemented`，A 返回 404；两者均不可用 | P2 | S | 无 |
| 30 | Midjourney 代理（全部 `submit/*` + `/mj/task/*`） | 已对齐 | `relay-router.go:225-231` | `src/relay/mjproxy.js:44-47,85-88`、`src/relay/mjproxy.js:679` | 一致 | — | — | — |
| 31 | 视频/任务（`/v1/videos`、`/v1/video/*`、`remix`、`artifacts`） | 已对齐 | `router/video-router.go`、`router/task-router.go` | `src/video/routes.js`、`src/video/video.js`、`src/index.js` 接线 | 一致 | — | — | — |
| 32 | 任务插件宿主协议（activate/dryrun/status/versions/icon/rollback） | 已对齐 | `router/task-plugin-protocol-router.go`、`router/plugin-router.go:1-707` | `src/index.js:5330+`、`src/plugin_management_gap008.js` | 协议面一致 | — | — | — |
| 33 | 任务插件内置生态 | 缺失 | `plugins/tasks/`（11 个厂商：alibaba/doubao/google/hailuo/jimeng/kling/sora/sunoapi/vertex-ai/vidu/xai） | `src/tasks/plugins.js:36-47`（仅 video/image/veo 3 个） | 上游能直连的 8 家视频/音乐厂商，CF 侧无法用 | P0 | L | 账单、渠道类型 |
| 34 | 请求插件宿主（instances / dry_run） | 部分实现 | `router/plugin-router.go`、`router/api-router.go` `/api/request_plugin/*` | `src/index.js:5247-5293`（写路径 `gap008Deferred` → 501）、`5266-5320`（dry_run 可用） | 实例增改删在 CF 上被 501 拦 | P1 | M | #35 |
| 35 | 请求插件内置转换 | 缺失 | `plugins/tasks/{request-filter,request-redact,param-override,content-moderation,image-compress,auto-reasoning}`（6 个） | 无同名实现（`grep` 0 命中） | 内容审核/参数改写/自动推理开关等能力缺失 | P1 | M | #34 |
| 36 | 插件管理/市场（上传/版本/图标/回滚/市场安装更新） | 部分实现 | `router/plugin-router.go`、`web/src/features/task-plugins/lib/marketplace-install.ts` | `src/index.js:5245-5330`；市场 index/source 写操作走 `gap008Deferred` | 市场安装/更新按钮在 CF 侧必然失败 | P1 | M | #33 |
| 37 | 模型定价/倍率/分组/预填充分组 | 已对齐 | `api-router.go` `/api/option/*`、`/api/prefill_group/*` | `src/model_pricing.js`、`src/option_registry.js`、`src/index.js:736` | 一致 | — | — | — |
| 38 | 订阅 plans / 自助订阅 | 已对齐 | `api-router.go:177-211` | `src/billing/index.js`（handleSubscription） | 一致 | — | — | — |
| 39 | 订阅 admin（plans/bind/reset/user_subscriptions/invalidate） | 已对齐 | `api-router.go` `/api/subscription/admin/*` | `src/billing/index.js:1243-1300`、`152` | 一致 | — | — | — |
| 40 | 支付（stripe/epay/creem/waffo） | 已对齐 | `api-router.go:120-137,180-190` | `src/billing/index.js:130-152`、`src/billing/payment/*` | 一致 | — | — | — |
| 41 | WaffoPancake 商户上架（catalog/pair/save/subscription-product[/-options]） | 缺失 | `api-router.go:229-233` | `grep 'waffo-pancake/(catalog|pair|save|subscription-product)'` **0 命中** | 无法在 CF 管理端完成 WaffoPancake 商户配对/商品上架；只能用 `payment_config` 手填 | P2 | M | 支付配置表 |
| 42 | 兑换码（含 batch/invalid/search） | 已对齐 | `api-router.go` `/api/redemption/*` | `src/index.js` handleRedemption | 一致 | — | — | — |
| 43 | 数据看板（`/api/data/*`、perf-metrics、consistency） | 已对齐 | `api-router.go:361-365` | `src/index.js:686-690,4186` | 一致 | — | — | — |
| 44 | 日志（查询/搜索/导出/清理/统计） | 已对齐 | `api-router.go` `/api/log/*` | `src/index.js` handleLog | 一致 | — | — | — |
| 45 | 审计日志 | 已对齐 | `router/api-router.go` `/api/log/audit` 等 | `src/index.js`（`audit()` 多处）、`src/audit*.js` | 一致 | — | — | — |
| 46 | 系统设置 option 注册表 | 已对齐 | `api-router.go` `/api/option/*` | `src/option_registry.js`（含 checkin/email 等键） | 键面一致，UI 覆盖见 §7 | — | — | — |
| 47 | 系统任务（current/history/log-cleanup） | 已对齐 | `api-router.go` `/api/system-task/*` | `src/index.js`（`log-cleanup` 等） | 一致 | — | — | — |
| 48 | 系统信息/多实例（instances/stale-instances/sync） | 部分实现 | `api-router.go` `/api/system-info/*` | `src/index.js` handleSystemInfo（`touchSystemInstance` 单实例语义） | 多节点视图退化为单实例 | P2 | S | 无 |
| 49 | 性能（stats/disk_cache/gc/logs/reset_stats） | 部分实现 | `api-router.go` `/api/performance/*` | `src/index.js` handlePerformance（`disk_cache`/`gc` 为 no-op） | Workers 无磁盘缓存，管理动作"成功但无效果" | P2 | S | 无 |
| 50 | 模型元数据/厂商/缺失模型/上游同步 | 已对齐 | `api-router.go` `/api/models/*`、`/api/vendors/*` | `src/model_admin_route.js:42-45,312-360`、`src/model_sync_gap036.js` | 一致 | — | — | — |
| 51 | io.net deployments（全 18 条） | 已对齐 | `api-router.go` `/api/deployments/*` | `src/model_admin_route.js:460-625`、`src/ionet_deployments.js` | 一致（含 containers/logs/extend/name） | — | — | — |
| 52 | 排行榜 rankings | 已对齐 | `api-router.go` `/api/rankings` | `src/rankings.js`、`src/index.js` | API 一致，**无前端页** | P1 | S | §7 |
| 53 | 价格页 pricing API | 已对齐 | `api-router.go` `/api/pricing` | `src/model_pricing.js`、`src/index.js` | API 一致，**无前端页** | P1 | S | §7 |
| 54 | about/privacy/agreement/notice/uptime | 已对齐 | `api-router.go` `/api/about` 等 | `src/index.js`（`/api/about`）、`src/public_info.js` | API 一致，**前端仅 landing 未消费** | P1 | S | §7 |
| 55 | authz 权限目录（Casbin） | 已对齐 | `router/authz-router.go:14-19` | `src/authz*.js`、`/api/authz/catalog` | 一致 | — | — | — |
| 56 | 邮件投递 | 部分实现 | `common/constants.go:104-109`（SMTP/StartTLS/SSL）、`service/email_binding.go` | `src/index.js:4436-4446`（仅 `MAIL_WEBHOOK_URL` + `EMAIL_MOCK`） | 无法直连 SMTP/Resend/Outlook，需自建 webhook 中转 | P1 | M | 无 |
| 57 | 低额度提醒（quota reminder） | 缺失 | `model/quota_reminder.go`（本漂移新增） | `grep quota_reminder` **0 命中** | 余额不足不再主动通知用户 | P2 | M | #56 |
| 58 | 更新检查（前端 system-update） | 缺失 | `web/src/features/system-update/*`（releases/store/api） | `grep check_update|CheckUpdate` **0 命中** | 管理端无"有新版本"提示 | P2 | S | 无 |

### 3.1 CF 独有（A 有、上游无）

| 端点/能力 | A 证据 | 说明 |
|---|---|---|
| `GET /api/__runtime_info` | `src/billing/index.js:141` | 运行时自检；上游无 |
| `POST /api/internal/maintenance` | `src/billing/index.js:135` | 定时维护入口（Cron Trigger 配套） |
| `GET /api/user/topup/status` | `src/billing/payment/gap014.js:57` | 单笔充值状态（上游按订单列表轮询） |
| `GET/PUT/POST /api/option/payment_config` | `src/billing/index.js:83,1128-1145` | **把上游分散的多个 payment 选项键合并成一个端点**；上游管理端 UI 无法直接复用（双向不兼容，需适配层） |
| `/config`（非 `/api/config`） | `src/index.js:571` | 前端引导配置，上游只有 `/api/config` |

---

## 4. 渠道类型逐型对照

A 侧解析顺序：`src/channel_adapter.js:190-197` → 先 Vertex，再 `channel_registry_gap005.js`（已注册类型），最后 OpenAI/Anthropic/Gemini 基础矩阵。

| 类型 | 名称 | B | A 后端 | A 前端标注 |
|---|---|---|---|---|
| 1 | OpenAI | ✅ | 原生 | native |
| 3 | Azure OpenAI | ✅ | 原生（`native_adapters.js:823`） | **unsupported（错标）** |
| 4 | Ollama | ✅ | 原生（`:824`） | **unsupported（错标）** |
| 14 | Anthropic | ✅ | 原生 | native |
| 15 | 百度文心千帆 | ✅ | 原生（`:828`） | **unsupported（错标）** |
| 17 | 阿里通义 | ✅ | 原生（`:833`） | compatible |
| 18 | 讯飞星火 | ✅ | 原生（`:834`） | **unsupported（错标）** |
| 23 | 腾讯混元 | ✅ | 原生（`:830`） | **unsupported（错标）** |
| 24 | Gemini | ✅ | 原生 | native |
| 33 | AWS Bedrock | ✅ | 原生（`:825`） | **unsupported（错标）** |
| 34 | Cohere | ✅ | 原生（`:826`） | **unsupported（错标）** |
| 37 | Dify | ✅ | 原生（`:829`） | **unsupported（错标）** |
| 39 | Cloudflare AI | ✅ | 原生（`:831`） | **unsupported（错标）** |
| 41 | Vertex AI | ✅ | 原生（`channel_registry_vertex.js`） | **unsupported（错标）** |
| 44 | MokaAI | ✅ | 原生（`:835`） | compatible |
| 46 | 百度千帆 V2 | ✅ | 原生（`:832`） | **unsupported（错标）** |
| 47 | Xinference | ✅ | 原生（`:836`） | compatible |
| 49 | Coze | ✅ | 原生（`:833`） | **unsupported（错标）** |
| 2/5 | MJ Proxy / Plus | ✅ | 走 MJ 代理通道 | unsupported |
| 36/50-57/61 | Suno/Kling/Jimeng/Vidu/Doubao/Sora/Replicate/Codex/ACP/TaskPlugin | ✅ | **无适配器**（任务插件侧仅 3 个） | unsupported |
| 8/16/20/25/26/27/31/35/40/42/43/45/48 | OpenAI 兼容族 | ✅ | OpenAI 透传 | compatible |

**结论**：后端原生适配 **18 型**；前端类型表仅标 3 个 `native`、15 个 `compatible`、其余 `unsupported` —— **12 型被错标为不可用**（`public/js/admin-logic.js:50-95` 与 `src/channels/native_adapters.js:822-836` 不一致）。这是本报告新发现的**前后端一致性缺陷**，修复成本 S（改表 + 增加动态来源），但影响管理员判断，建议 P1。

> **状态更新（2026-12-14）——本节结论已不适用于 current beta**：`7bec748` 已把这 12 型
> （3/4/15/18/23/33/34/37/39/41/46/49）连同 17/44/47/58 改为 `native`，前端表与
> `NATIVE_ADAPTERS` 一致；`tests/test_channel_type_frontend_lock.mjs` 锁死表值，并按
> `src/index.js` 的生产解析链做双向复核（见 `reports/newapi-channel-types-audit-20261214.md`）。
> 上表 `A 前端标注` 列是审计时（`7bec748^`）的快照，保留作为历史对照；**当前值是 `native`**。
> 剩余未做项只有「动态来源」（需改后端契约），不属本缺陷的阻断项。

---

## 5. relay 协议面对照

| 协议面 | B | A | 判定 |
|---|---|---|---|
| `/v1/chat/completions` | `relay-router.go:105` | ✅ | 已对齐 |
| `/v1/completions` | `:102` | ✅ | 已对齐 |
| `/v1/edits` | `:130` | ✅ | 已对齐 |
| `/v1/moderations` | `:164` | ✅ | 已对齐 |
| `/v1/responses` + `/compact` + WS | `:78,110` | ✅ | 已对齐 |
| `/v1/messages`（Claude） | `:97` | ✅ | 已对齐 |
| `/v1/messages/count_tokens` | 注释掉（`:96`） | ❌ | 双方均无 |
| `/v1beta/*`（Gemini）+ countTokens | `:218` | ✅ | 已对齐 |
| `/v1/embeddings`、`/v1/engines/:model/embeddings` | `:135,156` | ✅ | 已对齐 |
| `/v1/rerank` | `:151` | ✅ | 已对齐 |
| `/v1/images/{generations,edits}` | `:165-168` | ✅ | 已对齐 |
| `/v1/images/variations` | `:169` 501 | 501（文案不同） | 部分实现 |
| `/v1/audio/{speech,transcriptions,translations}` | `:140-146` | ✅ | 已对齐 |
| `/v1/realtime` WS | `:85` | ✅ | 已对齐 |
| `/v1/alpha/search`、`/v1/tools/{search,fetch}` | `:115-123` | ✅ | 已对齐 |
| `POST /v1/models/*path` | `:159` | ❌ | **缺失** |
| `/v1/files*`、`/v1/fine-tunes*` | `:170-178` 501 | 404 | 部分实现（状态码差异） |
| `/mj/submit/*`、`/mj/task/*`、`/mj/image/:id` | `:225-231` | ✅ | 已对齐 |
| `/pg/chat/completions` | `:69` | ✅ `src/playground.js:22` | 已对齐 |
| `/v1/videos`、`/v1/video/*`、`/v1/tasks*` | `video-router.go`/`task-router.go` | ✅ | 已对齐 |

---

## 6. 插件生态对照

| 类别 | B（`plugins/tasks/`） | A | 判定 |
|---|---|---|---|
| 视频/音乐供应商 | alibaba, doubao, google, hailuo, jimeng, kling, sora, sunoapi, vertex-ai, vidu, xai（11） | video, image, veo（`src/tasks/plugins.js:36-47`） | 缺失 8 家 |
| 请求转换 | request-filter, request-redact, param-override, content-moderation, image-compress, auto-reasoning（6） | 无 | 缺失 6 个 |
| 宿主协议 | `pluginkit/*`、`pkg/jsplugin/*`、`task-plugin-protocol-router.go` | `plugin_management_gap008.js`、`plugin_registry_gap008.js`、`src/index.js:5245-5330` | 已对齐 |
| 市场/安装/更新 | `plugins/embed.go`、`web/.../marketplace-install.ts` | 写操作 501（`gap008Deferred`） | 部分实现 |
| 按渠道启用插件 | `pluginkit/route_toggle*.go`（本漂移新增） | 无粒度 | 缺失 |

---

## 7. 前端矩阵

### 7.1 规模对比

| 维度 | B（React + TanStack Router） | A（原生 JS 静态页） |
|---|---|---|
| 路由/页面文件 | 71 个 `web/src/routes/**/*.tsx` | 16 个 HTML（7 顶层 + 9 `pages/`） |
| 源码规模 | 1508 个 `.ts/.tsx` | 8793 行 `public/js/*.js` |
| 用户端页面 | dashboard/models/keys/logs(3)/playground/chat/profile/security/subscriptions/wallet/task-plugins/usage-logs/channels/users/redemption-codes/request-processing/system-info + 公开页 pricing(2)/rankings/about/privacy/agreement/setup | 9 个 hash tab：playground/models/tokens/logs/midjourney/balance/aff/settings/security（`public/js/router.js:5-14`） |
| 管理端设置 | 8 分区 / **39 个子页**（`web/src/features/system-settings/*/section-registry.tsx`） | 5 个 tab：pricing/groups/ratelimit/ops/audit + 6 大分区（`public/admin.html:359,437,488,537,699,760`） |

### 7.2 用户端逐页

| 页面 | B | A | 判定 | 影响 | 严重度 | 工作量 | 依赖 |
|---|---|---|---|---|---|---|---|
| 登录（密码/2FA/Passkey/OAuth） | `(auth)/sign-in.tsx`、`otp.tsx`、`oauth.tsx` | `public/login.html` + `public/js/login.js:167-190`（**仅密码 + GitHub + 邮箱注册**） | 部分实现 | 已启用 2FA 的账号在 CF 前端**无法完成第二因子**；Passkey/OAuth 多 provider 无入口 | **P0** | M | #3 #4 #7 后端已有 |
| 注册（含 Turnstile） | `sign-up.tsx`、`register.tsx` | `login.html:94` 内联表单 | 已对齐 | — | — | — | — |
| 找回/重置密码 | `forgot-password.tsx`、`reset.tsx`、`user/reset.tsx` | `reset-password.html`、`reset-confirm.html` | 已对齐 | — | — | — | — |
| 首页/落地 | `index.tsx`（消费 `/api/about`、`home_page_content`、公告） | `public/index.html` + `public/js/index.js`（**不消费 any 公开内容 API**） | 部分实现 | 运营配置的首页内容/公告/关于不展示 | P1 | S | #54 |
| 模型广场 | `models/index.tsx`、`$section.tsx`（含排序/按用量） | `public/pages/models.html` | 部分实现 | 无排序、无按用量视图 | P1 | M | #52 |
| 模型详情/价格页 | `pricing/index.tsx`、`pricing/$modelId` | 无 | 缺失 | 对外无价格公示页 | P1 | S | #53 |
| Playground | `_authenticated/playground` | `public/pages/playground.html` | 已对齐 | — | — | — | — |
| Chat（会话/分享链接） | `chat/$chatId.tsx`、`chat2link.tsx` | 无 | 缺失 | 无多轮会话/分享 | P2 | L | 无 |
| 令牌管理 | `keys/index.tsx` | `pages/tokens.html` | 已对齐 | — | — | — | — |
| 日志（含审计页） | `usage-logs/index|$section|audit` | `pages/logs.html`（**无审计 tab**） | 部分实现 | 用户看不到自己的操作审计 | P1 | S | #45 |
| 钱包/充值 | `wallet/index.tsx` | `pages/balance.html` | 部分实现 | 无充值订单列表/状态轮询页 | P1 | M | #40 |
| 订阅 | `subscriptions/index.tsx` | 无（**`grep subscription public/` 0 命中**） | 缺失 | 后端 plans/自助订阅已实现，前端完全不可达 | **P0** | M | #38 已就绪 |
| 邀请 | — | `pages/aff.html` | 已对齐 | — | — | — | — |
| 个人资料/设置 | `profile/index.tsx` | `pages/settings.html` | 已对齐 | — | — | — | — |
| 安全中心（密码/2FA/Passkey/会话/access token） | `security/index.tsx` | `pages/security.html`（**2FA 启用/Passkey/会话管理缺失**） | 部分实现 | 用户无法自助开启 2FA/管理登录会话 | **P0** | M | #3 #4 #5 |
| 任务列表（MJ/视频/图片） | `_authenticated/...` 任务相关 | `pages/midjourney.html`（仅 MJ） | 部分实现 | 视频/图片任务无列表页 | P1 | M | #31 |
| 任务插件页 | `task-plugins/index.tsx` | 无 | 缺失 | 插件安装/启用无 UI | P1 | M | #36 |
| 请求处理页 | `request-processing/index.tsx` | 无 | 缺失 | 请求插件实例无 UI | P2 | M | #34 |
| 系统信息页 | `system-info/index.tsx` | 无 | 缺失 | 用户看不到节点/实例信息 | P2 | S | #48 |
| 排行榜 | `rankings/index.tsx` | 无 | 缺失 | 后端 `/api/rankings` 有、页面无 | P1 | S | #52 |
| 关于/隐私/协议 | `about/index.tsx`、`privacy-policy.tsx`、`user-agreement.tsx` | 无 | 缺失 | 合规页缺失（后端有内容 API） | P1 | S | #54 |
| 安装向导 | `setup/index.tsx` | 后端 `/api/setup` 有（`src/index.js:573`），前端无 | 缺失 | 首次部署只能靠 API 完成 | P1 | S | 无 |
| 错误页 | `(errors)/401|403|404|500|503` | 无 | 缺失 | 体验差异 | P2 | S | 无 |

### 7.3 管理端逐块

| 管理块 | B | A | 判定 | 影响 | 严重度 | 工作量 | 依赖 |
|---|---|---|---|---|---|---|---|
| 渠道管理 | `_authenticated/channels` | `admin.html:359` | 部分实现 | 无插件路由/亲和可视化 | P1 | M | #15 #16 |
| 用户管理 | `_authenticated/users` | `admin.html:437` | 已对齐 | — | — | — | — |
| 兑换码 | `redemption-codes` | `admin.html:488` | 已对齐 | — | — | — | — |
| 系统设置（8 分区 39 页） | `system-settings/**` | `admin.html:537` 5 tab | **缺失大头** | 认证/OAuth/Passkey/机器人防护、计费/货币/支付、内容（公告/FAQ/uptime/chat）、站点（导航/模块）、运维（邮件/日志/性能/更新）、请求策略、模型、安全 均无 UI | **P0** | L | #46 后端键已就绪 |
| 模型元数据/倍率 | `system-settings/models` | `admin.html:699,739` | 部分实现 | 缺排序/按用量/同步冲突处理 | P1 | M | #50 |
| 数据看板 | `dashboard/index|$section` | `admin.html:760` | 部分实现 | 缺按模型/按渠道维度 | P1 | M | #43 |
| 日志/审计 | `usage-logs/**` | 后端有，admin 无独立块 | 缺失 | 管理员无法在 UI 查审计 | P1 | S | #45 |
| 任务插件管理 | `task-plugins` | 无 | 缺失 | — | P1 | M | #36 |
| 订阅管理 | `system-settings/billing`（订阅分区） | 无 | 缺失 | plans 只能走 API | P1 | M | #39 |
| 系统信息/实例 | `system-info` | 无 | 缺失 | — | P2 | S | #48 |
| 请求策略 | `system-settings/request-policies` | 无 | 缺失 | — | P2 | M | #34 |
| 安全（限流/SSRF/机器人） | `system-settings/security` | 仅 ratelimit tab | 部分实现 | 无 SSRF/机器人防护配置 | P1 | M | 无 |
| 站点内容（公告/FAQ/uptime） | `system-settings/content` | 无 | 缺失 | — | P1 | M | 无 |
| 运维（邮件/日志/性能/更新） | `system-settings/operations` | 仅 ops tab（部分） | 部分实现 | 无邮件/更新配置 | P1 | M | #56 #58 |

---

## 8. 后端已就绪但前端不可达（"有 API 无入口"清单）

按"补齐前端即可拿到的能力"排序，这些是**边际收益最高**的一批：

| 能力 | 后端证据 | 缺的前端 |
|---|---|---|
| 订阅（plans/自助购买/我的订阅） | `src/billing/index.js` handleSubscription + admin | 用户订阅页 + 管理订阅页 |
| 2FA / Passkey / 会话管理 | `src/index.js:1440-1558`、`src/auth/passkey_http.js` | 安全中心子页 + 登录第二因子 |
| Access Token（PAT + scope 选择） | `src/auth/access_token.js:195-198` | 安全中心 PAT 页 |
| 签到 | `src/index.js:1562-1600` | 用户端签到入口 |
| 排行榜 | `src/rankings.js` | `/rankings` 页 |
| 价格/模型详情 | `src/model_pricing.js` | `/pricing` 页 |
| 关于/隐私/协议/公告/首页内容 | `src/index.js` `/api/about`、`src/public_info.js` | 公开页 + landing 消费 |
| 安装向导 | `src/index.js:573` `/api/setup` | `setup` 页 |
| io.net deployments（18 端点） | `src/model_admin_route.js:460-625` | 管理端部署页 |
| 厂商目录/预填充分组 operations | `src/model_admin_route.js:312-360` | 管理端 UI |
| 系统任务/系统信息/性能 | `src/index.js` handleSystemTask/SystemInfo/Performance | 管理端页 |
| 审计日志 | 后端 `audit()` 全链路 | 管理端审计页 |
| 任务/视频任务列表 | `src/video/routes.js` | 用户任务页 |
| Waffo 上架（除 5 条缺失端点） | `src/billing/index.js` | 支付配置 UI |

---

## 9. 汇总计数

### 9.1 后端（§3，共 58 条功能条目）

| 判定 | 条数 | 条目号 |
|---|---|---|
| 已对齐 | 44 | 1-14, 17-23, 25-27, 29-32, 37-40, 42-47, 50-55 |
| 部分实现 | 9 | 15, 16, 24, 28, 34, 36, 48, 49, 56 |
| 缺失 | 5 | 33, 35, 41, 57, 58 |
| CF独有 | 5（另列 §3.1） | — |
| 上游已删除 | 0 | — |

### 9.2 端点级（方法+路径）

| 口径 | B | A |
|---|---|---|
| 注册路由 | 337（`router/*.go` 静态解析） | — |
| 唯一路径 | 286 | 304 个路径字面量（含少量出站 URL/夹具，为上界） |
| 三轮复核后**确认缺失** | — | 8 条：`/api/option/waffo-pancake/{catalog,pair,save,subscription-product,subscription-product-options}`、`POST /v1/models/*path`、`files`/`fine-tunes`（上游 501，A 404） |

### 9.3 前端

| 判定 | 用户端（21 条） | 管理端（12 条） | 合计（33 条） |
|---|---|---|---|
| 已对齐 | 6 | 2 | 8 |
| 部分实现 | 6 | 4 | 10 |
| 缺失 | 9 | 6 | 15 |
| 规模差距 | 页面文件 16 vs 71；设置子页 5 vs 39 | | |

### 9.4 渠道类型

| 判定 | 数量 |
|---|---|
| 后端原生适配 | 18 |
| OpenAI 兼容透传 | 15 |
| 无适配器 | 22（含 8 家视频/音乐厂商） |
| **前端错标为 unsupported（实为后端可用）** | **12** |

---

## 10. 补齐优先级（仅建议，不在本次范围）

### P0（阻断核心商业/安全流程）

1. **前端登录第二因子 + 安全中心**：已启用 2FA/Passkey 的用户在 CF 前端无法登录/自助管理 → 等于把账号锁在门外。后端 100% 就绪，纯前端工作量 M。
2. **订阅前端（用户 + 管理）**：`/api/subscription/*` 与 admin 全就绪，前端 0 覆盖 → 订阅收入通道在 CF 侧不可用。
3. **管理端系统设置 8 分区**：认证/OAuth/Passkey/机器人防护、支付、内容、站点、运维、请求策略、安全全部无 UI，管理员只能手改 D1/调 API。
4. **任务插件生态 8 家厂商**：视频/音乐商业化能力缺失（依赖 #16 渠道类型 + 账单）。

### P1（能力可达性 / 一致性）

5. 渠道类型前端表与后端适配器对齐（S，消除 12 处错标）。
6. 请求插件内置 6 个转换（内容审核/参数改写等，M）。
7. 插件市场安装/更新写路径解除 501（M，依赖市场源策略）。
8. 邮件多 provider（SMTP/Resend/Outlook）替代 webhook-only（M）。
9. 公开页：pricing / rankings / about / privacy / agreement / 公告（各 S，后端 API 已就绪）。
10. 日志审计页 + 管理端审计块（S）。
11. 渠道运维/亲和可视化（M）。
12. 模型广场排序与按用量视图（M）。

### P2（体验/运维细节）

13. WaffoPancake 上架 5 端点（M）。
14. `POST /v1/models/*path`（S）。
15. `files`/`fine-tunes` 返回 501 而非 404（S，与上游状态码一致）。
16. 性能 3 项在 Workers 语义下的明确"不支持"文案（S，避免 no-op 误导）。
17. 多实例视图 / 低额度提醒 / 更新检查（各 S-M）。
18. Chat 会话页、错误页、系统信息页（M/S）。

---

## 11. 本轮未覆盖与风险

| 项 | 说明 |
|---|---|
| 计费精度对账 | 未做逐模型 × 逐渠道的实扣对账（需跑流量），仅比对端点与定价来源 |
| 协议转换正确性 | 未验证 Anthropic↔OpenAI / Gemini↔OpenAI 转换的字段级保真（仅确认注册表存在） |
| 动态插件路由 | B 的插件可动态挂载 HTTP 路由（`pluginkit/routing.go`），静态解析 337 条不含这部分，故"缺失 8 条"是**静态面**的下界 |
| A 侧 path 字面量上界 | 304 条含出站上游 URL 与测试夹具，实际服务端路由数略低 |
| i18n 覆盖 | 未逐 key 比对（B `web/src/i18n` 多语言 vs A 双语 `data-i18n-*`） |
| 前端渲染一致性 | 未做视觉/交互回归，只做页面清单级对照 |

**审计声明**：本次未修改 `src/**`、`public/**`、`package.json`、`tests/**`；未合并 beta/main；未部署；未读取任何凭据文件内容。唯一新增文件为本报告。
