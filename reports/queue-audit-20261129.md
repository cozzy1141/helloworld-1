# 队列审计 · 2026-11-29

## 0. 审计口径与基线

- 审计对象：`reports/upstream-gap-queue.md` 中 44 项（P0 14、P1 22、P2 8，含 GAP-056）。
- 实际分支头：`8cfe9f87bc18fc72bd1d366d17a54e0425285846`（`feat(gap028): turnstile, email/critical/search rate limits`）。用户给出的 `f91e619845f591e2d7ec7e3ffc854a40761f8fc0` 是其祖先；`f91e619..HEAD` 多出 `afa94e9`（GAP-023）、`e491d4c`（GAP-055 后续）、`8cfe9f8`（GAP-028）。本报告按**实际 HEAD**做判定；若严格按 `f91e619` 快照，GAP-023/028 及 GAP-055 后续项不能计入。
- 证据仅取已提交内容：`git show HEAD:<path>`、`git grep ... HEAD -- <path>`、`git ls-tree -r --name-only HEAD`。未跟踪/未提交改动一律忽略；特别是 `src/auth/oauth_supplement.js`、`src/auth/password_encryption.js`、`tests/test_gap020_security.mjs`、`tests/test_gap027_auth_supplement.mjs` 以及 `package.json`、`src/index.js` 等 dirty 文件不计入证据。
- 判定规则：`DONE` 必须同时满足（1）HEAD 中存在实现/接线证据；（2）对应测试文件存在且出现在 HEAD `package.json` 的 `test:unit` 中；（3）相关 `reports/iteration-*.md` 最后一个非空行为 DONE 标记。组合标记（如 `GAP-012-036-DONE`、`GAP-032-033-DONE`、`GAP-039-040-DONE`）仅在编号被明确覆盖时接受。缺少任一条件记 `PARTIAL`；入口/运行时没有该能力且无 DONE 报告记 `MISSING`。
- 本次未运行测试、未跑回测、未改代码、未提交/推送/合并。

统计：`DONE` 19、`PARTIAL` 23、`MISSING` 2。

## 1. 44 项判定表

| 编号 | 名称 | verdict | 证据摘要 |
|---|---|---|---|
| GAP-001 | 任务/视频路由接线 | DONE | 实现：`src/index.js:252` 导入 `routeTaskRequest`，`:583` 调度；`src/tasks/routes.js:52,149` 覆盖 artifact 内容 GET/HEAD。测试：`tests/test_gap001_wiring.mjs` 在 `test:unit`。报告：末行 `GAP-001-DONE`。 |
| GAP-002 | 任务轮询 cron、超时/失败退款 | DONE | 实现：`src/index.js:266,315` 调度 `scheduledTaskPoll`，`src/tasks/service.js:351-388` 结算/退款，`src/tasks/refund_gap002.js:28`；`wrangler.toml:109` 含 `"* * * * *"`。测试：`test_gap002_wiring.mjs`、`test_gap002_refund.mjs` 在 `test:unit`。报告：`GAP-002-DONE`。 |
| GAP-003 | 任务插件协议族 | PARTIAL | 实现：`src/index.js:267,536` 接入 `routeTaskProtocolRequest`，`src/tasks/bridge_gap003.js:69,75,89` 覆盖 `:predictLongRunning`/Veo；但 `src/tasks/plugins.js:8-9` 仍写 image/responses TODO。测试：`test_gap003_unit/module/e2e.mjs` 存在但不在 `test:unit`。报告：无 DONE。 |
| GAP-004 | Midjourney 整组 | DONE | 实现：`src/index.js:255,537` 导入并调度 `routeMjRequest`，`src/relay/mjproxy.js:38-41,63-83`，`src/relay/mj_admin.js:5-6,20-21` 覆盖 `/api/mj/self` 与管理视图。测试：`test_gap004_mj.mjs`、`_poll.mjs`、`_admin.mjs` 在 `test:unit`。报告：PART1/PART2/PART3 均有 `GAP-004-*-DONE`。 |
| GAP-005 | 渠道适配器注册表 Azure/Bedrock/Ollama/Cohere | PARTIAL | 实现：`src/channel_registry_gap005.js:431` 有 `installGap005()`，但 `git grep installGap005` 仅命中模块与测试，`src/index.js`/`src/channel_adapter.js` 未导入调用。测试：`test_gap005_*` 存在但不在 `test:unit`。报告：`iteration-c-gap005-registry.md`、`iteration-005a-005b-025a-channel-registry.md` 末行非 DONE。 |
| GAP-006 | Vertex AI 渠道（type 41） | PARTIAL | 实现：`src/channels/vertex.js:1,608` 与 `src/channels/registry.js:13,17,21` 存在 `VERTEX_ADAPTER`，但主入口/主 `channel_adapter.js` 未接该 registry。测试：`test_channel_vertex.mjs`、`test_gap006_vertex.mjs` 不在 `test:unit`。报告：`GAP-006-P3-DONE` 存在，但接线条件不足。 |
| GAP-007 | 非 OpenAI 兼容厂商原生协议批次 | PARTIAL | 实现：`src/channels/gap007_registry.js:16` 仅注册 `[15,37,39]`（Baidu/Dify/Cloudflare）；无主入口调用，Ali/Xunfei/Tencent/BaiduV2/Coze/MokaAI/Xinference 与视频/任务类仍缺。测试：缺 `test:unit` 入口。报告：`GAP-007-P1-DONE`、`GAP-007-P2-DONE`，但范围未覆盖队列全量。 |
| GAP-008 | AdvancedCustom + 请求/响应插件 + 任务插件 API | DONE | 实现：`src/index.js:55,86` 注册适配器，`:430,4260+` 调度插件管理 API。测试：`test_gap008_advancedcustom.mjs`、`test_gap008_plugins_part2.mjs` 在 `test:unit`。报告：`GAP-008-PART1-DONE`、`GAP-008-PART2-DONE`。 |
| GAP-009 | `/v1/realtime` WebSocket | DONE | 实现：`src/index.js:272,5462` 升级入口，`src/realtime_ws.js:32,376` 路径与 handler。测试：`tests/test_realtime_ws_gap009.mjs` 在 `test:unit`。报告：`GAP-009-DONE`。 |
| GAP-010 | `/v1/responses` WebSocket 模式 | PARTIAL | 实现：`src/index.js:274,522,5403-5404` 已接入 responses WS handler。测试：`tests/test_gap010_responses_ws.mjs` 存在但不在 `test:unit`。报告：`GAP-010-DONE`。 |
| GAP-011 | `/pg/chat/completions` Playground | PARTIAL | 实现：`src/index.js:259,541-542` 调度 `PLAYGROUND_PATH`，`src/playground.js:22,97`。测试：`tests/test_playground.mjs` 存在但不在 `test:unit`。报告：`GAP-011-DONE`。 |
| GAP-012 | 旧版 dashboard 计费兼容端点 | DONE | 实现：`src/index.js:37,513` 分派 `routeDashboardBilling`，`src/dashboard_billing.js:36-39` 含 4 条旧版路径及 `/v1/` 变体。测试：`tests/test_dashboard_billing.mjs` 在 `test:unit`。报告：`iteration-012-036-model-admin.md` 末行 `GAP-012-036-DONE`（明确覆盖 012）。 |
| GAP-013 | 订阅计划/用户订阅/偏好/支付 | PARTIAL | 实现：`src/index.js:344-357` 仅分派首批量（`plans`、`self`、`preference`、`balance/pay`、`topup` 只读/完成、amount），`src/billing/activation.js` 的 013b/013c 网关路径未被 `src/index.js` 采用；`POST /api/user/pay`、webhook 等仍 404。测试：`test_gap013a_wiring.mjs`、`test_subscription_payment*.mjs` 不在 `test:unit`。报告：`iteration-013a.md`、`iteration-013bc-payment.md` 末行非 DONE。 |
| GAP-014 | 在线充值 Epay/Stripe/Creem/Waffo/Pancake | PARTIAL | 实现：`src/billing/payment/*` 与 `src/billing/index.js:860-899` 有支付逻辑，但 `src/index.js:343,344-361` 注明第三方网关/webhook 未挂载，`activation.js` 未接入 router。测试：`tests/test_gap014_topup.mjs` 不在 `test:unit`。报告：`iteration-014-online-topup.md` 末行 `GAP-014-DONE`，但入口代码不在位。 |
| GAP-020 | 接线安全套件 | MISSING | 实现：`src/security/index.js:122,145` 有 `withSecurity`/`validateChannelBaseUrl`，但 `git grep` 显示 `src/index.js` 无 `withSecurity`/`validateChannelBaseUrl` 引用；模块头仍要求入口自行 export wrapper。测试：`tests/test_security.mjs` 存在但不在 `test:unit`。报告：`iteration-h-gap020-wiring.md` 末行非 DONE。工作区未跟踪的 `tests/test_gap020_security.mjs` 不计。 |
| GAP-021 | 会话管理、auth_version、refresh/logout | DONE | 实现：`src/index.js:235,1163-1165` 调度 `userSessions`，`src/user_sessions.js:265,282,299,305,310`，`src/lib.js:85-91` 签入 `sid/av`。测试：`tests/test_gap021_sessions.mjs` 在 `test:unit`。报告：HEAD `iteration-021-sessions.md` 末行 `GAP-021-DONE`（在 `f91e619` 亦存在）。 |
| GAP-022 | Passkey / WebAuthn | PARTIAL | 实现：`src/index.js:125,436-449` 与 `src/auth/passkey_http.js:91-103` 已挂登录/注册/重置/domains 路由，`src/auth/schema.js:16` 有 `auth_passkeys`。测试：`test_passkey_*`、`test_webauthn.mjs` 均不在 `test:unit`。报告：`iteration-g-passkey.md` 末行仍列未做项，非 DONE。 |
| GAP-023 | 访问令牌与 scope | DONE | 实现：`src/index.js:216,386,1096-1110` 用 `patAuthGate` 并限制 `/access_tokens` 为 `KIND_SESSION`；`src/auth/schema.js:86,98,104,123` 有 `auth_access_tokens`/审计表和索引。测试：`test_gap023_pat_wiring.mjs`、`test_gap023_access_tokens.mjs` 在 `test:unit`。报告：`iteration-023-access-tokens.md` 末行 `GAP-023-DONE`；该提交 `afa94e9` 在 `f91e619` 之后。 |
| GAP-024 | RBAC/Casbin、catalog、step-up | PARTIAL | 实现：`src/index.js:405-407,2149-2169`，`src/auth/authz.js:385`、`authz_catalog.js:1`、`authz_policy.js:11`、`step_up.js:239,266`，密钥查看有 `requirePermission`+`consumeSecurityProof`。测试：`tests/test_authz_gap024.mjs` 不在 `test:unit`。报告：`GAP-024-DONE`。 |
| GAP-025 | 渠道模型字段补齐 | PARTIAL | 实现：`schema.sql:247-256`、`src/channel_gap025.js:10-34`、`src/db.js:1019,1037,1049`、`src/index.js:108,1822,2426,2809` 已覆盖字段与默认值。测试：`tests/test_gap025_channel_fields.mjs` 不在 `test:unit`。报告：`GAP-025-DONE`。 |
| GAP-026 | 渠道运维 API 批 | PARTIAL | 实现：`src/index.js:136,139,142` 导入 `channelOps/P2/P3`，`:2219-2376+` 调度；但 P3 报告明确推迟 fetch_models、copy、key、完整插件登录、ollama pull stream。测试：`test_channel_ops_gap026*.mjs` 不在 `test:unit`。报告：P1/P2/P3 有 `GAP-026-*-DONE`，但范围不全。 |
| GAP-027 | 多 OAuth/邮箱绑定/自定义 Provider/登录辅助 | MISSING | 实现：`src/index.js:3414-3457` 与 `src/auth/access_token.js:201-203` 仅 `/api/oauth/state`、`/api/oauth/:provider`、`/api/oauth/github`；无 Discord/OIDC/LinuxDO/Telegram/WeChat/自定义 Provider/绑定管理/`encryption-key`/`verify` 路由。`src/users/self_account.js:333-336` 仅注明待验证。测试：无 `test:unit` 项。报告：无 DONE。工作区未跟踪的 `src/auth/oauth_supplement.js`、`tests/test_gap027_auth_supplement.mjs` 不计。 |
| GAP-028 | Turnstile、用户级/邮箱/搜索限流 | DONE | 实现：`src/turnstile.js`、`src/gap028_limits.js` 已在 HEAD；`src/index.js:187-188,403,2997,3204,3667,3690,869-882` 接入门禁（搜索限流需 `SEARCH_RATE_LIMIT_ENABLED=true`，邮箱默认阈值见报告）。测试：`tests/test_gap028_rate_limits.mjs` 在 `test:unit`。报告：`GAP-028-DONE`（提交 `8cfe9f8` 在 `f91e619` 之后）。 |
| GAP-029 | 管理员 2FA 统计与禁用 | DONE | 实现：`src/index.js:127,457-460,4591,4604-4630` 精确匹配 `/api/user/2fa/stats` 与 `/api/user/:id/2fa`，含权限/层级/step-up。测试：`tests/test_gap029_2fa_admin.mjs` 在 `test:unit`。报告：`GAP-029-DONE`。 |
| GAP-030 | 自助账号补充 | PARTIAL | 实现：`src/users/self_account.js` 有 `getSelf/updateSelf/updateUserSetting/getAffCode/getSelfGroups/deleteSelf/changeEmail`，`src/index.js:229-230,1346,1361,1381` 仅接 `/api/user/self` GET/PUT/DELETE；未见 `/api/user/aff`、`/api/user/setting`、`/api/user/self/groups` 分派；`changeEmail` 注释要求接线时加验证门禁。测试：`tests/test_gap030_user_fields.mjs` 不在 `test:unit`。报告：`iteration-030-user-fields.md` 末尾说明基线缺失且非 DONE。 |
| GAP-031 | 日志字段扩展 | PARTIAL | 实现：`schema.sql:128-134` 有 `use_time`、`is_stream`，`src/log_fields.js:4-23,116-131` 定义及投影。测试：`tests/test_gap031_log_fields.mjs` 不在 `test:unit`。报告：`GAP-031-DONE`。 |
| GAP-032 | 日志/审计/任务查询补充 | PARTIAL | 实现：`src/gap032.js:1,240,300,306,323,329` 覆盖日志/审计/任务查询补充路径，`src/index.js:435-438` 在通用前缀前调度。测试：`test_gap032.mjs`、`test_gap032_e2e.mjs` 不在 `test:unit`。报告：`GAP-032-033-DONE`（覆盖 032）。 |
| GAP-033 | 用户管理补充与 OAuth 绑定管理 | PARTIAL | 实现：`src/gap032.js:323` 覆盖 `GET /api/user/topup`、`POST /api/user/topup/complete`，但这两条依赖未挂载的 GAP-014；OAuth 绑定管理见 GAP-027，HEAD 缺。测试：`test_gap033_e2e.mjs`、`test_gap033_topup.mjs` 不在 `test:unit`。报告：`GAP-032-033-DONE` 仅覆盖已实现的计费子集，OAuth 子集未完成。 |
| GAP-034 | 令牌补充 | PARTIAL | 实现：`src/index.js:2941,2946,2951,2964,2976+` 覆盖 search/auto-groups/batch/全量更新，`tokenView` 含 `key_full/accessed_time/model_limits_enabled/cross_group_retry`。测试：`tests/test_gap034_token.mjs` 在 `test:unit`。报告：`iteration-034-token.md` 末尾仍列 `key_full` 明文、`accessed_time` 未更新、`model_limits_enabled` 未参与 relay 白名单等风险，非 DONE。 |
| GAP-035 | 令牌模型白名单判定统一 | PARTIAL | 实现：`src/index.js:201` 导入 `parseModelLimits`、`tokenModelAllowsModel`，`:5460,5538,5552,5584,5970,6237,6376-6380,6678-6727,6817,6866` 已统一调用。测试：`tests/test_gap035_model_whitelist.mjs` 在 `test:unit`。报告：`iteration-035-model-whitelist.md` 末行为建议，非 DONE。 |
| GAP-036 | 模型/厂商/部署/预填分组管理 | PARTIAL | 实现：`src/index.js:39,494-500` 调度 `handleModelAdmin`，`src/model_admin_route.js:33-35` 覆盖 models/vendors/prefill_group；`/api/deployments/*` 明确延期。测试：`tests/test_gap036_model_admin.mjs` 在 `test:unit`。报告：`GAP-012-036-DONE`（覆盖 036），但实现范围不全。 |
| GAP-037 | 定价与倍率 | DONE | 实现：`src/index.js:20,493,3972` 等接入 pricing/violation/ratio/settlement 模块。测试：`test_billing_expr_gap037.mjs`、`test_violation_fee_gap037.mjs`、`test_model_pricing_admin_gap037.mjs`、`test_ratio_sync_gap037.mjs`、`test_settlement_tiered_gap037.mjs` 均在 `test:unit`。报告：`GAP-037-DONE`。 |
| GAP-038 | Option 全量/请求策略/亲和缓存 | PARTIAL | 实现：`src/index.js:119-121,2215-2216,3819-3835,3846-3887` 已接 request_policy 与 channel_affinity_cache。测试：`tests/test_gap038_option.mjs`、`tests/test_option_registry.mjs` 不在 `test:unit`。报告：`iteration-038-milestone1/2.md` 末行非 DONE。 |
| GAP-039 | 系统任务/系统信息/性能接口 | DONE | 实现：`src/index.js:24,4737,4829-4887` 接入 heartbeat/task/instances 与系统信息。测试：`tests/test_system_ops_gap039.mjs` 在 `test:unit`。报告：`GAP-039-040-DONE`（覆盖 039）。 |
| GAP-040 | 公开信息与首页 | DONE | 实现：`src/index.js:393,395,450,469-477` 覆盖 setup/status test/perf summary/notice/about/home/agreement/privacy/uptime/rankings。测试：`tests/test_gap040_public_surface.mjs` 在 `test:unit`。报告：`GAP-039-040-DONE`（覆盖 040）。 |
| GAP-041 | 额度安全上限 safeQuota | PARTIAL | 实现：`src/billing/safe_quota.js:74,86,105,120,129` 与 `src/billing.js:21,113,144,153-154`、`src/billing/index.js:57,860-899,1281` 已用饱和运算；但 `src/index.js:1610-1625` 管理端 add_quota 仍用 `Number.isSafeInteger(next)` + `db.setUserQuotaAbsolute`。测试：`tests/test_safe_quota.mjs` 不在 `test:unit`。报告：无 DONE。 |
| GAP-050 | 热路径缓存与选路索引 | DONE | 实现：`src/db.js:11,18-19,104-125` 热路径 KV，`src/index.js:12` abilities 索引，报告含 `g050:channels`/`g050:abilities_import`。测试：`tests/test_gap050_hotpath_cache.mjs` 在 `test:unit`。报告：`GAP-050-DONE`。 |
| GAP-051 | 渠道亲和 | DONE | 实现：`src/index.js:123,3914-3938,5643,6041,6445,6949` 配置/统计/清理与请求上下文亲和。测试：`tests/test_gap051_channel_affinity.mjs` 在 `test:unit`。报告：`GAP-051-DONE`。 |
| GAP-052 | 自动分组与跨组重试 | DONE | 实现：`src/index.js:488,3763-3768,3779,3801,3081-3084` 配置/解析/token 自动分组与 `cross_group_retry`。测试：`tests/test_gap052_auto_groups.mjs` 在 `test:unit`。报告：`GAP-052-DONE`。 |
| GAP-053 | 定时任务体系 | DONE | 实现：`src/index.js:26-30,308-319,508-509,4822-4850+`，`src/cron_tasks.js:222`，`wrangler.toml:109` 每分钟调度。测试：`tests/test_gap053_cron.mjs` 在 `test:unit`。报告：`GAP-053-DONE`。 |
| GAP-054 | relay 骨架收敛 | DONE | 实现：`src/relay/pipeline.js:109` 的 `runRelayPipeline` 被 `audio/completions/embeddings/images/moderations/rerank.js` 共用，`src/index.js:242-249,5559-5592` 分派。测试：`tests/test_gap054_relay_pipeline.mjs` 在 `test:unit`。报告：`GAP-054-DONE`。 |
| GAP-055 | 前端 | PARTIAL | 实现：HEAD `public/pages/*.html`、`public/js/router.js`、`public/js/account.js`、`public/js/security.js`、`public/js/admin-models.js`、`public/js/dashboard-stream.js`、`public/styles/theme-tokens.css`、`public/i18n/{en,fr,ja,ru,vi,zhCN,zhTW}.json` 已提交；但后续结论确认无 ko-KR、无 React/Vite，看板为轮询而非 SSE（因上游基线无该端点）。测试：`tests/test_gap055_followups.mjs` 在 `test:unit`。报告：`GAP-055-DONE`、`GAP-055-FOLLOWUP-DONE`，但功能范围与队列原文“看板改为流式/7 语完整性”不完全一致。 |
| GAP-056 | 数据与运维 | PARTIAL | 实现：`src/perf_metrics.js`、`schema.sql:405-424`、`src/index.js:480,506-507` 有性能指标；但 `src/db.js:384`、`src/rankings.js:5,8`、`src/usage_data.js:12,27` 明确无 `quota_data` 预聚合表，也未发现 D1→R2 定时备份/恢复演练。测试：`test_tasks_video.mjs` 在 `test:unit`，但 `tests/test_security.mjs` 不在。报告：无 DONE。 |
| GAP-057 | 上游路由差异自动比对 | DONE | 实现：`scripts/route_diff.py:2-10,46` 与 `reports/route-diff.md` 在 HEAD。测试：`python3 tests/test_gap057_route_diff.py` 在 `test:unit`。报告：`GAP-057-DONE`。 |

## 2. 剩余工作（按优先级排序）

### P0

1. **GAP-003**：补齐 `src/tasks/plugins.js:8-9` 仍标 TODO 的 image/responses 任务插件操作；将 `tests/test_gap003_unit.mjs`、`test_gap003_module.mjs`、`test_gap003_e2e.mjs` 加入 `test:unit`；补 DONE 报告。
2. **GAP-005**：在主入口或 `src/channel_adapter.js` 真正调用 `installGap005()`（`src/channel_registry_gap005.js:431`），使 Azure/Bedrock/Ollama/Cohere 对生产 adapter 可见；接入 `test_gap005_*`；补 DONE 报告。
3. **GAP-006**：把 `src/channels/registry.js` 的 `VERTEX_ADAPTER` 接入主 adapter 查找链；`test_channel_vertex.mjs`/`test_gap006_vertex.mjs` 进 `test:unit`；复核报告范围。
4. **GAP-007**：扩展 `src/channels/gap007_registry.js:16` 的 `[15,37,39]`，覆盖 Ali/Xunfei/Tencent/BaiduV2/Coze/MokaAI/Xinference 及视频/任务类，并接主入口；补 `test:unit` 与全量 DONE 报告。
5. **GAP-010**：将 `tests/test_gap010_responses_ws.mjs` 加入 `test:unit`，复核 `/v1/responses` WS 与现有 handler 的一致性；保留 `GAP-010-DONE` 报告。
6. **GAP-011**：将 `tests/test_playground.mjs` 加入 `test:unit`，确认 `/pg/chat/completions` 与前端 Playground 共用同一协议；保留 `GAP-011-DONE`。
7. **GAP-013**：让 `src/index.js` 采用 `src/billing/activation.js` 的 013b/013c 路径集合，开放 `POST /api/user/pay`、Epay/Stripe/Creem/Waffo/Pancake 支付与 webhook；把 `test_gap013a_wiring.mjs` 与 `test_subscription_payment*.mjs` 加入 `test:unit`；写最终 DONE 报告。
8. **GAP-014**：在生产 router 挂载在线充值支付/notify/return/webhook 路径（当前 `src/index.js:343-361` 仍只放行首批量）；把 `tests/test_gap014_topup.mjs` 加入 `test:unit`；解释 `iteration-014-online-topup.md` 的 DONE 与当前入口不一致。

### P1

9. **GAP-020**：在 `src/index.js` 导出处实际包裹 `withSecurity(worker)`，并对 channel base URL 调用 `validateChannelBaseUrl`（`src/security/index.js:122,145`）；将 `tests/test_security.mjs` 纳入 `test:unit`；更新 `iteration-h-gap020-wiring.md` 末行。工作区未提交的 security 测试不计。
10. **GAP-022**：将 `test_passkey_core/domains/flow/login_verification/settings_audit.mjs`、`test_webauthn.mjs` 加入 `test:unit`；逐条复核 `iteration-g-passkey.md` 末行列出的 2FA 登录流、审计事件、`PasskeyEnabled` option 读取是否已在 HEAD 完成，再写 DONE。
11. **GAP-024**：将 `tests/test_authz_gap024.mjs` 加入 `test:unit`；补 catalog/step-up/密钥查看回归；保留 `GAP-024-DONE`。
12. **GAP-025**：将 `tests/test_gap025_channel_fields.mjs` 加入 `test:unit`，覆盖默认值、只读字段与部分更新；保留 `GAP-025-DONE`。
13. **GAP-026**：补 P3 明确延期的 `GET /api/channel/fetch_models/:id`、`POST /api/channel/fetch_models`、`POST /api/channel/copy/:id`、`POST /api/channel/:id/key`、完整插件登录、`POST /api/channel/ollama/pull/stream`；把 `test_channel_ops_gap026*.mjs` 加入 `test:unit`；更新 DONE 报告范围。
14. **GAP-027**：按队列补 Discord/OIDC/LinuxDO/Telegram/WeChat 统一 OAuth、`POST /api/oauth/state`、email bind start/resend/bind、自定义 Provider CRUD+discovery、用户/管理员绑定管理、`login/encryption-key` 与 `login/verify`；新增 committed 测试并进 `test:unit`；写 DONE 报告。当前 HEAD 只有 GitHub 路由，工作区未跟踪的 `oauth_supplement.js` 不计。
15. **GAP-030**：在 `src/index.js` 补齐 `/api/user/aff`、`/api/user/setting`、`/api/user/self/groups` 分派，并为 `changeEmail` 接线加验证门禁；`test_gap030_user_fields.mjs` 进 `test:unit`；重写 DONE 报告并说明基线 commit 缺失问题。
16. **GAP-031**：将 `tests/test_gap031_log_fields.mjs` 加入 `test:unit`，确认 `ip`/`other` 也已随日志落库/投影；保留 `GAP-031-DONE`。
17. **GAP-032**：将 `tests/test_gap032.mjs`、`test_gap032_e2e.mjs` 加入 `test:unit`；保留 `GAP-032-033-DONE` 中 032 部分。
18. **GAP-033**：先完成 GAP-014/027 的支付与 OAuth 绑定依赖，再补 `test_gap033_e2e.mjs`、`test_gap033_topup.mjs` 进 `test:unit`，并把 OAuth 绑定子集写入 DONE 报告（现组合标记只覆盖计费子集）。
19. **GAP-034**：修 `iteration-034-token.md` 末行列出的风险：`key_full` 明文暴露、`accessed_time` 未在 `src/db.js` 更新、`model_limits_enabled` 未进入 relay 白名单判定、硬删除保留策略；补测试后进 `test:unit` 并写 DONE。
20. **GAP-035**：把 `iteration-035-model-whitelist.md` 的建议项转成显式验收，复核所有 relay 入口均已用 `tokenModelAllowsModel`（当前主路径已统一），补 DONE 报告；保留已在 `test:unit` 的 `test_gap035_model_whitelist.mjs`。
21. **GAP-036**：补 `src/model_admin_route.js` 明确延期的 `/api/deployments/*`；保留 `test_gap036_model_admin.mjs` 在 `test:unit`，更新 `GAP-012-036-DONE` 覆盖范围说明。
22. **GAP-038**：把 `tests/test_gap038_option.mjs`、`tests/test_option_registry.mjs` 加入 `test:unit`；核对 `GET /`、`PUT /`、`GET/PATCH /request_policy`、`GET/DELETE /channel_affinity_cache` 全量语义；写 DONE 报告。
23. **GAP-041**：把 `src/index.js:1610-1625` 管理端 `add_quota` 改成 `safeQuotaAdd`/`adminQuotaChange` 饱和路径，不再用 `Number.isSafeInteger(next)` 后直接 `setUserQuotaAbsolute`；将 `tests/test_safe_quota.mjs` 加入 `test:unit`；补 DONE 报告。

### P2

24. **GAP-055**：明确看板是否必须 SSE；若上游基线确无 SSE，则在报告中标注为“轮询等价实现”而非流式；确认 7 语清单与 ko-KR 的取舍；保留 `test_gap055_followups.mjs` 在 `test:unit`。
25. **GAP-056**：补 `quota_data` 预聚合或明确采用 `src/usage_data.js`/`src/rankings.js` 的 logs 实时聚合等价方案；补 D1→R2 定时备份与恢复演练；把 `tests/test_security.mjs` 加入 `test:unit`（`test_tasks_video.mjs` 已在）；写 DONE 报告。

QUEUE-AUDIT-DONE
