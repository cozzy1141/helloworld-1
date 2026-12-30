// newapi · main Worker router
// Handles /config, /api/*, /v1/*; everything else falls through to ASSETS.
import {
  json, ok, fail, err, corsHeaders, hashPassword, verifyPassword,
  signSession, verifySession, sign2faChallenge, verify2faChallenge,
  signOAuthState, verifyOAuthState,
  SESSION_COOKIE, cookieHeader, clearCookieHeader,
  readCookie, sha256Hex, randomKey, nowSec, QUOTA_PER_DOLLAR,
} from './lib.js';
import * as db from './db.js';
// GAP-041: all quota writes crossing a billing/admin boundary go through the
// shared saturation helpers (upstream common.MaxWalletQuota + int64 semantics).
import { safeQuota, safeQuotaAdd, adminQuotaChange, saturatingAddColumn } from './billing/safe_quota.js';
import * as hotpath from './hotpath_cache.js';
import * as abilityIndex from './ability_index.js';
import {
  generateTotpSecret, otpauthUri, verifyTotp, generateBackupCodes, normalizeBackupCode,
} from './totp.js';
import { VENDORS, PRICING } from './catalog.js';
import * as pricing from './model_pricing.js';
// Q7: distributor exhaustion (F1) / exhausted pool (F2) faces (see the module).
import {
  CHANNEL_NO_AVAILABLE_KEY_CODE, channelsConfigured, distributorExhaustion, isDistributorExhausted,
  isRetryExhaustedNoChannel, retryExhaustedFace,
} from './relay_exhaustion.js';
// GAP-037: upstream admin pricing surface without JS task plugins. Kept in a
// separate module so the iteration-18 option endpoints stay untouched.
import * as modelPricingAdmin from './model_pricing_admin.js';
import * as ratioSync from './ratio_sync_gap037.js';
import * as violationFee from './violation_fee.js';
// GAP-039: root-only system task / instance / performance surface.
import * as systemOps from './system_ops.js';
// Build provenance: deploy-time commit SHA exposed by /api/status.
import { buildCommit } from './build_info.js';
// Secret wiring: JWT_SECRET env name + non-empty rule in one place.
import { jwtSecret } from './jwt_secret.js';
// GAP-053: every periodic job is registered once and dispatched from the
// Worker `scheduled` handler; manual admin triggers use the same executor.
import * as cronRegistry from './cron_registry.js';
import { registerBuiltinCronTasks } from './cron_tasks.js';
// Register at Worker load so the registry is queryable before the first cron.
registerBuiltinCronTasks();
// GAP-040: install wizard, public content, rankings and perf metrics.
import * as setupSecurity from './setup_security.js';
import * as publicInfo from './public_info.js';
import * as rankings from './rankings.js';
import * as perfMetrics from './perf_metrics.js';
// GAP-056: pre-aggregated dashboard data, sampled ops metrics and backups.
import * as quotaData from './quota_data.js';
import * as quotaPreagg from './quota_preagg.js';
import * as dataOpsMetrics from './data_ops_metrics.js';
import * as dataBackup from './data_backup.js';
// GAP-012: legacy OpenAI dashboard billing compatibility endpoints.
import { routeDashboardBilling } from './dashboard_billing_route.js';
// GAP-036: model / vendor / prefill-group admin surface.
import { handleModelAdmin } from './model_admin_route.js';
import {
  parseModelId, buildModelObject, buildAnthropicModelObject, buildModelNotFound,
} from './model_endpoint.js';
import {
  channelSelectOptions, channelSelectPlan as channelSelectPlanBase,
  CHANNEL_TYPE_ANTHROPIC, CHANNEL_TYPE_GEMINI, isOpenAICompatibleChannelType,
  defaultEndpointTypeForChannelType,
} from './channel_types.js';
import {
  adapterForRelay as adapterForRelayBase, adapterForChannelType as adapterForChannelTypeBase,
  conversionFor, WIRE_OPENAI, WIRE_ANTHROPIC, WIRE_GEMINI,
  OPENAI_ADAPTER, ANTHROPIC_ADAPTER, GEMINI_ADAPTER,
} from './channel_adapter.js';
// GAP-008: AdvancedCustom is opt-in. The resolvers below fall back to the
// unchanged GAP-005/base functions for every other channel type.
import {
  registerAdvancedCustomAdapter, adapterForChannelType as adapterForChannelTypeGap008,
  adapterForRelay as adapterForRelayGap008, channelSelectPlanFor as channelSelectPlanGap008,
  bindAdvancedCustomChannel, advancedCustomRouteGate,
} from './channel_registry_gap008.js';
// GAP-005: the Azure/Bedrock/Ollama/Cohere registry must be installed by the
// production entry. Workers cannot patch another module's ESM bindings, so
// installGap005() hands back resolvers that the wrappers below call directly.
import { installGap005 } from './channel_registry_gap005.js';
// GAP-006: Vertex AI is type 41 upstream. Like GAP-005/GAP-008 the registry
// is installed by the production entry and its resolvers are called by the
// wrappers below; no other module's ESM bindings are patched.
import { installVertexAdapter } from './channel_registry_vertex.js';
import {
  ensurePluginSchema, listTaskPlugins, getTaskPlugin, activateTaskPlugin,
  setTaskPluginStatus, dryRunTaskPlugin, pluginRuntimeStatus, taskPluginOptions,
  getCachedEnabledPluginRoutes, refreshEnabledPluginRoutes,
} from './plugin_registry_gap008.js';
// GAP-008 part 2: packages, icons, versions, marketplace sources and the
// request_plugin instance write path. All management routes stay root-only.
import {
  ensurePluginManagementSchema, uploadPlugin, setPluginIcon, getPluginIcon,
  listPluginVersions, rollbackPluginVersion, deletePluginVersion,
  listPluginSources, registerPluginSource, removePluginSource,
  localMarketplaceIndex, importPluginSource, writeInstances,
  loadInstances, createInstance, replaceInstance, deleteInstance, setInstanceEnabled,
  recordRequestPluginConsumption,
} from './plugin_management_gap008.js';
// Gap report row #35: the six built-in request-transform plugins are applied
// once per relayed JSON request, before channel selection and quota
// reservation (see src/request_plugins/relay.js).
import { applyRelayRequestPlugins } from './request_plugins/relay.js';
import {
  installProtocolConverters, convertReply, convertStream, convertError,
  toChatRequest, fromChatRequest, toChatReply, fromChatReply, WIRE_RESPONSES,
  upstreamErrorEnvelope, CONVERSION_ERROR,
} from './protocol_convert.js';

// Iteration 41: register the cross-protocol conversion matrix once at module
// load. Every relay resolves its channel wire format through channel_adapter;
// when the client protocol differs, conversionFor() finds the converter here.
installProtocolConverters();
// GAP-008: opt in once at Worker load. Unit tests that import the registry
// directly still see adapterForChannelType(58) === null until they call this.
registerAdvancedCustomAdapter();
// GAP-005: opt in once at Worker load, exactly like GAP-008 above. The handle
// exposes the registered adapters/selection plan even on runtimes where its
// in-place namespace patch is unsupported (Node + workerd freeze exports), so
// the production resolvers below do not depend on that patch taking effect.
const gap005 = installGap005();
// GAP-007: same resolver-handle pattern, without patching another module's
// namespace (parallel work streams own those files). Video/task channel types
// are recognized by the handle but keep their existing task-plugin routes.
import { installGap007 } from './channels/gap007_registry.js';
const gap007 = installGap007();
// GAP-006: opt in once at Worker load, after the base/GAP-005/GAP-008
// registries exist. The handle exposes the registry adapter's row facade.
const vertex41 = installVertexAdapter();

function isVertexType(type) {
  return Number(type) === 41;
}
function isGap005Type(type) {
  const t = Number(type);
  return Number.isInteger(t) && gap005.REGISTERED_CHANNEL_TYPES.includes(t);
}
function isGap007NativeType(type) {
  const t = Number(type);
  return Number.isInteger(t) && gap007.REGISTERED_CHANNEL_TYPES.includes(t);
}
function adapterForChannelType(type, directProtocol) {
  // Vertex (41) is resolved from the iteration-C registry; every other type
  // keeps the existing GAP-005/GAP-008/base path and its fail-closed behaviour.
  if (isVertexType(type)) return vertex41.adapterForChannelType(type, directProtocol);
  if (isGap005Type(type)) return gap005.adapterForChannelType(type, directProtocol);
  if (isGap007NativeType(type)) return gap007.adapterForChannelType(type);
  // Video/task channel types (50/51/52/54/55) have no chat adaptor upstream;
  // their requests are handled by the task plugin routes before relay.
  return adapterForChannelTypeGap008(type, directProtocol);
}
function adapterForRelay(protocol, type) {
  if (isVertexType(type)) return vertex41.adapterForRelay(protocol, type);
  if (isGap005Type(type)) return gap005.adapterForRelay(protocol, type);
  if (isGap007NativeType(type)) return gap007.adapterForRelay(protocol, type);
  return adapterForRelayGap008(protocol, type);
}
function channelSelectPlan(protocol, options) {
  const plan = channelSelectPlanGap008(protocol, options);
  const p = String(protocol || '');
  if (p !== 'openai' && p !== 'responses') return plan;
  const registeredPlan = gap005.channelSelectPlan(protocol, options);
  let native = Array.isArray(plan.native) ? [...plan.native] : [plan.native];
  if (Array.isArray(registeredPlan.native) && native.length) {
    // GAP-008 appends its AdvancedCustom tier to the base plan; insert the
    // GAP-005 registered tier before it and keep the conversion fallbacks.
    native = [native[0], ...registeredPlan.native.slice(1), ...native.slice(1)];
  }
  // GAP-007 native types used to be excluded from the base OpenAI options.
  // Remove only those exclusions in a clone (never mutate the shared base)
  // so the existing three-tier plan shape — and GAP-005/GAP-008 tiers — stay
  // byte-for-byte compatible with their own wiring tests.
  if (Array.isArray(native[0]?.excludeTypes)) {
    native[0] = {
      ...native[0],
      excludeTypes: native[0].excludeTypes.filter((t) => !gap007.SELECT_TYPES.includes(Number(t))),
    };
  }
  const merged = {
    ...plan,
    native,
    fallback: Array.isArray(registeredPlan.fallback) && registeredPlan.fallback.length
      ? registeredPlan.fallback : plan.fallback,
  };
  // GAP-006 appends the Vertex native tier (explicit model required) without
  // changing the priority of the tiers above.
  return vertex41.channelSelectPlanFor(protocol, merged);
}
// Named exports let offline wiring tests drive the exact production resolvers.
// The Worker's default export below is unchanged.
export { adapterForChannelType, adapterForRelay, channelSelectPlan };
import {
  sseHeaders, buildChatStream, completionToStream, passthroughUpstreamStream,
} from './sse.js';
import * as groups from './groups.js';
import * as billing from './billing.js';
import * as modelRateLimit from './model_rate_limit.js';
import * as channelHealth from './channel_health.js';
import * as channelKeys from './channel_keys.js';
// GAP-025: channel model fields (tag / setting / auto_ban / overrides / quota).
// Pure validation + view helpers live in a separate module; routing and
// admin_audit stay in handleChannel as everywhere else.
import * as channelGap025 from './channel_gap025.js';
import * as retryPolicy from './retry_policy.js';
import * as channelFailover from './channel_failover.js';
import * as relayRetry from './relay_retry.js';
import * as keyAutoDisable from './key_auto_disable.js';
// GAP-038: full /api/option/ surface (upstream controller/option.go @185e1e5).
// Generated key inventory, request-policy compiler, affinity-cache inspection
// and the generic passkey-key write adapter are separate modules so the
// allowlist in this router stays readable. Existing pricing/rate-limit/
// key-auto-disable handlers below are deliberately left in charge of their
// own keys.
import * as optionRegistry from './option_registry.js';
import * as requestPolicy from './option_request_policy.js';
import * as affinityCache from './option_affinity_cache.js';
// GAP-051: request-scoped channel affinity preference over GAP-050 abilities.
import * as channelAffinity from './channel_affinity.js';
import * as optionPasskeyWrite from './option_passkey_write.js';
import { handlePasskeyRequest, isPasskeyRoute, passkeyConfigForRequest } from './auth/passkey_http.js';
// GAP-022: /api/user/login/passkey/* is the password login's second factor,
// not an alias of the discoverable /api/user/passkey/login/* ceremony.
import {
  consumeLoginVerification, handleLoginPasskeyRoutes, isLoginPasskeyRoute,
  startLoginVerification,
} from './auth/passkey_login_verification.js';
// GAP-029: administrator 2FA stats / forced disable (upstream controller/twofa.go).
import * as admin2fa from './auth/admin_2fa.js';
// Iteration 41: channel priority ordering (upstream
// controller/channel_priority.go + model/channel_priority.go). Admin reorder
// with revision optimistic-lock, preview and undo; the routed tier selection in
// db.selectChannel already honours the resulting priority values.
import * as channelPriority from './channel_priority.js';
// GAP-026 (批次 1): 渠道运维只读 API（ops / models / models_enabled /
// default_base_urls / tag/models / search 补齐之外的 update_balance 任务查询）。
// 纯逻辑 + D1 读取放在独立模块，路由与审计仍在本文件 handleChannel 内。
import * as channelOps from './channel_ops_gap026.js';
// GAP-026 (批次 2): 渠道运维写 API（upstream_updates / 批量删除 / fix / 标签批处理）。
// 纯逻辑 + D1 在独立模块，路由、鉴权与 admin_audit 仍在 handleChannel 内。
import * as channelOpsP2 from './channel_ops_gap026_p2.js';
// GAP-026 (批次 3): codex / ollama / vllm / sglang 运维与 plugin 凭据只读视图。
// 纯逻辑与上游请求构造在独立模块，鉴权/审计仍在 handleChannel。
import * as channelOpsP3 from './channel_ops_gap026_p3.js';
// GAP-026 (批次 4): P3 明确延期的 fetch_models / copy / 插件登录 /
// ollama pull stream；:id/key 已由 GAP-024 挂载，不在此重复。
import * as channelOpsP4 from './channel_ops_gap026_p4.js';
// Iteration 40: remote pricing sync (upstream controller/ratio_sync.go). Admin
// pulls model ratios from other new-api /api/pricing, OpenRouter or models.dev
// and applies reviewed values into the local option maps.
import * as pricingSync from './pricing_sync.js';
import * as usageData from './usage_data.js';
import * as toolProxy from './tool_proxy.js';
import { checkIpAllowlist, clientIpFromRequest } from './ip_acl.js';
// GAP-020: one hardened entry point for CORS / Cookie / CSRF / body limits,
// plus the SSRF gate used by channel writes and the relay path.
import { withSecurity, makeAuthenticator, validateChannelBaseUrl } from './security/index.js';
import { validateChannelBaseUrlResolved } from './security/index.js';
import {
  anthropicError, ERR, buildMessage, buildMessageStream, passthroughAnthropicStream,
  contentText, extractLastUser as anthropicLastUser, inputTokens as anthropicInputTokens,
  estimateTokens as anthropicEstimateTokens,
} from './anthropic.js';
import {
  buildResponse, buildResponseStream, passthroughResponsesStream,
  extractInputText as responsesInputText, lastUserText as responsesLastUser,
  inputTokens as responsesInputTokens, estimateTokens as responsesEstimateTokens,
  normalizeResponsesCompactionRequest,
} from './responses.js';
import {
  validEmail, normalizeEmail, randomCode, resetToken, randomPassword, deliverCode,
} from './verification.js';
import { parseBearer, buildTokenUsage } from './usage.js';
import {
  normalizePaging, limitTimeRange, resolveCleanupTarget, normalizeBatchSize,
  MAX_CLEANUP_BATCHES,
} from './log_query.js';
// GAP-032: audit self view, channel-affinity usage cache and dashboard task views.
import { handleGap032 } from './gap032.js';
// GAP-054: the protocol-specific request/response helpers above moved into
// src/relay/*; only the engine-path parser is still used by the router.
import { parseEnginesEmbeddingPath } from './embeddings.js';
// Iteration 36: native Gemini /v1beta protocol (upstream router/relay-router.go,
// relay/channel/gemini adaptor, relaykit/dto/billing_usage.go GeminiUsageMetadata).
import {
  MAX_GEMINI_UPSTREAM_BUFFER, geminiError, geminiStatusName,
  parseGeminiPath, normalizeGeminiRequest, usageFromGeminiMetadata, hasGeminiUsage,
  usageFromGeminiResponse, geminiCandidateText, lastGeminiUserText,
  buildLocalGeminiResponse, buildGeminiStream, passthroughGeminiStream,
  geminiUpstreamUrl, geminiModelList, withGeminiEstimatedCompletion,
} from './gemini.js';
import {
  authRateLimitConfig, authFailureKey, evaluateAuthFailure,
} from './rate_limit.js';
// GAP-028: Turnstile and KV-backed email/search fixed-window limiters.
import { turnstileGate } from './turnstile.js';
import { takeEmailVerificationLimit, takeSearchLimit } from './gap028_limits.js';
// Iteration 26: per-request correlation ids + NDJSON log export (upstream
// middleware/request-id.go, controller/log.go).
import {
  REQUEST_ID_HEADER, newRequestId, timestamp14, upstreamRequestIdFromHeaders, withRequestId,
  messageWithRequestId, relayRequestId,
} from './request_id.js';
import {
  NDJSON_CONTENT_TYPE, EXPORT_PAGE_SIZE, MAX_EXPORT_ROWS, MAX_EXPORT_PAGES,
  EXPORT_LOCK_TTL, parseMaxRangeDays, resolveExportRange, exportAllowed,
  normalizeLogFilters, exportLine, exportTrailer, nextPageCursor,
} from './log_export.js';
// GAP-031: upstream model/log.go fields, shared by every consume-log writer
// and by the read-side log projection (old rows simply show zero/empty).
import { logExtraFields, logView as normalizeLogView } from './log_fields.js';
// Iteration 10 fix: normalized token model-limit matching (upstream TokenModelLimitAllows).
import { parseModelLimits, tokenModelAllowsModel, effectiveModelLimits } from './model_limit.js';
// GAP-034: token supplement helpers (controller/token.go @185e1e5).
import * as tokenGap034 from './token_gap034.js';
// GAP-052 uses tokenAutoGroups in the token/relay paths; the binding was never
// imported. Restoring it keeps the existing test:unit chain runnable.
import * as tokenAutoGroups from './token_auto_groups.js';
// GAP-013: subscription / top-up subsystem (upstream router/api-router.go
// subscription + topup groups). The whole activated surface — 013a plans /
// preference / balance, 013b Epay pay+notify+return and 013c third-party
// gateways + webhooks — is mounted by the shared activation gate below.
import { handleBilling, isOptionPath, runScheduled as runBillingScheduled } from './billing/index.js';
// GAP-013: the activation gate is the single source of truth for which billing
// routes the host mounts. Do not re-list gateway paths here — 013b/013c added
// routes straight to src/billing/activation.js, and an index-local copy of the
// set silently left the subscription gateway / epay return routes at 404.
import { isFirstBatchBillingPath as isBillingActivationPath } from './billing/activation.js';
import { ensureBillingSchema } from './billing/schema.js';
// GAP-023: panel access tokens (upstream middleware/access_token_routes.go +
// controller/access_token.go). The module owns token storage, scope rules and
// the route table; this file only wires enforcement and the management routes.
import {
  authenticateAccessToken, authorizeAccessToken, handleAccessTokenRoutes,
  recordAccessTokenAudit, routeRule, KIND_SESSION, PAT_PREFIX,
} from './auth/access_token.js';
import { resolveSession } from './auth/session.js';
import { applyAuthSchema } from './auth/schema.js';
// GAP-027: unified OAuth endpoints, custom providers, bindings and login
// verification. Pure logic lives in auth modules; this router only wires them.
import {
  handleOAuthSupplement, createLoginVerifyFlow, consumeLoginVerifyFlow,
} from './auth/oauth_supplement.js';
import { decryptLoginPassword } from './auth/password_encryption.js';
// GAP-024: D1 policy rows + upstream-shaped catalog + HMAC step-up proofs.
// Pure logic lives in new modules; this router only gates/serialises.
import * as authz from './auth/authz.js';
import * as authzCatalog from './auth/authz_catalog.js';
import * as stepUp from './auth/step_up.js';
import { checkPermission, channelPermissionFor, optionPermissionFor } from './auth/authz_guard.js';
// GAP-030: upstream User fields + self-account services. These modules were
// built in the earlier module-only phase of the gap and are now wired here;
// the 013a/023/034/035 dispatch segments below are left untouched.
import * as userFields from './users/fields.js';
import * as userSelf from './users/self_account.js';
import * as userFieldEndpoints from './users/field_endpoints.js';
// GAP-021(new-api): server-side sessions + refresh/logout/inventory endpoints.
import * as userSessions from './user_sessions.js';
// GAP-028a: strict, dual-dimension (IP + account) critical-operation limiter.
import { takeUserCritical, listUserCriticalAudit } from './user_critical_limit.js';
// GAP-054: the simple relay protocols share one skeleton. Protocol bodies live
// in src/relay/*; the named handle* functions below stay in this router with
// their original signatures, so routes, exports and error contracts are intact.
import { channelKeyForRelay, keyLogSuffix } from './relay/pipeline.js';
// SSRF residual P1: manual-redirect relay dial with per-hop re-validation.
import { relayFetch, ssrfRejectReason } from './relay/http.js';
import { handleCompletions as relayCompletions } from './relay/completions.js';
import { handleEdits as relayEdits } from './relay/edits.js';
import { handleEmbeddings as relayEmbeddings } from './relay/embeddings.js';
import { handleModerations as relayModerations } from './relay/moderations.js';
import { handleRerank as relayRerank } from './relay/rerank.js';
import {
  handleImages as relayImages, handleImageEdits as relayImageEdits,
} from './relay/images.js';
import { handleAudio as relayAudio } from './relay/audio.js';
// GAP-001: the task/video router owns /v1/tasks/*, /v1/video/generations/* and
// /v1/videos/*; it returns null for every other path.
import { routeTaskRequest } from './tasks/routes.js';
// GAP-004 part 1: Midjourney proxy submits/queries. Like the task router it
// claims only its own paths and returns null for everything else.
import { routeMjRequest } from './relay/mjproxy.js';
// GAP-004 part 3: read-only Midjourney management views (/api/mj/*). Kept in
// its own module so part 1's proxy and part 2's billing stay untouched.
import { handleMjAdmin } from './relay/mj_admin.js';
// GAP-011: /pg/chat/completions authenticates with the dashboard session and
// relays through the existing OpenAI chat pipeline; only auth/validation live
// in the new module.
import { handlePlaygroundRequest, PLAYGROUND_PATH } from './playground.js';
// GAP-002: the minute cron advances pending/running tasks, sweeps timeouts and
// refunds failures. The poller filters out the daily maintenance schedule and
// registers its own waitUntil, so this call is safe on every cron fire.
import { scheduledTaskPoll } from './tasks/service.js';
// GAP-003: upstream's task-plugin protocol router runs ahead of the ordinary
// Relay handlers and returns null for paths no plugin claims. Its cron poller
// owns the Veo wire; GAP-002's leased poller keeps every other platform.
import { routeTaskProtocolRequest } from './tasks/routes_gap003.js';
import { pollDueProtocolTasks } from './tasks/protocol_engine.js';
// GAP-009: native /v1/realtime WebSocket relay. The handshake reuses the
// token/group authentication resolved in handleV1 below.
import { handleRealtimeUpgrade, isWebSocketUpgrade } from './realtime_ws.js';
// GAP-010: /v1/responses WebSocket upgrade. Channel selection and request
// limiting happen on the first response.create, not at handshake time.
import { handleResponsesUpgrade, isResponsesWebSocketUpgrade } from './responses_ws.js';
// GAP-014: online top-up status endpoint. The orchestration module was only
// mounted in a throw-away verifier worker; wire its route into the production
// router alongside the existing billing handlers.
import { handleTopUpStatusRequest, TOPUP_STATUS_PATH } from './billing/payment/gap014.js';

// GAP-056: instrument D1 statement durations without changing any call site.
// Only sampled statements pay for performance.now(); KV/DB bindings are
// wrapped once per isolate, and a binding that disallows assignment is simply
// left uninstrumented (metrics stay best-effort, never a request failure).
const instrumentedDatabases = new WeakSet();
function instrumentD1(env) {
  const DB = env?.DB;
  if (!DB || typeof DB.prepare !== 'function' || instrumentedDatabases.has(DB)) return;
  instrumentedDatabases.add(DB);
  try {
    const originalPrepare = DB.prepare.bind(DB);
    DB.prepare = function prepare(sql) {
      const stmt = originalPrepare(sql);
      for (const method of ['all', 'first', 'run']) {
        const candidate = stmt[method];
        if (typeof candidate !== 'function') continue;
        // D1 methods use `this.statement`; keep the receiver when wrapping.
        const original = candidate.bind(stmt);
        try {
          stmt[method] = async (...args) => {
            const sampled = Math.random() < dataOpsMetrics.sampleRateFor(env, 'd1_query');
            const t0 = sampled ? performance.now() : 0;
            try { return await original(...args); } finally {
              if (sampled) dataOpsMetrics.recordOpsSample({
                metric: 'd1_query', dimension: 'DB',
                ms: performance.now() - t0, rate: 1,
              });
            }
          };
        } catch { /* statement method is read-only: skip this hook */ }
      }
      return stmt;
    };
  } catch { /* DB binding is read-only: rely on explicit instrumentation */ }
}

const worker = {
  async fetch(request, env, ctx) {
    if (env?.DATA_OPS_METRICS_ENABLED !== 'false') instrumentD1(env);
    const opsStartedAt = Date.now();
    // Every response — success, 4xx, 5xx, streaming or static — carries a
    // correlation id (upstream middleware/request-id.go). Incoming ids are
    // ignored so a client cannot forge or reuse another request's handle.
    const requestId = newRequestId();
    // GAP-023: middleware/audit.go's AccessTokenAudit() wraps the whole /api
    // surface, including public reads and pre-route rejections. Non-PAT traffic
    // never touches the audit table (the 1004-case baseline is unchanged).
    const patAuditRequest = isPatAuditRequest(request);
    let response;
    try {
      response = await routeRequest(request, env, ctx, requestId);
    } catch (e) {
      response = json({ success: false, message: 'internal error', error: String(e?.message || e) }, 500);
    }
    if (patAuditRequest) await finishPatRequestAudit(request, env, response, requestId);
    if (env?.DATA_OPS_METRICS_ENABLED !== 'false') {
      dataOpsMetrics.recordOpsSample({
        env, metric: 'request_latency', dimension: 'all',
        ms: Date.now() - opsStartedAt, success: Number(response?.status || 500) < 500,
      });
    }
    // GAP-009: a 101 upgrade response owns the paired WebSocket; rebuilding it
    // with `new Response(response.body, ...)` would drop the socket. The relay
    // GAP-050: build the (group, model, enabled) ability index once per
    // isolate for databases migrated before this release. No-op when the
    // table is present and already seeded.
    await abilityIndex.ensureAbilitiesSeeded(env.DB);
    // already puts the request id into its error frames and consume logs.
    if (response?.webSocket) return response;
    return withRequestId(response, requestId);
  },

  // GAP-053: Cloudflare fires this for each expression in wrangler.toml.
  // The registry matches event.cron, runs only enabled tasks, records every
  // run and contains timeouts/failures so later tasks always get their turn.
  async scheduled(event, env, ctx) {
    const handlers = {
      // GAP-002's leased poller registers its own waitUntil; the registry
      // awaits the same promise so a timeout cannot strand the next task.
      task_poll: () => {
        const run = scheduledTaskPoll(event, env, ctx);
        return run;
      },
    };
    return cronRegistry.dispatchScheduled(event, env, ctx, { handlers });
  },
};

// GAP-020: wrap the whole Worker (fetch + scheduled pass through) so every
// response gets allowlisted CORS headers / Secure cookies and every request
// gets the CSRF + body-size guards. API-key authentication uses the real D1
// lookup: a forged Authorization header must never raise the anonymous cap.
export default withSecurity(worker, {
  authenticate: makeAuthenticator({
    lookupToken: (env, key) => db.getTokenByKey(env.DB, key, env.KV),
  }),
});

// Lazily-created schemas that live outside schema.sql (billing tables in
// src/billing/schema.js, auth tables in src/auth/schema.js). One promise per
// isolate keeps the first request cheap and every later one free.
let authSchemaOnce = null;
function ensureAuthSchemaOnce(env) {
  if (!authSchemaOnce) {
    authSchemaOnce = Promise.all([
      ensureBillingSchema(env.DB),
      // Full auth schema (sessions, versions, PATs, authz) so resolveSession and
      // PAT lookups work on a database created before GAP-021b landed.
      applyAuthSchema(env),
    ]).catch((e) => {
      authSchemaOnce = null;
      throw e;
    });
  }
  return authSchemaOnce;
}

// GAP-013/014: the enabled billing surface (013a plans/preference/balance,
// 013b Epay pay+notify+return, 013c Stripe/Creem/Waffo/Pancake pay+webhooks)
// is defined once in src/billing/activation.js. The old index-local copies
// diverged: they covered the user-side pay routes but not the subscription
// gateway routes or the Epay notify/return pair. Note the gate takes
// (path, method), not (method, path). Handlers still enforce compliance and
// gateway credentials, so an unconfigured channel never creates an order.
// `/api/user/topup/status` is owned by src/billing/payment/gap014.js and is
// dispatched separately below; `/api/user/topup` POST stays in handleUser.

async function routeRequest(request, env, ctx, requestId) {
  try {
    const url = new URL(request.url);
    const path = url.pathname;

    // CORS preflight for API/relay (iteration 36 adds the native /v1beta surface).
    if (request.method === 'OPTIONS'
      && (path.startsWith('/api/') || path.startsWith('/v1/') || path.startsWith('/v1beta/')
        || path.startsWith('/pg/') || path.startsWith('/mj/')
        || /^\/[^/]+\/mj\//.test(path))) {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    // GAP-013a + GAP-023: create the lazily-owned tables before the first API
    // request of an isolate. A storage hiccup must not turn public endpoints
    // into 500s; the billing/PAT paths re-ensure lazily on their own.
    if (path.startsWith('/api/')) {
      await ensureAuthSchemaOnce(env).catch((e) => {
        console.error('ensure auth/billing schema failed', e?.stack || e);
      });
      // GAP-023: PAT (Bearer pat-…) enforcement runs before every /api/ route,
      // fail-closed on undeclared routes (upstream enforceAccessTokenRoute).
      const patDenied = await patAuthGate(request, env);
      if (patDenied) return patDenied;
    }

    // GAP-028: upstream TurnstileCheck() on /api/verification,
    // /reset_password, user register/login and checkin. Unconfigured or mock
    // mode is a no-op, so local development and the offline backtest are not
    // blocked by a missing Cloudflare sitekey/secret.
    const turnstileRoute = (request.method === 'GET'
      && (path === '/api/verification' || path === '/api/reset_password'))
      || (request.method === 'POST'
        && (path === '/api/user/register' || path === '/api/user/login'
          || path === '/api/user/checkin'));
    if (turnstileRoute) {
      const turnstile = await turnstileGate(request, env, url);
      if (!turnstile.allowed) {
        return fail(turnstile.message || 'Turnstile verification failed, please refresh and try again!');
      }
    }
    if (path === '/config' || path === '/api/config') return handleConfig(request, env);
    if (path === '/api/status') return handleStatus(request, env);
    // GAP-040: unauthenticated install wizard; refuses once a root exists.
    if (path === '/api/setup') return handleSetup(request, env);
    // GAP-040: admin connectivity probe.
    if (path === '/api/status/test') return handleStatusTest(request, env);
    // GAP-014: single-order status is owned by the gap014 module; all other
    // online top-up paths reuse the same verified billing handlers.
    if (request.method === 'GET' && path === TOPUP_STATUS_PATH) {
      return handleTopUpStatusRequest(request, env, url);
    }
    // GAP-013/014: one dispatch for the whole activated billing surface.
    // Must run before handleUser / handleOption: subscription and /api/user
    // payment paths share those prefixes with legacy user handlers.
    if (isBillingActivationPath(path, request.method)) {
      const billed = await handleBilling(request, env, path, url, requestId);
      if (billed) return billed;
    }
    // GAP-024: exact paths first (/api/verification below is unrelated email
    // verification). Catalog is AdminAuth upstream; verification requires a
    // signed-in dashboard session (or an allowed PAT in the local edition).
    if (path === '/api/authz/catalog' || path === '/api/authz/catalog/') return handleAuthzCatalog(request, env);
    if (path === '/api/verify/methods' || path === '/api/verify/methods/') return handleVerifyMethods(request, env, url);
    if (path === '/api/verify' || path === '/api/verify/') return handleVerify(request, env);
    // GAP-008: task-plugin management is root-only and must be dispatched
    // before the generic /api/user/ and /api/task prefixes.
    if (path === '/api/plugin/task' || path.startsWith('/api/plugin/')
      || path === '/api/task_plugin_options' || path.startsWith('/api/request_plugin')) {
      const plugin = await handlePluginRegistryGap008(request, env, path, url, { currentUser });
      if (plugin) return plugin;
    }
    // GAP-022: upstream LoginPasskeyBegin/Finish. Dispatch before the
    // discoverable-login adapter, which maps the same URLs to a different
    // (server-unauthenticated) flow. A successful assertion returns the
    // verified identity; this router mints the session cookie for it.
    if (isLoginPasskeyRoute(request.method, path)) {
      const loginBody = await request.json().catch(() => ({}));
      const handled = await handleLoginPasskeyRoutes(request, env, url, {
        body: loginBody,
        passkeyConfig: await passkeyConfigForRequest(env, request).catch(() => null),
      });
      if (handled) {
        const response = json(handled.body ?? {}, handled.status || 200, handled.headers || {});
        if (response.status === 200 && handled.login?.userId) {
          // Completing one factor burns the other: the shared upstream-shaped
          // flow token must not authorise a second login.
          if (loginBody?.flow_token) {
            await consumeLoginVerification(env, String(loginBody.flow_token)).catch(() => {});
            await consumeLoginVerifyFlow(env, String(loginBody.flow_token), handled.login.userId).catch(() => {});
          }
          return await issueLoginCookie(request, env, { id: handled.login.userId }, response);
        }
        return response;
      }
    }
    // GAP-022 wiring: the passkey HTTP surface (including the administrator
    // DELETE /api/user/:id/reset_passkey) was only reachable from /api/option;
    // give its own routes an entry point before the generic /api/user router.
    if (path.startsWith('/api/user/') && isPasskeyRoute(request.method, path)) {
      // GAP-028: upstream wraps passkey registration/verification flows with
      // UserCriticalRateLimit("security-verification"). Reads and deletion
      // keep their original budgets.
      if (request.method === 'POST' && /\/passkey\/(register|verify)\/(begin|finish)$/.test(path)) {
        const viewer = await currentUser(request, env);
        if (viewer) {
          const critical = await userCriticalGate(
            request, env, 'security-verification', viewer.username || `u${viewer.id}`
          );
          if (critical?.denied) return critical.denied;
        }
      }
      const handled = await handlePasskeyRequest(request, env, url, {
        proof: request.headers.get('x-security-proof') || '',
      });
      if (handled) return json(handled.body ?? {}, handled.status || 200, handled.headers || {});
    }
    // GAP-027: unified OAuth entry points, custom providers, binding
    // management and login helpers. The legacy GitHub callback below stays
    // intact: GET /api/oauth/state and /api/oauth/github?code=&state= are
    // still served by it; POST /api/oauth/state is the new unified entry.
    const gap027 = await handleOAuthSupplement(request, env, path, url, {
      currentUser: resolveCurrentUser,
      requirePermission,
      canManageTarget,
      githubConfig: githubConfig(env),
      issueCookie: (response, user, req) => issueLoginCookie(req, env, user, response),
    });
    if (gap027) return gap027;
    // GAP-029: upstream adminRoute GET /api/user/2fa/stats and DELETE
    // /api/user/:id/2fa. Exact paths first; both stay behind the existing
    // admin + catalog permission + step-up proof gates.
    if (path === '/api/user/2fa/stats' && request.method === 'GET') return handleAdmin2FAStats(request, env);
    const disable2faMatch = /^\/api\/user\/(\d+)\/2fa$/.exec(path);
    if (disable2faMatch && request.method === 'DELETE') {
      return handleAdmin2FADisable(request, env, Number(disable2faMatch[1]));
    }
    if (path.startsWith('/api/user/')) return handleUser(request, env, path, url, requestId);
    if (path.startsWith('/api/token')) return handleToken(request, env, path, url);
    // GAP-032: these must run before the /api/log/ and /api/audit/ prefixes.
    if (path === '/api/log/channel_affinity_usage_cache' || path === '/api/audit/self'
      || path === '/api/task' || path === '/api/task/' || path.startsWith('/api/task/')) {
      const gap032 = await handleGap032(request, env, path, url, { currentUser, isAdmin });
      if (gap032) return gap032;
    }
    if (path.startsWith('/api/log/')) return handleLog(request, env, path, url);
    // GAP-004 part 3: upstream mjRoute — /api/mj/self (UserAuth) and
    // /api/mj/ (AdminAuth). Both are read-only D1 projections; neither writes
    // quota, consume/refund logs or admin_audit.
    const mjAdmin = await handleMjAdmin(request, env, url, { currentUser, isAdmin });
    if (mjAdmin) return mjAdmin;
    // Iteration 25: dashboard usage aggregation (/api/data/*), mirroring
    // upstream router/api-router.go's data group.
    // GAP-040: dashboard perf summary. Registered before the /api/data
    // prefix so it never falls into handleData.
    if (path === '/api/data/perf-metrics/summary') return handleDashboardPerfMetricsSummary(request, env, url);
    // GAP-056: pre-aggregation consistency oracle + admin repair. Registered
    // before the /api/data prefix so it is never treated as a dashboard route.
    if (path === '/api/data/consistency') return handleDataConsistency(request, env, url);
    if (path.startsWith('/api/data')) return handleData(request, env, path, url);
    if (path === '/api/ops/metrics') return handleOpsMetrics(request, env, url);
    if (path === '/api/audit' || path.startsWith('/api/audit/')) return handleAdminAudit(request, env, path, url);
    if (path.startsWith('/api/channel')) return handleChannel(request, env, path, url);
    if (path.startsWith('/api/redemption')) return handleRedemption(request, env, path, url);
    if (path.startsWith('/api/group')) return handleGroup(request, env, path, url);
    // GAP-052: admin-only Auto group configuration (before the generic
    // /api/option surface; these are dedicated typed endpoints).
    if (path.startsWith('/api/auto-groups')) {
      return handleAutoGroupsAdmin(request, env, path, url);
    }
    if (path.startsWith('/api/option')) return handleOption(request, env, path, url);
    // GAP-037: public exposed-ratio snapshot and root-only upstream ratio sync.
    if (path === '/api/ratio_config') return handleRatioConfig(request, env, url);
    if (path.startsWith('/api/ratio_sync/')) return handleRatioSync(request, env, path, url);
    if (path === '/api/models/missing') return handleMissingModels(request, env);
    // GAP-040: authenticated dashboard model list. GAP-036 owns non-GET
    // /api/models (create/update) via the admin surface below.
    if (path === '/api/models' && request.method === 'GET') return handleDashboardModels(request, env);
    if (path === '/api/notice') return handlePublicContent(request, env, path, 'Notice');
    if (path === '/api/about') return handlePublicContent(request, env, path, 'About');
    if (path === '/api/home_page_content') return handlePublicContent(request, env, path, 'HomePageContent');
    if (path === '/api/user-agreement') return handlePublicContent(request, env, path, 'UserAgreement');
    if (path === '/api/privacy-policy') return handlePublicContent(request, env, path, 'PrivacyPolicy');
    if (path === '/api/uptime/status') return handleUptimeStatus(request, env);
    if (path === '/api/rankings') return handleRankings(request, env, url);
    if (path === '/api/perf-metrics') return handlePerfMetrics(request, env, url);
    if (path === '/api/perf-metrics/summary') return handlePerfMetricsSummary(request, env, url);
    // GAP-053: cron registry inspection/management (admin only).
    if (path.startsWith('/api/cron-tasks/')) return handleCronTasks(request, env, path, url, ctx);
    // GAP-039: upstream root-only system-task / system-info / performance groups.
    if (path.startsWith('/api/system-task/')) return handleSystemTask(request, env, path, url, ctx);
    if (path.startsWith('/api/system-info/')) return handleSystemInfo(request, env, path, url, ctx);
    if (path.startsWith('/api/performance/')) return handlePerformance(request, env, path, url, ctx);
    if (path.startsWith('/api/oauth/')) return handleOAuth(request, env, path, url);
    if (path === '/api/verification') return handleVerification(request, env, url);
    if (path === '/api/reset_password') return handleResetPassword(request, env, url);
    // Iteration 40: admin-only remote pricing sync. Registered before the
    // generic /api/pricing handler; exact paths so they never collide.
    if (path.startsWith('/api/pricing/sync')) return handlePricingSync(request, env, path, url);
    if (path === '/api/pricing') return handlePricing(request, env);
    // Iteration 16: API-key-authenticated read-only quota usage (upstream
    // GET /api/usage/token/). Independent of the session-cookie /api/* routes.
    if (path === '/api/usage/token' || path === '/api/usage/token/') return handleTokenUsage(request, env);
    // GAP-036: admin model metadata / vendors / prefill-group / io.net
    // deployments management. Placed before the generic 404 so `/api/models/*`,
    // `/api/vendors/*`, `/api/prefill_group/*` and `/api/deployments/*` reach
    // their handlers. fetchImpl is injectable in unit tests; the Worker uses
    // its native fetch for the upstream io.net API.
    const modelAdminRes = await handleModelAdmin(request, env, path, url, {
      currentUser, requireAdmin: legacyAdminDenied, requireRoot, allChannels,
      fetchImpl: (...args) => fetch(...args),
    });
    if (modelAdminRes) return modelAdminRes;
    if (path.startsWith('/api/')) return fail('not found', 404);

    // GAP-004 part 1: the MJ group is mounted twice upstream — /mj/* and
    // /:mode/mj/* (router/relay-router.go). GET /mj/image/:id is public; every
    // other route authenticates inside the proxy module. /api/mj/* stays with
    // the part-3 management views and is never claimed here.
    const mjResponse = await routeMjRequest(request, env, ctx, { requestId });
    if (mjResponse) return mjResponse;

    // GAP-012: legacy OpenAI dashboard billing endpoints. TokenAuth + CORS with
    // the old OpenAI object shapes (upstream router/dashboard.go). Both
    // /dashboard/... and /v1/dashboard/... are claimed; unrelated paths -> null.
    const billingRes = await routeDashboardBilling(request, env, path, url, requestId, {
      corsHeaders, json, authorize: readOnlyKeyAuth,
    });
    if (billingRes) return billingRes;

    // GAP-010: a WebSocket upgrade on /v1/responses is not a task-plugin
    // responses.create POST. Claim it before the GAP-003 protocol router so
    // the task router never answers 405 for a valid GET upgrade.
    if (path === '/v1/responses' && request.method === 'GET'
      && isResponsesWebSocketUpgrade(request)) {
      return handleV1(request, env, path, url, requestId, null, ctx);
    }
    // A non-upgrade GET must also bypass GAP-003 so handleV1 can return the
    // canonical 426 WS_UPGRADE_REQUIRED instead of the task router's 405.
    if (path === '/v1/responses' && request.method === 'GET') {
      return handleV1(request, env, path, url, requestId, null, ctx);
    }

    // GAP-003: the protocol router claims only models registered by a task
    // plugin; everything else falls through to GAP-001 and the relay, just as
    // upstream's SetTaskPluginProtocolRouter hands unclaimed paths back.
    // The router may read a JSON body before deciding that a path is not
    // claimed; hand it a clone so every later handler sees the original body.
    const protocolResponse = await routeTaskProtocolRequest(request.clone(), env, ctx, { requestId });
    if (protocolResponse) return protocolResponse;

    // GAP-011: session-authenticated Playground. It re-enters the ordinary
    // chat relay below with an in-memory virtual token (no API key is issued).
    if (path === PLAYGROUND_PATH) {
      return handlePlaygroundRequest(request, env, {
        currentUser, corsHeaders,
        relayChat: (req, auth) => handleV1(
          req, env, '/v1/chat/completions', new URL(req.url), requestId, auth
        ),
      });
    }

    // GAP-001: claim task/video endpoints before the generic /v1 relay
    // branch. routeTaskRequest returns null when the path is not one of its
    // own, so existing relay routes keep their previous behaviour.
    const taskResponse = await routeTaskRequest(request, env, ctx, { requestId });
    if (taskResponse) return taskResponse;

    if (path.startsWith('/v1/') || path.startsWith('/v1beta/')) {
      return handleV1(request, env, path, url, requestId, null, ctx);
    }

    // Static dashboard via Workers Assets
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return err(404, 'not found');
  } catch (e) {
    return json({ success: false, message: 'internal error', error: String(e?.message || e) }, 500);
  }
}

function secret(env) { return jwtSecret(env); }

// Daily check-in settings (iteration 5). Mirrors upstream
// operation_setting.CheckinSetting; defaults match upstream 1000..10000.
function checkinConfig(env) {
  const enabled = String(env.CHECKIN_ENABLED ?? 'true') !== 'false';
  let min = Number(env.CHECKIN_MIN_QUOTA ?? 1000);
  let max = Number(env.CHECKIN_MAX_QUOTA ?? 10000);
  if (!Number.isFinite(min) || min < 0) min = 1000;
  if (!Number.isFinite(max) || max < min) max = min;
  return { enabled, min_quota: min, max_quota: max };
}
// Iteration 26: upstream LogSetting.MaxRangeDays bounds log search + export
// (default 365, allowed 1..3650). Env override keeps it deploy-configurable
// without an options round-trip on every export.
function logExportMaxRangeDays(env) {
  return parseMaxRangeDays(env.LOG_MAX_RANGE_DAYS ?? env.LOG_EXPORT_MAX_RANGE_DAYS);
}

// Upstream LogSetting.UserExportEnabled (default true). Admins can always
// export; disabling this only removes the self-service endpoint.
function logExportUserEnabled(env) {
  return String(env.LOG_EXPORT_USER_ENABLED ?? 'true') !== 'false';
}

// UTC calendar date (YYYY-MM-DD) — deterministic across all edge locations,
// unlike Date.toLocaleDateString which varies by runtime locale/timezone.
function todayUTC() { return new Date().toISOString().slice(0, 10); }
function currentMonthUTC() { return todayUTC().slice(0, 7); }
// Uniform integer in [min, max] using WebCrypto rejection sampling (no modulo
// bias), so the award distribution matches upstream rand.Intn faithfully.
function randomQuota(min, max) {
  const span = max - min + 1;
  if (span <= 0) return min;
  if (span === 1) return min;
  const limit = Math.floor(0x100000000 / span) * span; // largest multiple of span
  const buf = new Uint32Array(1);
  let v;
  do { crypto.getRandomValues(buf); v = buf[0]; } while (v >= limit);
  return min + (v % span);
}

function attachCookie(response, token) {
  const res = new Response(response.body, response);
  res.headers.set('set-cookie', cookieHeader(token));
  return res;
}

// GAP-021: logins pin a server-side sid/av into the cookie. Deployments whose
// D1 predates the `sessions` table fall back to the legacy signed cookie.
async function issueLoginCookie(request, env, user, response) {
  try {
    const issued = await userSessions.createSession(env, user.id, request);
    return attachCookie(response, issued.token);
  } catch (e) {
    console.error('session creation failed', e?.stack || e);
    return attachCookie(response, await signSession(user.id, secret(env)));
  }
}

// GAP-030: a soft-deleted user is anonymous everywhere. `deleted_at` is
// NULL for a live account (and absent on pre-migration databases).
function accountAlive(u) {
  return !!u && !(u.deleted_at != null && Number(u.deleted_at) > 0);
}

// Resolve current user from a signed session cookie (GAP-023: or from the PAT
// bearer resolved earlier by patAuthGate, whose lookup is memoised per Request).
async function resolveCurrentUser(request, env) {
  const pat = await resolvePatCredential(request, env);
  if (pat) {
    if (!pat.ok) return null;
    const u = await db.getUserById(env.DB, pat.userId, env.KV);
    return accountAlive(u) && Number(u.status) === 1 ? u : null;
  }
  const token = readCookie(request, SESSION_COOKIE);
  // GAP-029: v2 cookies are "<64 hex sid>.<sig>"; currentUser() used to parse
  // only the v1 JWT cookie, so an admin holding a server-side session (the same
  // format step-up proofs bind to) was rejected by every admin route. Keep the
  // v1 branch untouched and only resolve the distinct v2 shape here.
  if (token && /^[0-9a-f]{64}\.[A-Za-z0-9_-]+$/.test(token)) {
    const session = await resolveSession(request, env, { touch: false });
    if (!session || !session.ok) return null;
    const v2User = await db.getUserById(env.DB, session.userId, env.KV);
    return accountAlive(v2User) && Number(v2User.status) === 1 ? v2User : null;
  }
  // GAP-021: sid-bearing cookies are authoritative server-side sessions.
  // A revoked sid or an auth_version bump rejects the request before the
  // legacy timestamp comparison ever runs. sid validation reads the GAP-050
  // KV cache on the hot path, not the whole sessions table.
  if (token && !/^[0-9a-f]{64}\./.test(token)) {
    const session = await userSessions.identifySession(env, token);
    if (session) {
      if (!session.ok) return null;
      const sessionUser = await db.getUserById(env.DB, session.userId, env.KV);
      return accountAlive(sessionUser) && Number(sessionUser.status) === 1 ? sessionUser : null;
    }
  }
  const payload = await verifySession(token, secret(env));
  if (!payload) return null;
  // GAP-030/GAP-029: auth_version changes invalidate older sessions. v1
  // cookies carry only second-resolution `iat`, so `<=` also rejects a session
  // minted in the same second as a security change (upstream revokes every
  // issued session on 2FA/passkey/password changes). v2 sessions compare the
  // integer auth_version in resolveSession instead.
  try {
    const versionRow = await env.DB.prepare(
      'SELECT auth_version, updated_at FROM auth_user_versions WHERE user_id = ?'
    ).bind(payload.uid).first();
    if (versionRow && Number(payload.iat || 0) <= Number(versionRow.updated_at || 0)) return null;
  } catch { /* pre-migration database: no version table yet */ }
  const u = await db.getUserById(env.DB, payload.uid, env.KV);
  return accountAlive(u) ? u : null;
}

function currentUser(request, env) {
  return resolveCurrentUser(request, env);
}

// ---- GAP-023 · PAT enforcement ----
// One credential lookup per Request: the gate runs before routing and the
// handlers reuse the memo through currentUser(), so a PAT request never pays
// two token queries and PAT/cookie identities can never mix.
const patAuthByRequest = new WeakMap();

function resolvePatCredential(request, env) {
  let memo = patAuthByRequest.get(request);
  if (!memo) {
    memo = authenticateAccessToken(env, request).catch((e) => {
      // A storage failure is a credential failure: never fall back to anonymous
      // or to the cookie identity when a PAT bearer was supplied.
      console.error('PAT authentication failed', e?.stack || e);
      return { ok: false, status: 401, code: 'AUTH_TOKEN_INVALID' };
    });
    patAuthByRequest.set(request, memo);
  }
  return memo;
}

const patAuditByRequest = new WeakMap();

function notePatAudit(request, meta) {
  if (!patAuditByRequest.has(request)) patAuditByRequest.set(request, {});
  Object.assign(patAuditByRequest.get(request), meta);
}

function isPatAuditRequest(request) {
  try {
    const raw = String(request.headers.get('authorization') || '');
    return /^Bearer\s+pat-/i.test(raw) && new URL(request.url).pathname.startsWith('/api/');
  } catch { return false; }
}

// One audit row per PAT request, written after the handler so status/success
// match the wire response. Audit failures are logged and swallowed; they can
// never change the response a client sees.
async function finishPatRequestAudit(request, env, response, requestId) {
  try {
    const credential = await resolvePatCredential(request, env).catch(() => null);
    const meta = patAuditByRequest.get(request) || {};
    const status = Number(response?.status || 500);
    const owner = credential?.userId
      ? await db.getUserById(env.DB, credential.userId, env.KV).catch(() => null)
      : null;
    await recordAccessTokenAudit(env, {
      requestId,
      userId: Number(credential?.userId || 0),
      username: owner?.username || '',
      actorRole: Number(owner?.role || 0),
      method: request.method,
      path: new URL(request.url).pathname,
      status,
      success: status < 400 && meta.success !== false,
      tokenRef: credential?.tokenRef || '',
      failureReason: meta.failureReason || (credential && !credential.ok ? credential.code : ''),
      requiredScope: meta.requiredScope || '',
    });
  } catch (e) {
    console.error('access token audit failed', e?.stack || e);
  }
}

async function patAuthGate(request, env) {
  const credential = await resolvePatCredential(request, env);
  if (!credential) return null;
  const verdict = await authorizeAccessToken(request, env, { auth: credential });
  if (!verdict || !verdict.response) return null;
  const { status, body, headers } = verdict.response;
  notePatAudit(request, {
    failureReason: body?.code || 'AUTH_TOKEN_INVALID',
    requiredScope: body?.scope || '',
    success: false,
  });
  return json(body, status, headers || {});
}

function requireUser(result) {
  return result || fail('unauthorized', 401);
}

// ---- admin authorization (iteration 4) ----
const ROLE_ADMIN = 10;
const ROLE_ROOT = 100;
// Upstream common/totp.go lockout policy.
const TWOFA_MAX_FAIL = 5;
const TWOFA_LOCKOUT_SEC = 300;
function isAdmin(user) { return !!user && user.role >= ROLE_ADMIN; }
// Mirrors upstream canManageTargetRole: a root user can manage anyone; an admin
// can only manage strictly lower roles. This prevents privilege escalation and
// peer admin tampering.
function canManageTarget(operator, targetRole) {
  return !!operator && (operator.role === ROLE_ROOT || operator.role > targetRole);
}
// GAP-024: route gates now ask for a catalog permission. Numeric role >= 10
// stays root-equivalent so no legacy admin route changes behaviour; below
// admin, a D1 policy row / custom role can grant the exact permission. The
// evaluator fails closed on unknown permissions and on storage errors.
function legacyAdminDenied(user) {
  if (!isAdmin(user)) return fail('需要管理员权限', 403);
  return null;
}
async function requirePermission(env, user, permission) {
  const result = await checkPermission(env, user, permission);
  if (result.ok) return null;
  if (result.error) console.error('authz policy evaluation failed', result.error?.stack || result.error);
  return fail(result.message, result.status);
}
function requireRoot(user) {
  if (!user || user.role !== ROLE_ROOT) return fail('需要超级管理员权限', 403);
  return null;
}

// GAP-037: upstream GrokSettings, stored as the `grok` option. A unreadable
// option must not silently disable the safety fee, so defaults are used.
async function violationSettings(env) {
  let raw = null;
  try {
    const row = await env.DB.prepare("SELECT value FROM options WHERE key = 'grok'").first();
    if (row?.value) raw = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
  } catch { raw = null; }
  return violationFee.resolveViolationSettings(raw || {});
}

async function chargeViolationFee(env, {
  user, token, model, groupRatio = 1, group = 'default', requestId = '',
  upstreamRequestId = '', channelId = 0, error,
}) {
  try {
    return await violationFee.chargeViolationFeeIfNeeded({
      DB: env.DB,
      relay: {
        userId: user?.id, tokenId: token?.id, tokenName: token?.name || '',
        model, group, groupRatio, requestId, upstreamRequestId, channelId,
      },
      error,
      settings: await violationSettings(env),
      quotaPerUnit: QUOTA_PER_DOLLAR,
    });
  } catch (e) {
    console.error('violation fee charge failed', e?.stack || e);
    return null;
  }
}

// ---- authentication failure rate limiting (iteration 19) ----
// Upstream CriticalRateLimit keys on the client IP and counts every request.
// The CF edition counts only failures and adds the login identifier to the key
// (NAT-friendly, no cross-user lockout); a successful login/reset clears the
// counter. D1 is the counter store because Workers isolates are ephemeral and
// KV's read-modify-write is not atomic. Fail open on storage errors: rate
// limiting is defense in depth and must not break authentication availability.
async function authFailureGate(request, env, scope, identifier) {
  const cfg = authRateLimitConfig(env);
  if (!cfg.enabled) return null;
  const key = authFailureKey(scope, clientIpFromRequest(request), identifier);
  let row = null;
  try {
    row = await db.getAuthFailure(env.DB, key);
  } catch (e) {
    console.error('auth_failures read failed', e);
    return null;
  }
  const verdict = evaluateAuthFailure(row, nowSec(), cfg.max, cfg.duration);
  if (verdict.allowed) return { key, cfg, denied: null };
  const res = fail(`尝试过于频繁，请 ${verdict.retry_after} 秒后再试`, 429);
  res.headers.set('retry-after', String(verdict.retry_after));
  return { key, cfg, denied: res };
}
async function noteAuthFailure(gate, env) {
  if (!gate || !gate.cfg.enabled) return;
  await db.recordAuthFailure(env.DB, gate.key, nowSec(), gate.cfg.duration).catch((e) => {
    console.error('auth_failures write failed', e);
  });
}
async function clearAuthFailure(gate, env) {
  if (!gate || !gate.cfg.enabled) return;
  await db.clearAuthFailure(env.DB, gate.key).catch((e) => {
    console.error('auth_failures clear failed', e);
  });
}

// ---- GAP-028a · UserCriticalRateLimit ----
// Independent fixed-window budget for security-sensitive operations. It is
// keyed on BOTH the client IP and the submitted account identifier (or the
// authenticated user id for access tokens), counts every attempt, and writes
// a security audit row on rejection. Storage errors fail open.
async function userCriticalGate(request, env, scope, account) {
  const verdict = await takeUserCritical(env, {
    scope, ip: clientIpFromRequest(request), account,
  });
  if (!verdict || verdict.allowed) return { verdict };
  const res = fail(`尝试过于频繁，请 ${verdict.retry_after} 秒后再试`, 429);
  res.headers.set('retry-after', String(verdict.retry_after));
  return { verdict, denied: res };
}

// ---------------- config / status ----------------
function handleConfig(request, env) {
  return json({
    apiName: env.API_NAME || env.APP_NAME || 'NewAPI',
    defaultName: 'NewAPI',
    hasApiName: !!(env.API_NAME || env.APP_NAME),
    githubClientId: env.GITHUB_CLIENT_ID || null,
    quotaPerDollar: QUOTA_PER_DOLLAR,
    checkinEnabled: checkinConfig(env).enabled,
    // Iteration 15: email register verification + password recovery.
    // frontends can gate UI on these flags.
    emailVerificationEnabled: emailVerifyEnabled(env),
    passwordResetEnabled: emailVerifyEnabled(env),
    // Iteration 16: API-key holders can query their own quota via /api/usage/token/.
    tokenUsageEnabled: true,
    // Iteration 26: upstream LogSetting.UserExportEnabled (default true) and
    // MaxRangeDays; the dashboard gates the export button on these.
    logExportEnabled: logExportUserEnabled(env),
    logExportMaxRangeDays: logExportMaxRangeDays(env),
    version: '1.41.0-cloudflare',
  }, 200, corsHeaders(request));
}
async function handleStatus(request, env) {
  let users = 0;
  try { users = await db.countUsers(env.DB); } catch {}
  return json({
    success: true,
    data: {
      status: 'ok', version: '1.41.0-cloudflare', engine: 'cloudflare-workers',
      commit: buildCommit(env),
      users, models: PRICING.length, time: nowSec(),
      log_export_enabled: logExportUserEnabled(env), log_max_range_days: logExportMaxRangeDays(env),
    },
  }, 200, corsHeaders(request));
}

// ---------------- user ----------------
// GAP-027: shared 2FA verifier for the legacy /api/user/login/2fa route and
// the new /api/user/login/verify route (upstream controller/login_verification.go).
async function exchangeLoginTwoFactor(request, env, body) {
  const payload = await verify2faChallenge(String(body.challenge || ''), secret(env));
  if (!payload) return fail('两步验证请求无效或已过期');
  const tfUser = await db.getUserById(env.DB, payload.uid, env.KV);
  if (!tfUser) return fail('用户不存在');
  const tf = await db.getTwoFA(env.DB, tfUser.id);
  if (!tf) return fail('未启用两步验证');
  if (tf.locked_until && tf.locked_until > nowSec()) return fail('验证失败次数过多，请稍后再试');
  const code = String(body.code || '').trim();
  let good = await verifyTotp(tf.secret, code, nowSec());
  if (!good) good = await db.consumeBackupCode(env.DB, tfUser.id, normalizeBackupCode(code));
  if (!good) {
    const next = (tf.failed_attempts || 0) + 1;
    const lockUntil = next >= TWOFA_MAX_FAIL ? nowSec() + TWOFA_LOCKOUT_SEC : null;
    await db.bumpTwoFAFailure(env.DB, tfUser.id, lockUntil);
    return fail('验证码错误');
  }
  await db.resetTwoFAFailure(env.DB, tfUser.id);
  await userSelf.touchLastLogin(env.DB, tfUser.id).catch(() => {});
  return await issueLoginCookie(request, env, tfUser, ok({ id: tfUser.id, username: tfUser.username }, '登录成功'));
}

// GAP-030: src/users/self_account.js returns a transport-neutral envelope.
// Map its explicit 403/404/409 errors to HTTP, leaving validation errors as
// the project's usual `{success:false}` 200 response.
function selfServiceResult(result) {
  if (!result.ok) {
    const status = [403, 404, 409].includes(Number(result.status)) ? Number(result.status) : 200;
    return fail(result.message, status);
  }
  return ok(result.data ?? {}, result.message ?? '');
}

// GAP-030: changeEmail is only reached after the upstream-compatible mailbox
// verification codes issued by /api/oauth/email/bind/start|resend are consumed.
// Purposes match that flow, so no second code store or duplicated mail logic is
// needed. Changing an existing address requires the old mailbox code too.
async function changeEmailVerified(request, env, user, body) {
  const email = normalizeEmail(body?.email ?? body?.new_email ?? '');
  if (!validEmail(email)) return fail('请输入有效的邮箱地址');
  const critical = await userCriticalGate(request, env, 'security-verification', user.username || `u${user.id}`);
  if (critical?.denied) return critical.denied;

  const newCode = String(body?.verification_code ?? body?.code ?? '').trim();
  if (!newCode) return fail('请输入新邮箱验证码');
  const checked = await db.consumeVerificationCode(env.DB, {
    email, codeHash: await sha256Hex(newCode), purpose: 'email-bind-new',
  });
  if (!checked.ok) return fail(checked.reason === 'expired' ? '验证码已过期' : '验证码错误');

  const oldEmail = normalizeEmail(user.email || '');
  if (oldEmail && oldEmail !== email) {
    const oldCode = String(body?.old_verification_code ?? body?.old_code ?? '').trim();
    if (!oldCode) return fail('请输入原邮箱验证码');
    const oldChecked = await db.consumeVerificationCode(env.DB, {
      email: oldEmail, codeHash: await sha256Hex(oldCode), purpose: 'email-bind-old',
    });
    if (!oldChecked.ok) {
      return fail(oldChecked.reason === 'expired' ? '原邮箱验证码已过期' : '原邮箱验证码错误');
    }
  }
  return selfServiceResult(await userSelf.changeEmail(env.DB, user.id, email));
}

async function handleUser(request, env, path, url, requestId = '') {
  const method = request.method;
  const sub = path.slice('/api/user/'.length);

  if (sub === 'login' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const username = String(body.username || '');
    // GAP-028a: strict IP+account budget on the login entry point.
    const critical = await userCriticalGate(request, env, 'login', username);
    if (critical?.denied) return critical.denied;
    // Iteration 19: throttle password guessing before touching the database.
    const gate = await authFailureGate(request, env, 'login', username);
    if (gate?.denied) return gate.denied;
    const user = await db.getUserByUsername(env.DB, username);
    // GAP-030: a soft-deleted account is anonymous (upstream gorm.DeletedAt).
    if (!user || !accountAlive(user)) {
      await noteAuthFailure(gate, env);
      return fail('用户名或密码错误');
    }
    // GAP-027: opt-in RSA-OAEP password encryption. The public key is served
    // by GET /api/user/login/encryption-key; plaintext stays the default for
    // existing clients and for the offline backtest oracle.
    let password = String(body.password || '');
    if (body.encrypted_password) {
      const decrypted = await decryptLoginPassword(env, body.encrypted_password, body.key_id || body.kid);
      if (decrypted === null) return fail('登录密码解密失败');
      password = decrypted;
    }
    const good = await verifyPassword(password, user.password_hash);
    if (!good) {
      await noteAuthFailure(gate, env);
      return fail('用户名或密码错误');
    }
    // Correct password on a disabled account is not a brute-force signal: do
    // not count it (and the limiter is cleared below only on a full success).
    if (user.status !== 1) return fail('账号已被禁用');
    // GAP-030: upstream Login updates users.last_login_at on success.
    await userSelf.touchLastLogin(env.DB, user.id).catch(() => {});
    await clearAuthFailure(gate, env);
    // Two-factor gate: if the user has an enabled TOTP factor, password alone
    // is not enough. Issue a short-lived challenge; the client must exchange
    // it (with a TOTP or backup code) at /api/user/login/2fa for a session.
    const tf = await db.getTwoFA(env.DB, user.id);
    if (tf) {
      const challenge = await sign2faChallenge(user.id, secret(env));
      const flowToken = await createLoginVerifyFlow(env, user.id, challenge);
      // GAP-022: the same flow token also authorises the Passkey second
      // factor when the account has one (upstream LoginChallenge).
      let verification = null;
      try {
        verification = await startLoginVerification(env, user, {
          loginMethod: 'password', methods: ['2fa', 'passkey'], token: flowToken,
        });
      } catch (e) { console.error('passkey login verification unavailable', e?.message || e); }
      return ok({
        twofa_required: true, challenge, flow_token: flowToken,
        ...(verification?.ok ? { methods: verification.methods, require_verification: true } : {}),
      }, '需要两步验证');
    }
    return await issueLoginCookie(request, env, user, ok({ id: user.id, username: user.username }, '登录成功'));
  }

  // Two-factor login exchange: challenge + (TOTP code | backup code) -> session.
  if (sub === 'login/2fa' && method === 'POST') {
    return exchangeLoginTwoFactor(request, env, await request.json().catch(() => ({})));
  }
  // GAP-027 /api/user/login/verify (upstream controller/login_verification.go).
  // method defaults to 2fa; flow_token is the one-time token issued alongside
  // the login challenge. Raw HMAC challenges stay valid for older clients.
  if (sub === 'login/verify' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    if (String(body.method || '2fa').toLowerCase() !== '2fa') {
      return fail('unsupported verification method', 400);
    }
    const token = String(body.flow_token || body.challenge || '');
    let challenge = String(body.challenge || '');
    if (!challenge && /^[0-9a-f]{64}$/.test(token)) {
      const pending = await consumeLoginVerifyFlow(env, token);
      if (!pending) return fail('两步验证请求无效或已过期');
      challenge = String(pending.challenge || '');
    }
    if (!challenge) return fail('flow_token required');
    const verified = await exchangeLoginTwoFactor(request, env, { ...body, challenge });
    // A completed TOTP factor invalidates the Passkey factor bound to the same
    // login flow token (and vice versa on the Passkey route above).
    if (verified?.status === 200 && token) {
      await consumeLoginVerification(env, String(token)).catch(() => {});
    }
    return verified;
  }

  if (sub === 'register' && method === 'POST') {
    const body = await request.json().catch(() => {});
    const username = String(body.username || '').trim();
    const password = String(body.password || body.password2 || '');
    // GAP-028a: registration is a critical operation too (account farming).
    const critical = await userCriticalGate(request, env, 'register', username);
    if (critical?.denied) return critical.denied;
    if (username.length < 3 || username.length > 20) return fail('用户名长度需为 3-20 个字符');
    if (password.length < 8 || password.length > 20) return fail('密码长度需为 8-20 个字符');
    if (body.password2 !== undefined && password !== String(body.password2)) return fail('两次输入的密码不一致');
    if (await db.getUserByUsername(env.DB, username)) return fail('用户名已存在');
    const email = normalizeEmail(body.email || '');
    // Iteration 15: when a mail webhook is configured, email registration
    // requires a valid, unused verification code (upstream behaviour). Without
    // a provider, local/legacy registration stays open (zero regression).
    if (email && emailVerifyEnabled(env)) {
      if (!validEmail(email)) return fail('请输入有效的邮箱地址');
      if (await db.getUserByEmail(env.DB, email)) return fail('邮箱已被注册');
      const code = String(body.verification_code || '').trim();
      if (!code) return fail('请输入邮箱验证码');
      const vr = await db.consumeVerificationCode(env.DB, {
        email, codeHash: await sha256Hex(code), purpose: 'register',
      });
      if (!vr.ok) return fail(vr.reason === 'expired' ? '验证码已过期' : '验证码错误');
    }
    const affCode = String(body.aff_code || '').trim();
    const hash = await hashPassword(password);
    let affCodeOwn = makeAffCode(username);
    const user = await db.createUser(env.DB, {
      username, password_hash: hash, email, aff_code: affCodeOwn, quota: 500000,
    });
    // reward inviter
    if (affCode) {
      const inviter = await env.DB.prepare('SELECT id FROM users WHERE aff_code = ?').bind(affCode).first();
      if (inviter && inviter.id !== user.id) {
        await db.updateUserQuota(env.DB, inviter.id, 100000, 0, 0);
        await env.DB.prepare('UPDATE users SET aff_count = aff_count + 1, aff_quota = aff_quota + 100000, aff_history_quota = aff_history_quota + 100000 WHERE id = ?').bind(inviter.id).run();
        await hotpath.invalidateUserForDB(env.DB, inviter.id);
        // GAP-030: persist the upstream inviter_id link on the new account.
        await env.DB.prepare('UPDATE users SET inviter_id = ? WHERE id = ? AND inviter_id = 0').bind(inviter.id, user.id).run();
        await hotpath.invalidateUserForDB(env.DB, user.id);
      }
    }
    const token = await signSession(user.id, secret(env));
    return attachCookie(ok({ id: user.id, username: user.username }, '注册成功'), token);
  }

  if (sub === 'logout') {
    const res = ok({}, '已退出');
    res.headers.set('set-cookie', clearCookieHeader());
    return res;
  }

  // Iteration 15: public password recovery — POST /api/user/reset with
  // {email, token} (the emailed reset token). Must run before the auth gate
  // because a locked-out user has no session. The authenticated branch below
  // for {old_password, password} change is unchanged (zero regression).
  if (sub === 'reset' && method === 'POST') {
    // Read a clone so the authenticated password-change branch below can still
    // read the original body when this is not a token-based recovery request.
    const body = await request.clone().json().catch(() => {});
    if (body.token !== undefined || body.code !== undefined) {
      const email = normalizeEmail(body.email || '');
      // GAP-028a: password-reset token guessing is critical (IP + email).
      const critical = await userCriticalGate(request, env, 'reset', email);
      if (critical?.denied) return critical.denied;
      // Iteration 19: wrong reset tokens are also an unauthenticated guessing
      // surface; throttle per (client IP, email).
      const gate = await authFailureGate(request, env, 'reset', email);
      if (gate?.denied) return gate.denied;
      const token = String(body.token || body.code || '').trim();
      if (!email || !token) {
        await noteAuthFailure(gate, env);
        return fail('无效的参数');
      }
      const vr = await db.consumeVerificationCode(env.DB, {
        email, codeHash: await sha256Hex(token), purpose: 'reset',
      });
      if (!vr.ok) {
        await noteAuthFailure(gate, env);
        return fail(vr.reason === 'expired' ? '重置链接非法或已过期' : '重置链接非法或已过期');
      }
      const ru = await db.getUserByEmail(env.DB, email);
      if (!ru) {
        await noteAuthFailure(gate, env);
        return fail('重置链接非法或已过期');
      }
      const newPass = randomPassword(12);
      await db.setUserPassword(env.DB, ru.id, await hashPassword(newPass));
      // GAP-021: a password reset has no current session to advance, so all
      // sessions (legacy and server-backed) are invalidated.
      await userFieldEndpoints.bumpAndSyncAuthVersion(env.DB, ru.id);
      await userSessions.revokeAllUserSessions(env, ru.id, 'password_reset');
      // Recovery invalidates any 2FA factor so a lost factor cannot lock the
      // user out after regaining access via email.
      await db.disableTwoFA(env.DB, ru.id).catch(() => {});
      await clearAuthFailure(gate, env);
      return ok(newPass, '密码重置成功');
    }
    // otherwise fall through to the authenticated password-change branch below
  }

  // ---- GAP-023: panel access tokens (session-only management surface) ----
  // The module's route table is the single source of truth; a shape that is not
  // declared as KIND_SESSION must never be served here (upstream fails closed
  // with "access token route is not declared").
  if (sub === 'access_tokens' || sub.startsWith('access_tokens/')) {
    const rule = routeRule(method, path);
    if (!rule || rule.kind !== KIND_SESSION) {
      console.error('access token route is not declared', method, path);
      return fail('not found', 404);
    }
    const session = await resolveSession(request, env);
    if (!session) return fail('unauthorized', 401);
    if (!session.ok) {
      return json({ success: false, code: session.code || 'AUTH_UNAUTHORIZED', message: 'unauthorized' }, session.status || 401);
    }
    // GAP-021b is not on this baseline branch yet: login still issues the v1
    // cookie, so both formats are browser sessions here. PATs never reach this
    // branch (patAuthGate rejects session-kind routes before handleUser).
    const sessionUser = await db.getUserById(env.DB, session.userId, env.KV);
    if (!sessionUser || Number(sessionUser.status) !== 1) return fail('unauthorized', 401);
    if (!accountAlive(sessionUser)) return fail('unauthorized', 401);
    // GAP-028a: mutating access-token management is a critical operation.
    // Reads stay unlimited so dashboards can poll without burning the budget.
    if (method === 'POST' || method === 'PATCH' || method === 'DELETE') {
      const critical = await userCriticalGate(
        request, env, 'access-token', sessionUser.username || `u${session.userId}`
      );
      if (critical?.denied) return critical.denied;
    }
    const out = await handleAccessTokenRoutes(request, env, url, {
      sessionAuth: { ok: true, mode: 'session', userId: session.userId },
      user: sessionUser,
      requestId,
    });
    return json(out.body, out.status, out.headers || {});
  }

  // ---- GAP-021(new-api) session endpoints ----
  // Refresh/logout are cookie-only; the inventory endpoints refuse PATs.
  // They are dispatched before the generic auth gate because refresh needs to
  // work with an expiring-but-still-valid session cookie.
  if (sub === 'auth/refresh' || sub === 'auth/logout' || sub === 'sessions' || sub.startsWith('sessions/')) {
    const resolved = await userSessions.resolveFromRequest(env, request, { touch: false });
    const out = await userSessions.handleSessionRoute(request, env, sub, resolved);
    return json(out.body, out.status, out.headers || {});
  }

  // All below require auth — except GET /api/user/groups, which upstream mounts
  // on the public userRoute (router/api-router.go:91, controller.GetUserGroups
  // without UserAuth). Anonymous callers get the public catalogue only; a
  // signed-in caller keeps the exact pre-Q5 payload (full usableGroups view).
  const user = await currentUser(request, env);
  if (sub === 'groups' && method === 'GET') {
    const maps = await groups.getRatioMaps(env.DB);
    if (user) return ok(groups.usableGroups(user.group_name || 'default', maps));
    const rawPublic = await hotpath
      .getCachedOption(env.DB, hotpath.kvFor(env.DB), groups.OPTION_USER_USABLE_GROUPS)
      .catch(() => null);
    return ok(groups.publicGroups(maps, rawPublic));
  }
  if (!user) return fail('unauthorized', 401);

  // ---- two-factor authentication management (iteration 7) ----
  // GET  /api/user/2fa/status        -> {enabled, backup_codes_remaining, locked}
  // POST /api/user/2fa/setup         -> generate secret + backup codes (pending)
  // POST /api/user/2fa/enable        -> confirm TOTP code, activate factor
  // POST /api/user/2fa/disable       -> remove factor (password required)
  // POST /api/user/2fa/backup_codes  -> regenerate backup codes
  if (sub.startsWith('2fa/')) {
    const tf = await db.getTwoFA(env.DB, user.id);
    if (sub === '2fa/status' && method === 'GET') {
      return ok({
        enabled: !!tf,
        backup_codes_remaining: tf ? await db.countUnusedBackupCodes(env.DB, user.id) : 0,
        locked: !!(tf && tf.locked_until && tf.locked_until > nowSec()),
      });
    }
    if (sub === '2fa/setup' && method === 'POST') {
      // GAP-028: security verification enrollment is a critical operation.
      const critical = await userCriticalGate(
        request, env, 'security-verification', user.username || `u${user.id}`
      );
      if (critical?.denied) return critical.denied;
      const body = await request.json().catch(() => ({}));
      // Step-up: require password before revealing a new secret.
      if (!(await verifyPassword(String(body.password || ''), user.password_hash))) {
        return fail('密码错误');
      }
      const secretB32 = generateTotpSecret();
      const rawCodes = generateBackupCodes(4);
      const coded = await Promise.all(rawCodes.map(async (c) => ({
        hash: await sha256Hex(normalizeBackupCode(c)), used: false,
      })));
      await db.upsertTwoFA(env.DB, user.id, secretB32, coded);
      return ok({
        secret: secretB32,
        otpauth_uri: otpauthUri(secretB32, user.username, env.API_NAME || 'NewAPI'),
        backup_codes: rawCodes,
      }, '请妥善保存密钥与备用码');
    }
    if (sub === '2fa/enable' && method === 'POST') {
      const critical = await userCriticalGate(
        request, env, 'security-verification', user.username || `u${user.id}`
      );
      if (critical?.denied) return critical.denied;
      const body = await request.json().catch(() => ({}));
      const pending = await db.twoFARecordAny(env.DB, user.id);
      if (!pending || pending.is_enabled) return fail('请先设置两步验证');
      if (!(await verifyTotp(pending.secret, String(body.code || ''), nowSec()))) {
        return fail('验证码错误');
      }
      await db.enableTwoFA(env.DB, user.id);
      return ok({ enabled: true }, '两步验证已启用');
    }
    if (sub === '2fa/disable' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      if (!(await verifyPassword(String(body.password || ''), user.password_hash))) {
        return fail('密码错误');
      }
      await db.disableTwoFA(env.DB, user.id);
      return ok({ enabled: false }, '两步验证已关闭');
    }
    if (sub === '2fa/backup_codes' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      if (!tf) return fail('请先启用两步验证');
      if (!(await verifyPassword(String(body.password || ''), user.password_hash))) {
        return fail('密码错误');
      }
      const rawCodes = generateBackupCodes(4);
      const coded = await Promise.all(rawCodes.map(async (c) => ({
        hash: await sha256Hex(normalizeBackupCode(c)), used: false,
      })));
      await db.upsertBackupCodes(env.DB, user.id, coded);
      return ok({ backup_codes: rawCodes }, '备用码已重新生成');
    }
    return fail('not found', 404);
  }

  // ---- daily check-in (iteration 5) ----
  // GET  /api/user/checkin?month=YYYY-MM  -> settings + monthly stats
  // POST /api/user/checkin               -> claim today's random quota award
  if (sub === 'checkin') {
    const cfg = checkinConfig(env);
    if (!cfg.enabled) return fail('签到功能未开启');
    if (method === 'GET') {
      const monthRaw = /^\d{4}-\d{2}$/.test(url.searchParams.get('month') || '')
        ? url.searchParams.get('month') : currentMonthUTC();
      const stats = await db.getCheckinStats(env.DB, user.id, monthRaw);
      return ok({
        enabled: true,
        min_quota: cfg.min_quota,
        max_quota: cfg.max_quota,
        checked_in_today: await db.hasCheckedInOn(env.DB, user.id, todayUTC()),
        stats,
      });
    }
    if (method === 'POST') {
      const date = todayUTC();
      const award = randomQuota(cfg.min_quota, cfg.max_quota);
      // Atomic guard: UNIQUE(user_id, checkin_date) + INSERT OR IGNORE means
      // only the first concurrent request earns the award.
      const inserted = await db.insertCheckin(env.DB, user.id, date, award);
      if (!inserted) return fail('今日已签到，明天再来吧');
      await db.updateUserQuota(env.DB, user.id, award, 0, 0);
      // Upstream records a LogTypeSystem entry for the check-in award.
      await db.addLog(env.DB, {
        user_id: user.id, token_id: null, token_name: '', model_name: '',
        type: 1, content: '每日签到奖励', quota: award,
        prompt_tokens: 0, completion_tokens: 0, group_name: user.group_name || 'default',
        request_id: requestId,
        ...logExtraFields({ request, user }),
      });
      return ok({ quota_awarded: award, checkin_date: date }, '签到成功');
    }
  }

  // ---- administrator user management (iteration 4) ----
  // Paths: GET /api/user/ (list), GET /api/user/search, GET /api/user/:id,
  // POST /api/user/ (create), PUT /api/user/ (update), POST /api/user/manage,
  // DELETE /api/user/:id. Note `sub` is '' for the bare '/api/user/' route.
  const adminGate = (permission) => requirePermission(env, user, permission);
  if (sub === '' || sub === 'search') {
    // bare list / create / update, and keyword search
    if (method === 'GET') {
      const denied = await adminGate('user:read'); if (denied) return denied;
      // GAP-030: indexed identity lookups (`?field=discord_id&value=...`, or
      // the shorthand `?discord_id=...`) mirror upstream SearchUsers.
      const fieldQuery = userFieldEndpoints.detectFieldQuery(url.searchParams);
      if (fieldQuery) {
        const result = await userFieldEndpoints.queryUsersByField(env.DB, {
          field: fieldQuery.field, value: fieldQuery.value,
          page: Number(url.searchParams.get('page') || 1),
          page_size: Number(url.searchParams.get('page_size') || 10),
        });
        return result.ok ? ok(result.data) : fail(result.message, result.status || 400);
      }
      const data = await db.listUsersAdmin(env.DB, {
        page: Number(url.searchParams.get('page') || url.searchParams.get('p') || 1),
        page_size: Number(url.searchParams.get('page_size') || 10),
        keyword: (sub === 'search') ? (url.searchParams.get('keyword') || '') : (url.searchParams.get('keyword') || ''),
        role: url.searchParams.get('role'), status: url.searchParams.get('status'),
        sort_by: url.searchParams.get('sort_by') || 'id',
        sort_order: url.searchParams.get('sort_order') || 'desc',
      });
      // GAP-030: soft-deleted accounts must not appear in the admin list, and
      // every listed row uses the same safe projection as GET /api/user/:id.
      const visible = await userFieldEndpoints.hideDeletedUsers(env.DB, data);
      return ok({ ...visible, items: visible.items.map(adminUserView) });
    }
    if (method === 'POST') {
      const denied = await adminGate('user:write'); if (denied) return denied;
      return adminCreateUser(request, env, user);
    }
    if (method === 'PUT') {
      const denied = await adminGate('user:write'); if (denied) return denied;
      return adminUpdateUser(request, env, user);
    }
  }
  // Explicit alias used by the new dashboard (upstream SearchUsers).
  if (sub === 'query' && method === 'GET') {
    const denied = await adminGate('user:read'); if (denied) return denied;
    const result = await userFieldEndpoints.queryUsersByField(env.DB, {
      field: url.searchParams.get('field'), value: url.searchParams.get('value'),
      page: Number(url.searchParams.get('page') || 1),
      page_size: Number(url.searchParams.get('page_size') || 10),
    });
    return result.ok ? ok(result.data) : fail(result.message, result.status || 400);
  }
  // GAP-028a: read-only security audit surface for critical-limit rejections.
  if (sub === 'critical-audit' && method === 'GET') {
    const denied = await adminGate('audit:read'); if (denied) return denied;
    const items = await listUserCriticalAudit(env.DB, {
      scope: url.searchParams.get('scope') || '', limit: Number(url.searchParams.get('limit') || 50),
    });
    return ok({ items, total: items.length });
  }
  // Column manifest: useful for clients verifying a migrated installation.
  if (sub === 'fields' && method === 'GET') {
    const denied = await adminGate('user:read'); if (denied) return denied;
    return ok({ columns: userFields.USER_FIELD_ORDER, query_fields: userFieldEndpoints.USER_QUERY_FIELDS });
  }
  if (sub === 'manage' && method === 'POST') {
    const denied = await adminGate('user:manage'); if (denied) return denied;
    return adminManageUser(request, env, user, requestId);
  }
  const adminId = sub.match(/^(\d+)$/);
  if (adminId) {
    const targetId = Number(adminId[1]);
    if (method === 'GET') {
      const denied = await adminGate('user:read'); if (denied) return denied;
      // Group 2: read through to D1, not the KV user cache — KV is only
      // eventually consistent across colos, so a GET right after a PUT
      // could return the pre-update row for up to ~60s.
      const target = await db.getUserByIdAnyStatusDirect(env.DB, targetId);
      if (!target || !accountAlive(target)) return fail('用户不存在', 404);
      return ok(adminUserView(target));
    }
    if (method === 'DELETE') {
      const denied = await adminGate('user:write'); if (denied) return denied;
      const target = await db.getUserByIdAnyStatus(env.DB, targetId, env.KV);
      if (!target) return fail('用户不存在', 404);
      if (!canManageTarget(user, target.role)) return fail('无权操作该用户', 403);
      if (target.role === ROLE_ROOT) return fail('不能删除超级管理员', 403);
      await db.deleteUserAdmin(env.DB, targetId);
      await db.addAdminAudit(env.DB, { operator_id: user.id, operator_role: user.role, action: 'delete', target_id: targetId, detail: `username=${target.username}` });
      return ok({}, '用户已删除');
    }
  }

  // ---- user groups (iteration 10) ----
  // Q5: GET /api/user/groups is answered above, before the auth gate, because
  // upstream serves it anonymously (public subset). The authenticated payload
  // is produced by the same call and is unchanged.

  // ---- GAP-030 selfRoute additions (upstream controller/user.go) ----
  // GET /api/user/aff           -> controller.GetAffCode
  // GET /api/user/self/groups   -> controller.GetUserGroups
  // PUT /api/user/setting       -> controller.UpdateUserSetting
  // The service layer owns validation and the 13-column D1 projection.
  if (sub === 'aff' && method === 'GET') {
    return selfServiceResult(await userSelf.getAffCode(env.DB, user.id));
  }
  if (sub === 'self/groups' && method === 'GET') {
    return selfServiceResult(await userSelf.getSelfGroups(env.DB, user.id));
  }
  if (sub === 'setting' && method === 'PUT') {
    const body = await request.json().catch(() => ({}));
    return selfServiceResult(await userSelf.updateUserSetting(env.DB, user.id, body));
  }
  // Verified email binding: explicit route plus the self PUT alias used by
  // dashboards. Without a consumed code the service is never called.
  if ((sub === 'self/email' || sub === 'email') && method === 'PUT') {
    return changeEmailVerified(request, env, user, await request.json().catch(() => ({})));
  }

  if (sub === 'self' && method === 'GET') {
    // GAP-030: service-layer projection includes all 13 new user columns,
    // `has_password`, and soft-delete filtering.
    const result = await userSelf.getSelf(env.DB, user.id);
    if (!result.ok) return fail(result.message, result.status || 200);
    // The service projection omits a few upstream columns; fill them from the
    // freshly resolved user row so clients see one stable 13-field contract.
    const extra = {
      remark: user.remark || '',
      last_login_at: Number(user.last_login_at || 0),
      auth_version: Number(user.auth_version || 1),
      deleted_at: user.deleted_at ?? null,
    };
    return ok({ ...result.data, ...extra }, result.message);
  }
  if (sub === 'self' && method === 'PUT') {
    const body = await request.json().catch(() => ({}));
    // GAP-030: upstream UpdateSelf never writes email; when clients send it,
    // route it through the verified email-change gate instead of ignoring it.
    if (body && Object.prototype.hasOwnProperty.call(body, 'email')) {
      return changeEmailVerified(request, env, user, body);
    }
    // GAP-021: password changes bump users.auth_version, revoke every other
    // server-side session and advance the current one (upstream semantics).
    // Field updates go through the 030 service.
    if (body?.password || body?.new_password || body?.original_password || body?.old_password) {
      // GAP-028: upstream UserCriticalRateLimit("account-security") covers
      // account credential changes (the CF edition has no OAuth email bind).
      const critical = await userCriticalGate(
        request, env, 'account-security', user.username || `u${user.id}`
      );
      if (critical?.denied) return critical.denied;
      const oldPwd = String(body.original_password || body.old_password || '');
      if (!(await verifyPassword(oldPwd, user.password_hash))) return fail('原密码错误');
      const np = String(body.password || body.new_password || '');
      if (np.length < 8 || np.length > 20) return fail('新密码长度需为 8-20 个字符');
      await db.setUserPassword(env.DB, user.id, await hashPassword(np));
      await userFieldEndpoints.bumpAndSyncAuthVersion(env.DB, user.id);
      const advanced = await userSessions.advanceCurrentSession(env, request, user.id, { reason: 'password_change' });
      const res = ok({}, '密码修改成功');
      if (advanced.cookie) res.headers.set('set-cookie', advanced.cookie);
      return res;
    }
    const result = await userFieldEndpoints.updateUserFields(env.DB, user.id, body);
    return result.ok ? ok(result.data, result.message) : fail(result.message, result.status || 200);
  }
  if (sub === 'self' && method === 'DELETE') {
    const result = await userSelf.deleteSelf(env.DB, user.id);
    if (!result.ok) return fail(result.message, result.status || 200);
    // Keep the upstream column in sync with the version table already bumped
    // by self_account.deleteSelf (no second bump).
    await env.DB.prepare(
      'UPDATE users SET auth_version = COALESCE((SELECT auth_version FROM auth_user_versions WHERE user_id = ?), auth_version) WHERE id = ?'
    ).bind(user.id, user.id).run().catch(() => {});
    await hotpath.invalidateUserForDB(env.DB, user.id);
    const res = ok(result.data, result.message);
    res.headers.set('set-cookie', clearCookieHeader());
    return res;
  }
  if (sub === 'auth/invalidate' && method === 'POST') {
    const critical = await userCriticalGate(
      request, env, 'account-security', user.username || `u${user.id}`
    );
    if (critical?.denied) return critical.denied;
    // Upstream `auth_version` invalidation: reject every older session cookie.
    const version = await userFieldEndpoints.bumpAndSyncAuthVersion(env.DB, user.id);
    // GAP-021: also revoke server-backed sessions, not just v1 timestamp cookies.
    await userSessions.revokeAllUserSessions(env, user.id, 'auth_version_changed');
    const res = ok({ auth_version: version }, '所有旧会话已失效');
    res.headers.set('set-cookie', clearCookieHeader());
    return res;
  }
  if (sub === 'models' && method === 'GET') {
    const cfg = await pricing.loadModelPricing(env.DB, env.KV);
    return ok(pricing.effectiveModelNames(cfg));
  }
  if (sub === 'topup' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    // New API frontend sends the redemption code as `key`; accept both aliases.
    const code = String(body.code || body.key || '').trim();
    const res = await db.redeemCode(env.DB, code, user.id);
    if (!res.ok) {
      if (res.reason === 'expired') return fail('兑换码已过期');
      if (res.reason === 'used' || res.reason === 'conflict') return fail('兑换码已被使用');
      return fail('兑换码无效');
    }
    return ok({ quota: res.quota }, '兑换成功');
  }
  if (sub === 'aff_transfer' && method === 'POST') {
    // GAP-028: upstream UserCriticalRateLimit("aff-transfer").
    const critical = await userCriticalGate(
      request, env, 'aff-transfer', user.username || `u${user.id}`
    );
    if (critical?.denied) return critical.denied;
    if (user.aff_quota <= 0) return fail('当前没有可划转的收益');
    const amt = safeQuota(user.aff_quota);
    // The SQL MIN() ceiling and the pure helper agree: a wallet near the
    // 2^53-1 ceiling receives only the remaining room, never a wrapped value.
    const credit = safeQuotaAdd(user.quota, amt, { saturate: true });
    await env.DB.prepare(
      `UPDATE users SET aff_quota = 0, quota = ${saturatingAddColumn('quota')} WHERE id = ?`
    ).bind(amt, user.id).run();
    await hotpath.invalidateUserForDB(env.DB, user.id);
    return ok({ quota: credit.added }, '划转成功');
  }
  if (sub === 'reset' && method === 'POST') {
    // change password: expects old_password / password
    const body = await request.json().catch(() => ({}));
    const good = await verifyPassword(String(body.old_password || ''), user.password_hash);
    if (!good) return fail('原密码错误');
    const np = String(body.password || '');
    if (np.length < 8 || np.length > 20) return fail('新密码长度需为 8-20 个字符');
    await db.setUserPassword(env.DB, user.id, await hashPassword(np));
    return ok({}, '密码修改成功');
  }
  return fail('not found', 404);
}

function publicUser(u) {
  return {
    id: u.id, username: u.username, display_name: u.display_name || u.username,
    role: u.role, status: u.status, email: u.email,
    quota: u.quota, used_quota: u.used_quota, request_count: u.request_count,
    group: u.group_name || 'default',
    aff_code: u.aff_code, aff_count: u.aff_count, aff_quota: u.aff_quota,
    aff_history_quota: u.aff_history_quota, github_id: u.github_id,
    // GAP-030 projection (kept for non-self callers of this helper).
    remark: u.remark || '', setting: u.setting || '{}',
    inviter_id: Number(u.inviter_id || 0), last_login_at: Number(u.last_login_at || 0),
    auth_version: Number(u.auth_version || 1), deleted_at: u.deleted_at ?? null,
    stripe_customer: u.stripe_customer || '', discord_id: u.discord_id || '',
    oidc_id: u.oidc_id || '', wechat_id: u.wechat_id || '',
    telegram_id: u.telegram_id || '', linux_do_id: u.linux_do_id || '',
  };
}
function makeAffCode(username) {
  return (username.slice(0, 3) + crypto.getRandomValues(new Uint8Array(3)).reduce((s, b) => s + b.toString(16).padStart(2, '0'), '')).toUpperCase();
}

// Admin-safe user projection: never exposes password_hash.
function adminUserView(u) {
  return {
    id: u.id, username: u.username, email: u.email, role: u.role, status: u.status,
    group: u.group_name || 'default',
    quota: u.quota, used_quota: u.used_quota, request_count: u.request_count,
    aff_code: u.aff_code, aff_count: u.aff_count, aff_quota: u.aff_quota,
    aff_history_quota: u.aff_history_quota, github_id: u.github_id,
    // GAP-030: operators can inspect upstream identity/profile metadata.
    display_name: u.display_name || '', remark: u.remark || '',
    setting: u.setting || '{}', inviter_id: Number(u.inviter_id || 0),
    last_login_at: Number(u.last_login_at || 0), auth_version: Number(u.auth_version || 1),
    stripe_customer: u.stripe_customer || '', discord_id: u.discord_id || '',
    oidc_id: u.oidc_id || '', wechat_id: u.wechat_id || '',
    telegram_id: u.telegram_id || '', linux_do_id: u.linux_do_id || '',
    created_at: u.created_at, updated_at: u.updated_at,
  };
}

async function adminCreateUser(request, env, operator) {
  const body = await request.json().catch(() => ({}));
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  const role = body.role === undefined ? 1 : Number(body.role);
  if (username.length < 3 || username.length > 20) return fail('用户名长度需为 3-20 个字符');
  if (password.length < 8 || password.length > 20) return fail('密码长度需为 8-20 个字符');
  if (![1, ROLE_ADMIN, ROLE_ROOT].includes(role)) return fail('无效的角色');
  // Cannot create a user at or above your own permission level.
  if (operator.role !== ROLE_ROOT && role >= operator.role) return fail('不能创建与自己同级或更高权限的用户', 403);
  if (await db.getUserByUsername(env.DB, username)) return fail('用户名已存在');
  const quota = Number.isFinite(Number(body.quota)) ? safeQuota(body.quota) : 0;
  const group = body.group === undefined ? 'default' : String(body.group).trim().slice(0, 64);
  if (!group) return fail('无效的分组');
  const created = await db.createUserAdmin(env.DB, {
    username, password_hash: await hashPassword(password),
    email: String(body.email || ''), role, quota, group_name: group,
  });
  await db.addAdminAudit(env.DB, {
    operator_id: operator.id, operator_role: operator.role, action: 'create',
    target_id: created.id, detail: `username=${username} role=${role}`,
  });
  return ok(adminUserView(created), '用户创建成功');
}

async function adminUpdateUser(request, env, operator) {
  const body = await request.json().catch(() => {});
  const id = Number(body.id);
  if (!Number.isInteger(id) || id <= 0) return fail('无效的用户 id');
  const target = await db.getUserByIdAnyStatus(env.DB, id, env.KV);
  if (!target) return fail('用户不存在', 404);
  if (!canManageTarget(operator, target.role)) return fail('无权操作该用户', 403);
  if (target.role === ROLE_ROOT) return fail('不能修改超级管理员', 403);

  const fields = {};
  if (body.username !== undefined) {
    const name = String(body.username).trim();
    if (name.length < 3 || name.length > 20) return fail('用户名长度需为 3-20 个字符');
    const existing = await db.getUserByUsername(env.DB, name);
    if (existing && existing.id !== id) return fail('用户名已存在');
    fields.username = name;
  }
  if (body.email !== undefined) fields.email = String(body.email).slice(0, 200);
  if (body.group !== undefined || body.group_name !== undefined) {
    const g = String(body.group ?? body.group_name).trim().slice(0, 64);
    if (!g) return fail('无效的分组');
    fields.group_name = g;
  }
  if (body.status !== undefined) fields.status = body.status ? 1 : 2;
  if (body.quota !== undefined) {
    if (!Number.isFinite(Number(body.quota))) return fail('无效额度');
    fields.quota = safeQuota(body.quota);
  }
  if (body.role !== undefined) {
    const role = Number(body.role);
    if (![1, ROLE_ADMIN, ROLE_ROOT].includes(role)) return fail('无效的角色');
    if (operator.role !== ROLE_ROOT && role >= operator.role) return fail('不能将用户提升至同级或更高权限', 403);
    fields.role = role;
  }
  const updated = await db.updateUserAdmin(env.DB, id, fields);
  await db.addAdminAudit(env.DB, {
    operator_id: operator.id, operator_role: operator.role, action: 'update',
    target_id: id, detail: `fields=${Object.keys(fields).join(',')}`,
  });
  return ok(adminUserView(updated), '用户更新成功');
}

async function adminManageUser(request, env, operator, requestId = '') {
  const body = await request.json().catch(() => ({}));
  const id = Number(body.id);
  const action = String(body.action || '');
  if (!Number.isInteger(id) || id <= 0) return fail('无效的用户 id');
  const target = await db.getUserByIdAnyStatus(env.DB, id, env.KV);
  if (!target) return fail('用户不存在', 404);
  if (!canManageTarget(operator, target.role)) return fail('无权操作该用户', 403);

  // Quota adjustment: modes add/subtract/override, positive value (except override).
  if (action === 'add_quota') {
    const mode = String(body.mode || 'add');
    const value = Number(body.value);
    if (!['add', 'subtract', 'override'].includes(mode)) return fail('无效的额度调整模式');
    if (!Number.isFinite(value)) return fail('无效的额度数值');
    const v = Math.trunc(value);
    if (mode !== 'override' && v <= 0) return fail('额度变动值必须大于 0');
    // Non-root admins cannot adjust a target of equal or higher role (defence in depth).
    if (operator.role !== ROLE_ROOT && operator.role <= target.role) return fail('无权调整该用户额度', 403);
    // GAP-050 fix D: the base quota is read from D1 directly, never from the
    // KV-cached row — a subtract computed from a stale cached base silently
    // lost the previous add (1234 - 234 = 1000 instead of 6234 - 234 = 6000).
    // Add/subtract are then applied by an atomic D1 UPDATE
    // (db.adjustUserQuotaAtomic), so concurrent adjustments cannot lose each
    // other either. Override keeps the absolute write: it does not depend on
    // the current balance.
    const fresh = await db.getUserByIdAnyStatusDirect(env.DB, id);
    if (!fresh) return fail('用户不存在', 404);
    // GAP-041: add uses the saturating credit helper, subtract the checked
    // debit helper and override the strict absolute-value helper. `applied`
    // is the signed value actually written, so logs/aggregates stay truthful
    // even when a grant hit the wallet ceiling.
    const base = safeQuota(fresh.quota);
    let change;
    if (mode === 'add') {
      const credit = safeQuotaAdd(base, v, { saturate: true });
      change = credit.ok ? { ...credit, applied: credit.added } : credit;
    } else if (mode === 'subtract') {
      change = adminQuotaChange(base, -v);
    } else {
      change = adminQuotaChange(base, v, { mode: 'override' });
    }
    if (!change.ok) return fail(change.reason === 'insufficient' ? '余额不足，无法扣减' : '额度超出上限');
    let next;
    if (mode === 'override') {
      next = safeQuota(change.quota);
      await db.setUserQuotaAbsolute(env.DB, id, next, {
        delta: change.applied, user: fresh, mode, requestId,
      });
    } else {
      const res = await db.adjustUserQuotaAtomic(env.DB, id, {
        mode, value: v, base, user: fresh, requestId,
      });
      if (!res.ok) return fail(res.reason === 'insufficient' ? '余额不足，无法扣减' : '额度超出上限');
      next = res.quota;
    }
    await db.addAdminAudit(env.DB, {
      operator_id: operator.id, operator_role: operator.role, action: 'add_quota',
      target_id: id, detail: `mode=${mode} value=${v} before=${base} after=${next}`,
    });
    return ok({ id, quota: next }, '额度调整成功');
  }

  if (action === 'disable' || action === 'enable') {
    if (action === 'disable' && target.role === ROLE_ROOT) return fail('不能禁用超级管理员', 403);
    if (action === 'disable' && target.id === operator.id) return fail('不能禁用自己', 403);
    await db.updateUserAdmin(env.DB, id, { status: action === 'disable' ? 2 : 1 });
    await db.addAdminAudit(env.DB, {
      operator_id: operator.id, operator_role: operator.role, action,
      target_id: id, detail: `username=${target.username}`,
    });
    return ok({}, action === 'disable' ? '用户已禁用' : '用户已启用');
  }

  if (action === 'delete') {
    if (target.role === ROLE_ROOT) return fail('不能删除超级管理员', 403);
    await db.deleteUserAdmin(env.DB, id);
    await db.addAdminAudit(env.DB, {
      operator_id: operator.id, operator_role: operator.role, action: 'delete',
      target_id: id, detail: `username=${target.username}`,
    });
    return ok({}, '用户已删除');
  }

  if (action === 'promote') {
    // Upstream: only a root administrator can promote others to admin.
    if (operator.role !== ROLE_ROOT) return fail('只有超级管理员可以提升管理员', 403);
    if (target.role >= ROLE_ADMIN) return fail('该用户已是管理员');
    await db.updateUserAdmin(env.DB, id, { role: ROLE_ADMIN });
    await db.addAdminAudit(env.DB, {
      operator_id: operator.id, operator_role: operator.role, action: 'promote',
      target_id: id, detail: `username=${target.username}`,
    });
    return ok({}, '已提升为管理员');
  }

  if (action === 'demote') {
    if (target.role === ROLE_ROOT) return fail('不能降级超级管理员', 403);
    if (target.role < ROLE_ADMIN) return fail('该用户已是普通用户');
    await db.updateUserAdmin(env.DB, id, { role: 1 });
    await db.addAdminAudit(env.DB, {
      operator_id: operator.id, operator_role: operator.role, action: 'demote',
      target_id: id, detail: `username=${target.username}`,
    });
    return ok({}, '已降级为普通用户');
  }

  return fail('无效的操作');
}

async function handleAdminAudit(request, env, path, url) {
  if (path !== '/api/audit/' && path !== '/api/audit') return fail('not found', 404);
  if (request.method !== 'GET') return fail('not found', 404);
  const user = await currentUser(request, env);
  const denied = await requirePermission(env, user, 'audit:read');
  if (denied) return denied;
  return ok(await db.listAdminAudit(env.DB, {
    page: Number(url.searchParams.get('page') || 1),
    page_size: Number(url.searchParams.get('page_size') || 20),
  }));
}

// ---------------- admin: redemption codes (iteration 8) ----------------
// Mirrors upstream redemptionRoute (whole group behind AdminAuth):
//   GET  /api/redemption/            -> paginated list
//   GET  /api/redemption/search      -> keyword/status filtered list
//   GET  /api/redemption/:id         -> detail
//   POST /api/redemption/            -> batch create {name,count,quota,expired_time}
//   PUT  /api/redemption/?status_only=1 -> status-only flip; else full update
//   POST /api/redemption/batch       -> batch delete {ids:[...]}
//   DELETE /api/redemption/invalid   -> purge used/disabled/expired
//   DELETE /api/redemption/:id       -> delete one
const REDEMPTION_MAX_QUOTA = 9007199254740991; // upstream MaxWalletQuota = 2^53-1

function redemptionNameOk(name) {
  // upstream: utf8.RuneCountInString between 1 and 20
  const n = [...String(name || '')].length;
  return n >= 1 && n <= 20;
}
function validateExpiredTime(exp) {
  // upstream: 0 (never) or >= now
  if (exp === 0 || exp === undefined || exp === null || exp === '') return 0;
  const n = Number(exp);
  if (!Number.isFinite(n) || n < 0) return null;
  if (n !== 0 && n < nowSec()) return null;
  return Math.floor(n);
}

async function handleRedemption(request, env, path, url) {
  const method = request.method;
  const user = await currentUser(request, env);
  const denied = await requirePermission(env, user, method === 'GET' ? 'redemption:read' : 'redemption:write');
  if (denied) return denied;

  const sub = path === '/api/redemption' ? '' : path.slice('/api/redemption/'.length);
  const audit = (action, target_id, detail = '') =>
    db.addAdminAudit(env.DB, { operator_id: user.id, operator_role: user.role, action, target_id, detail });

  // list / search / create / update on the collection root
  if (sub === '' ) {
    if (method === 'GET') {
      return ok(await db.listRedemptionsAdmin(env.DB, {
        page: Number(url.searchParams.get('page') || url.searchParams.get('p') || 1),
        page_size: Number(url.searchParams.get('page_size') || url.searchParams.get('ps') || 10),
        keyword: url.searchParams.get('keyword') || '',
        status: url.searchParams.get('status') || '',
      }));
    }
    if (method === 'POST') {
      const body = await request.json().catch(() => ({}));
      if (!redemptionNameOk(body.name)) return fail('兑换码名称长度需为 1-20 个字符');
      const count = Number(body.count);
      if (!Number.isInteger(count) || count <= 0) return fail('生成数量必须大于 0');
      if (count > 100) return fail('一次最多生成 100 个兑换码');
      const quota = Number(body.quota);
      if (!Number.isFinite(quota) || quota <= 0) return fail('兑换额度必须为正数');
      if (quota > REDEMPTION_MAX_QUOTA) return fail('兑换额度超出上限');
      const exp = validateExpiredTime(body.expired_time);
      if (exp === null) return fail('过期时间不能早于当前时间');
      const keys = await db.createRedemptionsAdmin(env.DB, {
        name: String(body.name).trim(), count, quota, expired_time: exp, user_id: user.id,
      });
      await audit('redemption.create', null, `name=${String(body.name).trim()} count=${count} quota=${quota}`);
      return ok(keys);
    }
    if (method === 'PUT') {
      const body = await request.json().catch(() => ({}));
      const id = Number(body.id);
      if (!Number.isInteger(id) || id <= 0) return fail('无效的 ID');
      const existing = await db.getRedemptionAdmin(env.DB, id);
      if (!existing) return fail('兑换码不存在', 404);
      const statusOnly = url.searchParams.get('status_only') !== null && url.searchParams.get('status_only') !== '';
      if (statusOnly) {
        const st = Number(body.status);
        if (st !== 1 && st !== 2) return fail('状态只能为 1(启用) 或 2(禁用)');
        await db.updateRedemptionAdmin(env.DB, { id, status: st, statusOnly: true });
        await audit('redemption.update', id, `status_only=${st}`);
        return ok(await db.getRedemptionAdmin(env.DB, id));
      }
      if (!redemptionNameOk(body.name)) return fail('兑换码名称长度需为 1-20 个字符');
      const quota = Number(body.quota);
      if (!Number.isFinite(quota) || quota <= 0) return fail('兑换额度必须为正数');
      if (quota > REDEMPTION_MAX_QUOTA) return fail('兑换额度超出上限');
      const exp = validateExpiredTime(body.expired_time);
      if (exp === null) return fail('过期时间不能早于当前时间');
      const st = body.status === undefined ? existing.status : Number(body.status);
      if (![1, 2, 3].includes(st)) return fail('无效的状态');
      await db.updateRedemptionAdmin(env.DB, {
        id, name: String(body.name).trim(), quota, expired_time: exp, status: st, statusOnly: false,
      });
      await audit('redemption.update', id, `name=${String(body.name).trim()} quota=${quota}`);
      return ok(await db.getRedemptionAdmin(env.DB, id));
    }
    return fail('not found', 404);
  }

  if (sub === 'search' && method === 'GET') {
    return ok(await db.listRedemptionsAdmin(env.DB, {
      page: Number(url.searchParams.get('page') || url.searchParams.get('p') || 1),
      page_size: Number(url.searchParams.get('page_size') || url.searchParams.get('ps') || 10),
      keyword: url.searchParams.get('keyword') || '',
      status: url.searchParams.get('status') || '',
    }));
  }

  if (sub === 'batch' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const ids = Array.isArray(body.ids) ? body.ids : [];
    if (ids.length < 1 || ids.length > 1000) return fail('请选择 1-1000 个兑换码');
    if (!ids.every((x) => Number.isInteger(Number(x)) && Number(x) > 0)) return fail('兑换码 ID 非法');
    const n = await db.deleteRedemptionsBatch(env.DB, ids.map(Number));
    await audit('redemption.delete_batch', null, `requested=${ids.length} deleted=${n}`);
    return ok(n);
  }

  if (sub === 'invalid' && method === 'DELETE') {
    const n = await db.deleteInvalidRedemptions(env.DB);
    await audit('redemption.delete_invalid', null, `deleted=${n}`);
    return ok(n);
  }

  const m = sub.match(/^(\d+)$/);
  if (m) {
    const id = Number(m[1]);
    if (method === 'GET') {
      const row = await db.getRedemptionAdmin(env.DB, id);
      return row ? ok(row) : fail('兑换码不存在', 404);
    }
    if (method === 'DELETE') {
      const n = await db.deleteRedemptionAdmin(env.DB, id);
      if (n < 1) return fail('兑换码不存在', 404);
      await audit('redemption.delete', id, '');
      return ok({}, '已删除');
    }
  }
  return fail('not found', 404);
}

// ---------------- channels: multi-upstream relay (iteration 9) ----------------
// Mirrors upstream adminRoute /api/channel/* behind AdminAuth. The Cloudflare
// build previously had no channel concept at all — a single UPSTREAM_BASE_URL
// was the only upstream — so multi-provider routing, weights, priorities and
// per-channel enable/disable were impossible. Every route below is gated by
// role>=10 and audited, matching the user-management admin console.
function maskKey(key) {
  const s = String(key || '');
  if (!s) return '';
  if (s.length <= 8) return s.slice(0, 2) + '…' + s.slice(-2);
  return s.slice(0, 6) + '…' + s.slice(-4);
}
function channelView(c) {
  const pool = channelKeys.channelKeyPool(c);
  const multi = pool.isMulti;
  const disabled = {};
  for (const item of pool.items) {
    if (item.status === channelKeys.KEY_STATUS_ENABLED) continue;
    disabled[String(item.index)] = pool.statusMap[item.index];
  }
  return {
    id: c.id, name: c.name, type: c.type, status: c.status,
    // never leak a plaintext key; multi-key pools show one masked preview per
    // line (upstream returns the first 10 chars, we expose less).
    key: multi ? pool.keys.map(channelKeys.previewKey).join('\n') : maskKey(c.key),
    is_multi_key: multi,
    multi_key_size: pool.count,
    multi_key_mode: pool.mode,
    multi_key_enabled: pool.enabledCount,
    multi_key_status: disabled,
    multi_key_polling_index: pool.pollingIndex,
    base_url: c.base_url,
    models: c.models ? String(c.models).split(',').filter(Boolean) : [],
    group: c.group_name, weight: c.weight, priority: c.priority,
    model_mapping: c.model_mapping, remark: c.remark,
    // Iteration 23: health telemetry so the admin console can show the last
    // probe/balance without a second request.
    test_model: c.test_model || '', tested_at: c.tested_at || 0,
    response_time: c.response_time || 0, balance: Number(c.balance) || 0,
    balance_updated_at: c.balance_updated_at || 0, balance_error: c.balance_error || '',
    created_at: c.created_at,
    // GAP-025: parsed/validated extras; never includes a proxy password.
    ...channelGap025.channelExtraView(c),
    channel_info: channelGap025.channelInfoFromRow(c, pool),
  };
}
// GAP-020: validate the selected channel's base_url before any upstream
// fetch. Only D1 channel values are untrusted; the deployment-level
// UPSTREAM_BASE_URL remains an operator-controlled fallback.
function relayBaseUrl(channel, env) {
  const base = (channel && channel.base_url) ? channel.base_url : (env.UPSTREAM_BASE_URL || '');
  if (channel && channel.base_url) {
    const v = validateChannelBaseUrl(channel.base_url, env);
    if (!v.ok) return { ok: false, reason: v.reason, base };
  }
  return { ok: true, base };
}

// SSRF residual P1: after the synchronous URL/IP-literal gate, resolve a domain
// channel host over DoH and vet every answer before the first dial. Kept
// separate from relayBaseUrl() so the existing synchronous contract (and the
// env.UPSTREAM_BASE_URL exemption) is untouched.
async function relayBaseUrlResolved(channel, env) {
  if (!channel || !channel.base_url) return { ok: true };
  const v = await validateChannelBaseUrlResolved(channel.base_url, env);
  return v.ok ? { ok: true } : { ok: false, reason: v.reason };
}

// Normalize a channel write payload. Returns {value, error}. Validation lives
// here (router), with a second DB-layer whitelist as defence in depth.
function pluginFlowError(code) {
  if (code === 'FLOW_EXPIRED' || code === 'FLOW_CONSUMED') return '登录流程已结束，请重新开始';
  return `插件登录失败: ${code}`;
}

function normalizeChannel(body, { partial = false, env = {} } = {}) {
  const out = {};
  const str = (v, max = 2000) => String(v ?? '').slice(0, max);
  if (!partial || body.name !== undefined) {
    const name = str(body.name, 100).trim();
    if (!name) return { error: '渠道名称不能为空' };
    out.name = name;
  }
  if (body.type !== undefined) {
    const t = Number(body.type);
    if (!Number.isInteger(t) || t < 0 || t > 1000) return { error: '无效的渠道类型' };
    out.type = t;
  } else if (!partial) out.type = 1;
  if (body.key !== undefined) {
    // Iteration 28: one key per line = multi-key pool (upstream
    // `multi_to_single`). Validation rejects header-injecting control chars,
    // oversized keys and absurd pool sizes before anything reaches D1.
    const norm = channelKeys.normalizeKeyText(body.key);
    if (norm.error) return { error: norm.error };
    out.key = norm.key;
    out.multi_key_polling_index = 0;
  } else if (!partial) out.key = '';
  if (body.multi_key_mode !== undefined) {
    const mode = channelKeys.validateMode(body.multi_key_mode);
    if (!mode) return { error: '无效的多密钥模式（random|polling）' };
    out.multi_key_mode = mode;
  } else if (!partial) out.multi_key_mode = 'random';
  if (body.base_url !== undefined) {
    const base = str(body.base_url, 1000).replace(/\/+$/, '');
    const v = validateChannelBaseUrl(base, env);
    if (!v.ok) return { error: `base_url rejected: ${v.reason}` };
    out.base_url = base;
  } else if (!partial) out.base_url = '';
  if (body.models !== undefined) {
    const arr = Array.isArray(body.models)
      ? body.models
      : String(body.models).split(',');
    out.models = arr.map((m) => str(m, 100).trim()).filter(Boolean).join(',');
  } else if (!partial) out.models = '';
  if (body.group !== undefined || body.group_name !== undefined) {
    out.group_name = str(body.group ?? body.group_name, 64).trim() || 'default';
  } else if (!partial) out.group_name = 'default';
  if (body.weight !== undefined) {
    const w = Number(body.weight);
    if (!Number.isFinite(w) || w < 0 || w > 1000000) return { error: '无效的权重' };
    out.weight = Math.trunc(w);
  } else if (!partial) out.weight = 0;
  if (body.priority !== undefined) {
    const p = Number(body.priority);
    if (!Number.isFinite(p) || p < -1000000 || p > 1000000) return { error: '无效的优先级' };
    out.priority = Math.trunc(p);
  } else if (!partial) out.priority = 0;
  if (body.status !== undefined) out.status = body.status ? 1 : 2;
  else if (!partial) out.status = 1;
  if (body.model_mapping !== undefined) {
    let mm = body.model_mapping;
    if (mm && typeof mm === 'object') mm = JSON.stringify(mm);
    out.model_mapping = str(mm, 4000);
  } else if (!partial) out.model_mapping = '';
  if (body.remark !== undefined) out.remark = str(body.remark, 255);
  else if (!partial) out.remark = '';
  // GAP-025: order matters — tag/setting, auto_ban/status_code_mapping, rest.
  // Server-managed used_quota/test_time are ignored by the helper, matching
  // upstream clearChannelReadOnlyFields.
  const extra = channelGap025.normalizeChannelExtras(body, { partial });
  if (extra.error) return { error: extra.error };
  Object.assign(out, extra.value);
  return { value: out };
}

// GAP-054: channelKeyForRelay()/keyLogSuffix() now live in relay/pipeline.js;
// the remaining chat/messages/responses/gemini paths import the same helpers.

// Iteration 41: channel selection for the single-attempt relays (messages,
// responses, gemini). Native-protocol channels are tried first; only when
// none exists do the cross-protocol fallbacks apply (served by
// protocol_convert.js). Fallback entries require an explicit model listing so
// a catch-all channel cannot silently absorb another protocol's traffic.
async function selectRelayChannel(env, model, group, protocol, excludeIds = null, affinity = null) {
  const plan = channelSelectPlan(protocol);
  const tiers = (Array.isArray(plan.native) ? plan.native : [plan.native || {}])
    .concat(Array.isArray(plan.fallback) ? plan.fallback : []);
  for (const opts of tiers) {
    const ch = await db.selectChannel(env.DB, model, group, excludeIds, {
      ...(opts || {}), KV: env.KV, affinity,
    });
    if (ch) return ch;
  }
  return null;
}

// Resolve the adapter + conversion for one selected channel. `protocol` is the
// client-facing wire format; the adapter speaks the channel's wire format.
//
// Q6: `requestInfo` is the client `{method, path}`. Plugin routes are consumed
// per method+path upstream (`router/plugin-router.go:434`), so the binding both
// threads it into route resolution and reports the method/scope error face the
// handler must answer instead of calling upstream (405 empty body / 400
// plugin_request_invalid).
function relayChannelBinding(protocol, channel, requestInfo = {}) {
  const source = String(protocol || WIRE_OPENAI).toLowerCase();
  const channelType = channel ? channel.type : null;
  let adapter = adapterForRelay(source, channelType)
    || adapterForChannelType(channelType, source);
  // GAP-008: AdvancedCustom routes and plugin-provided routes come from D1;
  // bind the snapshot once per attempt. Everything else keeps the original
  // adapter object (GAP-005 registrations are untouched).
  let pluginRouteFace = null;
  if (adapter?.id === 'advancedcustom') {
    const pluginRoutes = getCachedEnabledPluginRoutes();
    pluginRouteFace = advancedCustomRouteGate(channel, pluginRoutes, requestInfo);
    adapter = bindAdvancedCustomChannel(channel, pluginRoutes, requestInfo);
  }
  const conversion = conversionFor(source, channelType);
  return {
    adapter,
    conversion,
    pluginRouteFace,
    // Identity is decided by the adapter's wire format, not by the registry
    // entry alone: a missing converter must never let a foreign-protocol
    // channel be fed the client's body verbatim.
    identity: !!adapter && adapter.protocol === source,
  };
}

// The client `{method, path, model}` a plugin route is consumed with. Handlers
// own the Request and the requested model, so this keeps the extraction in one
// place (Q6); `model` is the canonical top-level body model upstream matches a
// plugin route's `models` scope against.
function clientRequestInfo(request, model = '') {
  const info = { method: String(request?.method || ''), path: '', model: String(model ?? '') };
  if (!request) return info;
  try {
    info.path = new URL(request.url).pathname;
  } catch { /* keep '' */ }
  return info;
}

// Upstream plugin route faces: 405 owns the path with another method and keeps
// an empty body (router/plugin_router_test.go:122); 400/500 carry the plugin
// envelopes. Rendered here so every protocol handler answers identically.
function pluginRouteResponse(face, headers = {}) {
  if (!face) return null;
  const merged = { ...headers, ...(face.headers || {}) };
  if (!face.body) return new Response(null, { status: Number(face.status) || 405, headers: merged });
  return json(face.body, Number(face.status) || 400, merged);
}

// ---- iteration 23: channel health (connectivity test + balance) ----
// Upstream: controller/channel-test.go (GET /api/channel/test[/:id]) and
// controller/channel-billing.go (GET /api/channel/update_balance[/:id]).
// Both are admin-only and were missing from the Cloudflare build: an operator
// had no way to verify a freshly added upstream key or to detect an exhausted
// balance before traffic broke. Network calls live here; every decision
// (request shape, response validation, auto-disable matching, balance math) is
// pure and unit-tested in src/channel_health.js.
function channelHealthOptions(env) {
  return {
    // Upstream defaults: both automatic switches are OFF
    // (common/constants.go AutomaticDisableChannelEnabled=false).
    autoDisable: channelHealth.parseBooleanFlag(env.AUTO_DISABLE_CHANNEL_ENABLED, false),
    autoEnable: channelHealth.parseBooleanFlag(env.AUTO_ENABLE_CHANNEL_ENABLED, false),
    statusRanges: channelHealth.parseStatusCodeRanges(
      env.CHANNEL_AUTO_DISABLE_STATUS_CODES ?? channelHealth.DEFAULT_AUTO_DISABLE_STATUS_CODES),
    keywords: channelHealth.parseKeywordList(env.CHANNEL_AUTO_DISABLE_KEYWORDS),
  };
}

async function readCappedText(res) {
  try {
    const text = await res.text();
    return String(text || '').slice(0, channelHealth.MAX_RESPONSE_BYTES);
  } catch { return ''; }
}

// Iteration 38: the single place that renders an OpenAI-compatible relay error.
//
// Upstream renders every relay/middleware failure through
// `common.MessageWithRequestId(message, c.GetString(common.RequestIdKey))`, so the
// correlation id ends up in the body as `<message> (request id: <id>)`
// (middleware/utils.go abortWithOpenAiMessage, controller/relay.go, and the
// mid-stream writers in relay/channel/openai + relay/requestplugin). The
// Cloudflare build only exported the id as a response header, so a client that
// reported "insufficient quota" left the operator with no way to find the log
// row: SDKs surface the parsed body, not arbitrary headers.
//
// The id is read from the shared relay header bag (`headers`), which every
// /v1 handler receives with the id already attached, so no signature changes
// are needed. `error.request_id` mirrors this build's SSE terminal frames.
function relayErrorEnvelope(message, type, status, headers, code) {
  const requestId = relayRequestId(headers);
  const error = { message: messageWithRequestId(message, requestId), type };
  if (code) error.code = code;
  if (requestId) error.request_id = requestId;
  return json({ error }, status, headers);
}

// Gap report row #35: request-stage plugin application shared by the JSON
// relay entry points. Runs after the body is parsed and before affinity /
// channel selection / quota reservation so a rewrite is what gets billed and
// forwarded, and a rejection never touches quota or the upstream.
async function runRequestPluginStage(env, { body, model = '', group = '', path = '' }) {
  return applyRelayRequestPlugins({
    DB: env.DB,
    loadInstances,
    request: { body, model: String(model || ''), group: String(group || ''), path: String(path || '') },
    logger: (message, detail) => console.error(message, detail),
  });
}

// Probe one channel through the same URL/headers/body the relay would use, so
// a green result is evidence the relay path works (not just "DNS answers").
async function probeChannel(env, channel, { model = '', endpoint = '' } = {}) {
  // R6: this dial carries a channel key, so it must pass the same
  // post-resolution base_url gate as the data plane before the first fetch.
  // Rejecting here means zero outbound requests and no key on the wire.
  const gate = await relayBaseUrlResolved(channel, env);
  if (!gate.ok) {
    return {
      ok: false, local_error: false, ssrf_rejected: true, http_status: 400,
      response_time_ms: 0, message: `channel base_url rejected: ${gate.reason}`,
      endpoint: '', model: String(model || ''),
    };
  }
  // A probe must exercise a key the relay would actually use. For a pool this
  // is the currently selected enabled key (polling cursor is read, not moved).
  const keySel = channelKeys.selectChannelKey(channel);
  if (!keySel.ok) {
    return {
      ok: false, local_error: true, http_status: 0, response_time_ms: 0,
      message: '渠道没有可用密钥', endpoint: '', model: String(model || ''),
    };
  }
  const target = keySel.isMulti ? { ...channel, key: keySel.key } : channel;
  const spec = channelHealth.buildChannelTestRequest(target, { model, endpoint });
  if (spec.error) {
    return {
      ok: false, local_error: true, http_status: 0, response_time_ms: 0,
      message: spec.error, endpoint: '', model: String(model || ''),
    };
  }
  const started = Date.now();
  let status = 0;
  let body = '';
  let localError = null;
  let ssrfRejected = '';
  try {
    // R6: relayFetch keeps redirect:'manual' and re-validates every Location
    // hop (same gate + DoH), caps the chain at 10 and drops the key when a hop
    // crosses origins. A rejected hop is a synthetic 400 and is never dialled.
    const res = await relayFetch(spec.url, {
      ...spec.init,
      signal: AbortSignal.timeout(channelHealth.TEST_TIMEOUT_MS),
    }, { env });
    ssrfRejected = ssrfRejectReason(res);
    status = res.status;
    body = await readCappedText(res);
  } catch (e) {
    localError = String(e?.name || e?.message || e);
  }
  const latency = Date.now() - started;
  const summary = channelHealth.summarizeTestResult({
    status, body, latencyMs: latency, endpoint: spec.endpoint,
  });
  return {
    ...summary,
    local_error: !!localError,
    ...(ssrfRejected ? { ssrf_rejected: true } : {}),
    message: ssrfRejected
      ? `channel base_url rejected: ${ssrfRejected}`
      : (localError ? `${summary.message}: ${localError}` : summary.message),
    endpoint: spec.endpoint,
    model: spec.model,
  };
}

// Persist telemetry + optional automatic status transition, always audited.
async function persistChannelTestOutcome(env, user, channel, outcome, opts) {
  const now = nowSec();
  await db.recordChannelTest(env.DB, channel.id, {
    testedAt: now, responseTime: outcome.response_time_ms, testModel: outcome.model || '',
  });
  const current = Number(channel.status) || channelHealth.CHANNEL_STATUS_ENABLED;
  let next = current;
  let action = '';
  if (outcome.ok && opts.autoEnable && channelHealth.shouldAutoEnable(current, true)) {
    next = channelHealth.CHANNEL_STATUS_ENABLED;
    action = 'auto_enable';
  } else if (!outcome.ok && opts.autoDisable && current !== channelHealth.CHANNEL_STATUS_AUTO_DISABLED &&
    channelHealth.shouldAutoDisable({
      ok: false, http_status: outcome.http_status, message: outcome.message,
      statusRanges: opts.statusRanges, keywords: opts.keywords,
    })) {
    next = channelHealth.CHANNEL_STATUS_AUTO_DISABLED;
    action = 'auto_disable';
  }
  if (next !== current) await db.setChannelStatus(env.DB, channel.id, next);
  await db.addAdminAudit(env.DB, {
    operator_id: user.id, operator_role: user.role,
    action: action || 'channel_test', target_id: channel.id,
    detail: `ok=${outcome.ok} endpoint=${outcome.endpoint || '-'} model=${outcome.model || '-'}`
      + ` http=${outcome.http_status} latency=${outcome.response_time_ms}ms status=${next}`
      + (outcome.message ? ` msg=${String(outcome.message).slice(0, 120)}` : ''),
  });
  return { status: next, status_changed: next !== current, auto_action: action };
}

async function queryChannelBalance(env, channel) {
  // R6: balance calls also carry the channel key; apply the identical
  // post-resolution gate before selecting/dialling any key.
  const gate = await relayBaseUrlResolved(channel, env);
  if (!gate.ok) {
    return {
      ok: false, ssrf_rejected: true, http_status: 400,
      error: `channel base_url rejected: ${gate.reason}`,
    };
  }
  // Upstream sums the balance of every enabled key in a multi-key channel
  // (channel-billing.go). Keep that semantics, bounded to MAX_BALANCE_KEYS and
  // fail the whole refresh (never report a partial sum as the pool balance).
  const targets = channelKeys.enabledKeyTargets(channel);
  if (targets.length === 0) return { ok: false, error: '渠道没有可用密钥' };
  const bounded = targets.slice(0, channelKeys.MAX_BALANCE_KEYS);
  const multi = targets.length > 1 || channelKeys.channelKeyPool(channel).isMulti;
  const call = async (reqSpec) => {
    try {
      // R6: same per-hop re-validation / cross-origin key drop as the relay.
      const res = await relayFetch(reqSpec.url, {
        ...reqSpec.init,
        signal: AbortSignal.timeout(channelHealth.BALANCE_TIMEOUT_MS),
      }, { env });
      const ssrfRejected = ssrfRejectReason(res);
      if (ssrfRejected) {
        return {
          status: 400, payload: null, ssrfRejected: true,
          error: `channel base_url rejected: ${ssrfRejected}`,
        };
      }
      const text = await readCappedText(res);
      let payload = null;
      try { payload = JSON.parse(text); } catch { payload = null; }
      return { status: res.status, payload };
    } catch (e) {
      return { status: 0, payload: null, error: String(e?.name || e?.message || e) };
    }
  };
  let total = 0;
  for (const target of bounded) {
    const targetChannel = target.key === channel.key ? channel : { ...channel, key: target.key };
    const spec = channelHealth.buildBalanceRequests(targetChannel, nowSec());
    if (spec.error) return { ok: false, error: spec.error };
    const label = multi ? `密钥 #${target.index}: ` : '';
    // Subscription first: when it fails there is no point spending a second
    // subrequest on usage.
    const sub = await call(spec.subscription);
    if (sub.ssrfRejected) {
      return { ok: false, ssrf_rejected: true, http_status: 400, error: `${label}${sub.error}` };
    }
    if (!sub.status) {
      return { ok: false, error: `${label}无法连接上游（订阅接口）: ${sub.error || 'network error'}` };
    }
    const usage = await call(spec.usage);
    if (usage.ssrfRejected) {
      return { ok: false, ssrf_rejected: true, http_status: 400, error: `${label}${usage.error}` };
    }
    const summary = channelHealth.summarizeBalance({
      subscriptionStatus: sub.status, subscriptionPayload: sub.payload,
      usageStatus: usage.status, usagePayload: usage.payload,
    });
    if (!summary.ok) return { ok: false, error: `${label}${summary.error}` };
    total += summary.balance;
  }
  return {
    ok: true,
    balance: Math.round(total * 10000) / 10000,
    balance_keys: bounded.length,
    balance_truncated: targets.length > bounded.length,
  };
}

async function persistChannelBalance(env, user, channel, outcome, action) {
  const now = nowSec();
  await db.recordChannelBalance(env.DB, channel.id, {
    balance: outcome.ok ? outcome.balance : 0,
    error: outcome.ok ? '' : String(outcome.error || ''),
    updatedAt: now,
  });
  await db.addAdminAudit(env.DB, {
    operator_id: user.id, operator_role: user.role, action, target_id: channel.id,
    detail: outcome.ok
      ? `balance=${outcome.balance}`
      : `failed: ${String(outcome.error || '').slice(0, 200)}`,
  });
  return { ok: outcome.ok, balance: outcome.ok ? outcome.balance : 0, error: outcome.ok ? '' : String(outcome.error || '') };
}

// Run `worker` over `items` with bounded concurrency. Node/Workers lack a
// built-in pool and Promise.all over the whole fleet would blow the per-
// invocation subrequest budget.
async function runBounded(items, concurrency, worker) {
  const results = [];
  const size = Math.max(1, Math.trunc(Number(concurrency) || 1));
  for (let i = 0; i < items.length; i += size) {
    results.push(...await Promise.all(items.slice(i, i + size).map(worker)));
  }
  return results;
}

async function handleChannel(request, env, path, url) {
  const user = await currentUser(request, env);
  if (!user) return fail('unauthorized', 401);
  const method = request.method;
  // GAP-024: upstream GetChannelKey is RootAuth + SecureVerificationRequired.
  // Keep it ahead of the generic collection/edit routes; the step-up proof is
  // bound to this channel id, the root session and a 60-second expiry.
  const keyMatch = /^\/api\/channel\/(\d+)\/key\/?$/.exec(path);
  if (keyMatch) {
    if (method !== 'POST') return fail('not found', 404);
    const rootDenied = requireRoot(user);
    if (rootDenied) return rootDenied;
    const denied = await requirePermission(env, user, 'channel:secret_view');
    if (denied) return denied;
    const sessionInfo = await stepUp.sessionInfoForRequest(env, request);
    if (!sessionInfo.ok) return json({ success: false, message: 'dashboard session required', code: sessionInfo.code }, sessionInfo.code === 'AUTH_UNAUTHORIZED' ? 401 : 403, corsHeaders(request));
    const result = await stepUp.consumeSecurityProof(env, request.headers.get('x-security-proof'), {
      user, sessionBasis: sessionInfo.basis, scope: stepUp.CHANNEL_KEY_READ_SCOPE,
      context: { channel_id: Number(keyMatch[1]) },
    });
    if (!result.ok) return json({ success: false, message: result.message, code: result.code }, 403, corsHeaders(request));
    const channel = await db.getChannelById(env.DB, Number(keyMatch[1]));
    if (!channel) return fail('渠道不存在', 404);
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_key_view',
      target_id: channel.id,
      detail: `scope=${stepUp.CHANNEL_KEY_READ_SCOPE} method=${result.method} proof=${result.jti}`,
    });
    return json({
      success: true, message: '', data: { id: channel.id, name: channel.name, key: channel.key },
    }, 200, corsHeaders(request));
  }
  const denied = await requirePermission(env, user, channelPermissionFor(method, path));
  if (denied) return denied;

  // Iteration 41: channel priority ordering (upstream
  // GET /api/channel/priority/order + POST /api/channel/priority/reorder).
  // Placed before the collection routes because both paths start with
  // '/api/channel/'. Order is a revision-hashed snapshot; reorder is an
  // optimistic-locked plan (revision + preview/undo) that only writes on commit.
  if (path === '/api/channel/priority/order' && method === 'GET') {
    const snapshot = await db.listChannelPriorities(env.DB);
    const order = await channelPriority.buildPriorityOrder(snapshot);
    // GAP-026: 本批 8 个端点均写 admin_audit；order 为只读快照，仅记录条数与
    // 版本号，便于事后核对“谁在什么版本上看到了什么”。
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_priority_order',
      target_id: null, detail: `channels=${order.items.length} revision=${order.revision}`,
    });
    return ok(order);
  }
  if (path === '/api/channel/priority/reorder' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const parsed = channelPriority.parseMove(body);
    if (parsed.error) return fail(channelPriority.ERROR_MESSAGES[parsed.error] || '无效的重排请求');
    const snapshot = await db.listChannelPriorities(env.DB);
    const result = await channelPriority.applyMove(snapshot, parsed.move);
    if (result.error) return fail(channelPriority.ERROR_MESSAGES[result.error] || '重排失败', result.error === channelPriority.ERR_CONFLICT ? 409 : 400);
    // Commit path only: persist changed priorities atomically, then audit.
    if (!parsed.move.preview && result.changes.length) {
      await db.applyChannelPriorityChanges(env.DB, result.changes);
      await db.addAdminAudit(env.DB, {
        operator_id: user.id, operator_role: user.role, action: 'channel_priority_reorder',
        target_id: null,
        detail: `changes=${result.changes.length} ${result.changes.map((c) => `${c.id}:${c.previous}->${c.priority}`).join(',')}`,
      });
    }
    return ok(result, parsed.move.preview ? '预览成功（未写入）' : '优先级已更新');
  }

  // GAP-026 (批次 1): 渠道运维只读 API。全部 AdminAuth（handleChannel 已做）
  // 且写 admin_audit。放在集合路由之前，二者路径都以 /api/channel/ 开头。
  if (method === 'GET' && path === '/api/channel/ops') {
    const effective = await optionRegistry.loadEffectiveOptions(env.DB, env);
    const compiled = requestPolicy.buildRequestPolicy(effective);
    if (!compiled.ok) return fail(compiled.error);
    const autoBanRaw = url.searchParams.has('auto_ban') ? url.searchParams.get('auto_ban') : null;
    const payload = channelOps.buildChannelOpsPayload({
      automaticDisable: compiled.automaticDisableChannel,
      retryTimes: compiled.retryTimes,
    }, autoBanRaw);
    if (payload.error) return fail('auto_ban 必须是布尔值');
    const rp = payload.data.request_policy;
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_ops_read',
      target_id: null,
      detail: `source=${rp.source} automatic_disable=${rp.automatic_disable} retry_times=${payload.data.retry_times}`,
    });
    return ok(payload.data);
  }
  if (method === 'GET' && path === '/api/channel/models') {
    const cfg = await pricing.loadModelPricing(env.DB, env.KV);
    const data = channelOps.buildModelList(cfg);
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_models_read',
      target_id: null, detail: `count=${data.length}`,
    });
    return ok(data);
  }
  if (method === 'GET' && path === '/api/channel/models_enabled') {
    const data = await channelOps.loadEnabledModels(env.DB);
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_models_enabled_read',
      target_id: null, detail: `count=${data.length}`,
    });
    return ok(data);
  }
  if (method === 'GET' && path === '/api/channel/default_base_urls') {
    const data = channelOps.defaultBaseUrls();
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_default_base_urls_read',
      target_id: null, detail: `count=${Object.keys(data).length}`,
    });
    return ok(data);
  }
  if (method === 'GET' && path === '/api/channel/tag/models') {
    const tag = String(url.searchParams.get('tag') || '').trim();
    if (!tag) return fail('标签不能为空');
    const result = await channelOps.loadTagModels(env.DB, tag);
    if (result.error) return fail('标签不能为空');
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_tag_models_read',
      target_id: null, detail: `tag=${tag} models=${result.models ? result.models.split(',').length : 0}`,
    });
    return ok(result.models);
  }
  const balanceTask = path.match(/^\/api\/channel\/update_balance\/task\/([^/]+)$/);
  if (balanceTask && method === 'GET') {
    const taskId = decodeURIComponent(balanceTask[1]);
    const payload = await channelOps.loadBalanceTask(env.DB, taskId);
    if (!payload) return fail('余额更新任务不存在', 404);
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_balance_task_read',
      target_id: null, detail: `task_id=${payload.task_id} status=${payload.status}`,
    });
    return ok(payload);
  }

  // GAP-026 (批次 2): 渠道运维写 API。全部 AdminAuth（handleChannel 已做）且写
  // admin_audit。放在集合路由之前，路径都以 /api/channel/ 开头，且与数字 id
  // 单渠道路由（^\d+）不冲突。

  // 上游 POST /api/channel/upstream_updates/detect -> controller.DetectChannelUpstreamModelUpdates
  if (method === 'POST' && path === '/api/channel/upstream_updates/detect') {
    const body = await request.json().catch(() => ({}));
    const id = Number(body.id);
    if (!Number.isInteger(id) || id <= 0) return fail('invalid channel id');
    const ch = await channelOpsP2.listChannelById(env.DB, id);
    if (!ch) return fail('渠道不存在', 404);
    const result = await channelOpsP2.detectChannelUpdates(env.DB, ch, { now: nowSec() });
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_upstream_detect',
      target_id: id,
      detail: result.error ? `error=${result.error}` : `add=${result.add_models.length} remove=${result.remove_models.length}`,
    });
    if (result.error) return fail(`上游模型拉取失败: ${result.error}`);
    return ok(result, '上游模型检测完成');
  }
  // 上游 POST /api/channel/upstream_updates/detect_all -> controller.DetectAllChannelUpstreamModelUpdates
  if (method === 'POST' && path === '/api/channel/upstream_updates/detect_all') {
    const channels = await channelOpsP2.listEnabledChannels(env.DB);
    const summary = await channelOpsP2.detectAllChannels(env.DB, channels, { now: nowSec() });
    const task = await channelOpsP2.recordModelUpdateTask(env.DB, summary, nowSec());
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_upstream_detect_all',
      target_id: null,
      detail: `task=${task.task_id} processed=${summary.processed_channels} changed=${summary.changed_channels} failed=${summary.failed_channels}`,
    });
    return ok({ ...task, ...summary }, '上游模型检测任务已完成');
  }
  // 上游 POST /api/channel/upstream_updates/apply -> controller.ApplyChannelUpstreamModelUpdates
  if (method === 'POST' && path === '/api/channel/upstream_updates/apply') {
    const body = await request.json().catch(() => ({}));
    const id = Number(body.id);
    if (!Number.isInteger(id) || id <= 0) return fail('invalid channel id');
    const ch = await channelOpsP2.listChannelById(env.DB, id);
    if (!ch) return fail('渠道不存在', 404);
    const result = await channelOpsP2.applyChannelUpdates(env.DB, ch, body, { now: nowSec() });
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_upstream_apply',
      target_id: id,
      detail: `added=${result.added_models.length} removed=${result.removed_models.length} ignored=${result.ignored_models.length}`,
    });
    return ok(result, '上游模型变更已应用');
  }
  // 上游 POST /api/channel/upstream_updates/apply_all -> controller.ApplyAllChannelUpstreamModelUpdates
  if (method === 'POST' && path === '/api/channel/upstream_updates/apply_all') {
    const channels = await channelOpsP2.listEnabledChannels(env.DB);
    const summary = await channelOpsP2.applyAllChannels(env.DB, channels, { now: nowSec() });
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_upstream_apply_all',
      target_id: null,
      detail: `processed=${summary.processed_channels} added=${summary.added_models} removed=${summary.removed_models}`,
    });
    return ok(summary, '全部上游模型变更已应用');
  }
  // 上游 DELETE /api/channel/disabled -> controller.DeleteDisabledChannel
  if (method === 'DELETE' && path === '/api/channel/disabled') {
    const deleted = await channelOpsP2.deleteDisabledChannels(env.DB);
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_delete_disabled',
      target_id: null, detail: `count=${deleted}`,
    });
    return ok(deleted, '已删除禁用渠道');
  }
  // 上游 POST /api/channel/batch -> controller.DeleteChannelBatch
  if (method === 'POST' && path === '/api/channel/batch') {
    const body = await request.json().catch(() => ({}));
    const ids = channelOpsP2.normalizeIds(body.ids);
    if (!ids.length) return fail('无效的参数');
    const deleted = await channelOpsP2.deleteChannelsByIds(env.DB, ids);
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_delete_batch',
      target_id: null, detail: `count=${deleted} ids=[${ids.join(',')}]`,
    });
    return ok(deleted, '渠道已批量删除');
  }
  // 上游 POST /api/channel/fix -> controller.FixChannelsAbilities
  if (method === 'POST' && path === '/api/channel/fix') {
    const rows = await channelOpsP2.loadAllChannelsForFix(env.DB);
    const summary = channelOpsP2.summarizeAbilityFix(rows);
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_fix_abilities',
      target_id: null, detail: `success=${summary.success} fails=${summary.fails}`,
    });
    return ok(summary);
  }
  // 上游 POST /api/channel/tag/disabled + /tag/enabled -> Disable/EnableTagChannels
  if (method === 'POST' && (path === '/api/channel/tag/disabled' || path === '/api/channel/tag/enabled')) {
    const body = await request.json().catch(() => ({}));
    const tag = String(body.tag ?? '').trim();
    if (!tag) return fail('Tag 不能为空');
    const disable = path === '/api/channel/tag/disabled';
    const status = disable ? channelOpsP2.STATUS_MANUALLY_DISABLED : channelOpsP2.STATUS_ENABLED;
    const updated = await channelOpsP2.setStatusByTag(env.DB, tag, status, nowSec());
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role,
      action: disable ? 'channel_tag_disable' : 'channel_tag_enable',
      target_id: null, detail: `tag=${tag} updated=${updated}`,
    });
    return ok({ updated }, disable ? '标签渠道已禁用' : '标签渠道已启用');
  }
  // 上游 PUT /api/channel/tag -> controller.EditTagChannels
  if (method === 'PUT' && path === '/api/channel/tag') {
    const body = await request.json().catch(() => ({}));
    const tag = String(body.tag ?? '').trim();
    if (!tag) return fail('Tag 不能为空');
    const parsed = channelOpsP2.buildTagEditPatch(body);
    if (parsed.error) return fail(channelOpsP2.TAG_EDIT_ERROR_MESSAGES[parsed.error] || '无效的参数');
    const result = await channelOpsP2.updateChannelsByTag(env.DB, tag, parsed.patch, nowSec());
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_tag_edit',
      target_id: null, detail: `tag=${tag} fields=${Object.keys(parsed.patch).join(',')} updated=${result.updated}`,
    });
    return ok({ updated: result.updated }, '标签渠道已更新');
  }
  // 上游 POST /api/channel/batch/tag -> controller.BatchSetChannelTag
  if (method === 'POST' && path === '/api/channel/batch/tag') {
    const body = await request.json().catch(() => ({}));
    const ids = channelOpsP2.normalizeIds(body.ids);
    if (!ids.length) return fail('无效的参数');
    const tag = body.tag === null || body.tag === undefined ? '' : String(body.tag).trim();
    const updated = await channelOpsP2.setTagByIds(env.DB, ids, tag, nowSec());
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_tag_batch_set',
      target_id: null, detail: `count=${ids.length} updated=${updated} tag=${tag}`,
    });
    return ok(ids.length, '标签已批量设置');
  }

  // GAP-026 batch 4: the endpoints P3 explicitly deferred. All keep the same
  // AdminAuth + permission gate as the rest of handleChannel and write
  // admin_audit; no credential or key material is ever put in an audit row.
  // POST /api/channel/:id/key is already handled above by GAP-024.
  const pluginProofFor = async (channelId) => {
    const sessionInfo = await stepUp.sessionInfoForRequest(env, request);
    if (!sessionInfo.ok) {
      return { denied: json({ success: false, message: 'dashboard session required', code: sessionInfo.code },
        sessionInfo.code === 'AUTH_UNAUTHORIZED' ? 401 : 403, corsHeaders(request)) };
    }
    // Upstream Start/Continue/CompletePluginLogin all require a step-up
    // identity; the generic proof system is the local equivalent.
    const proof = await stepUp.consumeSecurityProof(
      env, request.headers.get('x-security-proof'),
      { user, sessionBasis: sessionInfo.basis, scope: channelOpsP4.PLUGIN_LOGIN_SCOPE,
        context: { channel_id: Number(channelId) } },
    );
    if (!proof.ok) return { denied: json({ success: false, message: proof.message, code: proof.code }, 403, corsHeaders(request)) };
    return { basis: sessionInfo.basis, proof };
  };

  // GET /api/channel/fetch_models/:id — controller.FetchUpstreamModels.
  const fetchModelsById = path.match(/^\/api\/channel\/fetch_models\/(\d+)\/?$/);
  if (fetchModelsById && method === 'GET') {
    const ch = await db.getChannelById(env.DB, Number(fetchModelsById[1]));
    if (!ch) return fail('渠道不存在', 404);
    const result = await channelOpsP2.fetchUpstreamModelIds(ch);
    if (result.error) return fail(`拉取模型失败: ${result.error}`);
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_fetch_models_read',
      target_id: ch.id, detail: `id=${ch.id} count=${result.models.length}`,
    });
    return ok(result.models);
  }
  // POST /api/channel/fetch_models — controller.FetchModels preview.
  if (path === '/api/channel/fetch_models' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    let preview;
    if (Number(body.channel_id) > 0) {
      const ch = await db.getChannelById(env.DB, Number(body.channel_id));
      if (!ch) return fail('渠道不存在', 404);
      preview = { channel: { type: ch.type, base_url: ch.base_url, key: ch.key } };
    } else {
      preview = channelOpsP4.previewChannelFromRequest(body, { baseUrls: channelOps.defaultBaseUrls() });
    }
    if (preview.error) return fail(preview.error, 400);
    const result = await channelOpsP2.fetchUpstreamModelIds(preview.channel);
    if (result.error) return fail(`拉取模型失败: ${result.error}`);
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_fetch_models_preview',
      target_id: Number(body.channel_id) > 0 ? Number(body.channel_id) : null,
      detail: `type=${preview.channel.type} count=${result.models.length}`,
    });
    return ok(result.models);
  }

  // POST /api/channel/copy/:id — controller.CopyChannel (suffix / reset_balance).
  const copyMatch = path.match(/^\/api\/channel\/copy\/(\d+)\/?$/);
  if (copyMatch && method === 'POST') {
    const source = await db.getChannelById(env.DB, Number(copyMatch[1]));
    if (!source) return fail('渠道不存在', 404);
    const options = channelOpsP4.parseCopyParams(url);
    const built = channelOpsP4.buildCopiedChannel(source, { ...options, now: nowSec() });
    if (built.error) return fail(built.error);
    const created = await db.createChannel(env.DB, built.channel);
    if (!options.resetBalance) {
      // Server-managed counters are intentionally outside CHANNEL_UPDATABLE;
      // reset_balance=false needs a direct, parameterised copy of them.
      await env.DB.prepare(
        'UPDATE channels SET balance = ?, used_quota = ?, balance_updated_at = ?, balance_error = ?, test_time = ?, response_time = ? WHERE id = ?'
      ).bind(source.balance || 0, source.used_quota || 0, source.balance_updated_at || 0,
        source.balance_error || '', source.test_time || 0, source.response_time || 0, created.id).run();
    }
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_copy',
      target_id: created.id, detail: `sourceId=${source.id} id=${created.id} reset_balance=${options.resetBalance}`,
    });
    return ok({ id: created.id }, '渠道复制成功');
  }

  // Plugin login flow (upstream StartPluginLogin / ContinuePluginLogin /
  // CompletePluginLoginCallback). The local flow state machine is in p4.
  const pluginStart = path.match(/^\/api\/channel\/(\d+)\/plugin_login\/?$/);
  if (pluginStart && method === 'POST') {
    const id = Number(pluginStart[1]);
    const ch = await db.getChannelById(env.DB, id);
    if (!ch) return fail('渠道不存在', 404);
    if (Number(ch.type) !== channelOpsP4.CHANNEL_TYPE_TASK_PLUGIN) {
      return fail('该渠道不支持插件登录', 400);
    }
    const gate = await pluginProofFor(id);
    if (gate.denied) return gate.denied;
    const body = await request.json().catch(() => ({}));
    const keyIndex = body.key_index === undefined || body.key_index === null
      ? null : Number(body.key_index);
    if (keyIndex !== null && (!Number.isInteger(keyIndex) || keyIndex < 0)) {
      return fail('无效的 key_index', 400);
    }
    const setting = channelGap025.parseJsonObjectColumn(ch.setting).value;
    const plugin = String(setting.task_plugin_key || setting.plugin || `plugin-${ch.type}`).trim();
    await channelOpsP4.ensurePluginFlowSchema(env.DB);
    const started = channelOpsP4.buildPluginStartState({
      channelId: id, plugin, keyIndex, add: !!body.add, userId: user.id,
      sessionBasis: gate.basis, now: nowSec(),
    });
    if (started.error) return fail(started.error, 400);
    await channelOpsP4.insertPluginFlow(env.DB, started.state, nowSec());
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_plugin_login_start',
      target_id: id, detail: `plugin=${plugin} index=${keyIndex === null ? '-' : keyIndex} add=${!!body.add}`,
    });
    return ok({ flow: started.flow, step: started.view });
  }

  const pluginContinue = path.match(/^\/api\/channel\/(\d+)\/plugin_login\/continue\/?$/);
  if (pluginContinue && method === 'POST') {
    const id = Number(pluginContinue[1]);
    const body = await request.json().catch(() => ({}));
    const flowId = String(body.flow || '').trim();
    const row = flowId ? await channelOpsP4.loadPluginFlow(env.DB, flowId) : null;
    if (!row || Number(row.channel_id) !== id || Number(row.user_id) !== Number(user.id)) {
      return fail('登录流程不存在或已过期', 404);
    }
    const gate = await pluginProofFor(id);
    if (gate.denied) return gate.denied;
    const ch = await db.getChannelById(env.DB, id);
    if (!ch) return fail('渠道不存在', 404);
    let stored;
    try { stored = JSON.parse(row.state); } catch { return fail('登录流程状态无效', 409); }
    if (String(stored.session_basis || '') !== gate.basis) return fail('登录流程会话不匹配', 403);
    const result = channelOpsP4.advancePluginLogin(stored, body.input || {}, { now: nowSec() });
    if (result.error) return fail(pluginFlowError(result.error), 400);
    const swapped = await channelOpsP4.updatePluginFlow(env.DB, row, result.state);
    if (!swapped.ok) return fail('登录流程已被其他请求更新', 409);
    if (result.credential) {
      const line = channelOpsP4.credentialLine(result.credential);
      if (line.error) return fail(line.error, 400);
      const patched = channelOpsP4.applyCredentialToKey(ch.key, {
        index: stored.key_index, add: stored.add, line: line.line,
      });
      if (patched.error) return fail(patched.error, 400);
      await db.updateChannel(env.DB, id, { key: patched.key });
      await channelOpsP4.consumePluginFlow(env.DB, row);
    }
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_plugin_login_continue',
      target_id: id, detail: `plugin=${stored.plugin} step=${result.view.type} done=${!!result.credential}`,
    });
    return ok({ flow: flowId, step: result.view });
  }

  if (path === '/api/channel/plugin_login/callback' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const plugin = String(body.plugin || '').trim();
    const params = body.params && typeof body.params === 'object' && !Array.isArray(body.params) ? body.params : {};
    const nonce = String(params.state || params.nonce || params.code || '').trim();
    if (!plugin || !nonce) return fail('无效的回调参数', 400);
    const row = await channelOpsP4.findCallbackFlow(env.DB, { plugin, nonce, now: nowSec() });
    if (!row) return fail('登录流程不存在或已过期', 404);
    let stored;
    try { stored = JSON.parse(row.state); } catch { return fail('登录流程状态无效', 409); }
    if (Number(row.user_id) !== Number(user.id)) return fail('登录流程属于其他管理员', 403);
    const gate = await pluginProofFor(stored.channel_id);
    if (gate.denied) return gate.denied;
    const ch = await db.getChannelById(env.DB, stored.channel_id);
    if (!ch) return fail('渠道不存在', 404);
    if (String(stored.session_basis || '') !== gate.basis) return fail('登录流程会话不匹配', 403);
    const result = channelOpsP4.advancePluginLogin(stored, {
      nonce,
      credential: {
        plugin, label: String(params.label || '').trim(),
        account_id: String(params.account_id || '').trim(),
        expires_at: Number(params.expires_at) || 0,
        data: { code: String(params.code || '').trim() },
      },
    }, { now: nowSec() });
    if (result.error) return fail(pluginFlowError(result.error), 400);
    const line = channelOpsP4.credentialLine(result.credential);
    if (line.error) return fail(line.error, 400);
    const patched = channelOpsP4.applyCredentialToKey(ch.key, {
      index: stored.key_index, add: stored.add, line: line.line,
    });
    if (patched.error) return fail(patched.error, 400);
    const swapped = await channelOpsP4.updatePluginFlow(env.DB, row, result.state);
    if (!swapped.ok) return fail('登录流程已被其他请求更新', 409);
    await db.updateChannel(env.DB, stored.channel_id, { key: patched.key });
    await channelOpsP4.consumePluginFlow(env.DB, row);
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_plugin_login_callback',
      target_id: stored.channel_id, detail: `plugin=${plugin} step=done channel_id=${stored.channel_id}`,
    });
    return ok({ channel_id: stored.channel_id, step: result.view });
  }

  // POST /api/channel/ollama/pull/stream — controller.OllamaPullModelStream.
  if (path === '/api/channel/ollama/pull/stream' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const id = Number(body.channel_id);
    const ch = id > 0 ? await db.getChannelById(env.DB, id) : null;
    if (!ch) return fail('渠道不存在', 404);
    if (Number(ch.type) !== channelOpsP4.CHANNEL_TYPE_OLLAMA) {
      return fail('该操作仅支持 Ollama 渠道', 400);
    }
    const spec = channelOpsP4.ollamaPullStreamSpec('pull_stream', {
      baseUrl: ch.base_url, modelName: body.model_name, key: ch.key,
    });
    if (spec.error) return fail(spec.error, 400);
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_ollama_pull_stream',
      target_id: id, detail: `model=${String(body.model_name).trim()} url=${spec.url}`,
    });
    const sseHeaders = {
      ...corsHeaders(request), 'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache', connection: 'keep-alive',
    };
    let upstream;
    try {
      upstream = await fetch(spec.url, {
        method: spec.method, headers: spec.headers, body: spec.body,
        redirect: 'manual', signal: AbortSignal.timeout(120000),
      });
    } catch (e) {
      return new Response(
        channelOpsP4.sseFrame({ error: `UPSTREAM_FETCH_FAILED: ${String(e?.message || e)}` })
        + channelOpsP4.sseFrame('[DONE]'), { headers: sseHeaders },
      );
    }
    if (!upstream.ok || !upstream.body) {
      return new Response(
        channelOpsP4.sseFrame({ error: `UPSTREAM_HTTP_${upstream.status}` })
        + channelOpsP4.sseFrame('[DONE]'), { headers: sseHeaders },
      );
    }
    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    const stream = new ReadableStream({
      async start(controller) {
        let buffer = '';
        const send = (chunk) => { try { controller.enqueue(chunk); } catch { /* disconnected */ } };
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';
            for (const line of lines) {
              const parsed = channelOpsP4.parseOllamaPullLine(line);
              if (parsed) send(channelOpsP4.sseFrame(parsed.error ? { error: parsed.error } : parsed));
            }
          }
          const tail = channelOpsP4.parseOllamaPullLine(buffer);
          if (tail) send(channelOpsP4.sseFrame(tail.error ? { error: tail.error } : tail));
          send(channelOpsP4.sseFrame({ message: `Model ${String(body.model_name).trim()} pulled successfully` }));
        } catch (e) {
          send(channelOpsP4.sseFrame({ error: String(e?.message || e) }));
        } finally {
          send(channelOpsP4.sseFrame('[DONE]'));
          try { controller.close(); } catch { /* already closed */ }
        }
      },
      cancel() { reader.cancel().catch(() => {}); },
    });
    return new Response(stream, { headers: sseHeaders });
  }

  // Collection endpoints: list / search / create
  if (path === '/api/channel' || path === '/api/channel/' || path === '/api/channel/search') {
    if (method === 'GET') {
      const q = url.searchParams;
      const data = await db.listChannels(env.DB, {
        page: Number(q.get('page') || 1), page_size: Number(q.get('page_size') || 10),
        keyword: q.get('keyword') || '', status: q.get('status'),
        group_name: q.get('group'),
        sort_by: q.get('sort_by') || 'id', sort_order: q.get('sort_order') || 'desc',
      });
      return ok({ ...data, items: data.items.map(channelView) });
    }
    if (method === 'POST' && path !== '/api/channel/search') {
      const body = await request.json().catch(() => ({}));
      const { value, error } = normalizeChannel(body, { env });
      if (error) return fail(error);
      const created = await db.createChannel(env.DB, value);
      await db.addAdminAudit(env.DB, {
        operator_id: user.id, operator_role: user.role, action: 'channel_create',
        target_id: created.id, detail: `name=${created.name} priority=${created.priority} weight=${created.weight}`,
      });
      return ok(channelView(created), '渠道创建成功');
    }
    return fail('not found', 404);
  }

  // Reorder / batch status (upstream /api/channel/status/batch)
  if (path === '/api/channel/status/batch' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
    const status = body.status ? 1 : 2;
    for (const id of ids) await db.setChannelStatus(env.DB, id, status);
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_status_batch',
      target_id: null, detail: `ids=[${ids.join(',')}] status=${status}`,
    });
    return ok({ updated: ids.length }, status === 2 ? '渠道已批量禁用' : '渠道已批量启用');
  }

  // Iteration 23: channel health endpoints (admin-only, audited).
  //   GET /api/channel/test/:id           single connectivity probe
  //   GET /api/channel/test               bounded batch probe
  //   GET /api/channel/update_balance/:id single balance refresh
  //   GET /api/channel/update_balance     bounded batch balance refresh
  const health = path.match(/^\/api\/channel\/(test|update_balance)(?:\/(\d+))?$/);
  if (health) {
    if (method !== 'GET') return fail('not found', 404);
    const action = health[1];
    const targetId = health[2] ? Number(health[2]) : 0;
    const opts = channelHealthOptions(env);

    // Optional batch selection: ?ids=1,2,3 (bounded, keeps a manual run
    // deterministic for the console and for the backtest).
    const idsRaw = String(url.searchParams.get('ids') || '').trim();
    const ids = idsRaw ? idsRaw.split(',').map(Number) : [];
    if (idsRaw && (ids.length === 0 || ids.some((n) => !Number.isInteger(n) || n <= 0))) {
      return fail('ids 必须是逗号分隔的渠道 id');
    }

    if (action === 'test') {
      // Same query surface as upstream TestChannel: ?model=&endpoint_type=
      // (?endpoint= is accepted as an alias because the dashboard uses it).
      const model = String(url.searchParams.get('model') || '').trim();
      const endpoint = String(url.searchParams.get('endpoint')
        || url.searchParams.get('endpoint_type') || '').trim();
      if (ids.length > channelHealth.MAX_TEST_CHANNELS) {
        return fail(`单次最多测试 ${channelHealth.MAX_TEST_CHANNELS} 个渠道，请分批请求`);
      }
      // Upstream testChannel takes an explicit `allowDisable` flag for the same
      // reason: a manual probe may act on the outcome even when global
      // automatic disabling is off. ?disable=1 / ?enable=1 opt in per request.
      const allowDisable = opts.autoDisable
        || channelHealth.parseBooleanFlag(url.searchParams.get('disable'), false);
      const allowEnable = opts.autoEnable
        || channelHealth.parseBooleanFlag(url.searchParams.get('enable'), false);
      const runOpts = { ...opts, autoDisable: allowDisable, autoEnable: allowEnable };
      if (targetId) {
        const ch = await db.getChannelById(env.DB, targetId);
        if (!ch) return fail('渠道不存在', 404);
        // G9: when ?endpoint_type= is absent, fall back to the endpoint set the
        // channel type declares (upstream GetEndpointTypesByChannelType). An
        // explicit query parameter always wins; types with no declaration keep
        // the legacy probe default inside resolveTestEndpoint().
        const probeEndpoint = endpoint || defaultEndpointTypeForChannelType(ch.type);
        const outcome = await probeChannel(env, ch, { model, endpoint: probeEndpoint });
        const state = await persistChannelTestOutcome(env, user, ch, outcome, runOpts);
        const fresh = await db.getChannelById(env.DB, targetId);
        if (outcome.ssrf_rejected) return fail(outcome.message, 400);
        return ok({
          ...outcome,
          channel: channelView(fresh),
          status_changed: state.status_changed,
          auto_action: state.auto_action,
        }, outcome.ok ? '渠道测试通过' : '渠道测试失败');
      }
      // Batch: one extra row is fetched so `truncated` is exact (ids selection
      // is already bounded, so it never truncates).
      const rows = await db.listChannelsForHealth(
        env.DB, channelHealth.MAX_TEST_CHANNELS + 1, ids.length ? ids : null);
      const channels = rows.slice(0, channelHealth.MAX_TEST_CHANNELS);
      const results = await runBounded(channels, channelHealth.TEST_CONCURRENCY, async (ch) => {
        const probeEndpoint = endpoint || defaultEndpointTypeForChannelType(ch.type);
        const outcome = await probeChannel(env, ch, { model, endpoint: probeEndpoint });
        const state = await persistChannelTestOutcome(env, user, ch, outcome, runOpts);
        return {
          id: ch.id, name: ch.name, ...outcome,
          status: state.status, status_changed: state.status_changed, auto_action: state.auto_action,
        };
      });
      const summary = {
        tested: results.length,
        succeeded: results.filter((r) => r.ok).length,
        failed: results.filter((r) => !r.ok).length,
        disabled: results.filter((r) => r.auto_action === 'auto_disable').length,
        enabled: results.filter((r) => r.auto_action === 'auto_enable').length,
        truncated: rows.length > channelHealth.MAX_TEST_CHANNELS,
        limit: channelHealth.MAX_TEST_CHANNELS,
        results,
      };
      await db.addAdminAudit(env.DB, {
        operator_id: user.id, operator_role: user.role, action: 'channel_test_batch',
        target_id: null,
        detail: `tested=${summary.tested} succeeded=${summary.succeeded} failed=${summary.failed}`
          + ` disabled=${summary.disabled} enabled=${summary.enabled} truncated=${summary.truncated}`,
      });
      return ok(summary, `已测试 ${summary.tested} 个渠道`);
    }

    // update_balance
    if (targetId) {
      const ch = await db.getChannelById(env.DB, targetId);
      if (!ch) return fail('渠道不存在', 404);
      const outcome = await queryChannelBalance(env, ch);
      const saved = await persistChannelBalance(env, user, ch, outcome, 'channel_balance');
      const fresh = await db.getChannelById(env.DB, targetId);
      if (outcome.ssrf_rejected) return fail(outcome.error, 400);
      return ok({ ...saved, channel: channelView(fresh) },
        saved.ok ? '余额已更新' : '余额查询失败');
    }
    if (ids.length > channelHealth.MAX_BALANCE_CHANNELS) {
      return fail(`单次最多查询 ${channelHealth.MAX_BALANCE_CHANNELS} 个渠道余额，请分批请求`);
    }
    const rows = await db.listChannelsForHealth(
      env.DB, channelHealth.MAX_BALANCE_CHANNELS + 1, ids.length ? ids : null);
    const channels = rows.slice(0, channelHealth.MAX_BALANCE_CHANNELS);
    const results = await runBounded(channels, channelHealth.BALANCE_CONCURRENCY, async (ch) => {
      const outcome = await queryChannelBalance(env, ch);
      const saved = await persistChannelBalance(env, user, ch, outcome, 'channel_balance_batch');
      return { id: ch.id, name: ch.name, ...saved };
    });
    const summary = {
      updated: results.length,
      succeeded: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      truncated: rows.length > channelHealth.MAX_BALANCE_CHANNELS,
      limit: channelHealth.MAX_BALANCE_CHANNELS,
      results,
    };
    // GAP-026: 同步批量刷新即一次 channel_balance 任务；落库后
    // GET /api/channel/update_balance/task/:task_id 可按 task_id 回读。
    summary.task_id = await channelOps.recordBalanceTask(env.DB, summary);
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_balance_batch',
      target_id: null,
      detail: `updated=${summary.updated} succeeded=${summary.succeeded} failed=${summary.failed} truncated=${summary.truncated} task=${summary.task_id}`,
    });
    return ok(summary, `已更新 ${summary.updated} 个渠道余额`);
  }

  // GAP-026 (批次 3): 全部 AdminAuth（handleChannel 已做）且逐条写 admin_audit。
  // 放在数字 id 单渠道路由之前，避免 /:id 把子路径吞掉。
  const codexWham = path.match(/^\/api\/channel\/(\d+)\/codex\/(usage|usage\/reset-credits|usage\/reset)$/);
  if (codexWham) {
    const id = Number(codexWham[1]);
    const sub = codexWham[2];
    const kind = sub === 'usage' ? 'usage' : sub === 'usage/reset-credits' ? 'reset_credits' : 'reset';
    const expectedMethod = kind === 'reset' ? 'POST' : 'GET';
    if (method !== expectedMethod) return fail('not found', 404);
    const ch = await db.getChannelById(env.DB, id);
    if (!ch) return fail('渠道不存在', 404);
    if (Number(ch.type) !== channelOpsP3.CHANNEL_TYPE_CODEX) return fail('channel type is not Codex');
    if (channelOpsP3.isMultiKeyKey(ch.key)) return fail('multi-key channel is not supported');
    let parsed = channelOpsP3.parseCodexKey(ch.key);
    if (parsed.error) return fail('Failed to parse credentials. Please check the channel configuration');
    const runWham = (key) => {
      const spec = channelOpsP3.codexWhamSpec(kind, {
        baseUrl: ch.base_url, accessToken: key.access_token, accountId: key.account_id,
      });
      if (spec.error) return Promise.resolve({ error: spec.error });
      return channelOpsP3.fetchText(spec.url, {
        method: spec.method, headers: spec.headers, body: spec.body,
      });
    };
    let response = await runWham(parsed.key);
    let refreshed = false;
    if (!response.error && (response.status === 401 || response.status === 403) && parsed.key.refresh_token) {
      const retry = await channelOpsP3.refreshCodexCredential(env.DB, ch, { now: nowSec() });
      if (!retry.error) {
        parsed = { key: retry.key };
        refreshed = true;
        response = await runWham(parsed.key);
      }
    }
    if (response.error) return fail('Failed to fetch codex data. Please try again later');
    const payload = channelOpsP3.parseCodexWhamResponse(response.status, response.text);
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: `channel_codex_${kind}`,
      target_id: id, detail: `upstream_status=${response.status} refreshed=${refreshed}`,
    });
    return ok(payload);
  }

  const codexRefresh = path.match(/^\/api\/channel\/(\d+)\/codex\/refresh$/);
  if (codexRefresh && method === 'POST') {
    const id = Number(codexRefresh[1]);
    const ch = await db.getChannelById(env.DB, id);
    if (!ch) return fail('渠道不存在', 404);
    if (Number(ch.type) !== channelOpsP3.CHANNEL_TYPE_CODEX) return fail('channel type is not Codex');
    const result = await channelOpsP3.refreshCodexCredential(env.DB, ch, { now: nowSec() });
    if (result.error) return fail('Failed to refresh credentials. Please try again later');
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_codex_refresh',
      target_id: id, detail: 'refresh=ok',
    });
    return ok(result.data, 'refreshed');
  }

  const ollamaModelAction = path.match(/^\/api\/channel\/ollama\/(pull|delete)$/);
  if (ollamaModelAction) {
    const kind = ollamaModelAction[1];
    if (method !== (kind === 'delete' ? 'DELETE' : 'POST')) return fail('not found', 404);
    const body = await request.json().catch(() => ({}));
    const id = Number(body.channel_id);
    if (!Number.isInteger(id) || id <= 0 || !String(body.model_name || '').trim()) {
      return fail('Channel ID and model name are required', 400);
    }
    const ch = await db.getChannelById(env.DB, id);
    if (!ch) return fail('Channel not found', 404);
    if (Number(ch.type) !== channelOpsP3.CHANNEL_TYPE_OLLAMA) {
      return fail('This operation is only supported for Ollama channels', 400);
    }
    const spec = channelOpsP3.ollamaSpec(kind, { baseUrl: ch.base_url, modelName: body.model_name, key: ch.key });
    if (spec.error) return fail('Invalid channel base URL or model name', 400);
    const outcome = await channelOpsP3.fetchText(spec.url, {
      method: spec.method, headers: spec.headers, body: spec.body,
    });
    if (outcome.error || outcome.status < 200 || outcome.status >= 300) {
      return fail(`Failed to ${kind} model: ${outcome.error || `upstream status ${outcome.status}`}`);
    }
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: `channel_ollama_${kind}`,
      target_id: id, detail: `model=${String(body.model_name).trim()} status=${outcome.status}`,
    });
    return ok({}, `Model ${String(body.model_name).trim()} ${kind === 'pull' ? 'pulled' : 'deleted'} successfully`);
  }

  const ollamaVersion = path.match(/^\/api\/channel\/ollama\/version\/(\d+)$/);
  if (ollamaVersion && method === 'GET') {
    const id = Number(ollamaVersion[1]);
    const ch = await db.getChannelById(env.DB, id);
    if (!ch) return fail('Channel not found', 404);
    if (Number(ch.type) !== channelOpsP3.CHANNEL_TYPE_OLLAMA) {
      return fail('This operation is only supported for Ollama channels', 400);
    }
    const spec = channelOpsP3.ollamaSpec('version', { baseUrl: ch.base_url, key: ch.key });
    if (spec.error) return fail('Invalid channel base URL', 400);
    const outcome = await channelOpsP3.fetchText(spec.url, { method: spec.method, headers: spec.headers });
    if (outcome.error || outcome.status < 200 || outcome.status >= 300) {
      return fail(`Failed to fetch Ollama version: ${outcome.error || `upstream status ${outcome.status}`}`);
    }
    const parsed = channelOpsP3.parseOllamaVersion(outcome.text);
    if (parsed.error) return fail('Failed to fetch Ollama version: invalid_response');
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_ollama_version',
      target_id: id, detail: `status=${outcome.status}`,
    });
    return ok(parsed);
  }

  const inferenceStatus = path.match(/^\/api\/channel\/(\d+)\/(vllm|sglang)\/status$/);
  if (inferenceStatus && method === 'GET') {
    const id = Number(inferenceStatus[1]);
    const expectedType = inferenceStatus[2] === 'vllm'
      ? channelOpsP3.CHANNEL_TYPE_VLLM : channelOpsP3.CHANNEL_TYPE_SGLANG;
    const ch = await db.getChannelById(env.DB, id);
    if (!ch) return fail('渠道不存在', 404);
    if (Number(ch.type) !== expectedType) return fail('Channel type does not match the status endpoint');
    const result = await channelOpsP3.fetchInferenceStatus(env.DB, ch);
    if (result.error) return fail('Failed to fetch inference status: ' + result.error);
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role,
      action: `channel_${inferenceStatus[2]}_status`,
      target_id: id,
      detail: Object.entries(result.status.endpoints).map(([p, s]) => `${p}:${s.status}`).join(','),
    });
    return ok(result.status);
  }

  const pluginCredentials = path.match(/^\/api\/channel\/(\d+)\/plugin_credentials$/);
  if (pluginCredentials && method === 'GET') {
    const id = Number(pluginCredentials[1]);
    const ch = await db.getChannelById(env.DB, id);
    if (!ch) return fail('渠道不存在', 404);
    const items = channelOpsP3.pluginCredentialViews(ch.key, nowSec());
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_plugin_credentials_read',
      target_id: id, detail: `items=${items.length}`,
    });
    return ok({ items });
  }

  // Iteration 28: multi-key pool management (upstream
  // POST /api/channel/multi_key/manage — controller.ManageMultiKeys).
  // Key material is never returned: previews are first6…last4, and every
  // mutation is audited. The channel `status` is intentionally not flipped when
  // the pool is exhausted; relay fails closed with 503 and the pool state stays
  // independent from health-driven channel status (see DESIGN.md).
  if (path === '/api/channel/multi_key/manage') {
    if (method !== 'POST') return fail('not found', 404);
    const body = await request.json().catch(() => ({}));
    const id = Number(body.channel_id);
    if (!Number.isInteger(id) || id <= 0) return fail('channel_id 无效');
    const ch = await db.getChannelById(env.DB, id);
    if (!ch) return fail('渠道不存在', 404);
    const pool = channelKeys.channelKeyPool(ch);
    if (!pool.isMulti) return fail('该渠道不是多密钥模式');
    const action = String(body.action || '').trim();
    if (action === 'get_key_status') {
      return ok(channelKeys.buildKeyStatusView(ch, {
        page: body.page, pageSize: body.page_size, status: body.status,
      }));
    }

    const now = nowSec();
    const index = body.key_index ?? body.index;
    let result;
    let message = '';
    switch (action) {
      case 'disable_key':
        if (index === undefined || index === null) return fail('未指定密钥索引');
        result = channelKeys.applyKeyStatus(ch, index, channelKeys.KEY_STATUS_MANUAL_DISABLED, {
          reason: String(body.reason || '管理员手动禁用'), now,
        });
        message = '密钥已禁用';
        break;
      case 'enable_key':
        if (index === undefined || index === null) return fail('未指定密钥索引');
        result = channelKeys.applyKeyStatus(ch, index, channelKeys.KEY_STATUS_ENABLED);
        message = '密钥已启用';
        break;
      case 'enable_all_keys':
        result = channelKeys.enableAllKeys(ch);
        message = `已启用 ${result.size} 个密钥`;
        break;
      case 'disable_all_keys':
        result = channelKeys.disableAllKeys(ch, { reason: String(body.reason || '管理员手动禁用'), now });
        message = result.error ? '' : `已禁用 ${result.disabled} 个密钥`;
        break;
      case 'delete_key':
        if (index === undefined || index === null) return fail('未指定密钥索引');
        result = channelKeys.deleteKeyAt(ch, index);
        message = '密钥已删除';
        break;
      case 'delete_disabled_keys':
        result = channelKeys.deleteDisabledKeys(ch);
        message = result.error ? '' : `已删除 ${result.deleted} 个自动禁用密钥`;
        break;
      default:
        return fail('不支持的 action');
    }
    if (result.error) return fail(result.error);

    const patch = { multi_key_status: result.status };
    if (result.key !== undefined) patch.key = result.key;
    if (result.pollingIndex !== undefined) patch.multi_key_polling_index = result.pollingIndex;
    const updated = await db.updateChannel(env.DB, id, patch);
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'channel_multi_key_manage',
      target_id: id,
      detail: `action=${action}${index !== undefined && index !== null ? ` index=${index}` : ''}`
        + ` size=${channelKeys.channelKeyPool(updated).count}`,
    });
    return ok({ channel: channelView(updated) }, message);
  }

  // Single channel by id: detail / update / delete / status toggle
  const m = path.match(/^\/api\/channel\/(\d+)(?:\/(status))?$/);
  if (m) {
    const id = Number(m[1]);
    const sub = m[2];
    const ch = await db.getChannelById(env.DB, id);
    if (!ch) return fail('渠道不存在', 404);
    if (sub === 'status' && method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const status = body.status ? 1 : 2;
      await db.setChannelStatus(env.DB, id, status);
      await db.addAdminAudit(env.DB, {
        operator_id: user.id, operator_role: user.role, action: 'channel_status',
        target_id: id, detail: `status=${status}`,
      });
      return ok(channelView(await db.getChannelById(env.DB, id)), status === 2 ? '渠道已禁用' : '渠道已启用');
    }
    if (!sub && method === 'GET') return ok(channelView(ch));
    if (!sub && (method === 'PUT' || method === 'PATCH')) {
      const body = await request.json().catch(() => ({}));
      const { value, error } = normalizeChannel(body, { partial: true, env });
      if (error) return fail(error);
      // Empty key on update means "keep existing" — never overwrite with blank.
      if (value.key === '' && body.key === undefined) delete value.key;
      // Iteration 28: replacing the key material invalidates per-key state. A
      // no-op key echo (same text) must keep statuses and the polling cursor.
      if (value.key !== undefined) {
        if (value.key === String(ch.key || '')) {
          delete value.multi_key_polling_index;
        } else {
          value.multi_key_status = '{}';
          value.multi_key_polling_index = 0;
        }
      }
      const updated = await db.updateChannel(env.DB, id, value);
      await db.addAdminAudit(env.DB, {
        operator_id: user.id, operator_role: user.role, action: 'channel_update',
        target_id: id, detail: `fields=${Object.keys(value).join(',')}`,
      });
      return ok(channelView(updated), '渠道更新成功');
    }
    if (!sub && method === 'DELETE') {
      await db.deleteChannel(env.DB, id);
      await db.addAdminAudit(env.DB, {
        operator_id: user.id, operator_role: user.role, action: 'channel_delete',
        target_id: id, detail: `name=${ch.name}`,
      });
      return ok({}, '渠道已删除');
    }
  }
  return fail('not found', 404);
}

// ---------------- read-only API-key auth (upstream TokenAuthReadOnly) ----------------
// Shared by GET /api/usage/token/ (iteration 16) and GET /api/log/token
// (iteration 17). Only an explicitly disabled token is rejected; expiry and
// quota are NOT enforced for read-only calls (upstream TokenAuthReadOnly).
// Token-IP allowlist + user status are shared with /v1 and fail closed.
async function readOnlyKeyAuth(request, env) {
  const key = parseBearer(request.headers.get('authorization'));
  if (!key) {
    return { response: json({ success: false, message: 'No Authorization header' }, 401) };
  }
  // CF stores sha256 of the full 'sk-…' key; look up with the complete value.
  const token = await db.getTokenByKeyRawDirect(env.DB, key);
  if (!token) {
    return { response: json({ success: false, message: 'Invalid token' }, 401) };
  }
  if (token.status === 2) {
    return { response: json({ success: false, message: 'Token status unavailable' }, 401) };
  }
  const ipDecision = checkIpAllowlist(token.allow_ips, clientIpFromRequest(request));
  if (ipDecision.enforced && !ipDecision.allowed) {
    const msg = ipDecision.reason === 'unresolved_client_ip'
      ? 'Unable to resolve client IP' : 'This token has no access to this IP';
    return { response: json({ success: false, message: msg }, 403) };
  }
  const user = await db.getUserByIdAnyStatusDirect(env.DB, token.user_id);
  if (!user || user.status !== 1) {
    return { response: json({ success: false, message: 'User banned' }, 403) };
  }
  return { token, user };
}

// ---------------- API-key quota usage (upstream GET /api/usage/token/) ----------------
// Read-only, Bearer API-key authenticated. Mirrors upstream GetTokenUsage. The
// response intentionally uses the upstream `{code,message,data}` shape (not the
// admin `{success,...}` envelope).
async function handleTokenUsage(request, env) {
  const auth = await readOnlyKeyAuth(request, env);
  if (auth.response) return auth.response;
  const data = buildTokenUsage(auth.token, auth.token.allow_user_quota_query ? auth.user : null);
  return json({ code: true, message: 'ok', data }, 200, corsHeaders(request));
}

// ---------------- tokens ----------------
// GAP-034: route order matters. `search`, `auto-groups`, `batch`, `batch/keys`
// and `/:id/key` must all be matched before the numeric `/:id` regex, otherwise
// the id pattern silently swallows them (upstream router/token.go does the same).
function tokenView(t) {
  return {
    id: t.id, name: t.name, status: t.status, key: t.key_prefix,
    remain_quota: t.remain_quota, used_quota: t.used_quota,
    unlimited_quota: !!t.unlimited_quota, model_limits: parseModelLimits(t.model_limits),
    group: t.group_name || '',
    allow_ips: t.allow_ips ? String(t.allow_ips).split(/[\n,]/).map((s) => s.trim()).filter(Boolean) : [],
    expired_time: t.expired_time ?? -1,
    allow_user_quota_query: t.allow_user_quota_query === undefined ? true : !!t.allow_user_quota_query,
    created_at: t.created_at,
    // GAP-034b columns (0/false on rows written before the migration).
    accessed_time: Number(t.accessed_time) || 0,
    model_limits_enabled: !!Number(t.model_limits_enabled),
    cross_group_retry: !!Number(t.cross_group_retry),
  };
}

const auditIds = (body) => {
  const ids = Array.isArray(body?.ids) ? body.ids.map((v) => tokenGap034.toInt(v)).filter((v) => v > 0) : [];
  return [...new Set(ids)];
};

async function handleTokenFullUpdate(request, env, user, url, { statusOnly = false } = {}) {
  const body = await request.json().catch(() => ({}));
  const resolveGroup = async (raw) => groups.validateTokenGroup(
    raw, user.group_name || 'default', await groups.getRatioMaps(env.DB),
  );
  const r = await tokenGap034.updateTokenFull(env.DB, user.id, body, { statusOnly, resolveGroup, KV: env.KV });
  if (!r.ok) return fail(r.message, r.status || 200);
  const before = r.previous || r.row;
  const changed = r.changed_fields || [];
  const statusOnlyUpdate = statusOnly || (changed.length === 1 && changed[0] === 'status');
  await tokenGap034.auditToken(env.DB, user,
    statusOnlyUpdate ? 'token.status_update' : 'token.update', {
      target_id: r.row.id,
      name: r.row.name,
      content: statusOnlyUpdate ? '更新令牌状态' : '更新令牌',
      params: {
        id: r.row.id,
        changed_fields: changed,
        from: Object.fromEntries(changed.map((f) => [f, before?.[f]])),
        to: Object.fromEntries(changed.map((f) => [f, r.row?.[f]])),
      },
    }, request);
  return ok(tokenView(r.row));
}

async function handleToken(request, env, path, url) {
  const user = await currentUser(request, env);
  if (!user) return fail('unauthorized', 401);
  const method = request.method;

  // ---- GAP-034: literal routes (before /:id) ----
  if (path === '/api/token/search' && method === 'GET') {
    // GAP-028: upstream SearchRateLimit() (KV fixed window per user).
    const limited = await takeSearchLimit(env, user);
    if (limited.denied) return limited.denied;
    const r = await tokenGap034.searchTokens(env.DB, user.id, url, env);
    if (!r.ok) return fail(r.message);
    return ok({ page: r.page, page_size: r.page_size, total: r.total, items: r.rows.map(tokenView) });
  }
  if (path === '/api/token/auto-groups' && method === 'GET') {
    const maps = await groups.getRatioMaps(env.DB);
    const r = await tokenGap034.tokenAutoGroups(env.DB, user.group_name || 'default', maps, groups.usableGroups);
    return ok(r);
  }
  if (path === '/api/token/batch/keys' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const r = await tokenGap034.getTokenKeysBatch(env.DB, user.id, body.ids, env);
    if (!r.ok) return fail(r.message);
    await tokenGap034.auditToken(env.DB, user, 'token.key_view_batch', {
      content: '批量查看令牌密钥',
      params: {
        requested_ids: auditIds(body), count: Object.keys(r.keys).length,
        returned_ids: Object.keys(r.keys).map(Number), missing_ids: r.missing,
      },
    }, request);
    return ok({ keys: r.keys });
  }
  if (path === '/api/token/batch' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const r = await tokenGap034.deleteTokensBatch(env.DB, user.id, body.ids, env.KV);
    if (!r.ok) return fail(r.message);
    await tokenGap034.auditToken(env.DB, user, 'token.delete_batch', {
      content: '批量删除令牌',
      params: { requested_ids: auditIds(body), count: r.count },
    }, request);
    return ok(r.count);
  }

  // ---- full update (upstream PUT /api/token/ with body.id; ?status_only=) ----
  if ((path === '/api/token/' || path === '/api/token') && (method === 'PUT' || method === 'PATCH')) {
    const statusOnly = url.searchParams.get('status_only');
    const only = statusOnly !== null && statusOnly !== '' && statusOnly !== '0';
    return handleTokenFullUpdate(request, env, user, url, { statusOnly: only });
  }

  // ---- list / create ----
  if (path === '/api/token/' || path === '/api/token') {
    if (method === 'GET') {
      const r = await tokenGap034.listTokensPage(env.DB, user.id, url);
      return ok({ page: r.page, page_size: r.page_size, total: r.total, items: r.rows.map(tokenView) });
    }
    if (method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const name = String(body.name || '').trim() || '未命名令牌';
      const unlimited = body.unlimited_quota !== undefined ? !!body.unlimited_quota : true;
      let remain = Number(body.remain_quota ?? -1);
      if (!unlimited && remain <= 0) return fail('额度上限必须大于 0');
      if (unlimited) remain = -1;
      const limits = Array.isArray(body.model_limits) ? body.model_limits.join(',') : String(body.model_limits || '');
      // Upstream tokens.allow_ips: newline (or comma) separated IPs / CIDRs.
      // Accept both an array and a raw string from the dashboard.
      const allowIps = Array.isArray(body.allow_ips) ? body.allow_ips.join('\n') : String(body.allow_ips || '');
      // Iteration 21: upstream tokens.group. Empty inherits the owner's group;
      // `auto` is accepted as inheritance for older dashboards.
      const ratioMaps = await groups.getRatioMaps(env.DB);
      const groupCheck = groups.validateTokenGroup(
        body.group ?? body.group_name ?? '', user.group_name || 'default', ratioMaps
      );
      if (!groupCheck.ok) return fail(groupCheck.error);
      // New API dashboard sends `expired_time` as an absolute unix timestamp
      // (or -1 for never). Upstream default is -1; a token is invalid once
      // expired_time != -1 && expired_time < now.
      const expiredTime = body.expired_time !== undefined ? body.expired_time : -1;
      // Upstream: new tokens allow user-quota queries by default; allow explicit opt-out.
      const allowUserQuotaQuery = body.allow_user_quota_query !== undefined
        ? !!body.allow_user_quota_query : true;
      const { record, key } = await db.createToken(env.DB, user.id, {
        name, remain_quota: remain, unlimited_quota: unlimited, model_limits: limits,
        allow_ips: allowIps, group_name: groupCheck.group, expired_time: expiredTime,
        allow_user_quota_query: allowUserQuotaQuery,
      });
      // GAP-034b: key_full / accessed_time / model_limits_enabled / cross_group_retry.
      const isAuto = String(body.group ?? body.group_name ?? '').trim() === 'auto';
      const backfill = await tokenGap034.recordNewToken(env.DB, user.id, record.id, {
        key, model_limits: limits, cross_group_retry: isAuto && !!body.cross_group_retry,
      }, tokenGap034.nowSec(), env);
      if (!backfill.ok) console.warn('[gap034] token create backfill incomplete for', record.id);
      // GAP-052: an explicit legacy `group:"auto"` + cross_group_retry token
      // becomes a real opt-in; ordinary tokens inherit the global switch.
      if (isAuto && !!body.cross_group_retry) {
        await tokenAutoGroups.enableForToken(env.DB, record.id, { cross_group_retry: true });
      }
      const fresh = await tokenGap034.getTokenById(env.DB, user.id, record.id) || record;
      await tokenGap034.auditToken(env.DB, user, 'token.create', {
        target_id: record.id,
        name,
        content: '创建令牌',
        params: { id: record.id, name, group: groupCheck.group, model_limits: limits },
      }, request);
      return ok({ ...tokenView(fresh), key }, '令牌创建成功');
    }
  }

  // ---- /:id/key (GetTokenKey) ----
  const keyMatch = path.match(/^\/api\/token\/(\d+)\/key$/);
  if (keyMatch && method === 'POST') {
    const id = Number(keyMatch[1]);
    const row = await tokenGap034.getTokenById(env.DB, user.id, id);
    if (!row) return fail('令牌不存在', 404);
    await tokenGap034.auditToken(env.DB, user, 'token.key_view', {
      target_id: id, name: row.name, content: '查看令牌密钥', params: { id, name: row.name },
    }, request);
    const key = await tokenGap034.fullKeyOf(row, env);
    if (!key) return fail('该令牌创建于密钥留存之前，无法找回，请重新生成');
    // Legacy rows created before key sealing kept plaintext in D1: lazily
    // re-seal on first retrieval so the plaintext copy disappears over time.
    await tokenGap034.resealLegacyKey(env.DB, row, key, env);
    return ok({ key });
  }

  // ---- /:id (get / delete / legacy partial update) ----
  const m = path.match(/^\/api\/token\/(\d+)$/);
  if (m) {
    const id = Number(m[1]);
    if (method === 'GET') {
      const row = await tokenGap034.getTokenById(env.DB, user.id, id);
      if (!row) return fail('令牌不存在', 404);
      return ok(tokenView(row));
    }
    if (method === 'DELETE') {
      const row = await tokenGap034.getTokenById(env.DB, user.id, id);
      await db.deleteToken(env.DB, user.id, id, env.KV);
      await tokenGap034.auditToken(env.DB, user, 'token.delete', {
        target_id: id, name: row?.name || '', content: '删除令牌', params: { id, name: row?.name || '' },
      }, request);
      return ok({}, '令牌已删除');
    }
    if (method === 'PUT' || method === 'PATCH') {
      const body = await request.json().catch(() => ({}));
      // Validate group before writing anything so a bad group cannot leave a
      // partially-updated token behind.
      let nextGroup;
      if (body.group !== undefined || body.group_name !== undefined) {
        const ratioMaps = await groups.getRatioMaps(env.DB);
        const groupCheck = groups.validateTokenGroup(
          body.group ?? body.group_name, user.group_name || 'default', ratioMaps
        );
        if (!groupCheck.ok) return fail(groupCheck.error);
        nextGroup = groupCheck.group;
      }
      // Iteration 21 fix: only touch status when it was actually supplied.
      // Previously every PUT (e.g. changing allow_ips or group) reset a
      // disabled token back to enabled.
      if (body.status !== undefined) {
        // Upstream uses 1=enabled / 2=disabled. Keep accepting booleans, but
        // honour the numeric contract too (previously 2 was truthy -> enabled).
        const status = Number(body.status) === 2 ? 2 : (body.status ? 1 : 2);
        await db.toggleToken(env.DB, user.id, id, status, env.KV);
      }
      if (nextGroup !== undefined) {
        await db.updateTokenGroup(env.DB, user.id, id, nextGroup, env.KV);
      }
      if (body.allow_ips !== undefined) {
        const allowIps = Array.isArray(body.allow_ips) ? body.allow_ips.join('\n') : String(body.allow_ips || '');
        await db.updateTokenAllowIps(env.DB, user.id, id, allowIps, env.KV);
      }
      if (body.allow_user_quota_query !== undefined) {
        await db.updateTokenAllowUserQuotaQuery(env.DB, user.id, id, !!body.allow_user_quota_query, env.KV);
      }
      const row = await tokenGap034.getTokenById(env.DB, user.id, id);
      await tokenGap034.auditToken(env.DB, user, body.status !== undefined ? 'token.status_update' : 'token.update', {
        target_id: id, name: row?.name || '', content: '局部更新令牌',
        params: { id, fields: Object.keys(body) },
      }, request);
      return ok({}, '已更新');
    }
  }
  return fail('not found', 404);
}

// ---------------- logs ----------------
// Upstream log.admin controller exposes four admin views; iteration 17 adds the
// three that were missing in the Cloudflare build (the self views existed since
// iterations 1/13):
//   GET    /api/log/               cross-user audit list (AdminAuth)
//   GET    /api/log/stat           cross-user quota/rpm/tpm (AdminAuth)
//   GET    /api/log/token          API-key holder's own recent logs (TokenAuthReadOnly)
//   GET    /api/log/cleanup/preview  how many rows a retention run would delete
//   POST   /api/log/cleanup        batched "older than" delete (system-task analog)
// Rows expose `channel` (upstream field name) in addition to the stored
// channel_id, so a dashboard can filter and aggregate per upstream channel.
function logView(row) {
  const view = normalizeLogView(row);
  if (!view || typeof view !== 'object') return view;
  const channelId = Number(view.channel_id);
  return { ...view, channel: Number.isFinite(channelId) ? channelId : 0 };
}

async function handleLog(request, env, path, url) {
  // API-key read-only log view must work without a browser session.
  if ((path === '/api/log/token' || path === '/api/log/token/') && request.method === 'GET') {
    const auth = await readOnlyKeyAuth(request, env);
    if (auth.response) return auth.response;
    const items = await db.listLogsByToken(env.DB, auth.token.id, 1000);
    return json({ success: true, message: '', data: items.map(logView) }, 200, corsHeaders(request));
  }

  const user = await currentUser(request, env);
  if (!user) return fail('unauthorized', 401);
  // GAP-028: SearchRateLimit() covers token search and the user/admin log
  // search endpoints; one budget per authenticated user.
  if (request.method === 'GET'
    && (path === '/api/log/self/search' || path === '/api/log/search')) {
    const limited = await takeSearchLimit(env, user);
    if (limited.denied) return limited.denied;
  }
  const q = url.searchParams;
  const paging = normalizePaging({ page: q.get('page'), page_size: q.get('page_size') });

  // ---- self views (any authenticated user) ----
  // GAP-032: upstream also exposes /api/log/self/search (same self list).
  if ((path === '/api/log/self' || path === '/api/log/self/' || path === '/api/log/self/search')
    && request.method === 'GET') {
    // Upstream limitLogTimeRange: regular users may not reach further back than
    // log_setting.max_range_days (default 365); admins are unbounded. Without
    // this a crafted start_timestamp=1 forces D1 to scan the whole table.
    const range = limitTimeRange({
      start: q.get('start_timestamp'), end: q.get('end_timestamp'), enforce: !isAdmin(user),
    });
    if (range.error) return fail(range.error);
    const data = await db.listLogs(env.DB, user.id, {
      page: paging.page, page_size: paging.page_size,
      type: q.get('type'), model_name: q.get('model_name'), token_name: q.get('token_name'),
      request_id: q.get('request_id'),
      start_ts: range.start, end_ts: range.end,
    });
    return ok({ page: paging.page, page_size: paging.page_size, total: data.total, items: data.items.map(logView) });
  }
  // iteration 13: upstream GET /api/log/self/stat -> {quota, rpm, tpm}.
  // Powers the dashboard's consumption charts; was a 404 in the CF edition.
  if (path === '/api/log/self/stat' && request.method === 'GET') {
    const data = await db.getLogStats(env.DB, user.id, {
      start_ts: q.get('start_timestamp'), end_ts: q.get('end_timestamp'),
      model_name: q.get('model_name'), token_name: q.get('token_name'),
      group: q.get('group'), channel: q.get('channel'), request_id: q.get('request_id'),
    });
    return ok(data);
  }

  // ---- NDJSON log export (iteration 26) ----
  // Upstream router/api-router.go:
  //   GET /api/log/export        AdminAuth        ExportAllLogs
  //   GET /api/log/self/export   UserAuth         ExportUserLogs
  // Both are gated by LogSetting.UserExportEnabled for non-admins and bounded
  // by MaxRangeDays. Streamed, so the response is NDJSON rather than one blob.
  const isSelfExport = path === '/api/log/self/export' || path === '/api/log/self/export/';
  const isAdminExport = path === '/api/log/export' || path === '/api/log/export/';
  if (isSelfExport || isAdminExport) {
    if (request.method !== 'GET') return fail('not found', 404);
    if (isAdminExport) {
      const adminDenied = await requirePermission(env, user, 'log:read');
      if (adminDenied) return adminDenied;
    } else if (!exportAllowed({ role: user.role, userExportEnabled: logExportUserEnabled(env) })) {
      return fail('日志导出功能未开启', 403);
    }
    return streamLogExport(request, env, url, user, { self: isSelfExport });
  }

  // ---- administrator views (upstream AdminAuth) ----
  const denied = await requirePermission(env, user, 'log:read');
  if (denied) return denied;

  if ((path === '/api/log/' || path === '/api/log' || path === '/api/log/search') && request.method === 'GET') {
    const range = limitTimeRange({
      start: q.get('start_timestamp'), end: q.get('end_timestamp'), enforce: false,
    });
    const data = await db.listAllLogs(env.DB, {
      page: paging.page, page_size: paging.page_size,
      type: q.get('type'), username: q.get('username'), user_id: q.get('user_id'),
      model_name: q.get('model_name'), token_name: q.get('token_name'),
      group: q.get('group'), channel: q.get('channel'), request_id: q.get('request_id'),
      start_ts: range.start, end_ts: range.end,
    });
    return ok({ page: paging.page, page_size: paging.page_size, total: data.total, items: data.items.map(logView) });
  }

  // Upstream GET /api/log/stat -> model.SumUsedQuota across all users.
  if ((path === '/api/log/stat' || path === '/api/log/stat/') && request.method === 'GET') {
    const data = await db.sumLogUsage(env.DB, {
      username: q.get('username'), user_id: q.get('user_id'),
      start_ts: q.get('start_timestamp'), end_ts: q.get('end_timestamp'),
      model_name: q.get('model_name'), token_name: q.get('token_name'),
      group: q.get('group'), channel: q.get('channel'), request_id: q.get('request_id'),
    });
    return ok(data);
  }

  // Upstream log retention lives in a system task (CountOldLog +
  // DeleteOldLogBatch). Workers have no scheduler, so the same semantics are
  // exposed as an admin endpoint with an explicit target and a per-request
  // batch budget; a cron/operator can call it repeatedly.
  if (path === '/api/log/cleanup/preview' && request.method === 'GET') {
    const resolved = resolveCleanupTarget({
      target_timestamp: q.get('target_timestamp'), retention_days: q.get('retention_days'),
    });
    if (resolved.error) return fail(resolved.error);
    const count = await db.countLogsBefore(env.DB, resolved.target);
    return ok({ target_timestamp: resolved.target, retention_days: resolved.retention_days ?? 0, count });
  }

  if ((path === '/api/log/cleanup' || path === '/api/log/cleanup/') && request.method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const resolved = resolveCleanupTarget({
      target_timestamp: body.target_timestamp, retention_days: body.retention_days,
    });
    if (resolved.error) return fail(resolved.error);
    const batchSize = normalizeBatchSize(body.batch_size);
    let deleted = 0;
    let batches = 0;
    while (batches < MAX_CLEANUP_BATCHES) {
      const n = await db.deleteLogsBefore(env.DB, resolved.target, batchSize);
      deleted += n;
      batches++;
      if (n < batchSize) break;
    }
    const remaining = await db.countLogsBefore(env.DB, resolved.target);
    await db.addAdminAudit(env.DB, {
      operator_id: user.id, operator_role: user.role, action: 'log_cleanup', target_id: null,
      detail: `target=${resolved.target} retention_days=${resolved.retention_days ?? 0} deleted=${deleted} remaining=${remaining}`,
    });
    return ok({
      target_timestamp: resolved.target, deleted, remaining, batches, done: remaining === 0,
    }, '日志清理完成');
  }

  return fail('not found', 404);
}

// Stream a bounded, keyset-paginated NDJSON export. Every row is flushed to the
// client immediately; D1 is queried one page at a time so memory stays flat even
// when the export is capped at MAX_EXPORT_ROWS. The lock is released on stream
// close *and* on client abort (cancel), never on an untrusted timer alone.
async function streamLogExport(request, env, url, user, { self = false } = {}) {
  const q = url.searchParams;
  const maxRangeDays = logExportMaxRangeDays(env);
  const range = resolveExportRange({
    start: q.get('start_timestamp'), end: q.get('end_timestamp'),
    now: nowSec(), maxRangeDays,
  });
  if (range.error) return fail(range.error);

  const filters = normalizeLogFilters({
    type: q.get('type'), user_id: q.get('user_id'), username: q.get('username'),
    model_name: q.get('model_name'), token_name: q.get('token_name'),
    group: q.get('group'), channel: q.get('channel'), request_id: q.get('request_id'),
  });
  filters.start_ts = range.start;
  filters.end_ts = range.end;
  const scopeUserId = self ? user.id : 0;

  const lock = await db.acquireLogExportLock(env.DB, user.id, EXPORT_LOCK_TTL);
  if (!lock.ok) return fail('已有导出任务正在进行，请稍后重试', 429);

  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    try {
      await db.releaseLogExportLock(env.DB, user.id, lock.token);
    } catch (e) {
      // The TTL reclaims it; failing the export here would be worse.
      console.error('log export lock release failed', e);
    }
  };

  const encoder = new TextEncoder();
  let lastId = 0;
  let count = 0;
  let truncated = false;
  let pages = 0;

  const body = new ReadableStream({
    async start(controller) {
      try {
        while (pages < MAX_EXPORT_PAGES && !truncated) {
          const rows = await db.exportLogsPage(env.DB, filters, {
            userId: scopeUserId, lastId, limit: EXPORT_PAGE_SIZE,
          });
          pages++;
          for (const row of rows) {
            if (count >= MAX_EXPORT_ROWS) { truncated = true; break; }
            controller.enqueue(encoder.encode(exportLine(row)));
            count++;
          }
          if (truncated) break;
          if (rows.length < EXPORT_PAGE_SIZE) break;
          lastId = nextPageCursor(rows, lastId);
          if (!lastId) break;
          if (pages >= MAX_EXPORT_PAGES) truncated = true;
        }
        controller.enqueue(encoder.encode(exportTrailer({ count, truncated })));
      } catch (e) {
        // Status/headers are already on the wire: report in-band, otherwise the
        // client cannot tell a failed export from a short one.
        console.error('log export failed', e);
        try {
          controller.enqueue(encoder.encode(exportTrailer({
            count, truncated: true, error: '日志导出中断',
          })));
        } catch {}
      } finally {
        await release();
        try { controller.close(); } catch {}
      }
    },
    async cancel() {
      await release();
    },
  });

  const headers = corsHeaders(request);
  headers['content-type'] = NDJSON_CONTENT_TYPE;
  headers['cache-control'] = 'no-store';
  headers['x-content-type-options'] = 'nosniff';
  headers['content-disposition'] =
    `attachment; filename="logs-${self ? 'self' : 'all'}-${timestamp14()}.ndjson"`;
  return new Response(body, { status: 200, headers });
}

// ---------------- dashboard usage data (iteration 25) ----------------
// Upstream router/api-router.go:
//   GET /api/data/         AdminAuth  GetAllQuotaDates        (model + hour)
//   GET /api/data/users    AdminAuth  GetQuotaDatesByUser     (user + hour)
//   GET /api/data/self     UserAuth   GetUserQuotaDates       (own data)
//   GET /api/data/flow     AdminAuth  GetAllFlowQuotaDates    (token/group/model/channel)
//   GET /api/data/flow/self UserAuth  GetUserFlowQuotaDates   (own flow)
// GAP-056: all five read the cron-materialised hourly quota_data replica for
// sealed UTC hours and compute the open hour live from logs (no dashboard
// staleness). QUOTA_PREAGG_ENABLED=false falls back to the write-time
// quota_data path. Range/row limits are CF guard rails; defaults match upstream.
async function handleData(request, env, path, url) {
  if (request.method !== 'GET') return fail('not found', 404);
  const base = path.replace(/\/+$/, '');
  const route = base === '/api/data' ? '' : base.slice('/api/data'.length);
  const known = ['', '/users', '/self', '/flow', '/flow/self'];
  if (!known.includes(route)) return fail('not found', 404);

  const isSelf = route === '/self' || route === '/flow/self';
  const user = await currentUser(request, env);
  if (isSelf) {
    if (!user) return fail('unauthorized', 401);
  } else {
    const denied = await requirePermission(env, user, 'data:read');
    if (denied) return denied;
  }

  const q = url.searchParams;
  const range = usageData.resolveDataRange({
    start_timestamp: q.get('start_timestamp'),
    end_timestamp: q.get('end_timestamp'),
    max_range_days: usageData.normalizeMaxRangeDays(env.DATA_MAX_RANGE_DAYS),
  });
  if (range.error) return fail(range.error);
  const opts = { start_ts: range.start, end_ts: range.end };

  if (route === '/flow' || route === '/flow/self') {
    const rows = await quotaPreagg.quotaFlowData(env.DB, {
      ...opts,
      user_id: isSelf ? user.id : 0,
      username: isSelf ? '' : (q.get('username') || ''),
    }, env);
    return ok(usageData.sortFlowRows(usageData.normalizeFlowRows(rows)));
  }
  if (route === '/users') {
    const rows = await quotaPreagg.quotaDataByUser(env.DB, opts, env);
    return ok(usageData.sortQuotaRows(usageData.normalizeQuotaRows(rows)));
  }
  if (route === '/self') {
    const rows = await quotaPreagg.quotaDataByUserId(env.DB, { ...opts, user_id: user.id }, env);
    return ok(usageData.sortQuotaRows(usageData.normalizeQuotaRows(rows)));
  }
  const rows = quotaPreagg.preaggEnabled(env)
    ? await quotaPreagg.quotaDataByModel(env.DB, {
      ...opts, username: q.get('username') || '',
    }, env)
    : await quotaData.quotaDataByModel(env.DB, {
      ...opts, username: q.get('username') || '',
    });
  return ok(usageData.sortQuotaRows(usageData.normalizeQuotaRows(rows)));
}

// GET /api/data/consistency compares the pre-aggregation with a fresh
// recomputation over detail logs. POST with {rebuild:true} (or ?rebuild=1)
// rebuilds the affected UTC days atomically and returns the post-repair check.
async function handleDataConsistency(request, env, url) {
  const user = await currentUser(request, env);
  const denied = await requirePermission(env, user, 'data:read');
  if (denied) return denied;
  const range = usageData.resolveDataRange({
    start_timestamp: url.searchParams.get('start_timestamp'),
    end_timestamp: url.searchParams.get('end_timestamp'),
    max_range_days: usageData.normalizeMaxRangeDays(env.DATA_MAX_RANGE_DAYS),
  });
  if (range.error) return fail(range.error);
  const opts = { start_ts: range.start, end_ts: range.end };
  if (request.method === 'POST') {
    let body = {};
    try { body = await request.json(); } catch { /* empty body means check only */ }
    if (body?.rebuild !== true && url.searchParams.get('rebuild') !== '1') {
      return ok(await quotaData.quotaConsistency(env.DB, opts));
    }
    return ok(await quotaData.reconcileQuotaData(env.DB, opts));
  }
  if (request.method !== 'GET') return fail('not found', 404);
  return ok(await quotaData.quotaConsistency(env.DB, opts));
}

// GET /api/ops/metrics — admin view of the sampled operational counters.
// Flushing is synchronous here (an admin read, not a relay hot path) so the
// report includes samples collected by this isolate since the last cron tick.
async function handleOpsMetrics(request, env, url) {
  if (request.method !== 'GET') return fail('not found', 404);
  const user = await currentUser(request, env);
  const denied = await requirePermission(env, user, 'data:read');
  if (denied) return denied;
  await dataOpsMetrics.flushOpsMetrics(env.DB);
  const hours = perfMetrics.parsePerfHours(url.searchParams.get('hours'));
  const now = Math.floor(Date.now() / 1000);
  const end = now;
  const start = end - Math.min(hours, 24 * 30) * 3600;
  const data = await dataOpsMetrics.queryOpsMetrics(env.DB, { start_ts: start, end_ts: end, env });
  return ok(data);
}

// ---------------- GitHub OAuth (iteration 13) ----------------
// Upstream flow: frontend calls GET /api/oauth/state (optionally ?aff=CODE) to
// obtain a CSRF state, redirects the browser to GitHub, then GitHub redirects
// back to /oauth/callback which calls GET /api/oauth/github?code=&state=.
// The state is HMAC-signed (purpose-bound, 10-min TTL) so aff/redirect_uri
// survive the round-trip without a server-side session and cannot be forged.
function githubConfig(env) {
  const configured = !!(env.GITHUB_CLIENT_ID || env.GITHUB_OAUTH_CLIENT_ID);
  return {
    enabled: configured,
    clientId: env.GITHUB_CLIENT_ID || env.GITHUB_OAUTH_CLIENT_ID || '',
    clientSecret: env.GITHUB_CLIENT_SECRET || env.GITHUB_OAUTH_CLIENT_SECRET || '',
    // Token + API hosts are configurable so the backtest can inject a mock GitHub
    // without touching production defaults. Never set these in production vars.
    tokenUrl: env.GITHUB_TOKEN_URL || 'https://github.com/login/oauth/access_token',
    apiBase: (env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/$/, ''),
    mock: String(env.GITHUB_OAUTH_MOCK ?? '') === '1',
  };
}

// base64url decode helper (browser + worker have atob); used for mock code only.
function b64urlDecodeLocal(s) {
  let str = String(s).replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(out);
}

async function handleOAuth(request, env, path, url) {
  const cfg = githubConfig(env);

  // GET /api/oauth/state?aff=CODE&redirect_uri=... -> returns the raw signed
  // state string in `data` (matches upstream frontend: stateData.data).
  if (path === '/api/oauth/state') {
    if (!cfg.enabled) return ok('', 'GitHub OAuth 未配置');
    const aff = url.searchParams.get('aff') || '';
    const redirectUri = url.searchParams.get('redirect_uri') || '';
    const state = await signOAuthState({ aff, redirectUri }, secret(env));
    return ok(state);
  }

  // GET /api/oauth/github?code=&state= -> exchange, find-or-create, login.
  if (path === '/api/oauth/github') {
    if (!cfg.enabled) return fail('GitHub OAuth 未配置', 501);
    const code = url.searchParams.get('code') || '';
    const stateRaw = url.searchParams.get('state') || '';
    // Also accept redirect_uri from the callback so token exchange matches the
    // original authorize request; fall back to the value baked into state.
    const state = await verifyOAuthState(stateRaw, secret(env));
    if (!state) return fail('OAuth state 无效或已过期，请重新发起登录', 400);
    if (!code) return fail('缺少授权 code', 400);

    let identity;
    try {
      identity = await resolveGithubIdentity(code, state, cfg);
    } catch (e) {
      return fail('GitHub 授权失败：' + (e?.message || String(e)), 401);
    }
    if (!identity || !identity.id) return fail('无法获取 GitHub 用户信息', 401);

    const githubId = String(identity.id);
    const login = String(identity.login || ('github_' + githubId)).slice(0, 30);
    const email = String(identity.email || '').slice(0, 120);

    // find-or-create: github_id is authoritative; email links a pre-existing
    // local account; otherwise create a fresh one with the signup bonus.
    let user = await db.getUserByGithubId(env.DB, githubId);
    let created = false;
    if (!user && email) user = await db.getUserByEmail(env.DB, email);
    if (user) {
      if (!user.github_id) await db.linkGithubId(env.DB, user.id, githubId);
    } else {
      // Ensure a unique username like upstream (login + short suffix).
      let username = login;
      if (await db.getUserByUsername(env.DB, username)) {
        username = (login.slice(0, 22) + '_' + githubId.slice(-6)).slice(0, 30);
      }
      if (await db.getUserByUsername(env.DB, username)) username = username.slice(0, 24) + githubId;
      user = await db.createGithubUser(env.DB, {
        username, email, githubId, affCode: state.aff || '', quota: 500000,
      });
      created = true;
      // Invitation reward: mirror register — inviter gets aff_count/aff_quota.
      const affCode = state.aff || '';
      if (affCode) {
        const inviter = await env.DB.prepare('SELECT id FROM users WHERE aff_code = ?').bind(affCode).first();
        if (inviter && inviter.id !== user.id) {
          await db.updateUserQuota(env.DB, inviter.id, 100000, 0, 0);
          await env.DB.prepare('UPDATE users SET aff_count = aff_count + 1, aff_quota = aff_quota + 100000, aff_history_quota = aff_history_quota + 100000 WHERE id = ?').bind(inviter.id).run();
          await hotpath.invalidateUserForDB(env.DB, inviter.id);
        }
      }
    }
    if (user.status !== 1) return fail('账号已被禁用', 403);

    const token = await signSession(user.id, secret(env));
    return attachCookie(ok(
      { id: user.id, username: user.username, created: created ? 1 : 0 },
      created ? '注册并登录成功' : '登录成功'
    ), token);
  }

  return fail('not found', 404);
}

// Resolve a GitHub identity from an authorization code. Production exchanges the
// code at GitHub then fetches /user and /user/emails. Test mode (GITHUB_OAUTH_MOCK)
// decodes `mock:<base64url(json)>` so the full flow is backtestable offline.
async function resolveGithubIdentity(code, state, cfg) {
  if (cfg.mock && code.startsWith('mock:')) {
    const payload = JSON.parse(b64urlDecodeLocal(code.slice(5)));
    if (!payload || !payload.id) throw new Error('mock identity 缺少 id');
    return { id: payload.id, login: payload.login || 'ghuser', email: payload.email || '' };
  }
  if (!cfg.clientSecret) {
    throw new Error('服务端未配置 GITHUB_CLIENT_SECRET');
  }
  const redirectUri = state.redirect_uri || '';
  // 1) exchange code -> access_token
  const tr = await fetch(cfg.tokenUrl, {
    method: 'POST',
    headers: { 'accept': 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({
      client_id: cfg.clientId, client_secret: cfg.clientSecret, code,
      ...(redirectUri ? { redirect_uri: redirectUri } : {}),
    }),
  });
  const tdata = await tr.json().catch(() => ({}));
  const accessToken = tdata.access_token;
  if (!accessToken) throw new Error(tdata.error_description || tdata.error || '换取 access_token 失败');

  const ghHeaders = {
    'authorization': `Bearer ${accessToken}`,
    'accept': 'application/vnd.github+json',
    'user-agent': 'newapi-cloudflare',
    'x-github-api-version': '2022-11-28',
  };
  // 2) fetch profile
  const ur = await fetch(cfg.apiBase + '/user', { headers: ghHeaders });
  if (!ur.ok) throw new Error('获取 GitHub 用户失败 (' + ur.status + ')');
  const profile = await ur.json();
  let email = String(profile.email || '');
  // 3) primary verified email if profile email is private/empty
  if (!email) {
    const er = await fetch(cfg.apiBase + '/user/emails', { headers: ghHeaders });
    if (er.ok) {
      const emails = await er.json();
      const primary = (emails || []).find((e) => e.primary && e.verified) || (emails || []).find((e) => e.verified);
      email = primary?.email || '';
    }
  }
  return { id: profile.id, login: profile.login, email };
}

// ---------------- email verification + password recovery (iteration 15) ----------------
// Mirrors upstream controller/verification.go and api/user/reset recovery flow.
// Codes are one-time SHA-256-hashed records in D1; delivery is via a generic
// MAIL_WEBHOOK_URL. EMAIL_MOCK=1 echoes the plaintext code so the offline
// backtest can drive the full flow (pattern from iteration 14's OAuth mock).
function emailVerifyEnabled(env) {
  // Upstream PasswordRegisterVerifyEnabled. Also implied by a configured
  // mail webhook. Off by default → legacy open registration (zero regression).
  return String(env.EMAIL_VERIFY_ENABLED || '') === 'true' || !!env.MAIL_WEBHOOK_URL;
}
function emailConfig(env) {
  let ttl = Number(env.EMAIL_CODE_TTL ?? 600);
  if (!Number.isFinite(ttl) || ttl < 1 || ttl > 86400) ttl = 600;
  return { ttl, mock: String(env.EMAIL_MOCK || '') === '1' };
}
// Mock-only TTL override so the backtest can deterministically test expiry.
function mockTtl(url, cfg, fallback) {
  if (cfg.mock && url.searchParams.has('ttl')) {
    const t = Number(url.searchParams.get('ttl'));
    if (Number.isFinite(t) && t >= -3600 && t <= 86400) return t;
  }
  return fallback;
}

async function handleVerification(request, env, url) {
  if (request.method !== 'GET') return fail('method not allowed', 405);
  const email = normalizeEmail(url.searchParams.get('email') || '');
  if (!validEmail(email)) return fail('请输入有效的邮箱地址');
  // GAP-028a: verification-code mailing is a critical operation.
  const critical = await userCriticalGate(request, env, 'email-verification', email);
  if (critical?.denied) return critical.denied;
  // GAP-028: upstream EmailVerificationRateLimit (KV fixed window, no
  // verification_codes COUNT scan). Legacy 10/60s defaults keep the existing
  // acceptance baseline; env overrides select upstream's 2/30s numbers.
  const limited = await takeEmailVerificationLimit(env, request, email);
  if (limited.denied) return limited.denied;
  const cfg = emailConfig(env);
  const code = randomCode(6);
  const ttl = mockTtl(url, cfg, cfg.ttl);
  await db.createVerificationCode(env.DB, {
    email, codeHash: await sha256Hex(code), purpose: 'register', expiresAt: nowSec() + ttl,
  });
  await deliverCode(env, { to: email, code, purpose: 'register', ttl });
  const data = { email, expires_in: ttl };
  if (cfg.mock) data.code = code;
  return ok(data, '验证码已发送');
}

async function handleResetPassword(request, env, url) {
  if (request.method !== 'GET') return fail('method not allowed', 405);
  const email = normalizeEmail(url.searchParams.get('email') || '');
  if (!validEmail(email)) return fail('请输入有效的邮箱地址');
  // GAP-028a: reset-link mailing is a critical operation.
  const critical = await userCriticalGate(request, env, 'password-reset-request', email);
  if (critical?.denied) return critical.denied;
  // Same EV budget as /api/verification: one mailbox cannot be flooded by
  // alternating between the two mailing endpoints.
  const limited = await takeEmailVerificationLimit(env, request, email);
  if (limited.denied) return limited.denied;
  const cfg = emailConfig(env);
  const ttl = mockTtl(url, cfg, cfg.ttl);
  // Anti-enumeration: only issue a token for a registered address, but always
  // answer success so the endpoint cannot be used to probe registered emails.
  const user = await db.getUserByEmail(env.DB, email);
  let token = '';
  if (user && accountAlive(user)) {
    token = resetToken();
    await db.createVerificationCode(env.DB, {
      email, codeHash: await sha256Hex(token), purpose: 'reset', expiresAt: nowSec() + ttl,
    });
    await deliverCode(env, { to: email, code: token, purpose: 'reset', ttl });
  }
  const data = { expires_in: ttl };
  // In mock mode echo the token ('' for unknown emails) for oracle verification.
  if (cfg.mock) data.token = token;
  return ok(data, '如果邮箱已注册，重置链接已发送');
}

// ---------------- admin: user groups & ratio config (iteration 10) ----------------
// Mirrors upstream controller/group.go:GetGroups, ratio_setting GroupRatio
// option, and service/group.go. All endpoints require an admin session.
//   GET  /api/group/            -> sorted list of group names
//   GET  /api/group/ratio       -> {group_ratio, group_group_ratio}
//   PUT  /api/group/ratio       -> update {group_ratio?, group_group_ratio?}
async function handleGroup(request, env, path, url) {
  const method = request.method;
  const viewer = await currentUser(request, env);
  if (!viewer) return fail('unauthorized', 401);
  const denied = await requirePermission(env, viewer, method === 'GET' ? 'group:read' : 'group:write');
  if (denied) return denied;

  // GAP-050 fix A: direct D1 read, see handlePricing above.
  const maps = await groups.getRatioMapsDirect(env.DB);

  if ((path === '/api/group/' || path === '/api/group') && method === 'GET') {
    return ok(groups.groupNames(maps.groupRatio));
  }
  if (path === '/api/group/ratio') {
    if (method === 'GET') {
      return ok({ group_ratio: maps.groupRatio, group_group_ratio: maps.groupGroupRatio });
    }
    if (method === 'PUT' || method === 'POST') {
      const body = await request.json().catch(() => ({}));
      let changed = [];
      if (body.group_ratio !== undefined) {
        const v = groups.validateRatioMap(body.group_ratio);
        if (!v.ok) return fail(v.error);
        await groups.setRatioMap(env.DB, 'group_ratio', v.value);
        changed.push('group_ratio');
      }
      if (body.group_group_ratio !== undefined) {
        const v = groups.validateGroupGroupRatio(body.group_group_ratio);
        if (!v.ok) return fail(v.error);
        await groups.setRatioMap(env.DB, 'group_group_ratio', v.value);
        changed.push('group_group_ratio');
      }
      if (!changed.length) return fail('没有可更新的倍率配置');
      await db.addAdminAudit(env.DB, {
        operator_id: viewer.id, operator_role: viewer.role,
        action: 'group_ratio.update', detail: `fields=${changed.join(',')}`,
      });
      const updated = await groups.getRatioMapsDirect(env.DB);
      return ok({ group_ratio: updated.groupRatio, group_group_ratio: updated.groupGroupRatio }, '分组倍率已更新');
    }
  }
  return fail('not found', 404);
}

// ---------------- admin: GAP-052 token auto groups ----------------
// Mirrors upstream setting/auto_group.go + controller/token.go's AutoGroups
// surface, but with typed D1-backed endpoints instead of generic options:
//   GET  /api/auto-groups/config              -> global switch/rules/whitelist
//   PUT  /api/auto-groups/config              -> validate + persist global config
//   GET  /api/auto-groups/token/:id           -> per-token override + effective plan
//   PUT  /api/auto-groups/token/:id           -> {enabled?, groups?, rules?,
//                                                 cross_group_retry?}
//   GET  /api/auto-groups/resolve?token_id=&model= -> explain a request plan
// All routes require an admin session; every write is audited.
async function handleAutoGroupsAdmin(request, env, path, url) {
  const viewer = await currentUser(request, env);
  if (!viewer) return fail('unauthorized', 401);
  // R2/GAP-024 A1 (ADD-KEEP): keep the legacy numeric-role gate and add the
  // catalog permission as a conjunction, mirroring handleGroup's group:read/
  // group:write mapping (:4515). Zero widening: role>=10 short-circuits the
  // permission check, plain users are still rejected by legacyAdminDenied, and
  // a non-admin policy holder is still blocked by the legacy gate first.
  const denied = legacyAdminDenied(viewer);
  if (denied) return denied;
  const method = request.method;
  const permDenied = await requirePermission(env, viewer, method === 'GET' ? 'group:read' : 'group:write');
  if (permDenied) return permDenied;
  const maps = await groups.getRatioMaps(env.DB);
  const usable = groups.usableGroups(viewer.group_name || 'default', maps);

  if (path === '/api/auto-groups/config') {
    if (method === 'GET') {
      const cfg = await tokenAutoGroups.loadGlobalConfig(env.DB, env.KV);
      return ok({
        ...cfg, max_token_auto_groups: cfg.max_count,
        usable_groups: Object.keys(usable),
      });
    }
    if (method === 'PUT') {
      const body = await request.json().catch(() => ({}));
      const saved = await tokenAutoGroups.saveGlobalConfig(env.DB, env.KV, body);
      if (!saved.ok) return fail(saved.error);
      await db.addAdminAudit(env.DB, {
        operator_id: viewer.id, operator_role: viewer.role,
        action: 'auto_groups.config.update',
        detail: `enabled=${saved.config.enabled} groups=${saved.config.groups.join(',')}`,
      });
      return ok(saved.config, '自动分组配置已更新');
    }
    return fail('method not allowed', 405);
  }

  const tokenMatch = /^\/api\/auto-groups\/token\/(\d+)\/?$/.exec(path);
  if (tokenMatch) {
    const id = Number(tokenMatch[1]);
    const row = await env.DB.prepare(
      'SELECT id, user_id, name, group_name, cross_group_retry FROM tokens WHERE id = ? AND deleted_at IS NULL'
    ).bind(id).first();
    if (!row) return fail('token not found', 404);
    if (method === 'GET') {
      const tokenConfig = await tokenAutoGroups.getTokenConfig(env.DB, id);
      const effective = await tokenAutoGroups.resolveAutoPlan({
        DB: env.DB, KV: env.KV, user: viewer, token: row, maps, usable,
        tokenConfig, fallbackGroup: row.group_name || viewer.group_name || 'default',
      });
      return ok({ token_id: id, name: row.name, config: tokenConfig, effective });
    }
    if (method === 'PUT') {
      const body = await request.json().catch(() => ({}));
      const saved = await tokenAutoGroups.setTokenConfig(env.DB, id, body);
      if (!saved.ok) return fail(saved.error);
      await db.addAdminAudit(env.DB, {
        operator_id: viewer.id, operator_role: viewer.role,
        action: 'auto_groups.token.update', target_id: id,
        detail: `token=${id} enabled=${saved.config.enabled} groups=${saved.config.groups.join(',')}`,
      });
      return ok({ token_id: id, config: saved.config }, '令牌自动分组已更新');
    }
    return fail('method not allowed', 405);
  }

  if (path === '/api/auto-groups/resolve' && method === 'GET') {
    const id = Number(url.searchParams.get('token_id') || 0);
    const row = id > 0 ? await env.DB.prepare(
      'SELECT id, user_id, name, group_name, cross_group_retry FROM tokens WHERE id = ? AND deleted_at IS NULL'
    ).bind(id).first() : null;
    if (!row) return fail('token not found', 404);
    const owner = await db.getUserById(env.DB, row.user_id, env.KV) || viewer;
    const ownerUsable = groups.usableGroups(owner.group_name || 'default', maps);
    const plan = await tokenAutoGroups.resolveAutoPlan({
      DB: env.DB, KV: env.KV, user: owner, token: row,
      model: url.searchParams.get('model') || '', maps, usable: ownerUsable,
      fallbackGroup: row.group_name || owner.group_name || 'default',
    });
    return ok(plan);
  }
  return fail('not found', 404);
}

// ---------------- admin: model pricing options (iteration 18) ----------------
// Mirrors upstream new-api's admin /api/option/ surface for the five ratio
// settings that drive billing. Deliberately allowlisted: this is NOT a generic
// system-settings endpoint, so unknown keys cannot overwrite unrelated options.
//   GET  /api/option/                 -> [{key, value}] effective maps (JSON strings)
//   PUT  /api/option/                 -> {key, value} update one map
//   GET  /api/option/model_pricing    -> effective pricing rows + defaults
//   POST /api/option/rest_model_ratio -> reset ModelRatio to catalog defaults

// GAP-038: upstream controller/option.go GetOptions does not echo the raw
// billing_mode / billing_expr rows. It rebuilds their effective maps (saved
// settings plus built-in expressions) and a CompletionRatioMeta snapshot from
// the ratio option keys. This build has no JS task-plugin built-ins, so only
// configured values are included; everything else is derived from the same
// admin pricing snapshot that /api/option/model_pricing already uses.
const COMPLETION_RATIO_META_KEYS = Object.freeze([
  'ModelPrice', 'ModelRatio', 'CompletionRatio', 'CacheRatio',
  'CreateCacheRatio', 'ImageRatio', 'AudioRatio', 'AudioCompletionRatio',
]);
function parseDisplayOptionMap(raw) {
  if (!raw) return {};
  let parsed = raw;
  try { if (typeof parsed === 'string') parsed = JSON.parse(parsed); } catch { return {}; }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}
function derivedOptionDisplayValues(effective, snapshot) {
  const billingMode = {};
  const billingExpr = {};
  for (const entry of snapshot?.entries || []) {
    const configured = entry.configured || {};
    const mode = configured[modelPricingAdmin.OPTION_BILLING_MODE];
    const expr = configured[modelPricingAdmin.OPTION_BILLING_EXPR];
    if (mode !== undefined) billingMode[entry.model_name] = mode;
    if (expr !== undefined) billingExpr[entry.model_name] = expr;
  }
  const names = new Set();
  for (const key of COMPLETION_RATIO_META_KEYS) {
    const map = parseDisplayOptionMap(effective[key] ?? snapshot?.options?.[key]);
    for (const name of Object.keys(map)) names.add(name);
  }
  // Ratio resolution shares the GAP-037 admin helper, so wrapped/calibrated
  // channels report exactly the same value as /api/option/model_pricing.
  const ratioMap = parseDisplayOptionMap(effective.CompletionRatio ?? snapshot?.options?.CompletionRatio);
  const meta = {};
  for (const name of [...names].sort()) {
    const info = modelPricingAdmin.resolveCompletionRatio(name, ratioMap[name]);
    const ratio = Number(info?.ratio);
    if (!Number.isFinite(ratio)) continue;
    meta[name] = { ratio, locked: !!info?.locked };
  }
  return {
    'billing_setting.billing_mode': JSON.stringify(billingMode),
    'billing_setting.billing_expr': JSON.stringify(billingExpr),
    CompletionRatioMeta: JSON.stringify(meta),
  };
}

async function handleOption(request, env, path, url) {
  const method = request.method;
  const viewer = await currentUser(request, env);
  if (!viewer) return fail('unauthorized', 401);
  const denied = await requirePermission(env, viewer, optionPermissionFor(method, path));
  if (denied) return denied;

  // GAP-013a: payment option endpoints are owned by src/billing (upstream
  // RootAuth). The admin gate above already ran, so a non-admin never reaches
  // `payment_compliance` even though the subsystem's own check is defensive.
  if (isOptionPath(path)) {
    const billed = await handleBilling(request, env, path, new URL(request.url));
    if (billed) return billed;
  }

  const base = path.replace(/\/$/, '');

  // GAP-038: the dedicated passkey-domain endpoint owns all three passkey
  // fields together (preview + removal confirmation). Its implementation
  // lives in src/auth/passkey_http.js and was not previously wired into the
  // router; only this option path is activated here.
  if (base === '/api/option/passkey/domains' && method === 'PUT' && isPasskeyRoute(method, base)) {
    const handled = await handlePasskeyRequest(request, env, new URL(request.url));
    // passkey_http.js returns a {status, headers, body} descriptor; the main
    // router needs a real Response.
    if (handled) return json(handled.body ?? {}, handled.status || 200, handled.headers || {});
  }

  // GAP-038: request policy + channel affinity cache. Both are upstream
  // RootAuth routes under /api/option and reuse the same compiled snapshot.
  if (base === '/api/option/request_policy' && method === 'GET') {
    const effective = await optionRegistry.loadEffectiveOptions(env.DB, env);
    const compiled = requestPolicy.buildRequestPolicy(effective);
    if (!compiled.ok) return fail(compiled.error);
    return ok({ options: compiled.options });
  }
  if (base === '/api/option/request_policy' && method === 'PATCH') {
    const body = await request.json().catch(() => ({}));
    const validated = requestPolicy.validateRequestPolicyPatch(body);
    if (!validated.ok) return fail(validated.error);
    const values = requestPolicy.toUpstreamOptionValues(validated.values);
    for (const [key, value] of Object.entries(values)) {
      await optionRegistry.setOption(env.DB, key, value);
    }
    await db.addAdminAudit(env.DB, {
      operator_id: viewer.id, operator_role: viewer.role,
      action: 'request_policy.update', detail: Object.keys(values).join(','),
    });
    const effective = await optionRegistry.loadEffectiveOptions(env.DB, env);
    const compiled = requestPolicy.buildRequestPolicy(effective);
    if (!compiled.ok) return fail(compiled.error);
    return ok({ options: compiled.options });
  }
  // GAP-051: configuration read/write is admin-only (the generic option
  // permission check above still applies). Cache view/clear is also an admin
  // operation: it exposes per-rule fingerprints and can perturb routing.
  if (base === '/api/option/channel_affinity'
    || base === '/api/option/channel_affinity_cache') {
    if (!channelAffinity.isAffinityAdmin(viewer)) return fail('需要管理员权限', 403);
  }
  if (base === '/api/option/channel_affinity' && (method === 'GET' || method === 'PATCH')) {
    if (method === 'GET') {
      const policy = await channelAffinity.loadAffinityPolicy(env.DB, env.KV);
      if (!policy.ok) return fail(policy.error);
      return ok(channelAffinity.affinityConfigSnapshot(policy));
    }
    const body = await request.json().catch(() => ({}));
    const result = await channelAffinity.applyAffinityConfig(env.DB, env.KV, body);
    if (!result.ok) return fail(result.error);
    await db.addAdminAudit(env.DB, {
      operator_id: viewer.id, operator_role: viewer.role,
      action: 'channel_affinity.update', detail: Object.keys(body || {}).join(','),
    });
    return ok(result.config, '渠道亲和配置已更新');
  }
  if (base === '/api/option/channel_affinity_cache' && method === 'GET') {
    const result = await channelAffinity.affinityCacheStats(env.DB, env.KV);
    if (!result.ok) return fail(result.error);
    return ok(result.stats);
  }
  if (base === '/api/option/channel_affinity_cache' && method === 'DELETE') {
    const url = new URL(request.url);
    const result = await channelAffinity.clearAffinityCache(env.DB, env.KV, {
      all: url.searchParams.get('all'),
      rule_name: url.searchParams.get('rule_name'),
    });
    if (!result.ok) {
      // Upstream controller/channel_affinity_cache.go uses this exact message
      // when neither `all=true` nor `rule_name` is supplied.
      const error = result.error === 'all=true or rule_name is required'
        ? 'Missing parameter rule_name, or use all=true to clear everything'
        : result.error;
      return fail(error, result.status);
    }
    await db.addAdminAudit(env.DB, {
      operator_id: viewer.id, operator_role: viewer.role,
      action: 'channel_affinity_cache.clear',
      detail: url.searchParams.get('all') === 'true' ? 'all' : (url.searchParams.get('rule_name') || ''),
    });
    return ok({ message: result.message, deleted: result.deleted });
  }

  if (base === '/api/option' && method === 'GET') {
    const [pricingCfg, rateCfg, keyAutoDisableCfg, effective] = await Promise.all([
      // GAP-050 fix A: direct D1 read, see handlePricing above.
      pricing.loadModelPricingDirect(env.DB),
      modelRateLimit.loadModelRateLimitConfig(env.DB, env),
      keyAutoDisable.loadKeyAutoDisableConfig(env.DB, env),
      optionRegistry.loadEffectiveOptions(env.DB, env),
    ]);
    // Existing subsystem-owned options keep their authoritative value.
    for (const key of pricing.PRICING_OPTION_KEYS) effective[key] = JSON.stringify(pricingCfg.maps[key]);
    for (const row of modelRateLimit.modelRateLimitOptionRows(rateCfg)) effective[row.key] = row.value;
    for (const row of keyAutoDisable.keyAutoDisableOptionRows(keyAutoDisableCfg)) effective[row.key] = row.value;
    // Request-policy keys are compiled from the same table, including the
    // namespaced channel-affinity / monitor settings absent from the old
    // three-key allowlist.
    const compiled = requestPolicy.buildRequestPolicy(effective);
    if (compiled.ok) {
      for (const row of requestPolicy.requestPolicyOptionRows(compiled.options)) effective[row.key] = row.value;
    }
    // Mirrors upstream's derived (non-stored) display values.
    effective.ResendKeyConfigured = String(!!(effective.ResendApiKey || '').trim());
    const pricingSnapshot = await modelPricingAdmin.getModelPricingSnapshot(env.DB);
    Object.assign(effective, derivedOptionDisplayValues(effective, pricingSnapshot));
    // GAP-037: public /api/ratio_config switch (upstream default false).
    const exposeRow = await env.DB.prepare("SELECT value FROM options WHERE key = 'ExposeRatioEnabled'").first();
    effective.ExposeRatioEnabled = String(exposeRow?.value === 'true' || exposeRow?.value === '1');
    return ok(optionRegistry.publicOptionRows(effective));
  }
  if (base === '/api/option/model_rate_limit' && method === 'GET') {
    const cfg = await modelRateLimit.loadModelRateLimitConfig(env.DB, env);
    return ok({
      ...cfg,
      defaults: modelRateLimit.defaultModelRateLimitConfig(),
      options: modelRateLimit.modelRateLimitOptionRows(cfg),
    });
  }
  if (base === '/api/option/model_pricing' && method === 'GET') {
    const names = url?.searchParams?.getAll('model') || [];
    const cfg = await pricing.loadModelPricingDirect(env.DB);
    const snapshot = await modelPricingAdmin.getModelPricingSnapshot(env.DB, names);
    return ok({
      ...snapshot,
      // Iteration 18 compatibility: the local admin page reads data as an array.
      data: pricing.pricingList(cfg),
      defaults: pricing.defaultPricingMaps(),
    });
  }
  if (base === '/api/option/model_pricing' && method === 'PATCH') {
    const body = await request.json().catch(() => null);
    if (!body || !Array.isArray(body.changes)) return fail('changes is required');
    try {
      const names = await modelPricingAdmin.updateModelPricing(env.DB, body.changes);
      await db.addAdminAudit(env.DB, {
        operator_id: viewer.id, operator_role: viewer.role,
        action: 'model.pricing.update', detail: `models=${names.join(',')}`.slice(0, 500),
      });
      return ok({ updated_models: names }, '模型定价已更新');
    } catch (e) {
      const status = e instanceof modelPricingAdmin.ModelPricingConflictError ? 409 : 400;
      return fail(String(e?.message || e), status);
    }
  }
  if (base === '/api/option/model_pricing/issues' && method === 'GET') {
    const issues = await modelPricingAdmin.getModelPricingIssues(
      env.DB, url?.searchParams?.get('plugin_key') || '',
    );
    return ok(issues);
  }
  if (base === '/api/option/model_pricing/convert' && method === 'POST') {
    const body = await request.json().catch(() => null);
    if (!body || !body.model_name || !body.pricing) return fail('model_name and pricing are required');
    try {
      return ok(await modelPricingAdmin.previewModelPricingConversion(env.DB, body.model_name, body.pricing));
    } catch (e) {
      return fail(String(e?.message || e));
    }
  }
  if (base === '/api/option/model_pricing/preview' && method === 'POST') {
    const body = await request.json().catch(() => null);
    if (!body || !body.model_name || !body.pricing) return fail('model_name and pricing are required');
    try {
      return ok(await modelPricingAdmin.previewModelPricing(env.DB, body.model_name, body.pricing));
    } catch (e) {
      return fail(String(e?.message || e));
    }
  }
  if (base === '/api/option/rest_model_ratio' && (method === 'POST' || method === 'PUT')) {
    await pricing.deletePricingOption(env.DB, pricing.OPTION_MODEL_RATIO);
    await db.addAdminAudit(env.DB, {
      operator_id: viewer.id, operator_role: viewer.role,
      action: 'model_ratio.reset', detail: pricing.OPTION_MODEL_RATIO,
    });
    const cfg = await pricing.loadModelPricingDirect(env.DB);
    return ok({ [pricing.OPTION_MODEL_RATIO]: cfg.maps[pricing.OPTION_MODEL_RATIO] }, '模型倍率已重置');
  }
  if (base === '/api/option' && (method === 'PUT' || method === 'POST')) {
    const body = await request.json().catch(() => ({}));
    const key = String(body.key || '').trim();
    if (key === 'ExposeRatioEnabled') {
      const raw = body.value;
      const value = raw === true || raw === 1 || raw === 'true' || raw === '1';
      await env.DB.prepare(
        "INSERT INTO options (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      ).bind('ExposeRatioEnabled', String(value)).run();
      await hotpath.invalidateOptionForDB(env.DB, 'ExposeRatioEnabled');
      await db.addAdminAudit(env.DB, {
        operator_id: viewer.id, operator_role: viewer.role,
        action: 'option.expose_ratio.update', detail: String(value),
      });
      return ok({ key, value: String(value) }, '倍率配置公开开关已更新');
    }
    if (key === 'grok') {
      let raw = body.value;
      if (typeof raw === 'string') {
        try { raw = JSON.parse(raw); } catch { return fail('grok 配置必须是 JSON 对象'); }
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('grok 配置必须是 JSON 对象');
      const amount = raw.violation_deduction_amount;
      if (amount !== undefined && (!Number.isFinite(Number(amount)) || Number(amount) < 0)) {
        return fail('violation_deduction_amount 必须为非负数');
      }
      const value = JSON.stringify({
        violation_deduction_enabled: raw.violation_deduction_enabled !== false,
        violation_deduction_amount: amount === undefined ? violationFee.DEFAULT_VIOLATION_DEDUCTION_AMOUNT : Number(amount),
      });
      await env.DB.prepare(
        "INSERT INTO options (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      ).bind('grok', value).run();
      await hotpath.invalidateOptionForDB(env.DB, 'grok');
      await db.addAdminAudit(env.DB, {
        operator_id: viewer.id, operator_role: viewer.role,
        action: 'option.grok.update', detail: value,
      });
      return ok({ key, value }, '违规扣费配置已更新');
    }
    const isRateLimitKey = modelRateLimit.MODEL_RATE_LIMIT_OPTION_KEYS.includes(key);
    const isKeyAutoDisableKey = keyAutoDisable.AUTO_DISABLE_KEY_OPTION_KEYS.includes(key);
    if (!isRateLimitKey && !isKeyAutoDisableKey && !pricing.PRICING_OPTION_KEYS.includes(key)
      && !optionRegistry.isKnownOptionKey(key)) {
      return fail(`不支持的配置项: ${key || '(empty)'}`);
    }
    // Iteration 39: opt-in per-key automatic disable (default off).
    if (isKeyAutoDisableKey) {
      const parsed = keyAutoDisable.parseKeyAutoDisableOption(key, body.value);
      if (!parsed.ok) return fail(parsed.error);
      await keyAutoDisable.setKeyAutoDisableOption(env.DB, parsed.value);
      await db.addAdminAudit(env.DB, {
        operator_id: viewer.id, operator_role: viewer.role,
        action: 'channel_multi_key_auto_disable.update', detail: `${key}=${parsed.value}`,
      });
      return ok({
        key,
        value: keyAutoDisable.keyAutoDisableOptionValue({ enabled: parsed.value }),
      }, '密钥自动禁用配置已更新');
    }
    // Iteration 22: model request rate limiting shares the upstream option
    // surface. Validate strict types/bounds before persisting so a bad admin
    // value can never turn every relay request into a 429 (or a D1 overflow).
    if (isRateLimitKey) {
      const parsed = modelRateLimit.parseModelRateLimitOption(key, body.value);
      if (!parsed.ok) return fail(parsed.error);
      await modelRateLimit.setModelRateLimitOption(env.DB, key, parsed.value);
      await db.addAdminAudit(env.DB, {
        operator_id: viewer.id, operator_role: viewer.role,
        action: 'model_rate_limit.update', detail: key,
      });
      const cfg = await modelRateLimit.loadModelRateLimitConfig(env.DB, env);
      return ok(
        { key, value: modelRateLimit.modelRateLimitOptionValue(key, cfg) },
        '请求限流配置已更新'
      );
    }
    // GAP-038: passkey fields route through the same domain validator as the
    // dedicated endpoint (including its removal-confirmation handshake).
    if (optionPasskeyWrite.isPasskeyOptionKey(key)) {
      const updated = await optionPasskeyWrite.updatePasskeyOptionFromRoot(
        env.DB, env, key, body.value, body.confirmation || body.removal_confirmation || ''
      );
      if (!updated.ok) return fail(updated.error);
      await db.addAdminAudit(env.DB, {
        operator_id: viewer.id, operator_role: viewer.role,
        action: 'passkey_domains.update', detail: `${key}=${updated.value}`,
      });
      return ok({ key, value: updated.value, change: updated.change });
    }
    // GAP-038: request-policy keys (RetryTimes, status ranges, channel
    // affinity and monitor settings) are validated by the compiled snapshot
    // before they can affect channel selection.
    if (requestPolicy.isRequestPolicyOption(key)) {
      const validated = requestPolicy.validateRequestPolicyPatch({ options: { [key]: body.value } });
      if (!validated.ok) return fail(validated.error);
      const values = requestPolicy.toUpstreamOptionValues(validated.values);
      for (const [policyKey, policyValue] of Object.entries(values)) {
        await optionRegistry.setOption(env.DB, policyKey, policyValue);
      }
      await db.addAdminAudit(env.DB, {
        operator_id: viewer.id, operator_role: viewer.role,
        action: 'request_policy.update', detail: `${key}=${values[key] ?? Object.values(values)[0]}`,
      });
      const effective = await optionRegistry.loadEffectiveOptions(env.DB, env);
      const compiled = requestPolicy.buildRequestPolicy(effective);
      return ok({ key, value: Object.values(values)[0], options: compiled.ok ? compiled.options : {} });
    }
    // Pricing maps keep their original response object for existing admins.
    if (pricing.PRICING_OPTION_KEYS.includes(key)) {
      const parsedPricing = pricing.parsePricingValue(key, body.value);
      if (!parsedPricing.ok) return fail(parsedPricing.error);
      await pricing.setPricingOption(env.DB, key, parsedPricing.value);
      await db.addAdminAudit(env.DB, {
        operator_id: viewer.id, operator_role: viewer.role,
        action: 'model_ratio.update',
        detail: `${key} models=${Object.keys(parsedPricing.value).length}`,
      });
      const cfg = await pricing.loadModelPricingDirect(env.DB);
      return ok({ key, value: cfg.maps[key] }, '模型价格配置已更新');
    }
    // GAP-038: every remaining upstream key. Request-limit and per-key
    // auto-disable were handled above; their validation/response shape stays
    // unchanged. Sensitive values are never echoed by GET.
    const parsed = optionRegistry.validateOptionWrite(key, body.value);
    if (!parsed.ok) return fail(parsed.error);
    await optionRegistry.setOption(env.DB, key, parsed.value);
    await db.addAdminAudit(env.DB, {
      operator_id: viewer.id, operator_role: viewer.role,
      action: 'option.update', detail: `${key}=${parsed.value}`,
    });
    return ok({ key, value: parsed.value }, '配置已更新');
  }
  return fail('not found', 404);
}

// ---------------- GAP-037: ratio config + upstream ratio sync ----------------
async function allChannels(DB) {
  const out = [];
  for (let page = 1; page <= 20; page++) {
    const batch = await db.listChannels(DB, { page, page_size: 100 });
    out.push(...(batch.items || []));
    if (out.length >= Number(batch.total || 0) || !(batch.items || []).length) break;
  }
  return out;
}

async function handleRatioConfig(request, env) {
  if (request.method !== 'GET') return fail('not found', 404);
  if (!(await ratioSync.readExposeRatioEnabled(env.DB))) {
    return fail('The ratio config API is not enabled', 403);
  }
  const cfg = await pricing.loadModelPricing(env.DB, env.KV);
  return json({
    success: true,
    message: '',
    data: ratioSync.exposedRatioConfigData(cfg.maps),
  }, 200, corsHeaders(request));
}

async function handleMissingModels(request, env) {
  if (request.method !== 'GET') return fail('not found', 404);
  const viewer = await currentUser(request, env);
  if (!viewer) return fail('unauthorized', 401);
  const denied = await requirePermission(env, viewer, 'channel:read');
  if (denied) return denied;
  const channels = await allChannels(env.DB);
  const enabled = channels.filter((c) => Number(c.status) === 1);
  const cfg = await pricing.loadModelPricing(env.DB, env.KV);
  const known = modelPricingAdmin.knownPricingNames(cfg.maps);
  return ok(modelPricingAdmin.findMissingModels(enabled.map((c) => c.models), known));
}

// ---- GAP-040 · install, public content, rankings and perf metrics ----

async function readRawOption(DB, key) {
  try {
    const row = await DB.prepare('SELECT value FROM options WHERE key = ?').bind(key).first();
    return row && row.value !== undefined && row.value !== null ? String(row.value) : '';
  } catch {
    return '';
  }
}

async function handleSetup(request, env) {
  const method = request.method;
  if (method === 'GET') {
    await setupSecurity.ensureSetupSchema(env.DB);
    const state = await setupSecurity.readSetupState(env.DB);
    return json({ success: true, data: setupSecurity.setupStatusPayload(state) });
  }
  if (method !== 'POST') return fail('not found', 404);
  let body;
  try {
    body = await request.json();
  } catch {
    return fail(setupSecurity.MESSAGES.invalidParameters);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return fail(setupSecurity.MESSAGES.invalidParameters);
  }
  const result = await setupSecurity.initializeSystem(env.DB, body, { hashPassword });
  if (!result.ok) return fail(result.message);
  return json({ success: true, message: result.message });
}

// GAP-008: root-only task-plugin management, first batch only. Returning
// null for an unknown shape lets the normal 404/fallthrough handle it.
function gap008Deferred(request, feature) {
  return json({
    success: false,
    error: `${feature} is deferred to a later GAP-008 batch`,
    deferred: true,
  }, 501, corsHeaders(request));
}

async function handlePluginRegistryGap008(request, env, path, url, { currentUser: currentUserFn } = {}) {
  const user = await currentUserFn(request, env);
  const denied = requireRoot(user);
  if (denied) return denied;
  const method = String(request.method || 'GET').toUpperCase();
  await ensurePluginSchema(env.DB).catch(() => {});
  await ensurePluginManagementSchema(env.DB).catch(() => {});
  const clean = String(path || '').replace(/\/+$/, '') || '/';
  const audit = (action, detail = '', targetId = null) => db.addAdminAudit(env.DB, {
    operator_id: user?.id || 0, operator_role: user?.role || 0, action,
    target_id: targetId, detail: String(detail).slice(0, 500),
  }).catch(() => {});
  const segments = clean.split('/').filter(Boolean);
  // segments: ['api','plugin','task', ...] / ['api','task_plugin_options'] / ...
  const respond = (data, status = 200) => json({ success: true, data }, status, corsHeaders(request));
  const bodyOf = async () => {
    const contentType = String(request.headers.get('content-type') || '');
    if (contentType.includes('multipart/form-data')) {
      try {
        const form = await request.formData();
        const out = {};
        for (const [name, value] of form.entries()) {
          if (typeof value === 'string') {
            if (name === 'metadata') Object.assign(out, JSON.parse(value));
            else out[name] = value;
          } else if (typeof value?.arrayBuffer === 'function') {
            const file = { bytes: new Uint8Array(await value.arrayBuffer()), filename: value.name || '', content_type: value.type || '' };
            if (name === 'icon') out.icon = file;
            else { out.package_bytes = file; out.filename = file.filename; out.content_type = file.content_type; }
          }
        }
        return out;
      } catch (e) {
        throw Object.assign(new Error(`invalid multipart body: ${e.message}`), { status: 400 });
      }
    }
    try {
      const raw = await request.text();
      return raw ? JSON.parse(raw) : {};
    } catch (e) {
      throw Object.assign(new Error(`invalid JSON body: ${e.message}`), { status: 400 });
    }
  };
  const uploadPayload = (body) => ({
    ...body,
    ...(body.source_sha256 === undefined && body.sourceSha256 ? { source_sha256: body.sourceSha256 } : {}),
    // Upstream's marketplace-install client sends camelCase; the storage and
    // registered-source guard use the snake_case column name. Without this
    // mapping the origin degrades to `local` and an unregistered marketplace
    // URL is silently accepted.
    ...(body.marketplace_index_url === undefined && body.marketplaceIndexUrl
      ? { marketplace_index_url: body.marketplaceIndexUrl } : {}),
    ...(body.package_bytes?.bytes ? { package_bytes: body.package_bytes.bytes } : {}),
    ...(body.icon?.bytes ? { icon: { bytes: body.icon.bytes, mediaType: body.icon.content_type || 'image/png' } } : {}),
  });
  const iconResponse = (asset) => new Response(asset.bytes, {
    status: 200,
    headers: {
      'content-type': asset.mediaType,
      'cache-control': 'private, max-age=3600',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      ...(asset.default ? { 'x-plugin-icon-default': '1' } : {}),
    },
  });
  const wrap = async (fn) => {
    try { return await fn(); } catch (e) {
      return json({ success: false, error: String(e.message || e), code: e.code || null },
        Number(e.status) || 500, corsHeaders(request));
    }
  };

  // Marketplace is a local index of what is actually installed here; no
  // upstream data is invented when no remote source has been registered.
  // GET is the derived index; POST/PUT install or update a release into it
  // (the same declarative upload as /api/plugin/task, so the registered-source
  // guard and sha256 re-verification still apply).
  if (clean === '/api/plugin/marketplace' || clean === '/api/plugin/task/marketplace') {
    if (method === 'GET') return wrap(async () => respond(await localMarketplaceIndex(env.DB)));
    if (method === 'POST' || method === 'PUT') {
      return wrap(async () => {
        const result = await uploadPlugin(env.DB, env.KV, uploadPayload(await bodyOf()));
        await audit('plugin.marketplace.install', `${result.key}@${result.version}`);
        return respond(result, 201);
      });
    }
    return json({ success: false, error: 'method not allowed' }, 405, {
      ...corsHeaders(request), allow: 'GET, POST, PUT',
    });
  }
  // Marketplace sources are the same rows as /api/plugin/sources, so the alias
  // exposes the same write surface (register / remove). Upstream's dashboard
  // removes a source with a plain delete; leaving that 501 while the twin path
  // works is the last hole in the marketplace write surface.
  const MARKET_SOURCES = '/api/plugin/task/marketplace/sources';
  const removeSource = async (id) => {
    const removed = await removePluginSource(env.DB, id);
    await audit('plugin.source.delete', String(id), removed.id);
    return respond(removed);
  };
  if (clean === MARKET_SOURCES) {
    if (method === 'GET') return wrap(async () => respond(await listPluginSources(env.DB)));
    if (method === 'PUT' || method === 'POST') {
      return wrap(async () => {
        const body = await bodyOf();
        const sources = Array.isArray(body) ? body : (Array.isArray(body.sources) ? body.sources : [body]);
        const saved = [];
        for (const source of sources) saved.push(await registerPluginSource(env.DB, source));
        await audit('plugin.source.update', saved.map((s) => s.index_url).join(','));
        return respond(saved);
      });
    }
    if (method === 'DELETE') {
      const id = String(url?.searchParams?.get('id') || '');
      if (!id) return json({ success: false, error: 'source id is required' }, 400, corsHeaders(request));
      return wrap(() => removeSource(id));
    }
    return json({ success: false, error: 'method not allowed' }, 405, {
      ...corsHeaders(request), allow: 'GET, POST, PUT, DELETE',
    });
  }
  if (clean.startsWith(`${MARKET_SOURCES}/`)) {
    const rest = clean.slice(MARKET_SOURCES.length + 1);
    if (rest && !rest.includes('/') && method === 'DELETE') return wrap(() => removeSource(rest));
    return gap008Deferred(request, 'marketplace source route');
  }
  if (clean === '/api/plugin/sources') {
    if (method === 'GET') return wrap(async () => respond(await listPluginSources(env.DB)));
    if (method === 'POST' || method === 'PUT') {
      return wrap(async () => {
        const saved = await registerPluginSource(env.DB, await bodyOf());
        await audit('plugin.source.upsert', saved.index_url, saved.id);
        return respond(saved);
      });
    }
    return gap008Deferred(request, 'plugin source method');
  }
  if (clean.startsWith('/api/plugin/sources/')) {
    const sourceParts = clean.split('/').slice(4);
    if (!sourceParts[0]) return null;
    if (method === 'DELETE' && sourceParts.length === 1) {
      return wrap(async () => {
        const removed = await removePluginSource(env.DB, sourceParts[0]);
        await audit('plugin.source.delete', sourceParts[0], removed.id);
        return respond(removed);
      });
    }
    if (method === 'POST' && sourceParts[1] === 'import') {
      return wrap(async () => {
        const result = await importPluginSource(env.DB, env.KV, sourceParts[0]);
        await audit('plugin.source.import', sourceParts[0]);
        return respond(result);
      });
    }
    return gap008Deferred(request, 'plugin source route');
  }

  if (clean === '/api/task_plugin_options') {
    if (method !== 'GET') return gap008Deferred(request, 'task_plugin_options writes');
    return wrap(async () => respond(await taskPluginOptions(env.DB)));
  }
  if (clean === '/api/request_plugin/instances') {
    if (method === 'GET') {
      // Upstream returns {instances}; the part-1 preview array was never a
      // stable contract (its unit test only asserted the status code).
      return wrap(async () => respond({ instances: await loadInstances(env.DB) }));
    }
    if (method === 'PUT') {
      return wrap(async () => {
        const body = await bodyOf();
        const items = Array.isArray(body) ? body : (Array.isArray(body.instances) ? body.instances : []);
        const saved = await writeInstances(env.DB, items);
        await audit('request_plugin.instances.replace', `${saved.length} instances`);
        return respond({ instances: saved });
      });
    }
    if (method === 'POST') {
      return wrap(async () => {
        const result = await createInstance(env.DB, await bodyOf());
        await audit('request_plugin.instance.create', result.instance.name, result.instance.id);
        return respond(result);
      });
    }
    return gap008Deferred(request, 'request_plugin instance method');
  }
  if (clean.startsWith('/api/request_plugin/instances/')) {
    const parts = clean.split('/').slice(4);
    const id = parts[0];
    if (!id) return null;
    if (parts.length === 2 && (parts[1] === 'enable' || parts[1] === 'disable') && method === 'POST') {
      return wrap(async () => {
        const result = await setInstanceEnabled(env.DB, id, parts[1] === 'enable');
        await audit(`request_plugin.instance.${parts[1]}`, id, id);
        return respond(result);
      });
    }
    if (parts.length === 1 && (method === 'PUT' || method === 'PATCH')) {
      return wrap(async () => {
        const result = await replaceInstance(env.DB, id, await bodyOf(), { patch: method === 'PATCH' });
        await audit('request_plugin.instance.update', id, id);
        return respond(result);
      });
    }
    if (parts.length === 1 && method === 'DELETE') {
      return wrap(async () => {
        const result = await deleteInstance(env.DB, id);
        await audit('request_plugin.instance.delete', id, id);
        return respond(result);
      });
    }
    return gap008Deferred(request, 'request_plugin instance route');
  }
  if (clean === '/api/request_plugin/dry_run') {
    if (method !== 'POST') return gap008Deferred(request, 'request_plugin dry_run');
    return wrap(async () => {
      const body = await bodyOf();
      const key = String(body.key || body.plugin || body.plugin_key || '');
      if (!key) throw Object.assign(new Error('plugin key is required'), { status: 400 });
      const result = await dryRunTaskPlugin(env.DB, key, body);
      const out = { ...result };
      // Opt-in zero-cost log, for editors that want the step in /api/log.
      // Default stays silent and never touches quota, like part 1.
      if (body.record === true) {
        out.consumption_log = await recordRequestPluginConsumption(env.DB, {
          steps: [{ instance: body.instance || '', plugin: key, action: 'dry_run' }],
          user, request, model: body.model || '',
          other: { source: 'request_plugin_dry_run' },
        });
      }
      return respond(out);
    });
  }

  if (clean === '/api/plugin/task' || clean === '/api/plugin/task/') {
    if (method === 'GET') return wrap(async () => respond(await listTaskPlugins(env.DB)));
    if (method === 'POST' || method === 'PUT') {
      return wrap(async () => {
        const result = await uploadPlugin(env.DB, env.KV, uploadPayload(await bodyOf()));
        await audit('plugin.upload', `${result.key}@${result.version}`);
        return respond(result, 201);
      });
    }
    return gap008Deferred(request, 'plugin upload method');
  }
  if (segments[0] !== 'api' || segments[1] !== 'plugin' || segments[2] !== 'task') return null;
  const key = decodeURIComponent(segments[3] || '');
  const tail = segments.slice(4).join('/');
  if (!key) return null;
  if (key === 'runtime' && tail === 'status') {
    if (method !== 'GET') return gap008Deferred(request, 'runtime status writes');
    return wrap(async () => respond(await pluginRuntimeStatus(env.DB)));
  }
  if (tail === 'activate' && method === 'POST') {
    return wrap(async () => respond(await activateTaskPlugin(env.DB, key, await bodyOf())));
  }
  if (tail === 'status' && method === 'POST') {
    return wrap(async () => respond(await setTaskPluginStatus(env.DB, key, await bodyOf())));
  }
  if (tail === 'dryrun' && method === 'POST') {
    return wrap(async () => respond(await dryRunTaskPlugin(env.DB, key, await bodyOf())));
  }
  if (tail === 'icon') {
    if (method === 'GET') {
      return wrap(async () => iconResponse(await getPluginIcon(env.DB, env.KV, key,
        url?.searchParams?.get('version') || '')));
    }
    if (method === 'POST' || method === 'PUT') {
      return wrap(async () => {
        const body = await bodyOf();
        const result = await setPluginIcon(env.DB, env.KV, key, {
          ...uploadPayload(body), version: url?.searchParams?.get('version') || body.version || '',
        });
        await audit('plugin.icon.set', result.key, result.key);
        return respond(result);
      });
    }
  }
  if (tail === 'versions') {
    if (method === 'GET') return wrap(async () => respond(await listPluginVersions(env.DB, key)));
    if (method === 'POST' || method === 'PUT') {
      return wrap(async () => {
        const body = await bodyOf();
        const result = await uploadPlugin(env.DB, env.KV, uploadPayload({ ...body, key }));
        await audit('plugin.version.upload', `${result.key}@${result.version}`);
        return respond(result, 201);
      });
    }
  }
  const versionDelete = /^versions\/([^/]+)$/.exec(tail);
  if (versionDelete && method === 'DELETE') {
    return wrap(async () => {
      const version = decodeURIComponent(versionDelete[1]);
      const result = await deletePluginVersion(env.DB, key, version, {
        force: url?.searchParams?.get('force') === 'true',
      });
      await audit('plugin.version.delete', `${key}@${version}`);
      return respond(result);
    });
  }
  if (tail === 'rollback' && method === 'POST') {
    return wrap(async () => {
      const body = await bodyOf();
      const version = String(body.version || url?.searchParams?.get('version') || '');
      const result = await rollbackPluginVersion(env.DB, key, version);
      await audit('plugin.version.rollback', `${key}@${version}`);
      return respond(result);
    });
  }
  if (!tail && method === 'GET') return wrap(async () => respond(await getTaskPlugin(env.DB, key, url?.searchParams?.get('version') || '')));
  // Never compare the literal '/:key/icon' string: it would swallow a plugin
  // whose key is literally `icon`; the segments branch above owns that case.
  return gap008Deferred(request, `task plugin route /${tail}`);
}

// GAP-024: GET /api/authz/catalog — upstream AdminAuth, upstream payload
// shape {success,message,data:{resources,roles}}; local fields are additive.
async function handleAuthzCatalog(request, env) {
  const user = await currentUser(request, env);
  const denied = await requirePermission(env, user, 'authz:read');
  if (denied) return denied;
  await authz.ensureAuthzSchema(env);
  const base = await authz.catalogForUser(env, user);
  return json({
    success: true, message: '', data: authzCatalog.buildCatalogPayload(base),
  }, 200, corsHeaders(request));
}

// GAP-024: GET /api/verify/methods — which second factors can satisfy a scope.
async function handleVerifyMethods(request, env, url) {
  const user = await currentUser(request, env);
  if (!user) return fail('unauthorized', 401);
  const sessionInfo = await stepUp.sessionInfoForRequest(env, request);
  const result = await stepUp.getVerificationMethods(
    env, user, url.searchParams.get('scope') || '', sessionInfo.ok ? sessionInfo : null,
  );
  if (!result.ok) {
    return json({ success: false, message: result.message, code: result.code }, result.status || 400, corsHeaders(request));
  }
  return json({ success: true, message: '', data: result.data }, 200, corsHeaders(request));
}

// GAP-024: POST /api/verify — verify a second factor, get a one-minute proof
// bound to the caller, session, scope and operation context.
async function handleVerify(request, env) {
  const user = await currentUser(request, env);
  if (!user) return fail('unauthorized', 401);
  // GAP-028: universal verification is upstream's "security-verification"
  // critical operation (after authentication, keyed per user).
  const critical = await userCriticalGate(
    request, env, 'security-verification', user.username || `u${user.id}`
  );
  if (critical?.denied) return critical.denied;
  const body = await request.json().catch(() => ({}));
  const sessionInfo = await stepUp.sessionInfoForRequest(env, request);
  const result = await stepUp.verifySecurityInput(
    env, user, body, sessionInfo.ok ? sessionInfo : null,
  );
  if (!result.ok) {
    return json({ success: false, message: result.message, code: result.code }, result.status || 403, corsHeaders(request));
  }
  await db.addAdminAudit(env.DB, {
    operator_id: user.id, operator_role: user.role, action: 'security_verify',
    target_id: null,
    detail: `scope=${body.scope} method=${body.method} proof=${result.data.jti}`,
  });
  return json({ success: true, message: '', data: result.data }, 200, corsHeaders(request));
}

// GAP-029: GET /api/user/2fa/stats — upstream Admin2FAStats. The upstream
// route lives on adminRoute (AdminAuth); here the role gate and the existing
// GAP-024 permission catalog are both applied.
async function handleAdmin2FAStats(request, env) {
  const user = await currentUser(request, env);
  if (!user) return fail('unauthorized', 401);
  const adminDenied = legacyAdminDenied(user);
  if (adminDenied) return adminDenied;
  const denied = await requirePermission(env, user, 'user:read');
  if (denied) return denied;
  return ok(await admin2fa.getTwoFAStats(env));
}

// GAP-029: DELETE /api/user/:id/2fa — upstream AdminDisable2FA. Same gates as
// the neighbouring admin user routes: login -> admin role -> catalog
// permission -> target role hierarchy -> single-use admin step-up proof.
async function handleAdmin2FADisable(request, env, targetId) {
  const user = await currentUser(request, env);
  if (!user) return fail('unauthorized', 401);
  const adminDenied = legacyAdminDenied(user);
  if (adminDenied) return adminDenied;
  const denied = await requirePermission(env, user, 'user:write');
  if (denied) return denied;
  if (!(targetId > 0)) return fail('Invalid user ID', 400);
  const target = await db.getUserById(env.DB, targetId);
  if (!target || !accountAlive(target)) return fail('用户不存在', 404);
  if (!canManageTarget(user, target.role)) {
    return fail('No permission to change the 2FA settings of users at the same or higher level', 403);
  }
  // Upstream requireAdminUserProof(VerificationScopeAdminUserTwoFADisable,
  // AdminUserContext{UserID: id}) — the generic /api/verify proof system is
  // the local equivalent: bound to operator, session, scope and target id,
  // and consumed at most once.
  const sessionInfo = await stepUp.sessionInfoForRequest(env, request);
  const proof = await stepUp.consumeSecurityProof(
    env, request.headers.get('x-security-proof'),
    { user, sessionBasis: sessionInfo.ok ? sessionInfo.basis : '',
      scope: 'admin.user.2fa.disable', context: { user_id: targetId } },
  );
  if (!proof.ok) return json({ success: false, message: proof.message, code: proof.code }, 403);
  const result = await admin2fa.disableUserTwoFA(env, targetId);
  if (!result.ok) return fail('Two-factor authentication is not enabled.', 400);
  await admin2fa.recordAdmin2FADisable(env, user, target, proof.method);
  return ok(null, 'Two-factor authentication reset');
}

async function handleStatusTest(request, env) {
  if (request.method !== 'GET') return fail('not found', 404);
  const user = await currentUser(request, env);
  const denied = await requirePermission(env, user, 'option:read');
  if (denied) return denied;
  try {
    await env.DB.prepare('SELECT 1 AS ok').first();
  } catch {
    return json({ success: false, message: 'Database connection failed' }, 503);
  }
  return json({
    success: true,
    message: 'Server is running',
    http_stats: { active_connections: 0 },
  });
}

async function handleDashboardModels(request, env) {
  if (request.method !== 'GET') return fail('not found', 404);
  const user = await currentUser(request, env);
  if (!user) return fail('unauthorized', 401);
  const channels = await allChannels(env.DB);
  const data = {};
  for (const channel of channels) {
    if (Number(channel.status) !== 1) continue;
    const type = Number(channel.type);
    if (!Number.isInteger(type)) continue;
    const key = String(type);
    if (!data[key]) data[key] = [];
    const seen = new Set(data[key]);
    for (const name of String(channel.models || '').split(',').map((s) => s.trim()).filter(Boolean)) {
      if (!seen.has(name)) {
        seen.add(name);
        data[key].push(name);
      }
    }
  }
  return json({ success: true, data });
}

const PUBLIC_CONTENT_OPTIONS = Object.freeze({
  Notice: ['Notice'],
  About: ['About'],
  HomePageContent: ['HomePageContent'],
  UserAgreement: ['UserAgreement', 'legal.user_agreement'],
  PrivacyPolicy: ['PrivacyPolicy', 'legal.privacy_policy'],
});

async function handlePublicContent(request, env, path, kind) {
  if (request.method !== 'GET') return fail('not found', 404);
  let content = '';
  for (const key of PUBLIC_CONTENT_OPTIONS[kind] || []) {
    content = await readRawOption(env.DB, key);
    if (content) break;
  }
  return publicInfo.serveRevalidatedJson(request, path, content);
}

async function handleUptimeStatus(request, env) {
  if (request.method !== 'GET') return fail('not found', 404);
  // Upstream stores this under setting/console_setting (option key
  // console_setting.uptime_kuma_groups); accept the bare legacy key too.
  const raw = await readRawOption(env.DB, 'console_setting.uptime_kuma_groups')
    || await readRawOption(env.DB, 'UptimeKumaGroups');
  const groups = publicInfo.parseUptimeGroups(raw);
  return ok(await publicInfo.fetchUptimeStatus(groups));
}

// HeaderNavModules gate. mode 'auth' mirrors HeaderNavModuleAuth (anonymous is
// allowed unless requireAuth is set); mode 'public' mirrors
// HeaderNavModulePublicOrUserAuth (disabled or requireAuth demands a user).
async function headerNavGate(request, env, module, mode) {
  const raw = await readRawOption(env.DB, 'HeaderNavModules');
  const access = publicInfo.headerNavAccess(raw, module);
  if (mode === 'public') {
    if (!access.enabled || access.requireAuth) {
      const user = await currentUser(request, env);
      if (!user) return { denied: fail('unauthorized', 401) };
      return { user };
    }
    return { user: await currentUser(request, env) };
  }
  if (!access.enabled) {
    // Upstream keeps root pricing management reachable with a bearer token.
    if (module === 'pricing' && String(request.headers.get('authorization') || '').trim()) {
      const user = await currentUser(request, env);
      const rootDenied = requireRoot(user);
      if (rootDenied) return { denied: rootDenied };
      return { user };
    }
    return { denied: json({ success: false, message: `${module} is disabled` }, 403) };
  }
  if (access.requireAuth) {
    const user = await currentUser(request, env);
    if (!user) return { denied: fail('unauthorized', 401) };
    return { user };
  }
  return { user: await currentUser(request, env) };
}

// Upstream usablePerfMetricGroups: usable groups that carry a ratio, plus
// "auto". A non-nil empty list restricts the query to zero groups.
function perfAllowedGroups(userGroup, maps, { includeAuto = false } = {}) {
  const ratios = maps?.groupRatio || {};
  const names = Object.keys(groups.usableGroups(userGroup || 'default', maps || {
    groupRatio: ratios, groupGroupRatio: {},
  }));
  const out = names.filter((name) => Object.prototype.hasOwnProperty.call(ratios, name));
  if (includeAuto) out.push('auto');
  return out;
}

async function handleRankings(request, env, url) {
  if (request.method !== 'GET') return fail('not found', 404);
  const gate = await headerNavGate(request, env, 'rankings', 'auth');
  if (gate.denied) return gate.denied;
  const period = url.searchParams.get('period') || 'week';
  const cfg = await pricing.loadModelPricing(env.DB, env.KV);
  const meta = rankings.buildRankingMeta(pricing.pricingList(cfg), VENDORS);
  const result = await rankings.getRankingsSnapshot(env.DB, period, { meta });
  if (!result.ok) return json({ success: false, message: result.error }, 400);
  return json({ success: true, data: result.data });
}

async function handlePerfMetrics(request, env, url) {
  if (request.method !== 'GET') return fail('not found', 404);
  const gate = await headerNavGate(request, env, 'pricing', 'public');
  if (gate.denied) return gate.denied;
  const model = url.searchParams.get('model') || '';
  if (!model) return json({ success: false, message: 'model is required' }, 400);
  const maps = await groups.getRatioMaps(env.DB);
  await perfMetrics.ensurePerfSchema(env.DB);
  const data = await perfMetrics.queryPerfMetrics(env.DB, {
    model,
    group: url.searchParams.get('group') || '',
    hours: perfMetrics.parsePerfHours(url.searchParams.get('hours')),
    allowedGroups: perfAllowedGroups(gate.user?.group_name, maps),
  });
  return json({ success: true, data });
}

async function handlePerfMetricsSummary(request, env, url) {
  if (request.method !== 'GET') return fail('not found', 404);
  const gate = await headerNavGate(request, env, 'pricing', 'public');
  if (gate.denied) return gate.denied;
  const maps = await groups.getRatioMaps(env.DB);
  await perfMetrics.ensurePerfSchema(env.DB);
  const result = await perfMetrics.queryPerfMetricsSummary(env.DB, {
    hours: perfMetrics.parsePerfHours(url.searchParams.get('hours')),
    groups: perfAllowedGroups(gate.user?.group_name, maps),
    recentModels: url.searchParams.getAll('recent_model'),
  });
  if (!result.ok) return json({ success: false, message: result.error }, 400);
  return json({ success: true, data: result.data });
}

// Dashboard variant: every configured ratio group plus "auto", with no
// caller-group filtering (upstream GetDashboardPerfMetricsSummary).
async function handleDashboardPerfMetricsSummary(request, env, url) {
  if (request.method !== 'GET') return fail('not found', 404);
  const user = await currentUser(request, env);
  const denied = await requirePermission(env, user, 'data:read');
  if (denied) return denied;
  const maps = await groups.getRatioMaps(env.DB);
  await perfMetrics.ensurePerfSchema(env.DB);
  const result = await perfMetrics.queryPerfMetricsSummary(env.DB, {
    hours: perfMetrics.parsePerfHours(url.searchParams.get('hours')),
    groups: perfAllowedGroups('default', maps, { includeAuto: true }),
    recentModels: url.searchParams.getAll('recent_model'),
  });
  if (!result.ok) return json({ success: false, message: result.error }, 400);
  return json({ success: true, data: result.data });
}

// ---- GAP-039 · root-only system operations ----

// Heartbeat is throttled per isolate inside system_ops, so calling it on every
// root request is a map lookup in the common case.
function touchSystemInstance(request, env, ctx) {
  try {
    ctx?.waitUntil(systemOps.heartbeatInstance(env.DB, {
      env, colo: request.cf?.colo,
    }).catch((e) => console.error('system instance heartbeat failed', e?.stack || e)));
  } catch (e) {
    console.error('system instance heartbeat failed', e?.stack || e);
  }
}

// ---- GAP-053 · cron registry administration (admin only) ----
// GET  /api/cron-tasks/list  all tasks + next UTC run time
// GET  /api/cron-tasks/runs  execution ledger (?name=&status=&failed_only=1)
// POST /api/cron-tasks/run   manual trigger through the registry executor
// POST /api/cron-tasks/enable | /disable  persist a per-task switch
async function handleCronTasks(request, env, path, url, ctx) {
  const user = await currentUser(request, env);
  const denied = legacyAdminDenied(user);
  if (denied) return denied;
  touchSystemInstance(request, env, ctx);

  const method = request.method;
  const sub = path.slice('/api/cron-tasks/'.length);
  if (sub === 'list' && method === 'GET') {
    const tasks = await cronRegistry.listCronTasks(env);
    return json({ success: true, message: '', data: tasks });
  }

  if (sub === 'runs' && method === 'GET') {
    const name = String(url.searchParams.get('name') || '').trim();
    const status = String(url.searchParams.get('status') || '').trim();
    const failedRaw = String(url.searchParams.get('failed_only') || '').toLowerCase();
    const failedOnly = failedRaw === '1' || failedRaw === 'true' || failedRaw === 'yes';
    const limit = Number(url.searchParams.get('limit') ?? 50);
    const offset = Number(url.searchParams.get('offset') ?? 0);
    if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) {
      return json({ success: false, message: 'invalid paging' }, 400);
    }
    const runs = await cronRegistry.listCronRuns(env.DB, { name, status, failedOnly, limit, offset });
    return json({ success: true, message: '', data: runs.items, total: runs.total });
  }

  if (method === 'POST' && (sub === 'run' || sub === 'enable' || sub === 'disable')) {
    const body = await request.json().catch(() => ({}));
    const name = String(body?.name ?? url.searchParams.get('name') ?? '').trim();
    if (!name) return fail('name is required');
    const audit = (action, detail) => db.addAdminAudit(env.DB, {
      operator_id: user?.id || 0, operator_role: user?.role || 0, action,
      target_id: null, detail: String(detail).slice(0, 500),
    }).catch(() => {});

    if (sub === 'enable' || sub === 'disable') {
      const out = await cronRegistry.setCronTaskEnabled(env.DB, name, sub === 'enable');
      if (!out.ok) return fail(out.error, 404);
      await audit(`cron.${sub}`, name);
      return ok(out);
    }

    // Manual and cron triggers share executeCronTask; only the trigger label
    // and the fact that a manual call is awaited by the HTTP request differ.
    const out = await cronRegistry.runCronTaskByName(name, env, {
      trigger: 'manual', ctx, event: { cron: '' },
    });
    if (!out) return fail('unknown cron task', 404);
    await audit('cron.run', `${name}:${out.status}`);
    if (out.status === 'failed' || out.status === 'timeout') {
      return json({ success: false, message: out.error || `${out.status}`, data: out }, 500);
    }
    return ok(out);
  }

  return fail('not found', 404);
}

async function handleSystemTask(request, env, path, url, ctx) {
  const user = await currentUser(request, env);
  const denied = requireRoot(user);
  if (denied) return denied;
  touchSystemInstance(request, env, ctx);

  const method = request.method;
  const sub = path.slice('/api/system-task/'.length);

  if (sub === 'log-cleanup') {
    if (method !== 'POST') return fail('not found', 404);
    const raw = url.searchParams.get('target_timestamp') ?? '';
    const target = Number(raw);
    if (!raw || !Number.isInteger(target) || target <= 0) {
      return fail('target timestamp is required');
    }
    const created = await systemOps.createLogCleanupTask(env.DB, target);
    if (!created.ok) return fail(created.error);
    if (created.task?.status === systemOps.TASK_STATUS_PENDING) {
      const taskId = created.task.task_id;
      ctx?.waitUntil(systemOps.runLogCleanupTask(env.DB, taskId, { runner: 'cf-worker' })
        .catch((e) => console.error('log cleanup task failed', e?.stack || e)));
    }
    return ok(created.task);
  }

  if (sub === 'list') {
    if (method !== 'GET') return fail('not found', 404);
    const parsed = systemOps.parseTaskFilters(url.searchParams);
    if (!parsed.ok) return json({ success: false, message: 'invalid system task filters' }, 400);
    const { total, items } = await systemOps.listTasks(env.DB, parsed.filter, parsed.offset, parsed.limit);
    return json({ success: true, message: '', data: items, total });
  }

  if (sub === 'history') {
    if (method !== 'DELETE') return fail('not found', 404);
    const parsed = systemOps.parseTaskFilters(url.searchParams);
    if (!parsed.ok) return json({ success: false, message: 'invalid system task filters' }, 400);
    const deleted = await systemOps.deleteTaskHistory(env.DB, parsed.filter);
    return ok({ deleted_count: deleted });
  }

  if (sub === 'current') {
    if (method !== 'GET') return fail('not found', 404);
    const type = String(url.searchParams.get('type') || '').trim();
    if (!type) return fail('type is required');
    const task = await systemOps.getActiveTask(env.DB, type);
    return ok(task);
  }

  if (method === 'GET' && sub && !sub.includes('/')) {
    const task = await systemOps.getTask(env.DB, sub);
    if (!task) return json({ success: false, message: 'task not found' }, 404);
    return ok(task);
  }

  return fail('not found', 404);
}

async function handleSystemInfo(request, env, path, url, ctx) {
  const user = await currentUser(request, env);
  const denied = requireRoot(user);
  if (denied) return denied;

  const method = request.method;
  const sub = path.slice('/api/system-info/'.length);

  if (sub === 'instances' && method === 'GET') {
    await systemOps.heartbeatInstance(env.DB, { env, colo: request.cf?.colo, force: true });
    return ok(await systemOps.listInstances(env.DB));
  }

  if (sub === 'sync' && method === 'GET') {
    await systemOps.heartbeatInstance(env.DB, { env, colo: request.cf?.colo, force: true });
    return ok(systemOps.nodeSyncStatus(await systemOps.listInstances(env.DB)));
  }

  if (sub === 'stale-instances' && method === 'DELETE') {
    const deleted = await systemOps.deleteStaleInstances(env.DB);
    return ok({ deleted_count: deleted });
  }

  if (method === 'DELETE' && sub.startsWith('instances/') && sub.length > 'instances/'.length) {
    const nodeName = decodeURIComponent(sub.slice('instances/'.length));
    if (!nodeName.trim()) return fail('node name is required');
    const deleted = await systemOps.deleteStaleInstance(env.DB, nodeName);
    if (!deleted) return fail('instance is not stale or no longer exists');
    return ok({ deleted_count: 1 });
  }

  touchSystemInstance(request, env, ctx);
  return fail('not found', 404);
}

async function handlePerformance(request, env, path, url, ctx) {
  const user = await currentUser(request, env);
  const denied = requireRoot(user);
  if (denied) return denied;
  touchSystemInstance(request, env, ctx);

  const method = request.method;
  const sub = path.slice('/api/performance/'.length);

  if (sub === 'stats' && method === 'GET') {
    const options = await systemOps.readPerformanceOptions(env.DB);
    return ok(systemOps.performanceStats(options));
  }
  // No disk cache exists on Workers; these stay successful no-ops so admin
  // scripts that poke upstream keep working.
  if (sub === 'disk_cache' && method === 'DELETE') return ok({}, 'Inactive disk cache cleared');
  if (sub === 'reset_stats' && method === 'POST') return ok({}, 'Statistics reset');
  if (sub === 'gc' && method === 'POST') return ok({}, 'GC executed');
  if (sub === 'logs' && method === 'GET') return ok({ ...systemOps.LOG_FILES_RESPONSE });
  if (sub === 'logs' && method === 'DELETE') {
    const mode = String(url.searchParams.get('mode') || '');
    const value = Number(url.searchParams.get('value'));
    if (mode !== 'by_count' && mode !== 'by_days') {
      return fail('invalid mode, must be by_count or by_days');
    }
    if (!Number.isInteger(value) || value < 1) {
      return fail('invalid value, must be a positive integer');
    }
    return fail('log directory not configured');
  }

  return fail('not found', 404);
}

function ratioSourceName(spec) {
  return spec.id ? `${spec.name}(${spec.id})` : spec.name;
}

async function openRouterKey(env, spec) {
  if (!spec.id) return { ok: false, error: 'OpenRouter requires a valid channel with API key' };
  const channel = await db.getChannelById(env.DB, spec.id);
  if (!channel) return { ok: false, error: 'channel not found' };
  const pool = channelKeys.channelKeyPool(channel);
  const key = String(pool.enabled[0]?.key || '').trim();
  if (!key) return { ok: false, error: 'no API key configured for this channel' };
  return { ok: true, key };
}

async function fetchRatioSource(env, spec, timeoutSeconds) {
  const name = ratioSourceName(spec);
  const resolved = ratioSync.resolveSyncUrl(spec.base_url, spec.endpoint);
  if (!resolved.ok) return { name, error: resolved.error, data: null };
  const headers = { accept: 'application/json', 'user-agent': 'newapi-cloudflare-ratio-sync/1.0' };
  if (resolved.kind === 'openrouter') {
    const auth = await openRouterKey(env, spec);
    if (!auth.ok) return { name, error: auth.error, data: null };
    headers.authorization = `Bearer ${auth.key}`;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutSeconds) * 1000);
  try {
    let resp;
    let lastError;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        resp = await fetch(resolved.url, { signal: controller.signal, headers });
        lastError = null;
        break;
      } catch (e) {
        if (controller.signal.aborted) break;
        lastError = e;
        await new Promise((r) => setTimeout(r, 200 * (1 << attempt)));
      }
    }
    if (lastError) return { name, error: String(lastError?.message || lastError), data: null };
    if (!resp.ok) return { name, error: `HTTP ${resp.status}`, data: null };
    const buf = await resp.arrayBuffer();
    if (buf.byteLength > ratioSync.MAX_RESPONSE_BYTES) return { name, error: '响应体超过 10MB 上限', data: null };
    let payload;
    try { payload = JSON.parse(new TextDecoder().decode(buf)); } catch {
      return { name, error: '响应不是合法 JSON', data: null };
    }
    const parsed = ratioSync.parseUpstreamRatioPayload(resolved.kind, payload);
    if (!parsed.ok) return { name, error: parsed.error, data: null };
    return { name, error: '', data: parsed.data };
  } catch (e) {
    return { name, error: String(e?.message || e), data: null };
  } finally {
    clearTimeout(timer);
  }
}

async function handleRatioSync(request, env, path) {
  const viewer = await currentUser(request, env);
  if (!viewer) return fail('unauthorized', 401);
  const denied = requireRoot(viewer);
  if (denied) return denied;
  const base = path.replace(/\/$/, '');

  if (base === '/api/ratio_sync/channels' && request.method === 'GET') {
    return ok(ratioSync.syncableChannels(await allChannels(env.DB)));
  }

  if (base === '/api/ratio_sync/fetch' && request.method === 'POST') {
    const body = await request.json().catch(() => null);
    if (!body) return fail('Invalid request parameter format');
    const channels = await allChannels(env.DB);
    const specs = ratioSync.normalizeUpstreamSpecs(body.upstreams, body.channel_ids, channels);
    if (!specs.length) return fail('No valid upstream channel');
    const timeout = Math.min(60, Math.max(1, Number(body.timeout) || ratioSync.DEFAULT_TIMEOUT_SECONDS));
    const results = await Promise.all(specs.map((s) => fetchRatioSource(env, s, timeout)));
    const successful = [];
    const testResults = [];
    for (const r of results) {
      if (r.error) testResults.push({ name: r.name, status: 'error', error: r.error });
      else {
        testResults.push({ name: r.name, status: 'success' });
        successful.push({ name: r.name, data: r.data });
      }
    }
    const cfg = await pricing.loadModelPricing(env.DB, env.KV);
    const localData = ratioSync.localSyncDataFromMaps(cfg.maps);
    const differences = ratioSync.buildRatioDifferences(localData, successful);
    const prices = ratioSync.buildRatioPrices(localData, successful, !!body.include_unchanged);
    return ok({ differences, prices, test_results: testResults });
  }

  return fail('not found', 404);
}

// ---------------- pricing ----------------
async function handlePricing(request, env) {
  // Contract aligned with upstream New API /api/pricing (controller/pricing.go)
  // and the dashboard:
  //   { success, message, data: PRICING[], group_ratio, vendors,
  //     usable_group, group_ratio_map, group_group_ratio }
  // Iteration 18: `data` is now rebuilt from the persisted ModelRatio /
  // CompletionRatio / ModelPrice / CacheRatio options instead of a frozen
  // catalog, and includes cache_ratio + create_cache_ratio like upstream.
  // GAP-050 fix A: admin read-after-write must see the latest write, so the
  // ratio maps and pricing snapshot are read from D1 directly, bypassing the
  // KV hot-path cache (same pattern as the admin user read-through, bd2f90e).
  // The relay/billing hot paths keep the cached variants (see the B1/C
  // decision — relay staleness is a separate question).
  const [maps, cfg] = await Promise.all([
    groups.getRatioMapsDirect(env.DB),
    pricing.loadModelPricingDirect(env.DB),
  ]);
  const viewer = await currentUser(request, env);
  const userGroup = viewer?.group_name || 'default';
  const groupRatioMap = groups.effectiveGroupRatios(userGroup, maps);
  return json({
    success: true,
    message: '',
    data: pricing.pricingList(cfg),
    // Numeric ratio for the current viewer's group (dashboard / old contract).
    group_ratio: groups.resolveUserGroupRatio(userGroup, userGroup, maps.groupRatio, maps.groupGroupRatio),
    // Upstream-shaped per-group data (new).
    group_ratio_map: groupRatioMap,
    group_group_ratio: maps.groupGroupRatio,
    usable_group: groups.usableGroups(userGroup, maps),
    vendors: VENDORS,
    pricing_version: 'cf-1.41.0',
  }, 200, corsHeaders(request));
}

// ---------------- remote pricing sync (iteration 40) ----------------
// Admin surface mirroring upstream controller/ratio_sync.go:
//   GET  /api/pricing/sync/sources -> syncable channels (http base_url) + presets
//   POST /api/pricing/sync/fetch   -> {base_url, endpoint?, name?}[] | {channel_ids:[]}
//                                     fetches each /api/pricing (or OpenRouter /
//                                     models.dev), normalises into the five maps,
//                                     and returns {test_results, differences, prices}.
//                                     Cached in KV so a review can be reloaded.
//   POST /api/pricing/sync/apply   -> { <model>: { <optionKey>: value } } writes
//                                     reviewed values into the option maps.
// All endpoints require an admin session. Every write is audited. Network I/O
// is bounded: <=8 upstreams, 10s timeout, 10MB response cap, http(s) only.
const SYNC_PRESETS = Object.freeze([
  { name: 'models.dev', base_url: 'https://models.dev', endpoint: pricingSync.MODELSDEV_ENDPOINT },
]);

function syncableSources(channels) {
  const out = [];
  for (const ch of (channels || [])) {
    const base = String(ch.base_url || '').trim();
    if (/^https?:\/\//i.test(base)) {
      out.push({ id: ch.id, name: ch.name || `channel#${ch.id}`, base_url: base, endpoint: '' });
    }
  }
  for (const p of SYNC_PRESETS) out.push({ id: 0, ...p });
  return out;
}

async function fetchOneSource(KV, spec) {
  const resolved = pricingSync.resolveFetchUrl(spec.base_url, spec.endpoint);
  if (!resolved.ok) return { name: spec.name || spec.base_url, status: 'error', error: resolved.error, data: null };
  const name = String(spec.name || '').trim() || (() => { try { return new URL(resolved.url).host; } catch { return resolved.url; } })();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const resp = await fetch(resolved.url, {
      signal: controller.signal,
      headers: { accept: 'application/json', 'user-agent': 'newapi-cloudflare-pricing-sync/1.0' },
    });
    if (!resp.ok) return { name, status: 'error', error: `HTTP ${resp.status}`, data: null };
    // Bound the body: read at most MAX_RESPONSE_BYTES+1 bytes.
    const reader = resp.body?.getReader?.();
    let text;
    if (reader) {
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > pricingSync.MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {});
          return { name, status: 'error', error: '响应体超过 10MB 上限', data: null };
        }
        chunks.push(value);
      }
      text = new TextDecoder().decode(concatBytes(chunks, total));
    } else {
      const buf = await resp.arrayBuffer();
      if (buf.byteLength > pricingSync.MAX_RESPONSE_BYTES) return { name, status: 'error', error: '响应体超过 10MB 上限', data: null };
      text = new TextDecoder().decode(buf);
    }
    let payload;
    try { payload = JSON.parse(text); } catch { return { name, status: 'error', error: '响应不是合法 JSON', data: null }; }
    const parsed = pricingSync.parseUpstreamPayload(resolved.kind, payload);
    if (!parsed.ok) return { name, status: 'error', error: parsed.error, data: null };
    return { name, status: 'success', error: '', data: parsed.data };
  } catch (e) {
    return { name, status: 'error', error: String(e?.message || e), data: null };
  } finally {
    clearTimeout(timer);
  }
}

function concatBytes(chunks, total) {
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

async function handlePricingSync(request, env, path, url) {
  const method = request.method;
  const viewer = await currentUser(request, env);
  if (!viewer) return fail('unauthorized', 401);
  const denied = await requirePermission(env, viewer, optionPermissionFor(method, path));
  if (denied) return denied;
  const base = path.replace(/\/$/, '');

  if (base === '/api/pricing/sync/sources' && method === 'GET') {
    const channels = await db.listChannels(env.DB, { status: 1, page_size: 100 });
    return ok({ sources: syncableSources(channels.items) });
  }

  if (base === '/api/pricing/sync/fetch' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    let specs = Array.isArray(body.upstreams) ? body.upstreams.slice() : [];
    if (!specs.length && Array.isArray(body.channel_ids) && body.channel_ids.length) {
      const ids = body.channel_ids.slice(0, pricingSync.MAX_UPSTREAMS).map((x) => Number(x)).filter((x) => Number.isFinite(x));
      const channels = await db.listChannels(env.DB, { status: 1, page_size: 100 });
      const pool = channels.items.filter((c) => ids.includes(c.id));
      specs = syncableSources(pool).filter((s) => s.id);
    }
    specs = specs.slice(0, pricingSync.MAX_UPSTREAMS);
    if (!specs.length) return fail('没有可拉取的上游（需 upstreams 或 channel_ids）');
    // Fetch sources with a bounded concurrency window (upstream maxConcurrentFetches=8).
    const results = [];
    for (let i = 0; i < specs.length; i += pricingSync.MAX_UPSTREAMS) {
      const batch = specs.slice(i, i + pricingSync.MAX_UPSTREAMS);
      const settled = await Promise.all(batch.map((s) => fetchOneSource(env.KV, s)));
      results.push(...settled);
    }
    const successful = results.filter((r) => r.status === 'success' && r.data);
    const sources = successful.map((r) => ({ name: r.name, data: r.data }));
    const cfg = await pricing.loadModelPricing(env.DB, env.KV);
    const localMaps = cfg.maps;
    const differences = pricingSync.buildPricingDifferences(localMaps, sources);
    const prices = pricingSync.buildPricesTable(localMaps, sources, !!body.include_unchanged);
    const test_results = results.map((r) => ({ name: r.name, status: r.status, error: r.error || undefined }));
    // Cache the successful snapshot so a review can be reloaded without re-fetch.
    const snapshot = { fetched_at: Date.now(), localMaps, sources, differences, prices };
    if (env.KV) {
      try { await env.KV.put('pricing:sync:last', JSON.stringify(snapshot), { expirationTtl: 3600 }); } catch { /* cache is best-effort */ }
    }
    await db.addAdminAudit(env.DB, {
      operator_id: viewer.id, operator_role: viewer.role,
      action: 'pricing_sync.fetch', detail: `sources=${results.length} success=${successful.length}`,
    });
    return ok({ differences, prices, test_results, fetched_at: snapshot.fetched_at });
  }

  if (base === '/api/pricing/sync/apply' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const selections = body.selections && typeof body.selections === 'object' ? body.selections : body;
    const plan = pricingSync.buildApplyPlan(selections);
    if (!plan.ok) return fail(plan.error);
    let modelsTouched = 0;
    for (const { key, map } of plan.updates) {
      const current = await pricing.getPricingOptionMap(env.DB, key);
      await pricing.setPricingOption(env.DB, key, { ...current, ...map });
      modelsTouched += Object.keys(map).length;
    }
    await db.addAdminAudit(env.DB, {
      operator_id: viewer.id, operator_role: viewer.role,
      action: 'pricing_sync.apply', detail: `updates=${plan.updates.length} models=${modelsTouched}`,
    });
    const cfg = await pricing.loadModelPricing(env.DB, env.KV);
    return ok({ applied: plan.updates.map((u) => u.key), models: modelsTouched, data: pricing.pricingList(cfg) }, '定价同步已应用');
  }

  return fail('not found', 404);
}

// ---------------- /v1 OpenAI-compatible relay ----------------
async function handleV1(request, env, path, url, requestId = '', authOverride = null, ctx = null) {
  const headers = corsHeaders(request);
  // Iteration 26: echo the correlation id on every relay response (upstream
  // middleware/request-id.go) and remember the provider's own id, if any, so
  // the consume log can be joined back to the upstream dashboard.
  if (requestId) headers[REQUEST_ID_HEADER] = requestId;
  const relayMeta = { upstreamRequestId: '' };
  // GAP-008: per-request plugin route refresh. A D1 hiccup must never block a
  // relay — the last good snapshot stays in memory.
  refreshEnabledPluginRoutes(env.DB).catch(() => {});
  // GAP-031: relay start time for logs.use_time (upstream RelayInfo.StartTime).
  const startedAt = Math.floor(Date.now() / 1000);
  // Iteration 11: Anthropic SDK / Claude Code authenticate with `x-api-key`,
  // not `Authorization: Bearer`. Accept both; protocol-aware error bodies.
  const isMessages = path === '/v1/messages';
  // Iteration 12: OpenAI Responses API (/v1/responses) uses Bearer auth and
  // OpenAI-shaped errors, but its own request/output/stream wire format.
  const isResponsesCompact = path === '/v1/responses/compact';
  const isResponses = path === '/v1/responses' || isResponsesCompact;
  // Iteration 24: OpenAI-compatible embeddings (/v1/embeddings). Bearer auth,
  // OpenAI error envelope, prompt-only billing.
  const isEmbeddings = path === '/v1/embeddings';
  const enginesEmbeddingModel = parseEnginesEmbeddingPath(path);
  const isEnginesEmbeddings = !!enginesEmbeddingModel;
  // Iteration 33: OpenAI-compatible legacy completions (/v1/completions).
  // Bearer auth + OpenAI error envelope, prompt+completion token billing.
  const isCompletions = path === '/v1/completions';
  // NEXT-2: OpenAI-compatible legacy edits (POST /v1/edits, upstream
  // RelayModeEdits). Bearer auth + OpenAI error envelope, token billing
  // (instruction/input prompt + completion), like completions.
  const isEdits = path === '/v1/edits';
  // Iteration 35: OpenAI-compatible content moderation (/v1/moderations).
  // Bearer auth + OpenAI error envelope, prompt-token billing.
  const isModerations = path === '/v1/moderations';
  // Iteration 31: Cohere/Jina-compatible rerank (/v1/rerank).
  const isRerank = path === '/v1/rerank';
  const toolProxyPath = toolProxy.parseToolProxyPath(path);
  const isToolProxy = !!toolProxyPath;
  // Iteration 29: OpenAI-compatible image generation (/v1/images/generations).
  // Bearer auth, OpenAI error envelope, fixed per-image billing (ModelPrice).
  const isImages = path === '/v1/images/generations';
  const isImageEdits = path === '/v1/images/edits';
  // Iteration 30: OpenAI-compatible audio relay. Speech takes JSON + Bearer;
  // STT (transcriptions/translations) takes multipart/form-data + Bearer.
  const isSpeech = path === '/v1/audio/speech';
  const isTranscriptions = path === '/v1/audio/transcriptions';
  const isTranslations = path === '/v1/audio/translations';
  const isAudio = isSpeech || isTranscriptions || isTranslations;
  // Iteration 36: native Gemini protocol (/v1beta/*). Gemini SDKs authenticate
  // with `x-goog-api-key` (or `?key=`) and expect Google's
  // {error:{code,message,status}} envelope, so this flag changes both auth and
  // error rendering.
  const isGemini = path.startsWith('/v1beta/');
  const isGeminiOpenAIModels = path === '/v1beta/openai/models';
  // Upstream middleware.TokenAuth also accepts Gemini key material on the
  // model-discovery paths: `@google/genai` and Gemini CLI call `GET /v1/models`
  // (and `/v1/models/{model}`) with `x-goog-api-key` against an
  // OpenAI-compatible base URL. Without this they 401 before the catalogue is
  // ever built.
  const isModelDiscovery = path === '/v1/models' || path.startsWith('/v1/models/');
  const requestedModel = parseModelId(path);
  const geminiPath = isGemini ? parseGeminiPath(path) : null;
  const isGeminiChat = !!geminiPath?.ok && geminiPath.kind === 'chat';
  const geminiCatalog = (isGemini || isModelDiscovery)
    ? (!!request.headers.get('x-goog-api-key') || !!url.searchParams.get('key'))
    : false;
  const auth = request.headers.get('authorization') || '';
  let key = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!key) key = (request.headers.get('x-api-key') || '').trim();
  if (!key && (isGemini || isModelDiscovery)) key = (request.headers.get('x-goog-api-key') || '').trim();
  if (!key && (isGemini || isModelDiscovery)) key = (url.searchParams.get('key') || '').trim();
  // Anthropic clients also send `anthropic-version`; Gemini JS clients send
  // `x-goog-api-key`/`x-goog-api-client`; allow all of them from browsers.
  headers['access-control-allow-headers'] =
    'content-type, authorization, x-api-key, anthropic-version, new-api-user, '
    + 'x-goog-api-key, x-goog-api-client, x-requested-with';

  function relayErr(message, type, status, code) {
    if (isMessages) return anthropicError(message, type, status, headers);
    if (isGemini) return geminiError(message, status, geminiStatusName(status), headers);
    // Iteration 38: the Claude/Google helpers above already append the
    // correlation id themselves (they receive the shared header bag).
    return relayErrorEnvelope(message, type, status, headers, code);
  }

  let token;
  let user;
  if (authOverride?.token && authOverride?.user) {
    // GAP-011: the Playground already authenticated a dashboard session and
    // built a virtual token from the user's group. Skip API-key lookup and
    // token-IP checks (there is no token row), but keep every later relay,
    // billing and logging step identical to the /v1 path.
    token = authOverride.token;
    user = authOverride.user;
  } else {
    if (!key) return relayErr('missing API key', isMessages ? ERR.AUTHENTICATION : 'invalid_request_error', 401);

    token = await db.getTokenByKeyDirect(env.DB, key);
    if (!token) return relayErr('invalid API key', isMessages ? ERR.AUTHENTICATION : 'authentication_error', 401);
    // Upstream new-api validates token expiry at middleware level for every
    // authenticated request: expired_time != -1 && expired_time < now => 401.
    // The Cloudflare build previously ignored expired_time entirely, so a token
    // meant to self-revoke after N days stayed valid forever.
    const exp = token.expired_time ?? -1;
    if (exp !== -1 && exp < nowSec()) {
      return relayErr(
        'Unauthorized, the access token has expired',
        isMessages ? ERR.AUTHENTICATION : 'invalid_request_error',
        401,
        'ACCESS_TOKEN_EXPIRED'
      );
    }
    user = await db.getUserByIdDirect(env.DB, token.user_id);
    if (!user || user.status !== 1) {
      return relayErr('user disabled', isMessages ? ERR.PERMISSION : '', 403);
    }

    // Token IP allowlist (upstream middleware/auth.go token-IP check). If the
    // token restricts IPs, resolve the client from Cloudflare's trusted header
    // and fail closed: unresolvable or non-matching clients get 403. This runs
    // for every /v1 protocol (OpenAI / Anthropic / Responses) right after auth.
    const ipDecision = checkIpAllowlist(token.allow_ips, clientIpFromRequest(request));
    if (ipDecision.enforced && !ipDecision.allowed) {
      const ipMsg = ipDecision.reason === 'unresolved_client_ip'
        ? 'Unable to resolve client IP'
        : 'This token has no access to this IP';
      return relayErr(ipMsg, isMessages ? ERR.PERMISSION : 'access_denied', 403, 'ACCESS_DENIED');
    }
  }

  // GAP-034: upstream SetupContextForToken only installs the allowlist when
  // tokens.model_limits_enabled is true (middleware/auth.go:696-700); the
  // distributor gates on that flag before consulting the map. Normalise once
  // here so every protocol handler (including tasks / realtime / responses
  // websocket) uses the same effective limits without 13 duplicated checks.
  token = { ...token, model_limits: effectiveModelLimits(token) };

  // Iteration 18: effective model pricing (catalog defaults + admin option
  // overrides) controls model availability and settlement for every protocol.
  const pricingCfg = await pricing.loadModelPricingDirect(env.DB);

  // Iteration 21: token-level group (upstream tokens.group / using_group).
  // Resolve + validate once for every /v1 request so a token pinned to a group
  // that an admin later removed fails closed before any upstream call.
  const ratioMaps = await groups.getRatioMapsDirect(env.DB);
  const groupCtx = groups.resolveRequestGroup(user, token, ratioMaps);
  if (!groupCtx.ok) {
    return relayErr(groupCtx.error, isMessages ? ERR.PERMISSION : 'permission_error', 403, 'ACCESS_DENIED');
  }

  // GAP-052: resolve the ordered Auto groups once per request. With the
  // switch off this only reads the two config sources and returns disabled,
  // leaving groupCtx (and every downstream billing header) untouched.
  let autoPlan = null;
  const applyAutoPlan = (plan) => {
    groupCtx.group = plan.selected;
    groupCtx.ratio = groups.resolveUserGroupRatio(
      user.group_name || 'default', plan.selected,
      ratioMaps.groupRatio, ratioMaps.groupGroupRatio
    );
    headers['x-newapi-auto-group'] = plan.selected;
    headers['x-newapi-auto-groups'] = JSON.stringify(plan.groups);
  };
  try {
    const usable = groups.usableGroups(user.group_name || 'default', ratioMaps);
    autoPlan = await tokenAutoGroups.resolveAutoPlan({
      DB: env.DB, KV: env.KV, user, token, model: requestedModel || '',
      maps: ratioMaps, usable, fallbackGroup: groupCtx.group,
    });
    if (autoPlan.enabled) applyAutoPlan(autoPlan);
  } catch (e) {
    console.error('[gap052] auto group resolution failed', e);
    autoPlan = null;
  }

  // GAP-009: /v1/realtime is a GET WebSocket upgrade. Token expiry, user
  // status, IP allowlist, pricing and group validation above are the exact
  // TokenAuth/Distribute checks upstream runs before RelayFormatOpenAIRealtime.
  if (path === '/v1/realtime') {
    if (request.method === 'GET' && isWebSocketUpgrade(request)) {
      return handleRealtimeUpgrade(request, env, ctx, {
        requestId, headers, token, user, key, pricingCfg, groupCtx,
      });
    }
    return relayErr('WebSocket upgrade required', 'invalid_request_error', 426, 'WS_UPGRADE_REQUIRED');
  }

  // GAP-010: /v1/responses with Upgrade: websocket. Handshake auth/group
  // checks are identical to POST /v1/responses (above); channel selection and
  // rate limiting are deliberately deferred to response.create. Non-upgrade
  // GET keeps the same 426 contract as /v1/realtime.
  if (path === '/v1/responses') {
    if (request.method === 'GET' && isResponsesWebSocketUpgrade(request)) {
      return handleResponsesUpgrade(request, env, ctx, {
        requestId, headers, token, user, key, pricingCfg, groupCtx,
      });
    }
    if (request.method === 'GET') {
      return relayErr('WebSocket upgrade required', 'invalid_request_error', 426, 'WS_UPGRADE_REQUIRED');
    }
  }

  // Iteration 22: model request rate limiting (upstream
  // middleware/model-rate-limit.go). Admission happens for every relay POST
  // after auth/group resolution and before model validation/upstream, so all
  // attempts count toward the total limit. The success slot is reserved here
  // and released by the handler on quota/upstream failure. /v1/models is a
  // read-only catalogue endpoint and is not throttled (upstream parity).
  let rateLease = null;
  const isRelayPost = request.method === 'POST'
    && (path === '/v1/chat/completions' || isMessages || isResponses || isEmbeddings || isEnginesEmbeddings
      || isImages || isImageEdits || isAudio || isRerank || isToolProxy || isCompletions || isEdits || isModerations || isGeminiChat);
  // Upstream /pg is behind Distribute but NOT ModelRequestRateLimit.
  if (isRelayPost && !authOverride) {
    const admission = await modelRateLimit.admitModelRequest(env.DB, {
      userId: user.id, group: groupCtx.group, env,
    });
    if (!admission.allowed) {
      const limit = admission.reason === 'total'
        ? admission.limits.total : admission.limits.success;
      const minutes = admission.config.duration_minutes;
      const message = admission.reason === 'total'
        ? `请求速率限制：每 ${minutes} 分钟最多 ${limit} 次请求`
        : `请求速率限制：每 ${minutes} 分钟最多 ${limit} 次成功请求`;
      const limitedHeaders = {
        ...headers,
        'retry-after': String(admission.retry_after),
        'x-newapi-ratelimit-reason': admission.reason,
      };
      if (isMessages) {
        return anthropicError(message, ERR.RATE_LIMIT, 429, limitedHeaders);
      }
      if (isGemini) {
        return geminiError(message, 429, 'RESOURCE_EXHAUSTED', limitedHeaders);
      }
      return relayErrorEnvelope(message, 'rate_limit_error', 429, limitedHeaders, 'RATE_LIMIT_EXCEEDED');
    }
    rateLease = admission.lease;
  }

  // Iteration 36: Gemini native protocol. Every /v1beta path is handled here so
  // unsupported Gemini actions also return Google's error envelope instead of
  // the OpenAI-shaped 404 fallback.
  if (isGeminiOpenAIModels) {
    if (request.method !== 'GET') {
      return geminiError('method not allowed', 405, 'INVALID_ARGUMENT', headers);
    }
    const allModels = pricing.effectiveModelNames(pricingCfg);
    const list = (token.unlimited_quota || token.remain_quota > 0)
      ? allModels.filter((m) => tokenModelAllowsModel(token.model_limits, m))
      : [];
    return json({
      success: true,
      object: 'list',
      data: list.map((id) => ({ id, object: 'model', owned_by: 'newapi' })),
    }, 200, headers);
  }
  if (isGemini) {
    return handleGemini(request, env, headers, token, user, key, path, pricingCfg, groupCtx, rateLease);
  }

  // Iteration 11: Anthropic Messages protocol (POST /v1/messages).
  if (isMessages && request.method === 'POST') {
    return handleAnthropicMessages(request, env, headers, token, user, key, pricingCfg, groupCtx, rateLease);
  }

  // Iteration 12: OpenAI Responses API (POST /v1/responses).
  if (isResponses && request.method === 'POST') {
    return handleResponses(request, env, headers, token, user, key, pricingCfg, groupCtx, rateLease, {
      compact: isResponsesCompact,
    });
  }

  // Iteration 33: OpenAI-compatible legacy completions (POST /v1/completions).
  if (isCompletions && request.method === 'POST') {
    return handleCompletions(request, env, headers, token, user, pricingCfg, groupCtx, rateLease);
  }

  // NEXT-2: OpenAI-compatible legacy edits (POST /v1/edits).
  if (isEdits && request.method === 'POST') {
    return handleEdits(request, env, headers, token, user, pricingCfg, groupCtx, rateLease);
  }

  // Iteration 24: OpenAI-compatible embeddings (POST /v1/embeddings).
  if ((isEmbeddings || isEnginesEmbeddings) && request.method === 'POST') {
    return handleEmbeddings(request, env, headers, token, user, pricingCfg, groupCtx, rateLease,
      isEnginesEmbeddings ? { enginesModel: enginesEmbeddingModel } : {});
  }

  // Iteration 35: OpenAI-compatible content moderation (POST /v1/moderations).
  if (isModerations && request.method === 'POST') {
    return handleModerations(request, env, headers, token, user, pricingCfg, groupCtx, rateLease);
  }

  // Iteration 31: Cohere/Jina-compatible rerank (POST /v1/rerank).
  if (isRerank && request.method === 'POST') {
    return handleRerank(request, env, headers, token, user, pricingCfg, groupCtx, rateLease);
  }

  if (isToolProxy && request.method === 'POST') {
    return handleToolProxy(request, env, headers, token, user, pricingCfg, groupCtx, rateLease, toolProxyPath);
  }

  // Iteration 29: image generation (POST /v1/images/generations). Edits and
  // variations are not implemented in this build; fail explicitly instead of
  // letting the request fall through to a confusing 404 (upstream returns
  // RelayNotImplemented for /images/variations).
  if (isImages && request.method === 'POST') {
    return handleImages(request, env, headers, token, user, pricingCfg, groupCtx, rateLease);
  }

  // Iteration 30: audio relay (speech / transcriptions / translations).
  if (isAudio && request.method === 'POST') {
    return handleAudio(request, env, headers, token, user, pricingCfg, groupCtx, rateLease, {
      speech: isSpeech, transcriptions: isTranscriptions, translations: isTranslations,
    });
  }
  if (isImageEdits && request.method === 'POST') {
    return handleImageEdits(request, env, headers, token, user, pricingCfg, groupCtx, rateLease);
  }
  if (path === '/v1/images/variations' && request.method === 'POST') {
    return relayErrorEnvelope(
      '此 Cloudflare 版本暂不支持 /v1/images/variations，请使用 /v1/images/generations',
      'invalid_request_error', 501, headers, 'NOT_IMPLEMENTED');
  }

  if (path === '/v1/models' && request.method === 'GET') {
    // Upstream `TokenModelLimitAllows`: model limits are trimmed/de-duplicated
    // and support modifier/alias/wildcard variants. Reuse the same matcher as
    // the relay entry points so the advertised list and enforcement agree.
    const allModels = pricing.effectiveModelNames(pricingCfg);
    const list = (token.unlimited_quota || token.remain_quota > 0)
      ? allModels.filter((m) => tokenModelAllowsModel(token.model_limits, m))
      : [];
    // Upstream router/relay-router.go answers this path in the Gemini wire shape
    // when the caller authenticated with Gemini credentials, so a Gemini SDK
    // pointed at the OpenAI-compatible base URL still parses the catalogue.
    if (geminiCatalog) return json(geminiModelList(list), 200, headers);
    return json({ object: 'list', data: list.map((id) => buildModelObject(id)) }, 200, headers);
  }

  // Iteration 40: GET /v1/models/{model} (upstream controller.RetrieveModel).
  if (requestedModel && request.method === 'GET') {
    const hasQuota = !!(token.unlimited_quota || token.remain_quota > 0);
    const allowed = hasQuota
      && pricing.isKnownModel(requestedModel, pricingCfg)
      && tokenModelAllowsModel(token.model_limits, requestedModel);
    if (!allowed) return json(buildModelNotFound(requestedModel), 200, headers);
    const anthropicCatalog = !!request.headers.get('x-api-key')
      && !!request.headers.get('anthropic-version');
    return json(
      anthropicCatalog
        ? buildAnthropicModelObject(requestedModel)
        : buildModelObject(requestedModel),
      200, headers
    );
  }

  if (path === '/v1/chat/completions' && request.method === 'POST') {
    // GAP-011: a Playground request was already parsed and validated by
    // src/playground.js; the body is injected instead of re-reading the stream.
    let body = authOverride?.body || await request.json().catch(() => ({}));
    // Gap report row #35: built-in request plugins (filter / redact /
    // param-override / content-moderation / image-compress / auto-reasoning)
    // run on the parsed body. With no configured instance this is a no-op.
    const rpStage = await runRequestPluginStage(env, {
      body, model: body?.model || '', group: groupCtx.group, path: '/v1/chat/completions',
    });
    if (rpStage.rejected) {
      await rateLease?.fail();
      return relayErrorEnvelope(rpStage.rejected.message, 'invalid_request_error', rpStage.rejected.status, headers, rpStage.rejected.code);
    }
    body = rpStage.body;
    // GAP-051: one request-local context is shared by every selection tier,
    // so the pin is resolved once and retries never re-apply it.
    const affinity = channelAffinity.requestAffinityContext({ request, user, body, path });
    const model = String(body.model || '');
    // The path hint used for the first resolve can be empty on /v1/chat/completions;
    // re-resolve with the real model so channel-capability rules apply.
    if (autoPlan && autoPlan.enabled) {
      const usable = groups.usableGroups(user.group_name || 'default', ratioMaps);
      autoPlan = await tokenAutoGroups.resolveAutoPlan({
        DB: env.DB, KV: env.KV, user, token, model, maps: ratioMaps, usable,
        fallbackGroup: groupCtx.group, affinityState: affinity,
        config: autoPlan.config, tokenConfig: autoPlan.tokenConfig,
      });
      applyAutoPlan(autoPlan);
    }
    const modelPriced = pricing.isKnownModel(model, pricingCfg);
    if (!tokenModelAllowsModel(token.model_limits, model)) {
      await rateLease?.fail();
      return relayErrorEnvelope('model not allowed for this token', 'permission_error', 403, headers);
    }

    // Iteration 32 (upstream RetryTimes / ShouldDisableChannel): wrap the
    // upstream fetch in a bounded channel-failover loop. With RETRY_TIMES=0
    // (default) and auto-disable off, `runRelay` performs exactly one attempt
    // on the same channel — byte-for-byte the legacy behaviour.
    let billingGroup = groupCtx.group;
    let groupRatio = groupCtx.ratio;
    headers['x-newapi-group'] = billingGroup;
    headers['x-newapi-group-ratio'] = String(groupRatio);

    // Iteration 20: atomic pre-consume (upstream PreConsumeTokenQuota).
    const reservation = await billing.reserveForRelay(env.DB, {
      token, user, model, body, groupRatio, cfg: pricingCfg,
      skipTokenQuota: !!authOverride,
    });
    if (!reservation.ok) {
      await rateLease?.fail();
      return relayErrorEnvelope(
        reservation.reason === 'user_quota' ? 'insufficient user quota' : 'insufficient quota',
        'insufficient_quota', 429, headers);
    }
    let reservationOpen = true;
    async function releaseReservation() {
      if (!reservationOpen) return;
      reservationOpen = false;
      try {
        await billing.releaseForRelay(env.DB, {
          tokenId: token.id, userId: user.id, reserved: reservation.reserved,
        });
      } catch (e) {
        console.error('quota reservation release failed', e);
      }
    }

    // Mutable per-attempt state, finalised to the channel that actually served
    // the request before bill() runs. bill() closes over these `let`s.
    let channelLabel = 'direct';
    let upstreamModel = model;
    let keyNote = '';
    let activeChannel = null;

    async function bill(usage, success = true) {
      if (!reservationOpen) return;
      reservationOpen = false;
      if (success) rateLease?.commit();
      else await rateLease?.fail();
      const u = usage || {};
      const settled = pricing.computeQuota({ model, usage: u, groupRatio, cfg: pricingCfg, request: { body } });
      const cost = settled.quota;
      const cacheNote = (settled.usage.cached || settled.usage.cache_creation)
        ? ` | 缓存读: ${settled.usage.cached} | 缓存写: ${settled.usage.cache_creation}` : '';
      try {
        await billing.settleForRelay(env.DB, {
          tokenId: token.id, userId: user.id, reserved: reservation.reserved, actual: cost,
        });
      } catch (e) {
        console.error('quota settlement failed', e);
      }
      await db.addLog(env.DB, {
        user_id: user.id, token_id: token.id, token_name: token.name, model_name: model,
        type: 2, content: `模型: ${model} | 渠道: ${channelLabel} | 分组: ${billingGroup}(x${groupRatio})${keyNote}${cacheNote}`, quota: cost,
        prompt_tokens: settled.usage.prompt, completion_tokens: settled.usage.completion,
        group_name: billingGroup,
        cache_read_tokens: settled.usage.cached, cache_creation_tokens: settled.usage.cache_creation,
        channel_id: activeChannel?.id || 0,
        request_id: requestId,
        upstream_request_id: relayMeta.upstreamRequestId,
        ...logExtraFields({
          request, user, startedAt, isStream: body.stream === true,
          other: {
            cache_tokens: settled.usage.cached || 0,
            cache_write_tokens: settled.usage.cache_creation || 0,
          },
        }),
      });
    }

    const wantStream = body.stream === true;
    const includeUsage = !!(body.stream_options && body.stream_options.include_usage);

    // One upstream attempt on a selected channel. Key resolution (multi-key
    // pool) and model_mapping are re-run per attempt so a failover re-resolves
    // everything against the newly selected channel.
    const attempt = async (channel, ctx) => {
      const isDirect = !channel || channel.id === 'direct';
      // PXRFIX: an unpriced model is admitted only when the selected channel
      // explicitly names it (settled at ratio 1 below). A native Gemini channel
      // is a real upstream too, not the stateless chat bridge. Do not fail over
      // this local client error to another customer's channel.
      if (!modelPriced && !(channel && !isDirect && (
        channelClaimsModel(channel, model)
        || (Number(channel.type) === CHANNEL_TYPE_GEMINI
          && String(channel.models || '').split(',').map((m) => m.trim()).includes(model))
      ))) {
        return { status: 400, localError: true, noRetry: true, errorText: `unknown model: ${model}` };
      }
      const keySel = await channelKeyForRelay(env, isDirect ? null : channel, headers);
      if (!keySel.ok) {
        // Local fault: an exhausted multi-key pool is not a channel transport
        // failure — never fail it over to a different customer's channel.
        return {
          status: 503, noRetry: true, noKey: true, keyNote: '',
          errorText: `渠道 ${ctx.channelLabel} 没有可用密钥`,
        };
      }
      const upstreamKey = isDirect
        ? (env.UPSTREAM_API_KEY || key)
        : (keySel.key || env.UPSTREAM_API_KEY || key);
      const note = keyLogSuffix(keySel);
      // Iteration 39: which key of a pool served this attempt, so a
      // disable-worthy upstream fault can auto-disable exactly that key
      // (upstream handlerMultiKeyUpdate) instead of cooling the whole channel.
      const poolKeyIndex = keySel.isMulti ? keySel.index : null;

      // GAP-020 (C3): a channel-supplied base_url that failed SSRF validation
      // is a local configuration fault. Fail closed before any fetch and mark
      // it noRetry, so it is never failed over to another customer's channel.
      if (ctx.baseUrlRejected) {
        return {
          status: 400, noRetry: true, noRetryReason: 'invalid_channel_base_url',
          baseUrlRejected: true, keyNote: note,
          errorText: `channel base_url rejected: ${ctx.baseUrlRejected}`,
        };
      }

      // No concrete upstream on this channel — deterministic local echo.
      if (!ctx.upstream) {
        const promptTokens = estimateTokens(JSON.stringify(body.messages || []));
        const content = `[newapi cloudflare] echo: ${extractLastUser(body.messages)}`;
        const completionTokens = estimateTokens(content);
        return {
          status: 200, echo: true, keyNote: note,
          usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
          content,
        };
      }

      // Iteration 41: one adapter owns this channel's wire format (endpoint,
      // auth headers, request shaping, response parsing). When the channel
      // speaks another protocol, the registered converter shapes the upstream
      // request and converts the reply back into OpenAI chat.
      const { adapter, conversion, identity, pluginRouteFace } = relayChannelBinding(
        WIRE_OPENAI, isDirect ? null : channel, clientRequestInfo(request, model),
      );
      // Q6: a plugin route that owns this path with another method (or rejects
      // the model scope) is answered here, never forwarded upstream.
      if (pluginRouteFace) {
        return {
          status: pluginRouteFace.status, pluginRouteFace,
          noRetry: true, noRetryReason: 'plugin_route_rejected', keyNote: note,
          errorText: '',
        };
      }
      const buildBody = (streamFlag) => (identity
        ? adapter.buildChatRequest(body, { model: ctx.upstreamModel, stream: streamFlag })
        : conversion.converter.request(body, { model: ctx.upstreamModel, stream: streamFlag }));
      const url = adapter.protocol === WIRE_GEMINI
        ? adapter.endpoint(ctx.upstream, { model: ctx.upstreamModel, stream: !!wantStream })
        : adapter.endpoint(ctx.upstream);
      const authHeaders = adapter.authHeaders({ apiKey: upstreamKey });
      const convertReplyForClient = (reply, status, ok) => {
        if (identity) return reply;
        if (!ok) return convertError(WIRE_OPENAI, reply, status);
        // HTTP 200 + error envelope is a soft error: render it as an OpenAI
        // error object instead of an empty completion.
        if (reply && typeof reply === 'object' && reply.error) {
          return convertError(WIRE_OPENAI, reply, 200);
        }
        return conversion.converter.response(reply, { model });
      };

      if (wantStream) {
        const r = await relayFetch(url, {
          method: 'POST', headers: authHeaders,
          body: JSON.stringify(buildBody(true)),
        }, { env });
        relayMeta.upstreamRequestId = upstreamRequestIdFromHeaders(r.headers);
        const ssrfRejected = ssrfRejectReason(r);
        if (ssrfRejected) {
          return {
            status: 400, reply: null, keyNote: note, keyIndex: poolKeyIndex,
            errorText: `channel base_url rejected: ${ssrfRejected}`,
            baseUrlRejected: true, noRetry: true,
          };
        }
        const ct = String(r.headers?.get?.('content-type') || '').toLowerCase();
        if (r.ok && ct.includes('text/event-stream') && r.body) {
          // Genuine SSE: hand the unconsumed body to the caller after the loop.
          return {
            status: r.status, sse: true, response: r, keyNote: note,
            converted: !identity, conversion,
          };
        }
        // Upstream ignored stream:true and returned JSON — consume once.
        let reply;
        try { reply = await r.json(); } catch { throw new Error('upstream error: invalid json'); }
        const errorText = r.ok ? '' : (typeof reply === 'string' ? reply : JSON.stringify(reply?.error || reply));
        return {
          status: r.status, reply: convertReplyForClient(reply, r.status, r.ok),
          errorText, keyNote: note, keyIndex: poolKeyIndex,
        };
      }

      const r = await relayFetch(url, { method: 'POST', headers: authHeaders, body: JSON.stringify(buildBody(false)) }, { env });
      relayMeta.upstreamRequestId = upstreamRequestIdFromHeaders(r.headers);
      const ssrfRejected = ssrfRejectReason(r);
      if (ssrfRejected) {
        return {
          status: 400, reply: null, keyNote: note, keyIndex: poolKeyIndex,
          errorText: `channel base_url rejected: ${ssrfRejected}`,
          baseUrlRejected: true, noRetry: true,
        };
      }
      let reply;
      try { reply = await r.json(); } catch { throw new Error('upstream error: invalid json'); }
      // HTTP 2xx + error envelope (soft error) is a failure even on the native
      // wire: never settle it as a success, and surface the envelope's status.
      const soft = r.ok ? upstreamErrorEnvelope(reply) : null;
      // A soft error is never failed over: the retry loop keeps the LAST
      // outcome, and a 2xx outcome settles, so a soft error answers the client
      // directly (noRetry) and is released by the handler below.
      const errorText = r.ok
        ? (soft ? soft.message : '')
        : (typeof reply === 'string' ? reply : JSON.stringify(reply?.error || reply));
      return {
        status: r.status, reply: convertReplyForClient(reply, r.status, r.ok && !soft),
        softReply: soft ? convertReplyForClient(reply, r.status, false) : undefined,
        errorText, softError: !!soft, softStatus: soft?.status,
        noRetry: !!soft, keyNote: note, keyIndex: poolKeyIndex,
      };
    };

    const rr = await relayRetry.runRelay({
      env, model, group: groupCtx.group, fallbackKey: key, attempt, affinity,
      autoPlan,
      // Native OpenAI-speaking channels first; Anthropic/Gemini channels are
      // conversion fallbacks (they must explicitly list the model).
      selectOpts: channelSelectPlan('openai'),
    });
    // Billing follows the attempt that actually served the request: one
    // reservation, one settlement, one log row. Failed attempts only produce
    // attempt logs (group + channel) from runRelay.
    if (autoPlan && autoPlan.enabled) {
      if (rr.finalGroup && rr.finalGroup !== billingGroup) {
        billingGroup = rr.finalGroup;
        groupRatio = groups.resolveUserGroupRatio(
          user.group_name || 'default', billingGroup,
          ratioMaps.groupRatio, ratioMaps.groupGroupRatio
        );
        headers['x-newapi-group'] = billingGroup;
        headers['x-newapi-group-ratio'] = String(groupRatio);
      }
      headers['x-newapi-attempt-groups'] = JSON.stringify(rr.attemptGroups || []);
    }
    const out = rr.result || {};
    const finalCtx = rr.ctx || {};
    channelLabel = finalCtx.channelLabel || 'direct';
    upstreamModel = finalCtx.upstreamModel || model;
    keyNote = out.keyNote || '';
    activeChannel = (rr.channel && rr.channel.id !== 'direct') ? rr.channel : null;
    headers['x-newapi-channel'] = channelLabel;
    headers['x-newapi-upstream-model'] = upstreamModel;
    headers['x-newapi-attempts'] = String(rr.attempts);

    // Q6: a plugin route owns the client path with another method, or its
    // declared model scope rejects the request. Upstream answers this in the
    // router (405 empty body / 400 plugin_request_invalid), never by calling
    // the channel, so release the reservation and render the same face.
    if (out.pluginRouteFace) {
      await releaseReservation();
      await rateLease?.fail();
      return pluginRouteResponse(out.pluginRouteFace, headers);
    }

    // GAP-020 (C3): a rejected channel.base_url is a local client/config error:
    // release the reservation, never bill it, and answer 400 without any
    // failover (the attempt already returned noRetry, so rr.attempts is 1).
    if (out.baseUrlRejected) {
      await releaseReservation();
      await rateLease?.fail();
      return relayErrorEnvelope(out.errorText, 'invalid_request_error', 400, headers);
    }

    // Q7 (F1): channels are configured but selection found none usable for
    // this priced model (every candidate disabled, or none eligible for the
    // group/plan). Release the reservation and fail the rate lease first,
    // then answer the distributor 503 — never bill(), never echo. Unpriced
    // unknown models keep the GAP-035 400 below; zero configured channels
    // (rr.noChannel with an empty channels table) keep the offline echo.
    if (isDistributorExhausted(rr.noChannel, modelPriced && (await channelsConfigured(env)))) {
      await releaseReservation();
      await rateLease?.fail();
      const face = distributorExhaustion({ model, group: billingGroup });
      return relayErrorEnvelope(face.message, face.type, face.status, headers, face.code);
    }

    // Q7b (F3): at least one attempt already ran, but retry re-selection
    // then found no remaining channel (every candidate cooled down after a
    // disable-worthy fault, or an auto-group retry selected a group without
    // a channel). Release the reservation and fail the rate lease first,
    // then answer the upstream retry-terminal face — never bill(), never
    // echo, and never the last upstream reply. attempt_budget_exhausted
    // keeps the legacy last-upstream face below (upstream parity), as do
    // the noRetry local faults (plugin/baseUrl/pool/soft), whose decisions
    // carry different reasons and never reach this gate.
    if (isRetryExhaustedNoChannel(rr.decision) && !rr.noChannel) {
      await releaseReservation();
      await rateLease?.fail();
      const face = retryExhaustedFace({ model, group: billingGroup, errorText: out.errorText || rr.errorText });
      return relayErrorEnvelope(face.message, face.type, face.status, headers, face.code);
    }

    // PXRFIX: the unknown-model check runs after channel selection, so its
    // 400 is a local client error: release the reservation, never bill it and
    // render the same envelope the entry-time gate used to produce.
    if (out.localError || (rr.noChannel && !modelPriced)) {
      await releaseReservation();
      await rateLease?.fail();
      return relayErrorEnvelope(`unknown model: ${model}`, 'invalid_request_error', 400, headers);
    }

    // No channel configured (and no global upstream): local echo.
    const echo = rr.noChannel || out.echo;
    if (echo) {
      const promptTokens = estimateTokens(JSON.stringify(body.messages || []));
      const content = `[newapi cloudflare] echo: ${extractLastUser(body.messages)}`;
      const completionTokens = estimateTokens(content);
      const usage = out.usage || {
        prompt_tokens: promptTokens, completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      };
      await bill(usage);
      if (wantStream) {
        return new Response(buildChatStream({
          id: 'chatcmpl-' + crypto.randomUUID(), created: nowSec(), model,
          content, usage, includeUsage,
        }), { status: 200, headers: sseHeaders(headers) });
      }
      const reply = {
        id: 'chatcmpl-' + crypto.randomUUID(), object: 'chat.completion', created: nowSec(), model,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens, total_tokens: 0 },
      };
      reply.usage.total_tokens = reply.usage.prompt_tokens + reply.usage.completion_tokens;
      return json(reply, 200, headers);
    }

    // Exhausted multi-key pool: local fault, 503, nothing billed. F2 adds
    // the machine code; status/type/message keep the existing local face.
    if (out.noKey) {
      await releaseReservation();
      await rateLease?.fail();
      return relayErrorEnvelope(out.errorText, 'service_unavailable', 503, headers, CHANNEL_NO_AVAILABLE_KEY_CODE);
    }

    // Transport exception (fetch rejected / invalid JSON) with no reply.
    if (rr.failed && !out.reply && !out.sse) {
      await releaseReservation();
      await rateLease?.fail();
      await chargeViolationFee(env, {
        user, token, model, groupRatio, group: billingGroup, requestId,
        upstreamRequestId: relayMeta.upstreamRequestId, channelId: activeChannel?.id || 0,
        error: out.errorText || rr.errorText || 'upstream error',
      });
      // GAP-035 type presence: a transport failure is a local 5xx fault, so it
      // uses the same existing domain value as the other two `api_error` 502
      // sites (handleCompletions/handleResponses) and as
      // `errorTypeForStatus(>=500)` — never `undefined`, which JSON.stringify
      // drops and leaves clients without an `error.type` key.
      return relayErrorEnvelope(rr.errorText || 'upstream error', 'api_error', 502, headers);
    }

    // Genuine SSE passthrough. Iteration 34 (issue #42): pass the runtime env
    // plus correlation metadata so the relay gains heartbeat / idle-timeout /
    // typed terminal frames. Without env the helper keeps legacy behaviour.
    if (out.sse && out.response) {
      let streamOut;
      if (out.converted && out.conversion) {
        // Iteration 41: the upstream stream speaks another protocol. Translate
        // its frames into OpenAI chat chunks (billing usage comes from the real
        // upstream frames; a prompt estimate is the fallback).
        streamOut = convertStream(out.response, {
          from: out.conversion.to,
          to: WIRE_OPENAI,
          model,
          id: 'chatcmpl-' + crypto.randomUUID(),
          created: nowSec(),
          headers: sseHeaders(headers),
          includeUsage,
          fallbackUsage: {
            prompt_tokens: estimateTokens(JSON.stringify(body.messages || [])),
            completion_tokens: 0,
          },
          onUsage: (usage, success = true) => bill(usage, success),
        });
      } else {
        streamOut = passthroughUpstreamStream(out.response, headers, (usage) => bill(usage), {
          env,
          id: 'chatcmpl-' + crypto.randomUUID(),
          created: nowSec(),
          model,
          requestId,
          upstream: channelLabel,
          degraded: rr.attempts > 1,
          // Upstream ResponseText2Usage parity: a stream without a usage frame
          // (no stream_options.include_usage) is still billed from the response
          // text instead of settling 0 tokens / writing an empty-usage log row.
          fallbackPrompt: estimateTokens(JSON.stringify(body.messages || [])),
        });
      }
      streamOut.headers.set('x-newapi-channel', channelLabel);
      streamOut.headers.set('x-newapi-upstream-model', upstreamModel);
      streamOut.headers.set('x-newapi-group', billingGroup);
      streamOut.headers.set('x-newapi-group-ratio', String(groupRatio));
      if (autoPlan && autoPlan.enabled) {
        streamOut.headers.set('x-newapi-auto-groups', JSON.stringify(autoPlan.groups));
        streamOut.headers.set('x-newapi-attempt-groups', JSON.stringify(rr.attemptGroups || []));
      }
      streamOut.headers.set('x-newapi-attempts', String(rr.attempts));
      return streamOut;
    }

    // JSON reply (HTTP success or upstream HTTP error body — legacy returns
    // it with 200 and bills according to the upstream status).
    const reply = out.reply || {};
    const upstreamOk = Number(out.status) >= 200 && Number(out.status) < 300 && !out.softError;
    // Soft error (HTTP 2xx + error envelope): the native wire relays the
    // envelope from the reply; the conversion bridge renders it in the client
    // protocol (a Responses envelope must not surface `choices`-shaped chat).
    const softReply = out.softReply || reply;
    if (out.softError) {
      // Never charge; show the envelope's real status so audits see the cause
      // (e.g. a pushed-down previous_response_id rejected inside a 200).
      await releaseReservation();
      await rateLease?.fail();
      await chargeViolationFee(env, {
        user, token, model, groupRatio, group: billingGroup, requestId,
        upstreamRequestId: relayMeta.upstreamRequestId, channelId: activeChannel?.id || 0,
        error: softReply,
      });
      headers['x-newapi-upstream-status'] = String(out.softStatus || 200);
      return json(softReply, Number(out.status) || 200, headers);
    }
    await bill(reply.usage, upstreamOk);
    if (!upstreamOk) {
      await chargeViolationFee(env, {
        user, token, model, groupRatio, group: billingGroup, requestId,
        upstreamRequestId: relayMeta.upstreamRequestId, channelId: activeChannel?.id || 0,
        error: reply?.error || out.errorText || reply,
      });
    }
    if (wantStream) {
      return new Response(completionToStream(reply, { includeUsage }), {
        status: 200, headers: sseHeaders(headers),
      });
    }
    return json(reply, 200, headers);
  }

  // GAP-035 type presence: unknown relay path. 404 already has a local domain
  // value (`src/channels/common.js:errorTypeForStatus`), so reuse it instead of
  // passing `undefined` (which JSON.stringify drops).
  return relayErrorEnvelope('not found', 'not_found_error', 404, headers);
}

// ---------------- Anthropic Messages protocol (iteration 11) ----------------
// POST /v1/messages — the Claude-compatible relay that upstream New API exposes
// as RelayFormatClaude and one-api-workers lists as a first-class proxy route.
// Mirrors the OpenAI path (channel selection, model_mapping, group-ratio billing,
// SSE streaming) but speaks the Anthropic wire format end-to-end.
async function handleAnthropicMessages(request, env, headers, token, user, apiKey, pricingCfg, groupCtx, rateLease) {
  // Iteration 26: the correlation id lives on the shared response headers; the
  // provider echo is captured per upstream call below.
  const requestId = headers[REQUEST_ID_HEADER] || '';
  const relayMeta = { upstreamRequestId: '' };
  const startedAt = Math.floor(Date.now() / 1000);
  let body = await request.json().catch(() => ({}));
  // Gap report row #35: request plugins run before token/model/upstream work.
  const rpStage = await runRequestPluginStage(env, {
    body, model: body?.model || '', group: groupCtx.group, path: '/v1/messages',
  });
  if (rpStage.rejected) {
    await rateLease?.fail();
    return anthropicError(rpStage.rejected.message, ERR.INVALID_REQUEST, rpStage.rejected.status, headers);
  }
  body = rpStage.body;
  const affinity = channelAffinity.requestAffinityContext({ request, user, body, path: '/v1/messages' });
  const model = String(body.model || '');
  if (!tokenModelAllowsModel(token.model_limits, model)) {
    await rateLease?.fail();
    return anthropicError('model not allowed for this token', ERR.PERMISSION, 403, headers);
  }

  // Same weighted channel selection + model_mapping as the OpenAI path, using
  // the token's effective group (upstream using_group). Native type-14 channels
  // are preferred; OpenAI-compatible / Gemini channels are conversion fallbacks
  // handled by protocol_convert.js.
  const channel = await selectRelayChannel(env, model, groupCtx.group, 'anthropic', null, affinity);
  // PXRFIX: like the Responses/Gemini gates, an unpriced model is not a hard
  // 400 at the entry: it is served when the token names it and the selected
  // channel explicitly lists it (ratio 1 at settlement). Unknown models with
  // no such channel keep the original 400.
  if (!pricing.isKnownModel(model, pricingCfg) && !channelClaimsModel(channel, model)) {
    await rateLease?.fail();
    return anthropicError(`unknown model: ${model}`, ERR.NOT_FOUND, 400, headers);
  }
  let upstreamModel = model;
  if (channel?.model_mapping) {
    try {
      const mm = JSON.parse(channel.model_mapping);
      if (mm && typeof mm === 'object' && mm[model]) upstreamModel = String(mm[model]);
    } catch { /* malformed mapping: use original model */ }
  }
  const relayBase = relayBaseUrl(channel, env);
  if (!relayBase.ok) {
    await rateLease?.fail();
    return anthropicError(`channel base_url rejected: ${relayBase.reason}`, ERR.PERMISSION, 400, headers);
  }
  const relayResolved = await relayBaseUrlResolved(channel, env);
  if (!relayResolved.ok) {
    await rateLease?.fail();
    return anthropicError(`channel base_url rejected: ${relayResolved.reason}`, ERR.PERMISSION, 400, headers);
  }
  // Q7 (F1): priced model + no selected channel + channels configured + no
  // env upstream fallback => distributor 503 in the Anthropic shell (no
  // `code` field, matching ToClaudeError). The unpriced-unknown 400 above
  // and the no-upstream echo below are unchanged; no reservation exists yet,
  // so failure cleanup is the rate lease only.
  if (isDistributorExhausted(
    !channel,
    pricing.isKnownModel(model, pricingCfg) && !relayBase.base && (await channelsConfigured(env)),
  )) {
    await rateLease?.fail();
    const face = distributorExhaustion({ model, group: groupCtx.group });
    return anthropicError(face.message, face.anthropicType, face.status, headers);
  }
  const upstream = relayBase.base;
  const channelLabel = channel ? `${channel.name}#${channel.id}` : 'direct';
  headers['x-newapi-channel'] = channelLabel;
  headers['x-newapi-upstream-model'] = upstreamModel;
  // Iteration 28: same multi-key resolution as the OpenAI path.
  const keySel = await channelKeyForRelay(env, channel, headers);
  if (!keySel.ok) {
    await rateLease?.fail();
    return anthropicError(`渠道 ${channelLabel} 没有可用密钥`, ERR.API, 503, headers);
  }
  const upstreamKey = channel
    ? (keySel.key || env.UPSTREAM_API_KEY || apiKey)
    : (env.UPSTREAM_API_KEY || apiKey);
  const keyNote = keyLogSuffix(keySel);

  const billingGroup = groupCtx.group;
  const groupRatio = groupCtx.ratio;
  headers['x-newapi-group'] = billingGroup;
  headers['x-newapi-group-ratio'] = String(groupRatio);

  const chargeViolation = (error) => chargeViolationFee(env, {
    user, token, model, groupRatio, group: billingGroup, requestId,
    upstreamRequestId: relayMeta.upstreamRequestId, channelId: channel?.id || 0, error,
  });

  // Iteration 20: reserve before contacting upstream (see the OpenAI path).
  const reservation = await billing.reserveForRelay(env.DB, {
    token, user, model, body, groupRatio, cfg: pricingCfg,
  });
  if (!reservation.ok) {
    await rateLease?.fail();
    const msg = reservation.reason === 'user_quota' ? 'insufficient user quota' : 'insufficient quota';
    return anthropicError(msg, ERR.RATE_LIMIT, 429, headers);
  }
  let reservationOpen = true;
  async function releaseReservation() {
    if (!reservationOpen) return;
    reservationOpen = false;
    try {
      await billing.releaseForRelay(env.DB, {
        tokenId: token.id, userId: user.id, reserved: reservation.reserved,
      });
    } catch (e) {
      console.error('quota reservation release failed', e);
    }
  }

  // Anthropic usage uses input_tokens/output_tokens; map to the shared bill().
  async function bill(usage, success = true) {
    if (!reservationOpen) return;
    reservationOpen = false;
    if (success) rateLease?.commit();
    else await rateLease?.fail();
    const u = usage || {};
    const settled = pricing.computeQuota({
      model, usage: u, semantic: 'anthropic', groupRatio, cfg: pricingCfg,
    });
    const cost = settled.quota;
    const cacheNote = (settled.usage.cached || settled.usage.cache_creation)
      ? ` | 缓存读: ${settled.usage.cached} | 缓存写: ${settled.usage.cache_creation}` : '';
    try {
      await billing.settleForRelay(env.DB, {
        tokenId: token.id, userId: user.id, reserved: reservation.reserved, actual: cost,
      });
    } catch (e) {
      console.error('quota settlement failed', e);
    }
    await db.addLog(env.DB, {
      user_id: user.id, token_id: token.id, token_name: token.name, model_name: model,
      type: 2, content: `模型: ${model} | 协议: anthropic | 渠道: ${channelLabel} | 分组: ${billingGroup}(x${groupRatio})${keyNote}${cacheNote}`,
      quota: cost, prompt_tokens: settled.usage.prompt, completion_tokens: settled.usage.completion, group_name: billingGroup,
      // Iteration 25: cache token breakdown for dashboard analytics.
      cache_read_tokens: settled.usage.cached, cache_creation_tokens: settled.usage.cache_creation,
      // Iteration 17: persist the upstream channel id for admin log audit.
      channel_id: channel?.id || 0,
      // Iteration 26: correlation ids (see request_id.js).
      request_id: requestId,
      upstream_request_id: relayMeta.upstreamRequestId,
      ...logExtraFields({
        request, user, startedAt, isStream: body.stream === true,
        other: {
          cache_tokens: settled.usage.cached || 0,
          cache_write_tokens: settled.usage.cache_creation || 0,
        },
      }),
    });
  }

  // Mirror the Gemini relay's error-header policy on the native Anthropic
  // path: keep newapi metadata but forward upstream content-type and
  // retry-after so Anthropic SDKs can honour rate limits. Happy-path headers
  // are deliberately untouched.
  function anthropicErrorHeaders(upHeaders) {
    const out = { ...headers };
    if (upHeaders) {
      const contentType = upHeaders.get('content-type');
      if (contentType) out['content-type'] = contentType;
      const retryAfter = upHeaders.get('retry-after');
      if (retryAfter) out['retry-after'] = retryAfter;
    }
    return out;
  }

  // Anthropic relays upstream to /v1/messages with x-api-key + anthropic-version.
  // A conversion fallback instead targets the channel's own wire format
  // (OpenAI /v1/chat/completions or Gemini :generateContent).
  const { adapter, conversion, identity, pluginRouteFace: anthropicPluginFace }
    = relayChannelBinding(WIRE_ANTHROPIC, channel, clientRequestInfo(request, model));
  // Q6: the plugin route owns this path with another method / rejects the
  // model scope — answer the upstream face instead of calling the channel.
  if (anthropicPluginFace) {
    await releaseReservation();
    return pluginRouteResponse(anthropicPluginFace, headers);
  }
  const wantStream = body.stream === true;
  const anthropicVersion = request.headers.get('anthropic-version') || '2023-06-01';
  const upstreamBody = identity
    ? { ...body, model: upstreamModel }
    : conversion.converter.request(body, { model: upstreamModel, stream: wantStream });
  const callUpstream = async (extra) => {
    const endpoint = adapter.protocol === WIRE_GEMINI
      ? adapter.endpoint(upstream, { model: upstreamModel, stream: wantStream })
      : adapter.endpoint(upstream);
    const payload = identity ? { ...upstreamBody, ...(extra || {}) } : upstreamBody;
    const res = await relayFetch(endpoint, {
      method: 'POST',
      headers: adapter.authHeaders({ apiKey: upstreamKey, anthropicVersion }),
      body: JSON.stringify(payload),
    }, { env });
    relayMeta.upstreamRequestId = upstreamRequestIdFromHeaders(res.headers);
    return res;
  };
  const convertUpstreamBody = (reply, ok, status) => {
    if (identity) return reply;
    if (!ok) return convertError(WIRE_ANTHROPIC, reply, status);
    if (reply && typeof reply === 'object' && reply.error) {
      return convertError(WIRE_ANTHROPIC, reply, 200);
    }
    return conversion.converter.response(reply, { model });
  };

  if (wantStream) {
    if (upstream) {
      let r;
      try { r = await callUpstream({ stream: true }); }
      catch (e) {
        await releaseReservation();
        await rateLease?.fail();
        await chargeViolation(e?.message || String(e));
        return anthropicError('upstream error: ' + String(e.message || e), ERR.API, 502, headers);
      }
      const ssrfMsg = ssrfRejectReason(r);
      if (ssrfMsg) {
        await releaseReservation();
        await rateLease?.fail();
        return anthropicError(`channel base_url rejected: ${ssrfMsg}`, ERR.PERMISSION, 400, headers);
      }
      const ct = String(r.headers?.get?.('content-type') || '').toLowerCase();
      if (r.ok && ct.includes('text/event-stream') && r.body) {
        const out = identity
          ? passthroughAnthropicStream(r, headers, (usage) => bill(usage), {
            // Upstream HandleStreamFinalResponse parity: fill the missing usage
            // half from the streamed text when the provider omits it.
            fallbackPrompt: anthropicInputTokens(body),
          })
          : convertStream(r, {
            from: conversion.to,
            to: WIRE_ANTHROPIC,
            model,
            headers: anthropicStreamHeaders(headers),
            fallbackUsage: { prompt_tokens: anthropicInputTokens(body), completion_tokens: 0 },
            onUsage: (usage, success = true) => bill(usage, success),
          });
        for (const [k, v] of Object.entries({
          'x-newapi-channel': channelLabel, 'x-newapi-upstream-model': upstreamModel,
          'x-newapi-group': billingGroup, 'x-newapi-group-ratio': String(groupRatio),
        })) out.headers.set(k, v);
        return out;
      }
      // A non-2xx reply to a streaming request is an upstream rejection, not
      // a billable message stream. Release the hold and relay the provider's
      // error envelope with its real status/headers (same shape as the
      // non-streaming error path) instead of an empty successful SSE.
      if (!r.ok) {
        const rawError = await r.json().catch(() => null);
        await releaseReservation();
        await rateLease?.fail();
        const converted = convertUpstreamBody(rawError, false, r.status);
        const replyError = (converted && typeof converted === 'object'
          && (converted.type === 'error' || converted.error))
          ? converted
          : {
            type: 'error',
            error: {
              type: r.status === 429 ? ERR.RATE_LIMIT
                : r.status === 401 || r.status === 403 ? ERR.AUTHENTICATION
                  : ERR.API,
              message: rawError?.error?.message || rawError?.message || `upstream HTTP ${r.status}`,
            },
          };
        return json(replyError, r.status, anthropicErrorHeaders(r.headers));
      }
      // Upstream ignored stream:true and returned JSON — convert to Anthropic SSE.
      const raw = await r.json().catch(() => ({}));
      const soft = r.ok ? upstreamErrorEnvelope(raw) : null;
      const reply = convertUpstreamBody(raw, r.ok && !soft, r.status);
      const inT = reply?.usage?.input_tokens ?? anthropicInputTokens(body);
      const outT = reply?.usage?.output_tokens ?? anthropicEstimateTokens(contentText(reply?.content));
      await bill(reply?.usage || { input_tokens: inT, output_tokens: outT }, r.ok && !soft);
      if (soft) {
        await chargeViolation(soft);
        headers['x-newapi-upstream-status'] = String(soft.status);
      }
      // A soft error is relayed as the JSON error document (released, not
      // charged), never dressed up as an empty message stream.
      if (soft) return json(reply, 200, headers);
      return new Response(buildMessageStream({
        id: reply?.id, model, content: contentText(reply?.content), input: inT, output: outT,
      }), { status: 200, headers: anthropicStreamHeaders(headers) });
    }

    // No upstream: stream a deterministic local echo in Anthropic format.
    const inT = anthropicInputTokens(body);
    const content = `[newapi cloudflare] anthropic echo: ${anthropicLastUser(body.messages)}`;
    const outT = anthropicEstimateTokens(content);
    await bill({ prompt_tokens: inT, completion_tokens: outT });
    return new Response(buildMessageStream({ model, content, input: inT, output: outT }), {
      status: 200, headers: anthropicStreamHeaders(headers),
    });
  }

  // ---------------- non-streaming ----------------
  let reply;
  let upstreamOk = true;
  let upstreamStatus = 200;
  let upstreamResponseHeaders = null;
  if (upstream) {
    try {
      const r = await callUpstream();
      upstreamStatus = r.status;
      upstreamResponseHeaders = r.headers;
      const ssrfMsg = ssrfRejectReason(r);
      if (ssrfMsg) {
        await releaseReservation();
        await rateLease?.fail();
        return anthropicError(`channel base_url rejected: ${ssrfMsg}`, ERR.PERMISSION, 400, headers);
      }
      const raw = await r.json();
      // HTTP 2xx + error envelope: a failure that must never settle as success
      // (also on the native Anthropic wire, where the body is relayed as-is).
      const soft = r.ok ? upstreamErrorEnvelope(raw) : null;
      upstreamOk = r.ok && !soft;
      reply = convertUpstreamBody(raw, upstreamOk, r.status);
      if (soft) {
        // Native wire: relay the upstream document; bridge: client envelope.
        if (!identity) reply = { type: 'error', error: { type: 'api_error', message: soft.message } };
        headers['x-newapi-upstream-status'] = String(soft.status);
        // PXRFIX: a HTTP-200 error envelope must never settle as a consume
        // log. Release the hold here (bill() is then a no-op), matching the
        // OpenAI chat relay's soft-error path.
        await releaseReservation();
        await rateLease?.fail();
      }
    } catch (e) {
      await releaseReservation();
      await rateLease?.fail();
      await chargeViolation(e?.message || String(e));
      return anthropicError('upstream error: ' + String(e.message || e), ERR.API, 502, headers);
    }
  } else {
    const inT = anthropicInputTokens(body);
    const content = `[newapi cloudflare] anthropic echo: ${anthropicLastUser(body.messages)}`;
    reply = buildMessage({
      model, content, input: inT, output: anthropicEstimateTokens(content),
    });
  }
  const usage = reply?.usage || {};
  await bill(usage, upstreamOk);
  if (!upstreamOk) await chargeViolation(reply?.error || reply);
  // A hard upstream rejection must reach Anthropic SDKs with its real HTTP
  // status (400/401/429/...) and retry-after header; HTTP-200 soft errors and
  // local echo keep the existing envelope/status.
  const hardUpstreamError = !upstreamOk && upstreamStatus >= 400;
  return json(reply, hardUpstreamError ? upstreamStatus : 200,
    hardUpstreamError ? anthropicErrorHeaders(upstreamResponseHeaders) : headers);
}

// ---------------- raw tool endpoints (iteration 40) ----------------
async function handleToolProxy(request, env, headers, token, user, pricingCfg, groupCtx, rateLease, toolPath) {
  const requestId = headers[REQUEST_ID_HEADER] || '';
  const relayMeta = { upstreamRequestId: '' };
  const startedAt = Math.floor(Date.now() / 1000);
  function tpErr(message, status, type = 'invalid_request_error', code) {
    const error = { message, type };
    if (code) error.code = code;
    return json({ error }, status, headers);
  }

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    await rateLease?.fail();
    return tpErr('请求体必须是 JSON 对象', 400);
  }
  const model = String(body.model || '');
  if (!model) {
    await rateLease?.fail();
    return tpErr('缺少必填参数 model', 400);
  }
  if (!pricing.isKnownModel(model, pricingCfg)) {
    await rateLease?.fail();
    return tpErr(`unknown model: ${model}`, 400);
  }
  if (!tokenModelAllowsModel(token.model_limits, model)) {
    await rateLease?.fail();
    return tpErr('model not allowed for this token', 403, 'permission_error');
  }

  const channel = await db.selectChannel(
    env.DB, model, groupCtx.group, null, channelSelectOptions('openai')
  );
  let upstreamModel = model;
  if (channel?.model_mapping) {
    try {
      const mm = JSON.parse(channel.model_mapping);
      if (mm && typeof mm === 'object' && mm[model]) upstreamModel = String(mm[model]);
    } catch { /* malformed mapping: use original model */ }
  }
  const relayBase = relayBaseUrl(channel, env);
  if (!relayBase.ok) {
    await rateLease?.fail();
    return tpErr(`channel base_url rejected: ${relayBase.reason}`, 400);
  }
  const relayResolved = await relayBaseUrlResolved(channel, env);
  if (!relayResolved.ok) {
    await rateLease?.fail();
    return tpErr(`channel base_url rejected: ${relayResolved.reason}`, 400);
  }
  const upstream = relayBase.base;
  if (!upstream) {
    await rateLease?.fail();
    return tpErr('no upstream channel configured for this endpoint', 503, 'service_unavailable');
  }
  const channelLabel = channel ? `${channel.name}#${channel.id}` : 'direct';
  headers['x-newapi-channel'] = channelLabel;
  headers['x-newapi-upstream-model'] = upstreamModel;
  headers['x-newapi-group'] = groupCtx.group;
  headers['x-newapi-group-ratio'] = String(groupCtx.ratio);

  const keySel = await channelKeyForRelay(env, channel, headers);
  if (!keySel.ok) {
    await rateLease?.fail();
    return tpErr(`渠道 ${channelLabel} 没有可用密钥`, 503, 'service_unavailable', CHANNEL_NO_AVAILABLE_KEY_CODE);
  }
  const upstreamKey = channel
    ? (keySel.key || env.UPSTREAM_API_KEY || token.key)
    : (env.UPSTREAM_API_KEY || token.key);
  const keyNote = keyLogSuffix(keySel);

  const charge = toolProxy.toolProxyQuota({
    model, body, groupRatio: groupCtx.ratio, cfg: pricingCfg,
  });
  const reservation = await billing.reserveForRelay(env.DB, {
    token, user, model, body, groupRatio: groupCtx.ratio, cfg: pricingCfg, quota: charge.quota,
  });
  if (!reservation.ok) {
    await rateLease?.fail();
    return tpErr(
      reservation.reason === 'user_quota' ? 'insufficient user quota' : 'insufficient quota',
      429, 'insufficient_quota'
    );
  }
  let reservationOpen = true;
  async function releaseReservation() {
    if (!reservationOpen) return;
    reservationOpen = false;
    try {
      await billing.releaseForRelay(env.DB, {
        tokenId: token.id, userId: user.id, reserved: reservation.reserved,
      });
    } catch (e) {
      console.error('tool proxy reservation release failed', e);
    }
  }

  let res;
  try {
    res = await relayFetch(`${upstream.replace(/\/$/, '')}${toolPath}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${upstreamKey}`,
      },
      body: JSON.stringify({ ...body, model: upstreamModel }),
    }, { env });
    relayMeta.upstreamRequestId = upstreamRequestIdFromHeaders(res.headers);
  } catch (e) {
    await releaseReservation();
    await rateLease?.fail();
    return tpErr('upstream error: ' + String(e.message || e), 502, 'api_error');
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    await releaseReservation();
    await rateLease?.fail();
    return new Response(text || JSON.stringify({
      error: { message: `upstream HTTP ${res.status}`, type: 'api_error' },
    }), {
      status: res.status,
      headers: { ...headers, 'content-type': res.headers.get('content-type') || 'application/json' },
    });
  }

  reservationOpen = false;
  rateLease?.commit();
  try {
    await billing.settleForRelay(env.DB, {
      tokenId: token.id, userId: user.id, reserved: reservation.reserved, actual: charge.quota,
    });
  } catch (e) {
    console.error('tool proxy quota settlement failed', e);
  }
  await db.addLog(env.DB, {
    user_id: user.id, token_id: token.id, token_name: token.name, model_name: model,
    type: 2,
    content: `模型: ${model} | 协议: ${toolPath} | 渠道: ${channelLabel} | 分组: ${groupCtx.group}(x${groupCtx.ratio}) | 工具调用${keyNote}`,
    quota: charge.quota,
    prompt_tokens: charge.promptTokens,
    completion_tokens: 0,
    group_name: groupCtx.group,
    channel_id: channel?.id || 0,
    request_id: requestId,
    upstream_request_id: relayMeta.upstreamRequestId,
    ...logExtraFields({
      request, user, startedAt, isStream: false, other: { protocol: toolPath },
    }),
  });

  return new Response(res.body, {
    status: 200,
    headers: { ...headers, 'content-type': res.headers.get('content-type') || 'application/json' },
  });
}

// ---------------- OpenAI Responses protocol (iteration 12) ----------------
// POST /v1/responses — the OpenAI Responses API relay that upstream New API
// exposes as RelayFormatOpenAIResponses and one-api-workers lists as a
// first-class proxy. Reuses channel selection, model_mapping, group-ratio
// billing and token checks, but speaks the Responses wire format end-to-end.
async function handleResponses(request, env, headers, token, user, apiKey, pricingCfg, groupCtx, rateLease, options = {}) {
  // Iteration 26: the correlation id lives on the shared response headers; the
  // provider echo is captured per upstream call below.
  const requestId = headers[REQUEST_ID_HEADER] || '';
  const relayMeta = { upstreamRequestId: '' };
  const startedAt = Math.floor(Date.now() / 1000);
  const compact = options.compact === true;
  let body = await request.json().catch(() => ({}));
  // Gap report row #35: request plugins run before affinity/channel selection.
  const rpStage = await runRequestPluginStage(env, {
    body, model: body?.model || '', group: groupCtx.group, path: '/v1/responses',
  });
  if (rpStage.rejected) {
    await rateLease?.fail();
    return relayErrorEnvelope(rpStage.rejected.message, 'invalid_request_error', rpStage.rejected.status, headers, rpStage.rejected.code);
  }
  body = rpStage.body;
  const affinity = channelAffinity.requestAffinityContext({ request, user, body, path: '/v1/responses' });
  const payload = compact ? normalizeResponsesCompactionRequest(body) : body;
  const model = String(body.model || '');
  const modelPriced = pricing.isKnownModel(model, pricingCfg);
  if (!modelPriced && !tokenModelAllowsModel(token.model_limits, model)) {
    await rateLease?.fail();
    return relayErrorEnvelope(`unknown model: ${model}`, 'invalid_request_error', 400, headers);
  }
  if (!tokenModelAllowsModel(token.model_limits, model)) {
    await rateLease?.fail();
    return relayErrorEnvelope('model not allowed for this token', 'permission_error', 403, headers);
  }

  // Same weighted channel selection + model_mapping as the other protocols.
  // Native OpenAI-compatible channels keep serving /v1/responses natively.
  // Anthropic/Gemini channels are conversion fallbacks: the Responses request
  // is translated to chat, then to that channel's wire format, and the reply
  // is rendered back into a Responses object. The compact endpoint is
  // OpenAI-Responses-specific and stays native-only.
  const channel = compact
    ? await db.selectChannel(env.DB, model, groupCtx.group, null, channelSelectOptions('openai'))
    : await selectRelayChannel(env, model, groupCtx.group, 'responses', null, affinity);
  let upstreamModel = model;
  if (channel?.model_mapping) {
    try {
      const mm = JSON.parse(channel.model_mapping);
      if (mm && typeof mm === 'object' && mm[model]) upstreamModel = String(mm[model]);
    } catch { /* malformed mapping: use original model */ }
  }
  const relayBase = relayBaseUrl(channel, env);
  if (!relayBase.ok) {
    await rateLease?.fail();
    return relayErrorEnvelope(`channel base_url rejected: ${relayBase.reason}`, 'invalid_request_error', 400, headers);
  }
  const relayResolved = await relayBaseUrlResolved(channel, env);
  if (!relayResolved.ok) {
    await rateLease?.fail();
    return relayErrorEnvelope(`channel base_url rejected: ${relayResolved.reason}`, 'invalid_request_error', 400, headers);
  }
  const upstream = relayBase.base;
  const channelLabel = channel ? `${channel.name}#${channel.id}` : 'direct';
  // An unpriced model is only admissible when the token names it explicitly and
  // an OpenAI-wire channel claims it in its model list (new-api wildcard
  // behaviour, priced at ratio 1).
  if (!modelPriced && !channelClaimsModel(channel, model)) {
    await rateLease?.fail();
    return relayErrorEnvelope(`unknown model: ${model}`, 'invalid_request_error', 400, headers);
  }
  headers['x-newapi-channel'] = channelLabel;
  headers['x-newapi-upstream-model'] = upstreamModel;
  // Iteration 28: same multi-key resolution as the other protocols.
  const keySel = await channelKeyForRelay(env, channel, headers);
  if (!keySel.ok) {
    await rateLease?.fail();
    return relayErrorEnvelope(`渠道 ${channelLabel} 没有可用密钥`, 'service_unavailable', 503, headers, CHANNEL_NO_AVAILABLE_KEY_CODE);
  }
  const upstreamKey = channel
    ? (keySel.key || env.UPSTREAM_API_KEY || apiKey)
    : (env.UPSTREAM_API_KEY || apiKey);
  const keyNote = keyLogSuffix(keySel);

  const billingGroup = groupCtx.group;
  const groupRatio = groupCtx.ratio;
  headers['x-newapi-group'] = billingGroup;
  headers['x-newapi-group-ratio'] = String(groupRatio);

  const chargeViolation = (error) => chargeViolationFee(env, {
    user, token, model, groupRatio, group: billingGroup, requestId,
    upstreamRequestId: relayMeta.upstreamRequestId, channelId: channel?.id || 0, error,
  });

  // Iteration 20: reserve before contacting upstream (see the OpenAI path).
  // Compact bills the filtered payload, matching upstream's prompt-estimate
  // repricing for /v1/responses/compact.
  const reservation = await billing.reserveForRelay(env.DB, {
    token, user, model, body: payload, groupRatio, cfg: pricingCfg,
  });
  if (!reservation.ok) {
    await rateLease?.fail();
    const msg = reservation.reason === 'user_quota' ? 'insufficient user quota' : 'insufficient quota';
    return relayErrorEnvelope(msg, 'insufficient_quota', 429, headers);
  }
  let reservationOpen = true;
  async function releaseReservation() {
    if (!reservationOpen) return;
    reservationOpen = false;
    try {
      await billing.releaseForRelay(env.DB, {
        tokenId: token.id, userId: user.id, reserved: reservation.reserved,
      });
    } catch (e) {
      console.error('quota reservation release failed', e);
    }
  }

  // Responses usage uses input_tokens/output_tokens; map to the shared bill().
  async function bill(usage, success = true) {
    if (!reservationOpen) return;
    reservationOpen = false;
    if (success) rateLease?.commit();
    else await rateLease?.fail();
    const u = usage || {};
    const settled = pricing.computeQuota({ model, usage: u, groupRatio, cfg: pricingCfg, request: { body } });
    const cost = settled.quota;
    const cacheNote = (settled.usage.cached || settled.usage.cache_creation)
      ? ` | 缓存读: ${settled.usage.cached} | 缓存写: ${settled.usage.cache_creation}` : '';
    try {
      await billing.settleForRelay(env.DB, {
        tokenId: token.id, userId: user.id, reserved: reservation.reserved, actual: cost,
      });
    } catch (e) {
      console.error('quota settlement failed', e);
    }
    await db.addLog(env.DB, {
      user_id: user.id, token_id: token.id, token_name: token.name, model_name: model,
      type: 2, content: `模型: ${model} | 协议: ${compact ? 'responses-compact' : 'responses'} | 渠道: ${channelLabel} | 分组: ${billingGroup}(x${groupRatio})${keyNote}${cacheNote}`,
      quota: cost, prompt_tokens: settled.usage.prompt, completion_tokens: settled.usage.completion, group_name: billingGroup,
      // Iteration 25: cache token breakdown for dashboard analytics.
      cache_read_tokens: settled.usage.cached, cache_creation_tokens: settled.usage.cache_creation,
      // Iteration 17: persist the upstream channel id for admin log audit.
      channel_id: channel?.id || 0,
      // Iteration 26: correlation ids (see request_id.js).
      request_id: requestId,
      upstream_request_id: relayMeta.upstreamRequestId,
      ...logExtraFields({
        request, user, startedAt, isStream: !compact && body.stream === true,
        other: {
          cache_tokens: settled.usage.cached || 0,
          cache_write_tokens: settled.usage.cache_creation || 0,
        },
      }),
    });
  }

  // Iteration 41: resolve the selected channel's wire format. Native
  // OpenAI-compatible channels receive the Responses body unchanged; anything
  // else goes through the canonical-chat bridge.
  const channelWire = channel
    ? (adapterForChannelType(channel.type, WIRE_OPENAI)?.protocol || WIRE_OPENAI)
    : WIRE_OPENAI;
  const convertedChannel = channelWire !== WIRE_OPENAI;
  const wireAdapter = channel ? adapterForChannelType(channel.type, WIRE_OPENAI) : OPENAI_ADAPTER;
  const upstreamBody = convertedChannel
    ? fromChatRequest(
      channelWire,
      toChatRequest(WIRE_RESPONSES, payload, { model: upstreamModel, stream: !compact && payload.stream === true }),
      { model: upstreamModel, stream: !compact && payload.stream === true },
    )
    : { ...payload, model: upstreamModel };
  const upstreamPath = compact ? '/v1/responses/compact' : '/v1/responses';
  const callUpstream = async (extra) => {
    const endpoint = convertedChannel
      ? (wireAdapter.protocol === WIRE_GEMINI
        ? wireAdapter.endpoint(upstream, { model: upstreamModel, stream: !compact })
        : wireAdapter.endpoint(upstream))
      : `${upstream.replace(/\/$/, '')}${upstreamPath}`;
    const upHeaders = convertedChannel
      ? wireAdapter.authHeaders({ apiKey: upstreamKey })
      : { 'content-type': 'application/json', authorization: `Bearer ${upstreamKey}` };
    const res = await relayFetch(endpoint, {
      method: 'POST',
      headers: upHeaders,
      body: JSON.stringify(convertedChannel ? upstreamBody : { ...upstreamBody, ...(extra || {}) }),
    }, { env });
    relayMeta.upstreamRequestId = upstreamRequestIdFromHeaders(res.headers);
    return res;
  };
  const convertUpstreamReply = (reply, ok, status) => {
    if (!convertedChannel) return reply;
    if (!ok) return convertError(WIRE_OPENAI, reply, status);
    const soft = upstreamErrorEnvelope(reply);
    if (soft && !reply.choices && !reply.candidates) {
      return convertError(WIRE_RESPONSES, reply, soft.status);
    }
    return fromChatReply(
      WIRE_RESPONSES,
      toChatReply(channelWire, reply, { model }),
      { model, prior },
    );
  };

  // Fields echoed back into the Responses object for client continuity.
  const prior = {};
  if (payload.previous_response_id) prior.previous_response_id = payload.previous_response_id;
  if (typeof payload.temperature === 'number') prior.temperature = payload.temperature;
  if (typeof payload.top_p === 'number') prior.top_p = payload.top_p;
  if (payload.store !== undefined) prior.store = !!payload.store;
  // The compact endpoint returns a compaction object, not a chat response.
  if (compact) prior.object = 'response.compaction';

  // previous_response_id is provider-held conversation state. The native-wire
  // relay passes it through untouched (including to an OpenAI-compatible
  // channel serving an Anthropic/Gemini model — same wire, upstream resolves
  // it). The chat bridge only forwards it on the channel's own wire; on a
  // cross-wire channel it would be silently dropped, so fail loudly instead.
  if (convertedChannel && payload.previous_response_id) {
    const prevWire = adapterForChannelType(channel?.type ?? null, WIRE_OPENAI)?.protocol;
    if (prevWire !== channelWire) {
      await releaseReservation();
      await rateLease?.fail();
      return relayErrorEnvelope(
        `previous_response_id cannot be relayed to channel ${channelLabel}: `
          + `${channelWire} upstream is reached through a ${WIRE_OPENAI} chat conversion, which is stateless`,
        'invalid_request_error', 400, headers, CONVERSION_ERROR,
      );
    }
  }

  // Compact is a synchronous endpoint; stream is not part of its contract.
  const wantStream = !compact && body.stream === true;

  if (wantStream) {
    if (upstream) {
      let r;
      try { r = await callUpstream({ stream: true }); }
      catch (e) {
        await releaseReservation();
        await rateLease?.fail();
        await chargeViolation(e?.message || String(e));
        return relayErrorEnvelope('upstream error: ' + String(e.message || e), 'api_error', 502, headers);
      }
      const ssrfMsg = ssrfRejectReason(r);
      if (ssrfMsg) {
        await releaseReservation();
        await rateLease?.fail();
        return relayErrorEnvelope(`channel base_url rejected: ${ssrfMsg}`, 'invalid_request_error', 400, headers);
      }
      const ct = String(r.headers?.get?.('content-type') || '').toLowerCase();
      if (r.ok && ct.includes('text/event-stream') && r.body) {
        const out = convertedChannel
          ? convertStream(r, {
            from: channelWire,
            to: WIRE_RESPONSES,
            model,
            prior,
            headers: sseHeaders(headers),
            fallbackUsage: {
              prompt_tokens: responsesInputTokens(payload),
              completion_tokens: 0,
            },
            onUsage: (usage, success = true) => bill(usage, success),
          })
          : passthroughResponsesStream(r, headers, (usage) => bill(usage));
        for (const [k, v] of Object.entries({
          'x-newapi-channel': channelLabel, 'x-newapi-upstream-model': upstreamModel,
          'x-newapi-group': billingGroup, 'x-newapi-group-ratio': String(groupRatio),
        })) out.headers.set(k, v);
        return out;
      }
      // Upstream ignored stream:true and returned JSON — convert to Responses SSE.
      const raw = await r.json().catch(() => ({}));
      const reply = convertUpstreamReply(raw, r.ok, r.status);
      const inT = reply?.usage?.input_tokens ?? responsesInputTokens(payload);
      const outT = reply?.usage?.output_tokens ?? responsesEstimateTokens(responsesOutputText(reply));
      await bill(reply?.usage || { input_tokens: inT, output_tokens: outT }, r.ok);
      const soft = r.ok ? upstreamErrorEnvelope(raw) : null;
      if (!r.ok || soft) await chargeViolation(soft || raw?.error || reply);
      return new Response(buildResponseStream({
        id: reply?.id, model, content: responsesOutputText(reply), input: inT, output: outT, prior,
      }), { status: 200, headers: sseHeaders(headers) });
    }

    // No upstream: stream a deterministic local echo in Responses format.
    const inT = responsesInputTokens(payload);
    const content = `[newapi cloudflare] responses echo: ${responsesLastUser(payload)}`;
    const outT = responsesEstimateTokens(content);
    await bill({ prompt_tokens: inT, completion_tokens: outT });
    return new Response(buildResponseStream({ model, content, input: inT, output: outT, prior }), {
      status: 200, headers: sseHeaders(headers),
    });
  }

  // ---------------- non-streaming ----------------
  let reply;
  let upstreamOk = true;
  if (upstream) {
    try {
      const r = await callUpstream();
      const ssrfMsg = ssrfRejectReason(r);
      if (ssrfMsg) {
        await releaseReservation();
        await rateLease?.fail();
        return relayErrorEnvelope(`channel base_url rejected: ${ssrfMsg}`, 'invalid_request_error', 400, headers);
      }
      const raw = await r.json();
      const soft = r.ok ? upstreamErrorEnvelope(raw) : null;
      upstreamOk = r.ok && !soft;
      if (soft) headers['x-newapi-upstream-status'] = String(soft.status);
      reply = convertUpstreamReply(raw, upstreamOk, r.status);
    } catch (e) {
      await releaseReservation();
      await rateLease?.fail();
      await chargeViolation(e?.message || String(e));
      return relayErrorEnvelope('upstream error: ' + String(e.message || e), 'api_error', 502, headers);
    }
  } else {
    const inT = responsesInputTokens(payload);
    const content = `[newapi cloudflare] responses echo: ${responsesLastUser(payload)}`;
    reply = buildResponse({ model, content, input: inT, output: responsesEstimateTokens(content), prior });
  }
  // PXRFIX: the streaming builder already echoes fields from `prior`; the
  // non-streaming native path must do the same so a stateful client sees
  // previous_response_id on the returned Responses object. Only fill fields
  // the upstream did not produce — never overwrite an upstream value.
  if (reply && typeof reply === 'object' && !Array.isArray(reply)) {
    for (const [key, value] of Object.entries(prior)) {
      if (reply[key] === undefined) reply[key] = value;
    }
  }
  const usage = reply?.usage
    || (compact ? { input_tokens: responsesInputTokens(payload), output_tokens: 0 } : {});
  await bill(usage, upstreamOk);
  if (!upstreamOk) await chargeViolation(reply?.error || reply);
  return json(reply, 200, headers);
}

// ---------------- OpenAI Embeddings protocol (iteration 24) ----------------
// POST /v1/embeddings, /v1/completions, /v1/moderations, /v1/rerank,
// /v1/images/* and /v1/audio/* are handled by src/relay/<protocol>.js.
// POST /v1/completions — upstream RelayModeCompletions (text_completion).
// Full parity with the other relays: Bearer auth (done in the router), token
// model whitelist, weighted channel selection + model_mapping, multi-key pool,
// atomic pre-consume, prompt+completion quote, upstream passthrough with soft
// error detection, deterministic offline echo, SSE streaming and consume logs.
async function handleCompletions(request, env, headers, token, user, pricingCfg, groupCtx, rateLease) {
  // GAP-054: protocol body lives in src/relay/completions.js. The router keeps
  // the same name/signature and the shared token whitelist policy (GAP-035).
  return relayCompletions(request, env, headers, token, user, pricingCfg, groupCtx, rateLease, {
    deniesModel: (model) => !tokenModelAllowsModel(token.model_limits, model),
  });
}

async function handleEdits(request, env, headers, token, user, pricingCfg, groupCtx, rateLease) {
  // NEXT-2: protocol body lives in src/relay/edits.js; the shared token
  // whitelist policy (GAP-035) stays at the router boundary, like completions.
  return relayEdits(request, env, headers, token, user, pricingCfg, groupCtx, rateLease, {
    deniesModel: (model) => !tokenModelAllowsModel(token.model_limits, model),
  });
}

async function handleEmbeddings(request, env, headers, token, user, pricingCfg, groupCtx, rateLease, options = {}) {
  // GAP-054: protocol body lives in src/relay/embeddings.js; the shared
  // token whitelist policy (GAP-035) stays at the router boundary.
  return relayEmbeddings(request, env, headers, token, user, pricingCfg, groupCtx, rateLease, {
    ...options,
    deniesModel: (model) => !tokenModelAllowsModel(token.model_limits, model),
  });
}

async function handleModerations(request, env, headers, token, user, pricingCfg, groupCtx, rateLease) {
  // GAP-054: protocol body lives in src/relay/moderations.js; the shared
  // token whitelist policy (GAP-035) stays at the router boundary.
  return relayModerations(request, env, headers, token, user, pricingCfg, groupCtx, rateLease, {
    deniesModel: (model) => !tokenModelAllowsModel(token.model_limits, model),
  });
}

async function handleRerank(request, env, headers, token, user, pricingCfg, groupCtx, rateLease) {
  // GAP-054: protocol body lives in src/relay/rerank.js; the shared
  // token whitelist policy (GAP-035) stays at the router boundary.
  return relayRerank(request, env, headers, token, user, pricingCfg, groupCtx, rateLease, {
    deniesModel: (model) => !tokenModelAllowsModel(token.model_limits, model),
  });
}

async function handleImageEdits(request, env, headers, token, user, pricingCfg, groupCtx, rateLease) {
  // GAP-054: protocol body lives in src/relay/images.js; the shared
  // token whitelist policy (GAP-035) stays at the router boundary.
  return relayImageEdits(request, env, headers, token, user, pricingCfg, groupCtx, rateLease, {
    deniesModel: (model) => !tokenModelAllowsModel(token.model_limits, model),
  });
}

async function handleImages(request, env, headers, token, user, pricingCfg, groupCtx, rateLease) {
  // GAP-054: protocol body lives in src/relay/images.js; the shared
  // token whitelist policy (GAP-035) stays at the router boundary.
  return relayImages(request, env, headers, token, user, pricingCfg, groupCtx, rateLease, {
    deniesModel: (model) => !tokenModelAllowsModel(token.model_limits, model),
  });
}

async function handleAudio(request, env, headers, token, user, pricingCfg, groupCtx, rateLease, kindFlags) {
  // GAP-054: protocol body lives in src/relay/audio.js; the shared
  // token whitelist policy (GAP-035) stays at the router boundary.
  return relayAudio(request, env, headers, token, user, pricingCfg, groupCtx, rateLease, kindFlags, {
    deniesModel: (model) => !tokenModelAllowsModel(token.model_limits, model),
  });
}

// An unknown (unpriced) model may only be served by a channel that names it
// explicitly and speaks a wire this gateway can price and bill (OpenAI-
// compatible or Anthropic). Gemini-native channels only serve configured
// models. `models === ''` is an excluded set (same convention as selection).
// Mirrors new-api's wildcard-channel behaviour instead of 400-ing per model.
function modelChannelClaims(channel) {
  if (!channel) return false;
  const type = channel.type;
  return isOpenAICompatibleChannelType(type) || Number(type) === CHANNEL_TYPE_ANTHROPIC;
}

function channelClaimsModel(channel, model) {
  if (!modelChannelClaims(channel)) return false;
  const listed = String(channel.models || '').split(',').map((m) => m.trim()).filter(Boolean);
  return listed.length > 0 && listed.includes(String(model));
}

// Extract output text from a non-streaming Responses object (output[].content[]
// of type output_text, or the convenience `output_text` field).
function responsesOutputText(reply) {
  if (typeof reply?.output_text === 'string') return reply.output_text;
  const out = reply?.output;
  if (Array.isArray(out)) {
    const parts = [];
    for (const item of out) {
      if (!item || !Array.isArray(item.content)) continue;
      for (const c of item.content) {
        if (c && typeof c.text === 'string') parts.push(c.text);
      }
    }
    if (parts.length) return parts.join('');
  }
  return '';
}

function anthropicStreamHeaders(cors = {}) {
  return {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    ...cors,
  };
}

function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text || '').length / 4));
}
function extractLastUser(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') return String(messages[i].content || '').slice(0, 200);
  }
  return '';
}


// Iteration 36: native Gemini protocol.
// POST /v1beta/models/{model}:generateContent | :streamGenerateContent?alt=sse
// GET  /v1beta/models
// Mirrors upstream RelayFormatGemini (router/relay-router.go,
// relay/gemini_handler.go, relay/channel/gemini/adaptor.go): the request body is
// forwarded verbatim to a type-24 channel, usage comes from Google's own
// usageMetadata (relaykit/dto/billing_usage.go canonicalGeminiUsage), and every
// error is rendered in Google's {error:{code,message,status}} envelope so the
// official SDKs can surface it.
async function handleGemini(request, env, headers, token, user, apiKey, path, pricingCfg, groupCtx, rateLease) {
  const requestId = headers[REQUEST_ID_HEADER] || '';
  const relayMeta = { upstreamRequestId: '' };
  const startedAt = Math.floor(Date.now() / 1000);
  const parsed = parseGeminiPath(path);
  if (!parsed.ok) {
    await rateLease?.fail();
    return geminiError(parsed.message, parsed.status, geminiStatusName(parsed.status), headers);
  }

  // GET /v1beta/models mirrors upstream controller.ListModels(...Gemini):
  // {models:[{name,displayName}], nextPageToken:null}. Token model limits and
  // the "no quota => empty catalogue" rule match /v1/models.
  if (parsed.kind === 'list') {
    if (request.method !== 'GET') {
      await rateLease?.fail();
      return geminiError('method not allowed', 405, 'INVALID_ARGUMENT', headers);
    }
    const allModels = pricing.effectiveModelNames(pricingCfg);
    const list = (token.unlimited_quota || token.remain_quota > 0)
      ? allModels.filter((m) => tokenModelAllowsModel(token.model_limits, m))
      : [];
    return json(geminiModelList(list), 200, headers);
  }

  // Upstream deliberately returns 404 for the deprecated countTokens action
  // (router/relay-router.go). Keep parity instead of silently estimating.
  if (parsed.kind === 'count_tokens') {
    return geminiError('Not implemented: countTokens is not supported', 404, 'NOT_FOUND', headers);
  }
  if (parsed.kind === 'unimplemented') {
    await rateLease?.fail();
    return geminiError(
      `${parsed.action} is not implemented by this gateway`,
      501, 'UNIMPLEMENTED', headers,
    );
  }
  if (request.method !== 'POST') {
    await rateLease?.fail();
    return geminiError('method not allowed', 405, 'INVALID_ARGUMENT', headers);
  }

  const body = await request.json().catch(() => null);
  if (!body) {
    await rateLease?.fail();
    return geminiError('Invalid JSON body', 400, 'INVALID_ARGUMENT', headers);
  }
  // PXRFIX: Gemini's wire has no provider-held Responses state. The chat
  // conversion is stateless, so an unknown Responses-only field must be
  // rejected here instead of being silently dropped by the converter.
  if (Object.prototype.hasOwnProperty.call(body, 'previous_response_id')) {
    await rateLease?.fail();
    return geminiError(
      'previous_response_id cannot be relayed on the stateless Gemini wire',
      400, 'INVALID_ARGUMENT', headers,
    );
  }
  const norm = normalizeGeminiRequest(body, parsed);
  if (!norm.ok) {
    await rateLease?.fail();
    return geminiError(norm.message, 400, 'INVALID_ARGUMENT', headers);
  }
  const model = norm.model;
  // Whether the model is priced is decided with the channel plan below: a
  // Gemini-native channel (type 24) only serves configured models, while an
  // OpenAI/Anthropic channel reached through conversion may be a multi-model
  // gateway (new-api's wildcard behaviour), so the global catalog is not a
  // hard gate there.
  const modelPriced = pricing.isKnownModel(model, pricingCfg);
  if (!tokenModelAllowsModel(token.model_limits, model)) {
    await rateLease?.fail();
    return geminiError('model not allowed for this token', 403, 'PERMISSION_DENIED', headers);
  }

  // Type-24 channels speak Gemini natively and always win. OpenAI-compatible
// (and, via the converter, Anthropic) channels are cross-protocol fallbacks:
// a /v1beta call is translated to their wire format and the reply back to
// Gemini. A channel without base_url still falls through to the legacy
// UPSTREAM_BASE_URL / offline echo.
  const affinity = channelAffinity.requestAffinityContext({ request, user, body, path });
  let channel = await selectRelayChannel(env, model, groupCtx.group, 'gemini', null, affinity);
  let upstreamModel = model;
  if (channel?.model_mapping) {
    try {
      const mm = JSON.parse(channel.model_mapping);
      if (mm && typeof mm === 'object' && mm[model]) upstreamModel = String(mm[model]);
    } catch { /* malformed mapping: use the original model */ }
  }
  if (channel?.pool_exhausted) {
    await rateLease?.fail();
    return geminiError(`渠道 ${channel.name}#${channel.id} 没有可用密钥`, 503, 'UNAVAILABLE', headers);
  }
  const selectedChannel = channel;
  const relayBase = relayBaseUrl(channel, env);
  if (!relayBase.ok) {
    await rateLease?.fail();
    return geminiError(`channel base_url rejected: ${relayBase.reason}`, 400, 'INVALID_ARGUMENT', headers);
  }
  const relayResolved = await relayBaseUrlResolved(channel, env);
  if (!relayResolved.ok) {
    await rateLease?.fail();
    return geminiError(`channel base_url rejected: ${relayResolved.reason}`, 400, 'INVALID_ARGUMENT', headers);
  }
  const upstream = relayBase.base;
  if (!upstream) channel = null;
  // Unpriced unknown model: only a non-Gemini channel that names it may serve
  // it (priced at ratio 1, like new-api's wildcard channels).
  if (!modelPriced && !(channel && modelChannelClaims(channel)
    && channelClaimsModel(channel, model))) {
    await rateLease?.fail();
    return geminiError(`unknown model: ${model}`, 404, 'NOT_FOUND', headers);
  }
  // Q7 (F1): priced model + selection found no channel + channels configured
  // + no env upstream => 503/UNAVAILABLE in the Gemini shell. A selected
  // channel without base_url (echo), zero configured channels, the env
  // direct fallback, and the GAP-035 unpriced 404 above are unchanged. No
  // reservation exists yet, so cleanup is the rate lease only.
  if (isDistributorExhausted(
    !selectedChannel,
    modelPriced && !upstream && (await channelsConfigured(env)),
  )) {
    await rateLease?.fail();
    const face = distributorExhaustion({ model, group: groupCtx.group });
    return geminiError(face.message, face.status, face.geminiStatus, headers);
  }
  const channelLabel = channel ? `${channel.name}#${channel.id}` : 'direct';
  headers['x-newapi-channel'] = channelLabel;
  headers['x-newapi-upstream-model'] = upstreamModel;
  headers['x-newapi-group'] = groupCtx.group;
  headers['x-newapi-group-ratio'] = String(groupCtx.ratio);

  // Iteration 28: resolve one key from a multi-key pool before reserving quota;
  // a pool with no enabled key fails fast with 503 and costs nothing.
  const keySel = await channelKeyForRelay(env, channel, headers);
  if (!keySel.ok) {
    await rateLease?.fail();
    return geminiError(`渠道 ${channelLabel} 没有可用密钥`, 503, 'UNAVAILABLE', headers);
  }
  const upstreamKey = channel
    ? (keySel.key || env.UPSTREAM_API_KEY || apiKey)
    : (env.UPSTREAM_API_KEY || apiKey);
  const keyNote = keyLogSuffix(keySel);

  // Iteration 41: resolve the channel's wire format. Identity (type 24 or the
  // legacy direct upstream) keeps the native Gemini body/URL; a fallback is
  // rendered through the canonical-chat converter.
  const {
    adapter: geminiAdapter, conversion: geminiConversion, identity: geminiIdentity,
    pluginRouteFace: geminiPluginFace,
  } = channel
    ? relayChannelBinding(WIRE_GEMINI, channel, clientRequestInfo(request, model))
    : { adapter: GEMINI_ADAPTER, conversion: null, identity: true, pluginRouteFace: null };
  // Q6: same consumption-side face as the chat/Anthropic handlers.
  if (geminiPluginFace) {
    await rateLease?.fail();
    return pluginRouteResponse(geminiPluginFace, headers);
  }
  // Gemini resource names may carry a `models/` prefix; the chat wire format
  // puts the model in the body and must not repeat the collection.
  const chatModel = String(upstreamModel || '').replace(/^models\//, '');
  function upstreamSpec(streamFlag) {
    if (geminiIdentity) {
      return {
        url: geminiUpstreamUrl(upstream, upstreamModel, parsed.action, streamFlag),
        headers: upstreamHeaders(streamFlag ? 'text/event-stream' : 'application/json'),
        body: JSON.stringify(body),
      };
    }
    return {
      url: geminiAdapter.protocol === WIRE_GEMINI
        ? geminiAdapter.endpoint(upstream, { model: chatModel, action: parsed.action, stream: streamFlag })
        : geminiAdapter.endpoint(upstream),
      headers: geminiAdapter.authHeaders({ apiKey: upstreamKey }),
      body: JSON.stringify(geminiConversion.converter.request(body, {
        model: upstreamModel, stream: streamFlag,
      })),
    };
  }
  function convertGeminiReply(payload, ok, status) {
    if (geminiIdentity) return payload;
    if (!ok) return convertError(WIRE_GEMINI, payload, status);
    // PXRFIX: the request converter translates Gemini -> channel wire; the
    // *reply* must go the other way (channel wire -> Gemini). Calling
    // converter.response() repeated the request direction and handed a Gemini
    // client an OpenAI-shaped body with empty content.
    return convertReply(geminiConversion.to, WIRE_GEMINI, payload, { model });
  }

  // Iteration 20: atomic pre-consume. The Gemini body declares its output cap in
  // generationConfig.maxOutputTokens, which billing.reserveCompletionTokens
  // reads, so the reservation matches what the request can actually produce.
  const reservation = await billing.reserveForRelay(env.DB, {
    token, user, model, body, groupRatio: groupCtx.ratio, cfg: pricingCfg,
  });
  if (!reservation.ok) {
    await rateLease?.fail();
    return geminiError(
      reservation.reason === 'user_quota' ? 'insufficient user quota' : 'insufficient quota',
      429, 'RESOURCE_EXHAUSTED', headers,
    );
  }
  let reservationOpen = true;
  async function releaseReservation() {
    if (!reservationOpen) return;
    reservationOpen = false;
    try {
      await billing.releaseForRelay(env.DB, {
        tokenId: token.id, userId: user.id, reserved: reservation.reserved,
      });
    } catch (e) {
      console.error('gemini quota reservation release failed', e);
    }
  }

  async function bill(usage, success = true, note = '') {
    if (!reservationOpen) return;
    reservationOpen = false;
    if (success) rateLease?.commit();
    else await rateLease?.fail();
    const settled = pricing.computeQuota({
      model, usage: usage || {}, groupRatio: groupCtx.ratio, cfg: pricingCfg,
    });
    const cost = settled.quota;
    const cacheNote = settled.usage.cached ? ` | 缓存读: ${settled.usage.cached}` : '';
    const reasoningNote = settled.usage.reasoning ? ` | 思考: ${settled.usage.reasoning}` : '';
    try {
      await billing.settleForRelay(env.DB, {
        tokenId: token.id, userId: user.id, reserved: reservation.reserved, actual: cost,
      });
    } catch (e) {
      console.error('gemini quota settlement failed', e);
    }
    // Never let a consume-log failure disappear silently: bill() is the only
    // place the settle + log pair happens, so a swallowed insert error would
    // leave a charge with no audit row (observed with streamed replies).
    try {
      await db.addLog(env.DB, {
        user_id: user.id, token_id: token.id, token_name: token.name, model_name: model,
        type: 2,
        content: `模型: ${model} | 渠道: ${channelLabel} | 分组: ${groupCtx.group}(x${groupCtx.ratio})${keyNote}${cacheNote}${reasoningNote}${note}`,
        quota: cost,
        prompt_tokens: settled.usage.prompt,
        completion_tokens: settled.usage.completion,
        group_name: groupCtx.group,
        cache_read_tokens: settled.usage.cached,
        cache_creation_tokens: settled.usage.cache_creation,
        channel_id: channel?.id || 0,
        request_id: requestId,
        upstream_request_id: relayMeta.upstreamRequestId,
        ...logExtraFields({
          request, user, startedAt, isStream: parsed.stream === true,
          other: { cache_tokens: settled.usage.cached || 0, cache_write_tokens: settled.usage.cache_creation || 0 },
        }),
      });
    } catch (e) {
      console.error('gemini consume log insert failed', e);
    }
  }

  // Relay a non-2xx Gemini upstream response without inventing an OpenAI
  // envelope: Google's own {error:{code,message,status}} body is preserved.
  function upstreamErrorResponse(r, text, upHeaders) {
    let payload = null;
    try { payload = JSON.parse(text); } catch { /* non-JSON gateway error */ }
    if (payload && payload.error) return json(payload, r.status, upHeaders);
    return geminiError(
      text || `upstream HTTP ${r.status}`,
      r.status, geminiStatusName(r.status), upHeaders,
    );
  }

  function passthroughHeaders(r) {
    const upHeaders = {
      ...headers,
      'content-type': r.headers.get('content-type') || 'application/json',
    };
    const retryAfter = r.headers.get('retry-after');
    if (retryAfter) upHeaders['retry-after'] = retryAfter;
    return upHeaders;
  }

  // Gemini SDKs authenticate with x-goog-api-key; a channel that expects
  // Authorization instead (an OpenAI-compatible Gemini proxy) gets both.
  function upstreamHeaders(accept) {
    const h = { 'content-type': 'application/json', accept };
    if (upstreamKey) {
      h['x-goog-api-key'] = upstreamKey;
      h.authorization = `Bearer ${upstreamKey}`;
    }
    return h;
  }

  // ---------------- streaming (SSE) ----------------
  if (norm.stream) {
    if (upstream) {
      const spec = upstreamSpec(true);
      let r;
      try {
        r = await relayFetch(spec.url, {
          method: 'POST', headers: spec.headers, body: spec.body,
        }, { env });
        relayMeta.upstreamRequestId = upstreamRequestIdFromHeaders(r.headers);
      } catch (e) {
        await releaseReservation();
        await rateLease?.fail();
        return geminiError('upstream error: ' + String(e.message || e), 502, 'UNAVAILABLE', headers);
      }
      if (!r.ok) {
        const text = await r.text().catch(() => '');
        await releaseReservation();
        await rateLease?.fail();
        if (!geminiIdentity) {
          let payload = null;
          try { payload = JSON.parse(text); } catch { /* non-JSON gateway error */ }
          return json(convertError(WIRE_GEMINI, payload || text, r.status), r.status, headers);
        }
        return upstreamErrorResponse(r, text, passthroughHeaders(r));
      }
      const ct = String(r.headers?.get?.('content-type') || '').toLowerCase();
      if (ct.includes('text/event-stream') && r.body) {
        const out = geminiIdentity
          ? passthroughGeminiStream(r, headers, ({ metadata, text, hadError, audioTokens }) => {
            // Q4: a stream can omit or truncate usageMetadata; fill a zero
            // completion from the text + audio bytes actually relayed.
            const usage = withGeminiEstimatedCompletion(
              hasGeminiUsage(metadata)
                ? usageFromGeminiMetadata(metadata)
                : { prompt_tokens: norm.promptTokens, completion_tokens: 0, total_tokens: norm.promptTokens },
              { text, audioTokens },
            );
            return bill(usage, !hadError, hadError ? ' | 流式错误' : '');
          }, { env })
          : convertStream(r, {
            from: geminiConversion.to,
            to: WIRE_GEMINI,
            model,
            headers: sseHeaders(headers),
            fallbackUsage: { prompt_tokens: norm.promptTokens, completion_tokens: 0 },
            onUsage: (usage, success = true) => bill(usage, success),
          });
        out.headers.set('x-newapi-channel', channelLabel);
        out.headers.set('x-newapi-upstream-model', upstreamModel);
        return out;
      }
      // Provider answered JSON despite streamGenerateContent (some gateways
      // ignore alt=sse). Convert it into Gemini SSE frames so the SDK still
      // receives a stream instead of a protocol error.
      const raw = await r.text();
      let payload = null;
      try { payload = JSON.parse(raw); } catch { /* handled below */ }
      if (!payload || typeof payload !== 'object') {
        await releaseReservation();
        await rateLease?.fail();
        return geminiError('upstream returned a non-JSON stream response', 502, 'UNAVAILABLE', headers);
      }
      if (payload.error) {
        await releaseReservation();
        await rateLease?.fail();
        return json(convertGeminiReply(payload, false, 200), 200, headers);
      }
      // Same-wire channel: the JSON is already Gemini shape and must not be
      // run through the converter a second time.
      if (!geminiIdentity) payload = convertGeminiReply(payload, true, 200);
      const usage = usageFromGeminiResponse(payload, { fallbackPrompt: norm.promptTokens });
      await bill(usage, true);
      return new Response(buildGeminiStream({
        model,
        text: geminiCandidateText(payload),
        promptTokens: usage.prompt_tokens,
        candidateCount: norm.candidateCount,
        usageMetadata: hasGeminiUsage(payload.usageMetadata) ? payload.usageMetadata : undefined,
      }), { status: 200, headers: sseHeaders(headers) });
    }

    const content = `[newapi cloudflare] echo: ${lastGeminiUserText(body)}`;
    const completionTokens = Math.max(1, estimateTokens(content)) * norm.candidateCount;
    await bill({
      prompt_tokens: norm.promptTokens,
      completion_tokens: completionTokens,
      total_tokens: norm.promptTokens + completionTokens,
    }, true, ' | 离线回显');
    return new Response(buildGeminiStream({
      model, text: content, promptTokens: norm.promptTokens,
      candidateCount: norm.candidateCount,
      usageMetadata: {
        promptTokenCount: norm.promptTokens,
        candidatesTokenCount: completionTokens,
        totalTokenCount: norm.promptTokens + completionTokens,
      },
    }), { status: 200, headers: sseHeaders(headers) });
  }

  // ---------------- non-streaming ----------------
  if (upstream) {
    const spec = upstreamSpec(false);
    let r;
    try {
      r = await relayFetch(spec.url, {
        method: 'POST', headers: spec.headers, body: spec.body,
      }, { env });
      relayMeta.upstreamRequestId = upstreamRequestIdFromHeaders(r.headers);
    } catch (e) {
      await releaseReservation();
      await rateLease?.fail();
      return geminiError('upstream error: ' + String(e.message || e), 502, 'UNAVAILABLE', headers);
    }
    if (!r.ok) {
      const text = await r.text().catch(() => '');
      await releaseReservation();
      await rateLease?.fail();
      if (!geminiIdentity) {
        let payload = null;
        try { payload = JSON.parse(text); } catch { /* non-JSON gateway error */ }
        return json(convertError(WIRE_GEMINI, payload || text, r.status), r.status, headers);
      }
      return upstreamErrorResponse(r, text, passthroughHeaders(r));
    }
    // A declared Content-Length above the buffer cap is known before reading:
    // relay the bytes instead of buffering a multi-megabyte inlineData payload
    // into Worker memory, and bill the (already priced) prompt estimate. Same
    // rule as /v1/embeddings and /v1/images/generations. Only native Gemini
    // payloads can be relayed verbatim — a converted reply must be parsed to be
    // rewritten in the client's protocol.
    const contentType = r.headers.get('content-type') || 'application/json';
    const promptOnly = {
      prompt_tokens: norm.promptTokens, completion_tokens: 0, total_tokens: norm.promptTokens,
    };
    const declaredLen = Number(r.headers.get('content-length') || 0);
    if (geminiIdentity && r.body && declaredLen > MAX_GEMINI_UPSTREAM_BUFFER) {
      await bill(promptOnly, true, ' | 上游响应过大，按输入估算');
      return new Response(r.body, { status: 200, headers: { ...headers, 'content-type': contentType } });
    }
    const raw = await r.text();
    // Pathological size without a declared Content-Length: still relay it, but
    // bill the prompt estimate instead of parsing a huge inlineData payload.
    if (geminiIdentity && raw.length > MAX_GEMINI_UPSTREAM_BUFFER) {
      await bill(promptOnly, true, ' | 上游响应过大，按输入估算');
      return new Response(raw, { status: 200, headers: { ...headers, 'content-type': contentType } });
    }
    let payload = null;
    try { payload = JSON.parse(raw); } catch { /* handled below */ }
    if (!payload || typeof payload !== 'object') {
      await releaseReservation();
      await rateLease?.fail();
      return geminiError('upstream returned an invalid JSON response', 502, 'UNAVAILABLE', headers);
    }
    if (payload.error) {
      // HTTP 200 + error envelope: never charge for a rejected request.
      await releaseReservation();
      await rateLease?.fail();
      return json(convertGeminiReply(payload, false, 200), 200, headers);
    }
    if (!geminiIdentity) payload = convertGeminiReply(payload, true, 200);
    const usage = usageFromGeminiResponse(payload, { fallbackPrompt: norm.promptTokens });
    await bill(usage, true);
    return json(payload, 200, headers);
  }

  const content = `[newapi cloudflare] echo: ${lastGeminiUserText(body)}`;
  const local = buildLocalGeminiResponse({
    model, text: content, promptTokens: norm.promptTokens,
    candidateCount: norm.candidateCount, maxOutputTokens: norm.maxOutputTokens,
  });
  await bill(usageFromGeminiMetadata(local.usageMetadata), true, ' | 离线回显');
  return json(local, 200, headers);
}
