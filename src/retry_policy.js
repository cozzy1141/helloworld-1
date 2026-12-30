// retry_policy.js — relay retry / channel cooldown decision policy.
//
// Dependency-free port of upstream new-api's retry state machine so the
// Cloudflare Worker can make the same decisions without any I/O:
//   * setting/operation_setting/status_code_ranges.go
//       AutomaticRetryStatusCodeRanges / alwaysSkipRetryStatusCodes
//   * setting/operation_setting/operation_setting.go :: AutomaticDisableKeywords
//   * service/relay_error.go :: DecideRelayRetry
//   * service/channel.go :: ShouldDisableChannel
//
// Everything here is pure (no fetch / DB / KV / Node built-ins), so it is safe
// inside a Workers isolate and trivially unit-testable.

// Default retry ranges — match upstream AutomaticRetryStatusCodeRanges:
// retry 1xx, 3xx, 4xx except 400/408, 5xx except 504/524; never retry 2xx.
export const RETRY_STATUS_RANGES = Object.freeze([
  [100, 199],
  [300, 399],
  [401, 407],
  [409, 499],
  [500, 503],
  [505, 523],
  [525, 599],
]);

// Upstream never retries these even though they fall inside a retry range.
export const ALWAYS_SKIP_RETRY_CODES = Object.freeze([504, 524]);

// Upstream auto-disables a channel on these status codes (default: 401).
export const DISABLE_STATUS_RANGES = Object.freeze([[401, 401]]);

// Upstream AutomaticDisableKeywords (lower-cased for comparison).
export const DISABLE_KEYWORDS = Object.freeze([
  'your credit balance is too low',
  'this organization has been disabled.',
  'you exceeded your current quota',
  'permission denied',
  'the security token included in the request is invalid',
  'operation not allowed',
  'your account is not authorized',
]);

export function inRanges(code, ranges) {
  const n = Number(code);
  if (!Number.isFinite(n)) return false;
  for (const r of ranges) {
    if (Array.isArray(r) && r.length === 2 && n >= r[0] && n <= r[1]) return true;
  }
  return false;
}

// Port of ShouldRetryByStatusCode.
export function shouldRetryByStatusCode(code, ranges = RETRY_STATUS_RANGES) {
  const n = Number(code);
  if (ALWAYS_SKIP_RETRY_CODES.includes(n)) return false;
  return inRanges(n, ranges);
}

// Port of ShouldDisableByStatusCode.
export function shouldDisableByStatusCode(code, ranges = DISABLE_STATUS_RANGES) {
  return inRanges(code, ranges);
}

// Keyword leg of ShouldDisableChannel (case-insensitive substring).
export function shouldDisableByKeywords(message, keywords = DISABLE_KEYWORDS) {
  if (typeof message !== 'string' || message.length === 0) return false;
  const lower = message.toLowerCase();
  for (const k of keywords) {
    if (typeof k === 'string' && k && lower.includes(k)) return true;
  }
  return false;
}

// Combined "is this upstream failure a disable-worthy channel fault?" check.
// A network exception is a channel fault and disables immediately; a locally
// generated 4xx (bad token, quota) is a local fault and must NOT trip the
// breaker. Callers pass `local = true` for locally generated errors and
// `channelError = true` for transport failures.
export function shouldDisableChannel({ status, errorText, local = false, channelError = false, keywords } = {}) {
  if (local) return false;
  if (channelError) return true;
  if (shouldDisableByStatusCode(status)) return true;
  return shouldDisableByKeywords(errorText, keywords);
}

// Port of DecideRelayRetry (simplified: no channel-affinity constraints).
// Returns { retry, reason }.
//
// Workers safety deviation: upstream treats every channel error (network
// exception) as retryable regardless of budget. Here retries are ALWAYS bounded
// by `maxRetries` so a misconfigured upstream cannot burn CPU indefinitely.
export function decideRelayRetry({ status, errorText, attempt = 0, maxRetries = 0, isException = false } = {}) {
  const code = Number(status);
  if (isException) {
    return maxRetries > 0 && attempt < maxRetries
      ? { retry: true, reason: 'channel_error' }
      : { retry: false, reason: 'attempt_budget_exhausted' };
  }
  if (Number.isFinite(code) && code >= 200 && code < 300) {
    return { retry: false, reason: 'system_retry_exclusion' };
  }
  if (!Number.isFinite(code) || code < 100 || code > 599) {
    return maxRetries > 0 && attempt < maxRetries
      ? { retry: true, reason: 'unrecognized_status' }
      : { retry: false, reason: 'attempt_budget_exhausted' };
  }
  if (ALWAYS_SKIP_RETRY_CODES.includes(code)) {
    return { retry: false, reason: 'system_retry_exclusion' };
  }
  if (maxRetries <= 0 || attempt >= maxRetries) {
    return { retry: false, reason: 'attempt_budget_exhausted' };
  }
  if (shouldRetryByStatusCode(code)) {
    return { retry: true, reason: 'retry_status_matched' };
  }
  return { retry: false, reason: 'status_not_retryable' };
}

// ---- env parsing (Workers-friendly, no throws on bad config) ----

function envInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

// Number of extra attempts after the first. 0 disables retry entirely
// (upstream default common.RetryTimes = 0). Capped at 5 for CPU safety.
export function envRetryTimes(env) {
  return envInt(env?.RETRY_TIMES, 0, 0, 5);
}

// Cloudflare KV rejects expirationTtl below 60 seconds.
export const MIN_COOLDOWN_SEC = 60;

// Seconds before an auto-disabled (cooled-down) channel becomes eligible
// again. Matches upstream's timed channel re-enable, capped at 1 hour.
export function envCooldownSec(env) {
  return envInt(env?.CHANNEL_COOLDOWN_SEC, MIN_COOLDOWN_SEC, MIN_COOLDOWN_SEC, 3600);
}

// Upstream AutomaticDisableChannelEnabled defaults to false. Only an explicit
// truthy value opts in, so existing deployments see no cooldown behaviour.
export function envAutoDisable(env) {
  const v = env?.AUTO_DISABLE_CHANNEL;
  if (v === undefined || v === null) return false;
  const s = String(v).toLowerCase();
  return s === 'true' || s === '1' || s === 'yes' || s === 'on';
}
