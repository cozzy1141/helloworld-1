// GAP-012 · 旧版 dashboard 计费兼容端点（upstream router/dashboard.go @ 185e1e5）
//
//   GET /dashboard/billing/subscription       GET /v1/dashboard/billing/subscription
//   GET /dashboard/billing/usage              GET /v1/dashboard/billing/usage
//
// 这是 OpenAI 旧版 billing API 的形状，很多第三方客户端（NextChat 一类的
// "余额查询"、监控脚本）仍在调用。上游把它们挂在 TokenAuth 后面，返回旧的
// OpenAI 对象而不是 {success,...} 信封：
//
//   subscription: {object:"billing_subscription", has_payment_method:true,
//                  soft_limit_usd, hard_limit_usd, system_hard_limit_usd, access_until}
//   usage:        {object:"list", total_usage}            // 单位：美分
//
// 与上游 controller/billing.go 一致的行为：
//   * DisplayTokenStatEnabled（默认开）时统计"当前令牌"，否则统计"用户"；
//     两种情况下 hard_limit 都是"当前可用 + 已用"。
//   * 不限额度令牌的 hard_limit 固定为 1e8（上游同样不换算）。
//   * quota_display_type：USD（默认）/ CNY（乘汇率）/ TOKENS（原样）。
//   * 上游在查询失败时返回 HTTP 200 + {error:{...,type}}。本模块保留这个版式。
//
// 与上游有意不同的地方（都写进了报告）：
//   * TokenAuth 的拒绝按本仓库 /v1 的约定返回 OpenAI 错误 {error:{message,
//     type:"invalid_request_error", code}}（上游是 {error:{message, type:
//     "new_api_error", code:""}}）；令牌匹配本仓库格式（sha256 整串 sk-…），
//     不按上游的 "-" 截断。
//   * 新增已过期令牌的拒绝（401），与 readOnlyKeyAuth 的"只拒绝禁用"不同：
//     上游 SetupContextForToken 本会对过期令牌返回 401。
//   * usage 的 start_date/end_date：上游忽略；本模块在二者都存在时按 [start,
//     end] 汇总 logs 中的消耗额度，格式非法时返回 400（与 OpenAI 一致），让
//     上游渠道余额探测（channel_health.js）也能得到真实的区间用量。
//
// 本文件是纯模块：路由、鉴权、查库都在调用方完成，便于单测。
import { nowSec } from './lib.js';

export const BILLING_PATHS = Object.freeze({
  '/dashboard/billing/subscription': 'subscription',
  '/v1/dashboard/billing/subscription': 'subscription',
  '/dashboard/billing/usage': 'usage',
  '/v1/dashboard/billing/usage': 'usage',
});

// 上游 QuotaDisplayType 常量（setting/operation_setting/general_setting.go）
export const QUOTA_DISPLAY_USD = 'USD';
export const QUOTA_DISPLAY_CNY = 'CNY';
export const QUOTA_DISPLAY_TOKENS = 'TOKENS';
export const QUOTA_DISPLAY_CUSTOM = 'CUSTOM';

// 不限额度令牌的 hard limit（上游 billing.go: amount = 100000000）
export const UNLIMITED_TOKEN_AMOUNT = 100000000;

// 单次 usage 查询的跨度上限，默认与 LOG_MAX_RANGE_DAYS 的默认值一致；调用方
// 可用 parseMaxRangeDays 等把部署配置传进来。
export const MAX_USAGE_RANGE_DAYS = 365;

export function billingKind(path) {
  return Object.prototype.hasOwnProperty.call(BILLING_PATHS, path) ? BILLING_PATHS[path] : null;
}

function parseFlag(raw, def) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return def;
  const s = String(raw).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  return def;
}

// 环境变量（只读，部署时设置）：
//   DISPLAY_TOKEN_STAT_ENABLED  默认 true，对应上游 common.DisplayTokenStatEnabled
//   QUOTA_DISPLAY_TYPE          USD | CNY | TOKENS，默认 USD
//   USD_EXCHANGE_RATE           CNY 模式下的汇率（1 USD = X CNY），默认 7.3（上游
//                               operation_setting 默认值）
export function resolveBillingDisplay(env = {}) {
  let displayType = String(env.QUOTA_DISPLAY_TYPE || QUOTA_DISPLAY_USD).trim().toUpperCase();
  if (![QUOTA_DISPLAY_USD, QUOTA_DISPLAY_CNY, QUOTA_DISPLAY_TOKENS].includes(displayType)) {
    // CUSTOM 与未知值都按 USD 处理：上游 GetSubscription 的 default 分支同样如此。
    displayType = QUOTA_DISPLAY_USD;
  }
  const rate = Number(env.USD_EXCHANGE_RATE);
  return {
    displayTokenStat: parseFlag(env.DISPLAY_TOKEN_STAT_ENABLED, true),
    quotaDisplayType: displayType,
    usdExchangeRate: Number.isFinite(rate) && rate > 0 ? rate : 7.3,
  };
}

// 上游 billing.go 的额度→展示值换算。
export function toDisplayAmount(quota, { quotaDisplayType, usdExchangeRate }, quotaPerUnit) {
  const q = Number(quota) || 0;
  const perUnit = Number(quotaPerUnit) > 0 ? Number(quotaPerUnit) : 1;
  if (quotaDisplayType === QUOTA_DISPLAY_TOKENS) return q;
  if (quotaDisplayType === QUOTA_DISPLAY_CNY) return (q / perUnit) * usdExchangeRate;
  return q / perUnit;
}

// 统计口径：DisplayTokenStatEnabled 时看令牌，否则看用户。
// 上游在取令牌失败时仍会访问 token 字段（panic），这里按"无数据"处理并返回错误。
export function billingScope(token, user, cfg) {
  if (cfg.displayTokenStat) {
    if (!token) return { ok: false, message: 'token not found' };
    return {
      ok: true,
      remain: Number(token.remain_quota) || 0,
      used: Number(token.used_quota) || 0,
      unlimited: !!token.unlimited_quota,
      expiredTime: Number(token.expired_time) || 0,
    };
  }
  if (!user) return { ok: false, message: 'user not found' };
  return {
    ok: true,
    remain: Number(user.quota) || 0,
    used: Number(user.used_quota) || 0,
    unlimited: false,
    expiredTime: 0,
  };
}

export function buildSubscription(token, user, cfg, quotaPerUnit) {
  const scope = billingScope(token, user, cfg);
  if (!scope.ok) return { ok: false, error: scope.message };
  let amount = toDisplayAmount(scope.remain + scope.used, cfg, quotaPerUnit);
  if (scope.unlimited) amount = UNLIMITED_TOKEN_AMOUNT;
  return {
    ok: true,
    body: {
      object: 'billing_subscription',
      has_payment_method: true,
      soft_limit_usd: amount,
      hard_limit_usd: amount,
      system_hard_limit_usd: amount,
      access_until: scope.expiredTime <= 0 ? 0 : scope.expiredTime,
    },
  };
}

// OpenAI 契约里 total_usage 是整数美分，而 float64 的转化（例如
// 1250000 / 500000 * 100）会得到 249.99999999999997；这里四舍五入到分，
// 避免客户端显示 $2.4999。上游直接输出浮点，本仓库取整更稳妥。
function usageCents(quota, cfg, quotaPerUnit) {
  const cents = toDisplayAmount(quota, cfg, quotaPerUnit) * 100;
  return Math.round(cents * 100) / 100;
}

// opts.usedQuota：给出时使用调用方汇总好的区间用量，否则用令牌/用户的累计已用。
// 不能用位置参数区分：0 是合法用量，positional 形式会被测试替身误当成"未提供"。
export function buildUsage(token, user, cfg, quotaPerUnit, opts) {
  const scope = billingScope(token, user, cfg);
  if (!scope.ok) return { ok: false, error: scope.message };
  const provided = opts && opts.usedQuota !== undefined && opts.usedQuota !== null;
  const used = provided ? Number(opts.usedQuota) || 0 : scope.used;
  return { ok: true, body: { object: 'list', total_usage: usageCents(used, cfg, quotaPerUnit) } };
}

// ---------- usage 的时间区间 ----------

function parseDateUTC(raw) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(raw || '').trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const ms = Date.UTC(y, mo - 1, d);
  const dt = new Date(ms);
  // 拒绝 2026-02-30 这类被 Date 自动进位的日期
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return Math.floor(ms / 1000);
}

const DAY = 86400;

// 解析 start_date / end_date（YYYY-MM-DD，UTC 日，含首尾两天）。
//   * 两者都没有：{ok:true, range:null}（沿用"累计已用"）
//   * 只有一个 / 格式错误 / 顺序颠倒：{ok:false}
//   * end_date 在未来：按今天截断（常见于"本月到月底"的查询）
//   * 跨度超过 MAX_USAGE_RANGE_DAYS：{ok:false, tooLong:true}
export function parseUsageRange(startDate, endDate, now = nowSec(), maxRangeDays = MAX_USAGE_RANGE_DAYS) {
  const maxDays = Number(maxRangeDays) >= 1 ? Math.trunc(Number(maxRangeDays)) : MAX_USAGE_RANGE_DAYS;
  const hasStart = startDate !== undefined && startDate !== null && String(startDate).trim() !== '';
  const hasEnd = endDate !== undefined && endDate !== null && String(endDate).trim() !== '';
  if (!hasStart && !hasEnd) return { ok: true, range: null };
  if (!hasStart || !hasEnd) return { ok: false, error: 'both start_date and end_date are required' };
  const start = parseDateUTC(startDate);
  const end = parseDateUTC(endDate);
  if (start === null || end === null) return { ok: false, error: 'start_date and end_date must be YYYY-MM-DD' };
  if (start > end) return { ok: false, error: 'start_date must not be after end_date' };
  const today = Math.floor(now / DAY) * DAY;
  const endClamped = Math.min(end, today);
  if ((endClamped - start) / DAY + 1 > maxDays) {
    return { ok: false, tooLong: true, error: `date range must not exceed ${maxDays} days` };
  }
  // 结束日整天都算进来：end_date 次日 0 点（UTC）之前都计入。
  return { ok: true, range: { startTs: start, endTs: endClamped + DAY } };
}

// 上游风格的 HTTP 200 + {error} 版式（controller/billing.go）。
export function billingErrorBody(message, type, requestId) {
  const suffix = requestId ? ` (request id: ${requestId})` : '';
  return { error: { message: `${message}${suffix}`, type } };
}
