// Violation fee (GAP-037).
//
// Ported from upstream service/violation_fee.go.  A provider can reject a
// request for content-safety reasons (xAI/Grok returns a CSAM marker, some
// OpenAI-compatible providers return the "usage guidelines" marker).  Such a
// rejection is still billable: upstream charges a fixed amount on top of the
// normal (refunded) request flow.
//
// Dependencies are pure JS/D1-injected modules only (no Worker globals), so it
// remains unit-testable without a Worker runtime.
import { addChannelUsedQuota } from './channel_gap025.js';
import { invalidateUserForDB } from './hotpath_cache.js';
// GAP-041: upstream calcViolationFeeQuota uses common.QuotaFromDecimal, i.e.
// the single-request int32 ceiling, before it touches the wallet.
import { safeQuota } from './billing/safe_quota.js';
import { MAX_QUOTA } from './billing_expr.js';

export const VIOLATION_FEE_CODE_PREFIX = 'violation_fee.';
export const VIOLATION_FEE_GROK_CSAM = 'violation_fee.grok_csam';
export const CSAM_VIOLATION_MARKER = 'Failed check: SAFETY_CHECK_TYPE';
export const CONTENT_VIOLATES_USAGE_MARKER = 'Content violates usage guidelines';

export const DEFAULT_VIOLATION_DEDUCTION_ENABLED = true;
export const DEFAULT_VIOLATION_DEDUCTION_AMOUNT = 0.05;
export const DEFAULT_QUOTA_PER_UNIT = 500000;

function messageOf(err) {
  if (err == null) return '';
  if (typeof err === 'string') return err;
  if (typeof err.message === 'string' && err.message) return err.message;
  const e = err.error;
  if (typeof e === 'string') return e;
  if (e && typeof e === 'object' && typeof e.message === 'string') return e.message;
  return '';
}

function codeOf(err) {
  if (err == null || typeof err !== 'object') return '';
  if (typeof err.code === 'string') return err.code;
  const e = err.error;
  if (e && typeof e === 'object' && typeof e.code === 'string') return e.code;
  return '';
}

export function isViolationFeeCode(code) {
  return typeof code === 'string' && code.startsWith(VIOLATION_FEE_CODE_PREFIX);
}

export function hasCSAMViolationMarker(err) {
  const msg = messageOf(err);
  if (!msg) return false;
  return msg.includes(CSAM_VIOLATION_MARKER) || msg.includes(CONTENT_VIOLATES_USAGE_MARKER);
}

// Mark a CSAM/usage-guideline failure with the stable violation-fee code and
// skip-retry flag.  Returns a shallow copy; the input is never mutated.
export function wrapAsViolationFeeGrokCSAM(err) {
  if (err == null) return err;
  const base = (typeof err === 'object') ? err : { message: String(err) };
  const envelope = (base.error && typeof base.error === 'object') ? base.error : {};
  return {
    ...base,
    error: {
      ...envelope,
      message: envelope.message || messageOf(base) || '',
      type: VIOLATION_FEE_GROK_CSAM,
      code: VIOLATION_FEE_GROK_CSAM,
    },
    code: VIOLATION_FEE_GROK_CSAM,
    skipRetry: true,
    violationFee: true,
  };
}

// Must run before retry decisions so a safety rejection is neither retried nor
// silently wrapped into a generic upstream error.
export function normalizeViolationFeeError(err) {
  if (err == null) return err;
  if (hasCSAMViolationMarker(err)) return wrapAsViolationFeeGrokCSAM(err);
  if (isViolationFeeCode(codeOf(err))) {
    return { ...err, skipRetry: true, violationFee: true };
  }
  return err;
}

export function shouldChargeViolationFee(err) {
  if (err == null) return false;
  if (codeOf(err) === VIOLATION_FEE_GROK_CSAM) return true;
  return hasCSAMViolationMarker(err);
}

// amount is in dollars, groupRatio is the user's billing multiplier.  The fee
// is expressed in quota units and rounded half away from zero.
export function calcViolationFeeQuota(amount, groupRatio, quotaPerUnit = DEFAULT_QUOTA_PER_UNIT) {
  const a = Number(amount);
  const r = Number(groupRatio);
  const qpu = Number(quotaPerUnit);
  if (!(a > 0) || !(r > 0) || !(qpu > 0)) return 0;
  const raw = a * qpu * r;
  if (!Number.isFinite(raw)) return 0;
  const quota = raw < 0 ? -Math.round(-raw) : Math.round(raw);
  return quota > 0 ? safeQuota(quota, { max: MAX_QUOTA }) : 0;
}

function pick(obj, ...keys) {
  for (const k of keys) {
    if (obj && obj[k] !== undefined && obj[k] !== null) return obj[k];
  }
  return undefined;
}

// Accepts either upstream's snake_case option JSON or a camelCase local
// config object.  Missing values fall back to upstream defaults (enabled,
// $0.05).
export function resolveViolationSettings(settings = {}) {
  const enabledRaw = pick(settings, 'violation_deduction_enabled', 'ViolationDeductionEnabled', 'enabled');
  const amountRaw = pick(settings, 'violation_deduction_amount', 'ViolationDeductionAmount', 'amount');
  const enabled = enabledRaw === undefined ? DEFAULT_VIOLATION_DEDUCTION_ENABLED : !!enabledRaw;
  const amountNum = amountRaw === undefined ? DEFAULT_VIOLATION_DEDUCTION_AMOUNT : Number(amountRaw);
  return {
    enabled,
    amount: Number.isFinite(amountNum) ? amountNum : DEFAULT_VIOLATION_DEDUCTION_AMOUNT,
  };
}

// Applies the extra fee after the normal request flow has finished (including
// any reservation release/refund).  Returns a result object describing what
// was charged; never throws for missing/invalid relay context.
export async function chargeViolationFeeIfNeeded({
  DB,
  relay = {},
  error,
  settings = {},
  quotaPerUnit = DEFAULT_QUOTA_PER_UNIT,
  now = () => Math.floor(Date.now() / 1000),
} = {}) {
  const result = { charged: false, feeQuota: 0, reason: '' };
  if (!DB || !relay || !shouldChargeViolationFee(error)) {
    result.reason = 'not_applicable';
    return result;
  }
  const cfg = resolveViolationSettings(settings);
  if (!cfg.enabled) {
    result.reason = 'disabled';
    return result;
  }
  const groupRatio = Number(relay.groupRatio ?? relay.group_ratio ?? 1);
  const feeQuota = calcViolationFeeQuota(cfg.amount, groupRatio, quotaPerUnit);
  if (feeQuota <= 0) {
    result.reason = 'zero_fee';
    return result;
  }

  const userId = relay.userId ?? relay.user_id;
  if (!userId) {
    result.reason = 'no_user';
    return result;
  }
  const ts = now();
  const statements = [
    DB.prepare(
      `UPDATE users SET quota = quota - ?, used_quota = used_quota + ?,
         request_count = request_count + 1, updated_at = ? WHERE id = ?`
    ).bind(feeQuota, feeQuota, ts, userId),
  ];
  await DB.batch(statements);
  await invalidateUserForDB(DB, userId);

  // GAP-025: channels.used_quota is now a real column. The atomic increment
  // lives in the shared helper (upstream model.updateChannelUsedQuota) and
  // tolerates a pre-migration database: the user charge + log above are the
  // authoritative record, the per-channel counter is secondary.
  const channelId = Number(relay.channelId ?? relay.channel_id ?? 0);
  await addChannelUsedQuota(DB, channelId, feeQuota);

  const code = codeOf(error) || VIOLATION_FEE_GROK_CSAM;
  const message = messageOf(error);
  await DB.prepare(
    `INSERT INTO logs (user_id, token_id, token_name, model_name, type, content, quota, prompt_tokens, completion_tokens, created_at, group_name, channel_id, cache_read_tokens, cache_creation_tokens, request_id, upstream_request_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    userId,
    relay.tokenId ?? relay.token_id ?? null,
    relay.tokenName ?? relay.token_name ?? '',
    relay.model ?? relay.model_name ?? '',
    2,
    'Violation fee charged',
    feeQuota,
    0,
    0,
    ts,
    relay.group ?? relay.group_name ?? 'default',
    Number.isFinite(channelId) ? channelId : 0,
    0,
    0,
    relay.requestId ?? relay.request_id ?? '',
    relay.upstreamRequestId ?? relay.upstream_request_id ?? '',
  ).run();

  result.charged = true;
  result.feeQuota = feeQuota;
  result.code = VIOLATION_FEE_GROK_CSAM;
  result.baseAmount = cfg.amount;
  result.groupRatio = groupRatio;
  result.statusCode = Number(error?.status ?? error?.statusCode ?? 0) || 0;
  result.upstreamErrorType = error?.error?.type ?? error?.type ?? '';
  result.upstreamErrorCode = error?.error?.code ?? error?.code ?? '';
  result.marker = CSAM_VIOLATION_MARKER;
  result.message = message;
  result.logQuota = feeQuota;
  return result;
}