// GAP-012 · 旧版 dashboard 计费端点：路由 + 鉴权 + 查库（纯逻辑在 dashboard_billing.js）
//
// 接线（需要改 src/index.js，只能由能改该文件的会话完成）：
//
//   import { routeDashboardBilling } from './dashboard_billing_route.js';
//   ...
//   async function routeRequest(request, env, ctx, requestId) {
//     const url = new URL(request.url);
//     const path = url.pathname;
//     ...
//     const billingRes = await routeDashboardBilling(request, env, path, url, requestId);
//     if (billingRes) return billingRes;
//     // 原来的 /api/*、/v1/*、ASSETS 分支……
//   }
//
// 位置建议放在 `if (path.startsWith('/v1/') ...) return handleV1(...)` 之前：四个路径都
// 不在 /api//v1 分支里，但放在 /v1 分支之前可以确保以后 handleV1 增加前缀匹配
// 时不会把它们吞掉。非本模块路径返回 null，对现有路由零影响。
//
// 鉴权复用本仓库已有的 readOnlyKeyAuth（与 /api/usage/token、/api/log/token 同一套：
// Authorization: Bearer sk-…，拒绝禁用令牌、令牌 IP 白名单、封禁用户），外加：
//   * 只允许 GET / HEAD，其余方法按上游语义返回 404（JSON）；
//   * 已过期令牌返回 401（见 dashboard_billing.js 文件头说明）；
//   * 预检 OPTIONS 交给调用方现有的 CORS 分支处理（若不处理则在这里回复 204）。
import {
  billingKind, resolveBillingDisplay, buildSubscription, buildUsage,
  parseUsageRange, billingErrorBody,
} from './dashboard_billing.js';

const ALLOWED_METHODS = ['GET', 'HEAD'];

function tokenExpired(token, now) {
  const exp = Number(token && token.expired_time);
  // 与 /v1 models 一致：-1 / 0 / 缺失 表示永不过期。
  return Number.isFinite(exp) && exp > 0 && exp < now;
}

function openAiError(status, message, code, requestId) {
  const error = { message: requestId ? `${message} (request id: ${requestId})` : message, type: 'invalid_request_error' };
  if (code) error.code = code;
  return { body: { error }, status };
}

// 单个时间区间内的消耗额度之和（logs.type=2）。管理员查询覆盖所有用户，
// 普通用户只统计自己的日志——与上游"用户自己查自己用量"的语义一致，
// 同时避免一个管理员令牌就能读到全站用量。
export async function sumUsageLogs(DB, { isAdmin, userId, tokenId, startTs, endTs }) {
  // 别名用 total_quota：Node 24 的 node:sqlite 对单列 SUM 别名 n 会返回原始行值（测试即因此失真）；
  // D1 对此不敏感，改名零风险。
  let sql = 'SELECT COALESCE(SUM(quota), 0) AS total_quota FROM logs WHERE type = 2 AND created_at >= ? AND created_at < ?';
  const args = [startTs, endTs];
  if (!isAdmin) {
    sql += ' AND user_id = ?';
    args.push(userId);
  }
  if (tokenId) {
    sql += ' AND token_id = ?';
    args.push(tokenId);
  }
  const row = await DB.prepare(sql).bind(...args).first();
  return Number(row && row.total_quota) || 0;
}

// 给任意响应补上 CORS 头与 no-store（用量快照实时变化，不能被中间层缓存）。
function withCors(response, headers) {
  for (const [k, v] of Object.entries(headers || {})) {
    try { response.headers.set(k, v); } catch (e) { /* 不可变头：跳过 */ }
  }
  try { response.headers.set('cache-control', 'no-store'); } catch (e) { /* ignore */ }
  return response;
}

export async function routeDashboardBilling(request, env, path, url, requestId = '', deps = {}) {
  const kind = billingKind(path);
  if (!kind) return null;

  const corsOf = deps.corsHeaders || (() => ({}));
  const headers = corsOf(request);

  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });

  // 依赖通过 deps 注入：默认实现与 src/lib.js 的 json() 一致。
  const jsonOf = deps.json;
  const json = jsonOf
    ? (body, status, extra) => withCors(jsonOf(body, status, extra), { 'cache-control': 'no-store' })
    : (body, status = 200, extra = {}) => new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
    });

  if (!ALLOWED_METHODS.includes(request.method)) {
    return json({ success: false, message: 'not found' }, 404, headers);
  }

  const authorize = deps.authorize;
  if (typeof authorize !== 'function') {
    // 未注入鉴权时失败关闭：绝不能因为接线遗漏而变成匿名可读。
    return json(openAiError(500, 'billing endpoint misconfigured', null, requestId).body, 500, headers);
  }
  const auth = await authorize(request, env);
  if (auth && auth.response) {
    // readOnlyKeyAuth answers failures with the repo envelope {success,message};
    // the OpenAI billing contract (and this module's header) requires
    // {error:{message,type,code}}. Re-shape while keeping the original status.
    let message = 'Invalid token';
    try {
      const parsed = await auth.response.clone().json();
      if (parsed && typeof parsed.message === 'string' && parsed.message) message = parsed.message;
    } catch (e) { /* non-JSON body: keep the default */ }
    const status = auth.response.status || 401;
    const code = status === 401 ? 'invalid_api_key' : null;
    return json(openAiError(status, message, code, requestId).body, status, headers);
  }
  // readOnlyKeyAuth 只在失败时返回 {response}，成功时是 {token, user}。
  if (!auth.token) {
    return json(openAiError(401, 'Invalid token', 'invalid_api_key', requestId).body, 401, headers);
  }
  if (tokenExpired(auth.token, deps.now ? deps.now() : Math.floor(Date.now() / 1000))) {
    return json(openAiError(401, 'This token has expired', 'invalid_api_key', requestId).body, 401, headers);
  }

  const cfg = deps.display || resolveBillingDisplay(env);
  const quotaPerUnit = Number(deps.quotaPerUnit || env.QUOTA_PER_DOLLAR) || 500000;

  if (kind === 'subscription') {
    const built = buildSubscription(auth.token, auth.user, cfg, quotaPerUnit);
    if (!built.ok) return json(billingErrorBody(built.error, 'upstream_error', requestId), 200, headers);
    return json(built.body, 200, headers);
  }

  // usage —— 参数校验与区间汇总都发生在返回响应之前。
  const range = parseUsageRange(url.searchParams.get('start_date'), url.searchParams.get('end_date'),
    deps.now ? deps.now() : Math.floor(Date.now() / 1000), deps.maxRangeDays);
  if (!range.ok) {
    // 与 OpenAI 一致：只有一端日期时给 400；其它非法输入同样 400。
    return json(openAiError(400, range.error, 'invalid_request_error', requestId).body, 400, headers);
  }
  let rangeUsed;
  if (range.range) {
    if (deps.sumUsageLogs || env.DB) {
      const sum = deps.sumUsageLogs || sumUsageLogs;
      rangeUsed = await sum(env.DB, {
        isAdmin: Number(auth.user && auth.user.role) >= 10,
        userId: Number(auth.user && auth.user.id) || 0,
        startTs: range.range.startTs,
        endTs: range.range.endTs,
      });
    } else {
      return json(openAiError(500, 'billing endpoint misconfigured', null, requestId).body, 500, headers);
    }
  }
  // 区间用量按用户口径可见：DisplayTokenStatEnabled 只决定 hard_limit 的来源（上游语义），
  // 不应让区间模式只统计某一个令牌的日志。
  const built = buildUsage(auth.token, auth.user, cfg, quotaPerUnit, { usedQuota: rangeUsed });
  if (!built.ok) return json(billingErrorBody(built.error, 'new_api_error', requestId), 200, headers);
  return json(built.body, 200, headers);
}
