# 队列重审计 · 2026-11-30

## 0. 审计口径与基线

- 审计对象：`reports/upstream-gap-queue.md` 的 44 项（P0 = GAP-001~014 共 14 项；P1 = GAP-020~041 共 22 项；P2 = GAP-050~057 共 8 项）。旧审计 `reports/queue-audit-20261129.md` 基于 `8cfe9f8`，其结论已过时，本轮不沿用其 verdict，只复用其证据线索。
- 目标分支：`migration/colab-20261126`。用户给定远端头：`2bab0639357c51d1ba726bc1f7a359e7399407d2`。
- **实际 HEAD：未能复核（未实测/待核实）**。执行端 `/work/newapi`（控制面别名 `/home/collin/newapi`）是**无 `.git` 的工作区快照**：`git status` / `git rev-parse --git-dir` 均返回 `fatal: not a git repository`，`find / -maxdepth 10 -name .git` 无结果；`git ls-remote --heads origin migration/colab-20261126` 返回 `fatal: 'origin' does not appear to be a git repository`。仓库地址据既有报告为 `https://github.com/stickland1101/newapi.git`（私有），未鉴权访问返回 `could not read Username` / GitHub API 404，环境中无 GitHub 凭据（无 `GH_TOKEN`/`GITHUB_TOKEN`/`git-credentials`/`gh auth`）。因此本轮**不能**确认远端头是否已从给定值变化；以下判定以该快照文件树（其内容已明显晚于 `8cfe9f8`，例如 `package.json` 已含 `test_gap020_security.mjs`、`test_gap027_auth_supplement.mjs`，`iteration-003/006/007/020/027` 等已出现 DONE 末行）作为“HEAD 树”的证据源。若远端头已变，须在具备 git/凭据的环境按同一口径重跑。
- 上游基准：`QuantumNous/new-api@185e1e51a0110b09098f466cebbdf4633cea2855`（`chore(deps): 升级 moego 至 v0.1.0-alpha.5 并统一正则库`）。用户给出的本地路径 `/home/collin/upstream-new-api` 及执行端 `/work/upstream-new-api` **均不存在**（已核实，未假设 `/tmp` 路径）；为完成对照，另在仓库外 `/tmp/upstream-newapi-185e1e5` 以只读方式 fetch 该 commit 并核对哈希。未改动本项目。
- 证据仅取快照中的内容：`src/**`、`schema.sql`、`wrangler.toml`、`public/**`、`scripts/**`、`tests/**`、`package.json` 的 `test:unit`、`reports/iteration-*.md` 的**最后一个非空行**。未提交/未跟踪内容不计（但本快照本身不提供 git 元数据，无法区分 dirty 文件，故所有判定均只陈述“快照中存在”）。
- 判定规则（机械执行）：`DONE` 必须同时满足 (1) 快照中有实现/接线证据；(2) 对应测试文件存在**且**出现在快照 `package.json` 的 `test:unit`；(3) 相关 `reports/iteration-*.md` 最后非空行是覆盖该编号的 DONE 标记（组合标记仅在明确覆盖时接受）。缺任一条件记 `PARTIAL`；入口/运行时无该能力且无 DONE 报告记 `MISSING`。
- **未实测声明**：本轮未运行 `npm run test:unit`、未跑 `tests/backtest.py` 回测、未做运行时 e2e、未验证 D1 迁移、未做线上差异比对。所有“通过/可用”均为源码/报告层面的判定，不是实测结论；标为“未实测/待核实”。

## 1. 统计

| 判定 | 数量 | 编号 |
|---|---:|---|
| DONE | 26 | 001 002 004 008 009 010 011 012 014 020 021 023 027 028 029 036 037 039 040 050 051 052 053 054 055 057 |
| PARTIAL | 17 | 003 006 007 013 022 024 025 026 030 031 032 033 034 035 038 041 056 |
| MISSING | 1 | 005 |
| 合计 | 44 | — |

相较旧审计：转为 DONE 的是 GAP-003 之外的 010、011、014、020、027（测试链与报告末行现已满足），以及 036、055 按本轮机械口径计入；GAP-005 因入口始终无能力且无 DONE 末行，改判 MISSING（旧审计记 PARTIAL）。

## 2. 44 项逐项判定表

列注：`测试` 指测试文件是否存在且是否在 `test:unit`；`报告` 指最后非空行。

| 编号 | 判定 | 实现/接线证据（快照） | 测试（test:unit） | 报告末行 | 说明 |
|---|---|---|---|---|---|
| GAP-001 | DONE | `src/index.js:261` 导入 `routeTaskRequest`、`:631` 调度；`src/tasks/routes.js` | `tests/test_gap001_wiring.mjs` ✅ | `iteration-001-gap001.md:106` `GAP-001-DONE` | 三条件齐备；运行时未实测 |
| GAP-002 | DONE | `src/index.js:275` `scheduledTaskPoll`；`src/tasks/service.js`、`wrangler.toml` cron | `tests/test_gap002_wiring.mjs`、`test_gap002_refund.mjs` ✅ | `iteration-002-gap002.md:73` `GAP-002-DONE` | 三条件齐备；退款路径未实测 |
| GAP-003 | PARTIAL | `src/index.js:279,631` 已接 `routeTaskProtocolRequest`；但 `src/tasks/plugins.js:9` 仍写 image/responses TODO | `tests/test_gap003_{unit,module,e2e}.mjs` 存在，**不在** `test:unit` ❌ | `iteration-003-gap003.md:129` `GAP-003-DONE（在主分支…）` ✅ | 缺条件 (2)；协议全量范围待核实 |
| GAP-004 | DONE | `src/index.js:264,267` `routeMjRequest`/`handleMjAdmin`，`src/relay/mjproxy.js`、`mj_admin.js` | `tests/test_gap004_mj.mjs`、`_poll.mjs`、`_admin.mjs` ✅ | `iteration-004-mj-{submit,poll,admin}.md` 分别 `GAP-004-PART{1,2,3}-DONE` ✅ | 组合标记明确覆盖 004 |
| GAP-005 | MISSING | `src/channel_registry_gap005.js:431` 有 `installGap005()`，但 `src/index.js`/`src/channel_adapter.js` **无任何导入/调用**，入口不支持 3/4/33/34；loader hook 仅测试环境可用 | `tests/test_gap005_*.mjs` 存在，**不在** `test:unit` ❌ | `iteration-005a-005b-025a-channel-registry.md` 末行 `- **未提交**…`，无 DONE ❌ | **入口无能力且无 DONE 报告** → MISSING |
| GAP-006 | PARTIAL | `src/channels/vertex.js`、`src/channels/registry.js:13,17,21` 有 `VERTEX_ADAPTER`，但主入口/主 adapter 链未引用该 registry | `tests/test_channel_vertex.mjs`、`test_gap006_vertex.mjs` 存在，**不在** `test:unit` ❌ | `iteration-006-vertex-service-account.md:87` `GAP-006-DONE` ✅ | 缺 (1) 的生产接线与 (2) |
| GAP-007 | PARTIAL | `src/channels/gap007_registry.js:16` 仅 `[15,37,39]`，主入口无引用；视频/任务类厂商仍缺 | 无 `test:unit` 项 ❌ | `iteration-007-native-protocol-batch.md:151` `GAP-007-DONE` ✅ | DONE 标记范围未覆盖队列全量 |
| GAP-008 | DONE | `src/index.js:54-73` 注册 AdvancedCustom 与插件管理，`registerAdvancedCustomAdapter()` | `tests/test_gap008_advancedcustom.mjs`、`test_gap008_plugins_part2.mjs` ✅ | `iteration-008-advancedcustom.md:180`、`-part2.md:160` PART1/PART2 DONE ✅ | 三条件齐备 |
| GAP-009 | DONE | `src/index.js:283` `handleRealtimeUpgrade`/`isWebSocketUpgrade`，`src/realtime_ws.js` | `tests/test_realtime_ws_gap009.mjs` ✅ | `iteration-009-realtime-ws.md:74` `GAP-009-DONE` ✅ | WS 运行时未实测 |
| GAP-010 | DONE | `src/index.js:286` `handleResponsesUpgrade`/`isResponsesWebSocketUpgrade`，`src/responses_ws.js` | `tests/test_gap010_responses_ws.mjs` ✅（旧审计缺此项） | `iteration-010-responses-ws.md:55` `GAP-010-DONE`；`iteration-010-011-014-remediation.md:157` 组合标记 ✅ | 旧审计 PARTIAL 已过时 |
| GAP-011 | DONE | `src/index.js:271` `PLAYGROUND_PATH`/`handlePlaygroundRequest`，`src/playground.js` | `tests/test_playground.mjs` ✅（旧审计缺此项） | `iteration-011-playground.md:107` `GAP-011-DONE` ✅ | 旧审计 PARTIAL 已过时 |
| GAP-012 | DONE | `src/index.js:37` `routeDashboardBilling`，`src/dashboard_billing.js` 四条旧版路径 | `tests/test_dashboard_billing.mjs` ✅ | `iteration-012-036-model-admin.md:127` `GAP-012-036-DONE` ✅ | 组合标记明确覆盖 012 |
| GAP-013 | PARTIAL | `src/index.js:370` `FIRST_BATCH_BILLING` 仍只放行首批；订阅网关支付/回调未进入生产分派 | `tests/test_gap013a_wiring.mjs`、`test_subscription_payment*.mjs` 存在，**不在** `test:unit` ❌ | `iteration-013a-subscription.md` 末行 `- 未 commit。`；`iteration-013bc-payment.md` 末行非 DONE ❌ | 入口能力仅首批 |
| GAP-014 | DONE | `src/index.js:290,390-410,461` `GAP014_BILLING_PATHS` → `handleBilling`，`src/billing/payment/gap014.js`；旧审计指出的“未挂载”已修复 | `tests/test_gap014_topup.mjs` ✅（旧审计缺此项） | `iteration-014-online-topup.md:121` `GAP-014-DONE`；remediation 组合标记 ✅ | 回调/网关实际调用未实测 |
| GAP-020 | DONE | `src/index.js:152,340` `export default withSecurity(worker, …)`，`:1973,2010` `validateChannelBaseUrl` | `tests/test_gap020_security.mjs` ✅（旧审计缺此项） | `iteration-020-security.md:119` `GAP-020-DONE` ✅ | 旧审计 MISSING 已过时；`tests/test_security.mjs` 仍不在 `test:unit`，属 GAP-056 范围 |
| GAP-021 | DONE | `src/index.js:244` `userSessions`，`src/lib.js` 签入 `sid/av` | `tests/test_gap021_sessions.mjs` ✅ | `iteration-021-sessions.md:50` `GAP-021-DONE` ✅ | — |
| GAP-022 | PARTIAL | `src/index.js:125,489,502` `isPasskeyRoute`/`handlePasskeyRequest` 已接 | `tests/test_passkey_*.mjs`、`test_webauthn.mjs` 存在，**不在** `test:unit` ❌ | `iteration-g-passkey.md` 末行仍列未做项；`iteration-022-*.md` 末行非 DONE ❌ | 缺 (2)(3) |
| GAP-023 | DONE | `src/index.js:216` `patAuthGate`，`src/auth/access_token.js`、`auth/schema.js` | `tests/test_gap023_pat_wiring.mjs`、`test_gap023_access_tokens.mjs` ✅ | `iteration-023-access-tokens.md:232` `GAP-023-DONE` ✅ | — |
| GAP-024 | PARTIAL | `src/index.js:234-236,885` catalog/step-up/permission 已接（实现满足 (1)） | `tests/test_authz_gap024.mjs` 存在，**不在** `test:unit` ❌ | `iteration-024-authz-rbac-stepup.md:153` `GAP-024-DONE` ✅ | 缺 (2) |
| GAP-025 | PARTIAL | `src/index.js:108,1963,2045` `channelGap025` 已接 | `tests/test_gap025_channel_fields.mjs` 存在，**不在** `test:unit` ❌ | `iteration-025-channel-model-fields.md:93` `GAP-025-DONE` ✅ | 缺 (2) |
| GAP-026 | PARTIAL | `src/index.js:136,139,142` 接入 `channelOps/P2/P3`；P3 报告仍列延期项 | `tests/test_channel_ops_gap026*.mjs` 存在，**不在** `test:unit` ❌ | `iteration-026-p{1,2,3}-channel-ops.md` `GAP-026-P{1,2,3}-DONE` ✅ | 缺 (2)，且范围未全 |
| GAP-027 | DONE | `src/index.js:227-229,511` `handleOAuthSupplement` + `decryptLoginPassword`，`src/auth/oauth_supplement.js` | `tests/test_gap027_auth_supplement.mjs` ✅（旧审计缺此项） | `iteration-027-auth-supplement.md:57` `GAP-027-DONE` ✅ | 旧审计 MISSING 已过时；运行时未实测 |
| GAP-028 | DONE | `src/index.js:190-191,403` turnstile + `gap028_limits.js` 门禁 | `tests/test_gap028_rate_limits.mjs` ✅ | `iteration-028-rate-limits.md:62` `GAP-028-DONE` ✅ | 眼下的阈值配置未实测 |
| GAP-029 | DONE | `src/index.js:127` `admin2fa`、`src/auth/admin_2fa.js` | `tests/test_gap029_2fa_admin.mjs` ✅ | `iteration-029-2fa-admin.md:79` `GAP-029-DONE` ✅ | — |
| GAP-030 | PARTIAL | `src/users/self_account.js` 有 `getAffCode`/`updateUserSetting`/`getSelfGroups`；`src/index.js` 中 grep 不到 `/api/user/aff`、`/api/user/setting`、`/api/user/self/groups` 分派 | `tests/test_gap030_user_fields.mjs` 存在，**不在** `test:unit` ❌ | `iteration-030-user-fields.md` 末行非 DONE ❌ | 三条件中仅部分实现满足 |
| GAP-031 | PARTIAL | `src/index.js:205,1374,5837,6260` `logExtraFields` 已接 | `tests/test_gap031_log_fields.mjs` 存在，**不在** `test:unit` ❌ | `iteration-031-log-fields.md:92` `GAP-031-DONE` ✅ | 缺 (2)；`ip`/`other` 落库待核实 |
| GAP-032 | PARTIAL | `src/index.js:173,532` `handleGap032`，`src/gap032.js` | `tests/test_gap032.mjs`、`test_gap032_e2e.mjs` 存在，**不在** `test:unit` ❌ | `iteration-032-033-log-audit-task-topup.md:128` `GAP-032-033-DONE` ✅（明确覆盖 032） | 缺 (2) |
| GAP-033 | PARTIAL | `src/gap032.js` 有 topup 子集；OAuth 绑定逻辑在 `src/auth/oauth_supplement.js` | `tests/test_gap033_{e2e,topup}.mjs` 存在，**不在** `test:unit` ❌ | 同 `GAP-032-033-DONE`（仅覆盖计费子集） | 缺 (2)；标记对 OAuth 子集覆盖不明确 |
| GAP-034 | PARTIAL | `src/index.js:3069-3108` `tokenGap034` search/batch/full update 已接 | `tests/test_gap034_token.mjs` ✅ | `iteration-034-token.md` 末行仍列 `accessed_time`、`model_limits_enabled`、硬删除等风险，**非 DONE** ❌ | 缺 (3) |
| GAP-035 | PARTIAL | `src/index.js:207,5642,5720,5734` 等已用 `tokenModelAllowsModel` | `tests/test_gap035_model_whitelist.mjs` ✅ | `iteration-035-model-whitelist.md` 末行为建议项，**非 DONE** ❌ | 缺 (3) |
| GAP-036 | DONE | `src/index.js:39,592` `handleModelAdmin`，覆盖 models/vendors/prefill_group | `tests/test_gap036_model_admin.mjs` ✅ | `iteration-012-036-model-admin.md:127` `GAP-012-036-DONE` ✅（明确覆盖 036） | 按机械口径 DONE；`/api/deployments/*` 延期范围见报告，待核实 |
| GAP-037 | DONE | `src/index.js:17-22,3972` pricing/ratio/violation/settlement | 5 个 `*_gap037.mjs` 测试 ✅ | `iteration-037-pricing-ratios.md:160` `GAP-037-DONE` ✅ | 阶梯计费未实测 |
| GAP-038 | PARTIAL | `src/index.js:119-121,2378,3996` option registry/request policy/affinity cache；报告称全量清单已实现 | `tests/test_gap038_option.mjs`、`test_option_registry.mjs` 存在，**不在** `test:unit` ❌ | `iteration-038-milestone{1,2}.md` 末行分别为遗留项/结论句，**均非 DONE** ❌ | 旧审计后的实现补全未转化为 DONE 闭环 |
| GAP-039 | DONE | `src/index.js:24` `systemOps`，heartbeat/task/instances | `tests/test_system_ops_gap039.mjs` ✅ | `iteration-039-040-milestone2.md:90` `GAP-039-040-DONE` ✅ | 组合标记明确覆盖 039 |
| GAP-040 | DONE | `src/index.js:32-35,393,395,450,469-477` setup/status/notice 等 | `tests/test_gap040_public_surface.mjs` ✅ | `iteration-039-040-milestone2.md:90` `GAP-039-040-DONE` ✅ | 组合标记明确覆盖 040 |
| GAP-041 | PARTIAL | `src/billing/safe_quota.js:44,74,86` 已实现；但 `src/index.js:1717` 管理端 add_quota 仍用 `Number.isSafeInteger(next)` | `tests/test_safe_quota.mjs` 存在，**不在** `test:unit` ❌ | 无任何 `iteration-*` 末行为 GAP-041 DONE ❌ | 旧审计后的部分补齐仍差闭环 |
| GAP-050 | DONE | `src/index.js:11-12` hotpath/ability index | `tests/test_gap050_hotpath_cache.mjs` ✅ | `iteration-050-hotpath-cache.md:134` `GAP-050-DONE` ✅ | — |
| GAP-051 | DONE | `src/index.js:123` channelAffinity/affinityCache | `tests/test_gap051_channel_affinity.mjs` ✅ | `iteration-051-channel-affinity.md:99` `GAP-051-DONE` ✅ | — |
| GAP-052 | DONE | `src/index.js` groups/auto-groups 分派 | `tests/test_gap052_auto_groups.mjs` ✅ | `iteration-052-auto-groups.md:91` `GAP-052-DONE` ✅ | — |
| GAP-053 | DONE | `src/index.js:27-28` cronRegistry/`wrangler.toml` 分钟级 | `tests/test_gap053_cron.mjs` ✅ | `iteration-053-cron.md:184` `GAP-053-DONE` ✅ | — |
| GAP-054 | DONE | `src/relay/pipeline.js` 被 audio/completions/embeddings/images/moderations/rerank 共用，入口 `:250-258` | `tests/test_gap054_relay_pipeline.mjs` ✅ | `iteration-054-relay-pipeline.md:96` `GAP-054-DONE` ✅ | — |
| GAP-055 | DONE | `public/pages/*.html`、`public/js/*`、`public/i18n/*`（快照中存在） | `tests/test_gap055_followups.mjs` ✅ | `iteration-055-frontend.md:82` `GAP-055-DONE`；`iteration-055-followups.md:147` `GAP-055-FOLLOWUP-DONE` ✅ | 按机械口径 DONE；SSE/语言完整性范围见报告，未实测 |
| GAP-056 | PARTIAL | `src/perf_metrics.js`、`src/index.js:4874` 等；`src/usage_data.js:12,27` 明确无 `quota_data` 预聚合；未见 D1→R2 备份/恢复演练 | `tests/test_gap056*` 不存在；`tests/test_security.mjs` 存在但**不在** `test:unit` ❌ | 无 `iteration-*` 末行为 GAP-056 DONE ❌ | 三条件均不足 |
| GAP-057 | DONE | `scripts/route_diff.py`、`reports/route-diff.md` | `tests/test_gap057_route_diff.py` ✅ | `iteration-057-route-diff.md:89` `GAP-057-DONE` ✅ | 未重新运行脚本 |

## 3. 剩余工作（按 P0/P1/P2 排序）

### P0（阻断核心可用性 / 安全）

1. **GAP-005（MISSING）**：生产入口未注册 Azure(3)/Ollama(4)/Bedrock(33)/Cohere(34)。`installGap005()` 只存在于模块与 Node loader hook，Workers 运行时不可用；必须改主 adapter 解析链并加 `test:unit`。
2. **GAP-003（PARTIAL）**：`src/tasks/plugins.js:9` 的 `openai_image`/`openai_responses` 操作 TODO；三个测试未进 `test:unit`。
3. **GAP-013（PARTIAL）**：订阅网关支付与 epay notify/return 未进入生产分派（`FIRST_BATCH_BILLING` 仍只放行首批）；测试未进链、无 DONE 末行。
4. **GAP-006 / GAP-007（PARTIAL）**：Vertex(41) 与 `gap007_registry.js` 的厂商能力未进入主选路链；前者需主 adapter 查找，后者需扩展 `[15,37,39]` 并覆盖视频/任务类；两者测试均未进链。
5. **GAP-020 附带项**：虽然 GAP-020 已 DONE，但 `tests/test_security.mjs` 仍不在 `test:unit`（GAP-056 ownership），属安全回归盲区，建议在 P0 批次一并闭环（不改变 GAP-020 判定）。

### P1（闭环缺口：测试链或 DONE 末行）

6. GAP-024/025/031/032/033：`test_authz_gap024`、`test_gap025_channel_fields`、`test_gap031_log_fields`、`test_gap032*`、test_gap033* 加入 `test:unit`；032/033 组合标记需明确覆盖 033 的 OAuth 子集。
7. GAP-034/035：把报告末尾的风险项转成显式验收并写 DONE 末行；测试已在链，无需新增入口实现即可闭环。
8. GAP-038：将 `test_gap038_option.mjs`、`test_option_registry.mjs` 加入 `test:unit`，把 milestone2 的结论句改成覆盖 GAP-038 的 DONE 末行；核对 `GET|PUT /api/option/`、`request_policy`、`channel_affinity_cache` 全量语义（未实测）。
9. GAP-041：管理端 `src/index.js:1717` 改为 `safeQuotaAdd`/统一饱和路径；`tests/test_safe_quota.mjs` 进链；写 DONE 报告。
10. GAP-022：`test_passkey_*`/`test_webauthn.mjs` 进链；核对 `iteration-g-passkey.md` 末行列出的 2FA 登录流、审计事件、`PasskeyEnabled` option 后写 DONE。
11. GAP-026：补 P3 明确延期的 `fetch_models`、`copy/:id`、`:id/key`、完整插件登录、`ollama/pull/stream`；测试进链、报告重述范围。
12. GAP-030：在 `src/index.js` 接 `/api/user/aff`、`/api/user/setting`、`/api/user/self/groups`，`changeEmail` 加验证门禁；测试进链、重写 DONE 末行。

### P2（范围澄清 / 数据运维）

13. GAP-056：`quota_data` 预聚合或明确的 logs 实时聚合等价方案、D1→R2 备份与恢复演练、`tests/test_security.mjs` 进 `test:unit`、写 DONE 报告。
14. GAP-036：`/api/deployments/*` 延期范围需在报告里明确“等价/不适用”，避免 DONE 标记被误读为全量完成。
15. GAP-055：看板“流式”与 7 语完整性需明确为“轮询等价/现有语种清单”并在报告标注；不要新增未在上游基线出现的端点。

## 4. 下一批可派任务（具体范围与验收标准）

> 每个任务必须独立提交并推送；开工前先 `git pull --rebase`，验证远端头；不得 merge main、不得部署、不得改他人 dirty 文件。下列验收标准严格用第 0 节三条件机械判定，并要求 `npm run test:unit` 全绿与本地回测无新增回归（两者本轮均**未实测**）。

- **NEXT-1（P0，GAP-005/006/007 适配器落地）**：仅改 `src/channel_adapter.js`、`src/channel_types.js`、`src/index.js`（必要时 `src/channels/registry.js`、`src/channels/gap007_registry.js`）与对应测试；把 3/4/33/34/41 及已实现的 15/37/39 纳入生产解析与选路，扩展 GAP-007 至队列所列厂商；把 `test_gap005_registry.mjs`、`test_gap005_module_*.mjs`、`test_channel_vertex.mjs`、`test_gap006_vertex.mjs`、GAP-007 单测加入 `test:unit`。**验收**：三条件对 005/006/007 同时成立；报告末行分别为覆盖本编号的 DONE；单测与回测全绿；无未提交改动带入提交。
- **NEXT-2（P0，GAP-003 + GAP-013）**：范围限 `src/tasks/plugins.js`、`src/tasks/routes_gap003.js`、`src/index.js` 的 billing 分派段、`src/billing/index.js`、`src/billing/payment/gap014.js`；补齐 image/responses 任务插件操作，挂载订阅网关支付与 notify/return（沿用已提交 handler，不发明端点）；`tests/test_gap003_{unit,module,e2e}.mjs`、`test_gap013a_wiring.mjs`、`test_subscription_payment*.mjs` 进 `test:unit`。**验收**：三条件对 003/013 成立；回测与单测全绿；支付回调幂等与钱包上限行为有测试覆盖。
- **NEXT-3（P1，测试链与 DONE 闭环批）**：范围限 `package.json` 的 `test:unit` 与 `reports/iteration-*.md`（不改实现）：把 022/024/025/026/031/032/033/038/041 的现有测试加入链；034/035/038/041 等补末行 DONE 标记；033 的组合标记明确覆盖 OAuth 子集。**验收**：这些编号三条件全成立；`npm run test:unit` 全绿（含新增项）；报告末行逐条可 grep 到编号。
- **NEXT-4（P1/P2，GAP-030/041/056 实作批）**：范围限 `src/index.js` 的 user/quota/perf 分派段、`src/users/self_account.js`、`src/billing/safe_quota.js`、`src/usage_data.js`、备份脚本与测试；接三条缺失用户路由、 saturation 化管理端 add_quota、明确 `quota_data` 等价方案并补 D1→R2 恢复演练说明。**验收**：三条件对 030/041/056 成立；同一批把 `tests/test_security.mjs` 纳入 `test:unit`；回测全绿。

## 5. 提交与推送状态（阻塞，未实测/待核实）

- 本轮只允许新增本报告；未改代码、测试、`package.json`、既有报告；未 merge main、未部署。
- **未能提交/推送**：执行端 `/work/newapi` 无 `.git`（`git status` fatal），`git ls-remote --heads origin migration/colab-20261126` 因无 origin 失败；私有 fork `stickland1101/newapi` 在无凭据下 `could not read Username` / API 404，控制面无可用 GitHub 凭据，`gh auth status` 未登录。因此**没有生成 commit hash，也没有执行 push**，无法做本地 hash 与 `ls-remote` 对账。工作树不存在可识别的他人 dirty 改动（亦无法用 git 判定），故未使用临时 index / commit-tree。
- 恢复条件：在具备该分支 `.git` 与 origin 凭据的环境，以远端头为父，仅 `git add reports/queue-audit-20261130.md` 后提交；若届时工作树有他人 dirty 改动，用独立 `GIT_INDEX_FILE` + `git commit-tree`（父 = `ls-remote` 实测头）避免覆盖，再 `git push origin migration/colab-20261126`，并以 `git ls-remote --heads origin migration/colab-20261126` 与本地提交 hash 对账。远端头若不是 `2bab0639…`，第 0/1/2 节需按实际头重跑。

GAP-QUEUE-REAUDIT-20261130-DONE
