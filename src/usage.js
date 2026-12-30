// newapi · iteration 16 — upstream GET /api/usage/token/ support.
//
// Upstream new-api (controller/token.go::GetTokenUsage + middleware/auth.go::
// TokenAuthReadOnly) lets an API-key holder query a read-only quota snapshot.
// This module holds the pure, side-effect-free transformations so they can be
// unit-tested independently of the Worker runtime.
//
// Contract (upstream shape, deliberately NOT the usual {success,...} envelope):
//   {
//     code: true, message: "ok",
//     data: {
//       object: "token_usage",
//       name, total_granted, total_used, total_available, unlimited_quota,
//       model_limits: {model: true, ...}, model_limits_enabled,
//       expires_at,                       // -1 (never) -> 0
//       user_quota?: {total_available, total_used}   // only when allowed
//     }
//   }

import { parseModelLimits } from './model_limit.js';

// Parse an Authorization header the way upstream GetTokenUsage does:
// exactly two space-separated parts, scheme case-insensitive "bearer".
// Returns the raw key (sk-… intact) or null when malformed.
export function parseBearer(header) {
  if (typeof header !== 'string') return null;
  const parts = header.split(' ');
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') return null;
  const key = parts[1].trim();
  return key || null;
}

// Upstream Token.GetModelLimitsMap(): comma-separated model names -> {m:true}.
// Shares parseModelLimits with the relay entry points so the usage API, the
// dashboard echo and the enforcement path all agree on name parsing.
export function modelLimitsMap(modelLimits) {
  const map = {};
  for (const name of parseModelLimits(modelLimits)) map[name] = true;
  return map;
}

// Build the token_usage data object from a token row (+ optional user quota).
// `userQuota` is included only when the token explicitly allows it, mirroring
// upstream's `if token.AllowUserQuotaQuery { data["user_quota"] = ... }`.
export function buildTokenUsage(token, userQuota) {
  const remain = Number(token.remain_quota ?? 0);
  const used = Number(token.used_quota ?? 0);
  const exp = Number(token.expired_time ?? -1);
  const data = {
    object: 'token_usage',
    name: token.name,
    total_granted: remain + used,
    total_used: used,
    total_available: remain,
    unlimited_quota: !!token.unlimited_quota,
    model_limits: modelLimitsMap(token.model_limits),
    model_limits_enabled: !!token.model_limits,
    // Upstream maps -1 (never expires) to 0 for API consumers.
    expires_at: exp === -1 ? 0 : exp,
  };
  if (token.allow_user_quota_query && userQuota) {
    data.user_quota = {
      total_available: Number(userQuota.quota ?? 0),
      total_used: Number(userQuota.used_quota ?? 0),
    };
  }
  return data;
}
