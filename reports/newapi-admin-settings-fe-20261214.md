# P0-3 管理端系统设置前端（2026-12-14）

分支 `fix/newapi-fe-admin-settings-20261214`（基于 `origin/beta`）。本文只记录
本分支的交付内容、覆盖矩阵、验证证据，以及**在实现过程中发现但未修复**的后端缺口。

上游差距报告 `reports/newapi-gap-frontend-backend-20261214.md` 的结论是：后端
option 面（`src/option_registry.js` 265 个键 + `/api/option/*` 路由）与上游
near-aligned，真正缺的是前端——上游 8 个大类 / 39 个系统设置子页，本仓库管理端
只有 5 个「计费与限流」标签。本分支补的是这部分前端，**不改任何后端契约**。

## 1. 交付

| 文件 | 作用 |
| --- | --- |
| `public/js/admin-settings-schema.js` | 7 个小节的字段声明（键名、类型、双语标签、枚举、提示） |
| `public/js/admin-settings-logic.js` | 回显、校验（镜像后端 `validateOptionWrite`）、差异计算、请求构造、Passkey 变更描述 |
| `public/js/admin-settings.js` | 视图：小节切换、未保存标记、保存 / 重载、Passkey 域名预览 + 二次确认 |
| `public/admin.html` | 新增 `data-nav="settings"` 与 `#view-settings`；原 `options` 页改名为「计费与限流」 |
| `public/js/admin-core.js` | `ROUTES` 增加 `settings` |
| `public/styles/admin.css` | 未保存标记、多卡片隐藏规则（复用 `dashboard.css` 的 `.settings-card` / `.checkbox-inline`） |
| `tests/test_admin_settings_frontend.mjs` | 新增验收用例（25 项，含视图渲染与 UI 保存路径） |
| `tests/test_admin_frontend.mjs` | 新脚本纳入语法 / 接线检查，API 白名单补两条路由 |
| `package.json` | `test:unit` 追加 `test_admin_settings_frontend.mjs` |

界面口径：7 个小节（认证与安全、支付渠道、额度与计费、站点、内容与通知、日志与运维、
请求策略），窄屏（≤640px）单列；除字段标签与必要提示外没有说明性文案；未保存的小节
在标签上带圆点提示。

## 2. 覆盖矩阵（只暴露"改了会生效"的键）

`OPTION_KEYS` 里 265 个键，只有一小部分被 `src/**/*.js` 真正读取。界面只暴露后者；
"被读取"由 `tests/test_admin_settings_frontend.mjs` 的 `no dead switches` 用例自动
守住（剥掉注释后按标识符边界全文检索，命中至少要有一处真实读取）。

| 小节 | 键 | 运行时消费者 |
| --- | --- | --- |
| auth | `TurnstileCheckEnabled` / `TurnstileSiteKey` / `TurnstileSecretKey` | `src/turnstile.js:25-27` |
| auth | `passkey.enabled` / `rp_display_name` / `attachment_preference` / `user_verification` / `allow_insecure_origin` | `src/auth/passkey_settings.js:24-31` |
| auth（独立端点） | `passkey.rp_id` / `passkey.legacy_rp_ids` / `passkey.origins` | `src/option_passkey_write.js:21-33`, `src/auth/auth_database.js:109` |
| payment | `PayMethods` / `PayAddress` / `EpayId` / `EpayKey` | `src/billing/payment/epay.js:97-109` |
| payment | `MinTopUp` / `Price` | `src/billing/index.js:139`, `:214` |
| payment | `StripePriceId` / `StripeUnitPrice` / `StripeMinTopUp` / `StripePromotionCodesEnabled` | `src/billing/payment/stripe.js:135-138`, `src/billing/index.js:517` |
| payment | `CreemApiKey` / `CreemProducts` / `CreemTestMode` | `src/billing/payment/creem.js:84-87` |
| payment | `WaffoEnabled` / `WaffoSandbox` / `WaffoPayMethods` | `src/billing/payment/waffo.js:56-62` |
| payment | `WaffoPancakeMerchantID` / `StoreID` / `ProductID` / `MinTopUp` / `PrivateKey` | `src/billing/waffo_pancake_admin.js:37-38,140-146`, `src/billing/payment/waffo_pancake.js:62-63` |
| quota | `QuotaPerUnit` | `src/billing/index.js:180` |
| quota | `ExposeRatioEnabled` | `src/index.js:4839`, `src/ratio_sync_gap037.js:519` |
| quota | `AutoGroups` / `MaxTokenAutoGroups` / `DefaultUseAutoGroup` | `src/token_auto_groups.js:121,165-172` |
| site | `ServerAddress` | `src/option_passkey_write.js:21-33` |
| content | `Notice` / `About` / `HomePageContent` / `legal.user_agreement` / `legal.privacy_policy` | `src/index.js:5540-5546` |
| content | `console_setting.uptime_kuma_groups` | `src/index.js:5562` |
| ops | `performance_setting.monitor_enabled` 及三个阈值 | `src/system_ops.js:475-478` |
| ops | `model_deployment.ionet.enabled` / `api_key` | `src/ionet_deployments.js:11-12` |
| policy | `RetryTimes`、两个状态码表、`AutomaticDisableKeywords`、`AutomaticDisableChannelEnabled`、`AutomaticEnableChannelEnabled`、`ChannelDisableThreshold` | `src/option_request_policy.js:84-90` |
| policy | `monitor_setting.*`（4 键） | `src/option_request_policy.js:91-94` |
| policy | `channel_affinity_setting.*`（7 键） | `src/option_request_policy.js:95-101` |

保存路径：通用小节逐键 `PUT /api/option/`（后端只接受单键 `{key,value}`），请求策略
小节一次性 `PATCH /api/option/request_policy`（枚举 / 亲和规则按整份快照校验），
Passkey 域名 `PUT /api/option/passkey/domains`（先 `preview`，若会删除已有 RP ID 再按
`removal_confirmation` 二次确认）。只提交确实改动的键；密码框留空表示"不修改"。

## 3. 后端缺口（本次记录，不在本分支修复）

1. **充值分组倍率键名不一致（真 bug）**：注册表/`options` 表用 `TopupGroupRatio`，但
   `src/billing/index.js:193` 读的是 `TopUpGroupRatio`（大写 U）。经 `PUT /api/option/`
   写入的 `TopupGroupRatio` 永远不生效，计费退回 `GroupRatio`。界面因此**不暴露**
   该键，避免做出"能改但无效"的开关。需要后端决定统一到哪一侧并做数据迁移。
2. **支付渠道密钥走 Worker secret，不在 D1**：`STRIPE_API_SECRET` /
   `STRIPE_WEBHOOK_SECRET`（`src/billing/payment/stripe.js:133-134`）、
   `CREEM_WEBHOOK_SECRET`（`creem.js:85`）、`WAFFO_*`（`waffo.js:57-60`）只能在部署侧
   配置。注册表里的 `StripeApiSecret` / `StripeWebhookSecret` / `CreemWebhookSecret` /
   `WaffoApiKey` / `WaffoPrivateKey` / `WaffoPublicCert` 没有运行时读取，界面不暴露。
3. **`WaffoMinTopUp` 未被读取**：最低充值走 `MinTopUp`/`StripeMinTopUp`/
   `WaffoPancakeMinTopUp`，`WaffoMinTopUp` 只出现在 `src/billing/index.js` 的可读键
   白名单里，没有消费者。
4. **env 驱动的键被注册表重复登记**：`DisplayTokenStatEnabled` 实际读
   `env.DISPLAY_TOKEN_STAT_ENABLED`（`src/dashboard_billing.js:80`）；
   `log_setting.max_range_days` 实际读 `env.DATA_MAX_RANGE_DAYS`
   （`src/index.js:4203`）；`DataExportInterval`、`Logo`、`TaskEnabled`、
   `ResendApiKey` 在 `src` 里没有消费者（注释除外）。
5. **`SelfUseModeEnabled` / `DemoSiteEnabled` 只写不读**：仅 `src/setup_security.js:188-189`
   写入，没有任何运行时读取点，因此没有可观察效果，界面不暴露。
6. **约 150 个注册表键没有任何运行时消费者**：`gemini.*`（thinking adapter、safety、
   version、imagine 模型、function-call 相关）、`announcements`、`api_info_enabled`、
   `faq`、`uptime_kuma_enabled`、`EmailDomainWhitelist`、`EmailProvider`、
   `MjNotifyEnabled`、`WorkerUrl` 等。这些不是前端缺口，是后端未接线；等后端有了读取点
   再补 UI（本次不造假开关）。
7. **批量写入缺失（体验向）**：`PUT /api/option/` 只接受单键，保存一个小节要发 N 个
   串行请求。界面已按此实现（失败时保留已成功的键并提示具体键名）；若后端提供批量
   端点可显著减少请求数，属可选优化。
8. **`GET /api/option/` 已合并请求策略行**：因此前端不再单独请求
   `/api/option/request_policy` 读取（写入仍用 PATCH）。该行为若无预警地变更，请求
   策略小节会回显空值——建议后端在返回结构文档里固定这条约定。

## 4. 验证

```bash
node tests/test_admin_settings_frontend.mjs   # 25 passed, 0 failed
node tests/test_admin_frontend.mjs            # 41 passed, 0 failed
node tests/test_subscription_frontend.mjs     # 35 passed, 0 failed
node tests/test_gap038_option.mjs             # pass 11, fail 0
node tests/test_passkey_domains.mjs           # 20 passed, 0 failed
node tests/test_passkey_settings_audit.mjs    # 15 passed, 0 failed
node tests/test_gap051_channel_affinity.mjs   # 8 passed, 0 failed
node tests/test_credential_scan_guard.mjs     # 53 项断言通过
```

`test_admin_settings_frontend.mjs` 的构成：3 个前端文件的 V8 语法编译；schema 唯一性
与双语；键必须存在于 `OPTION_KEYS` 且被运行时读取；前端 `coerce()` 的产物必须被后端
`validateOptionWrite` / `validateRequestPolicyPatch` 接受、非法输入双方同时拒绝；
`buildPatch` / `saveRequests` 的差异与请求形状；**在进程内用真实 Worker + node:sqlite
D1 垫片登录管理员做读写往返**（改额度 → PUT → 重新 GET → 无剩余差异；请求策略 PATCH
同理；Passkey 域名预览 + 应用），并在结束时复原被改动的值；**用最小 DOM 桩执行真正的
视图模块**（`Admin.views.settings.show()` → 渲染出全部字段 → 断言每个字段都在
HTML 里且回显服务端值、密码框为空），以及"改一个输入 → 点保存 → 后端落库"的 UI 路径、
空改动不提交、非法输入不发请求、切换小节不丢未保存输入；`admin.html` 的脚本顺序、
路由与视图存在性、`data-action` 与处理器的对应关系。

前端没有打包步骤（`public/js/*.js` 为经典脚本直接加载），"构建/类型检查"的等价物是
上述 V8 编译检查加 `test_admin_frontend.mjs` 的全量脚本语法检查。
