
// newapi · iteration E · small shared helpers for the billing modules.
// Pure functions only (unit-tested in tests/test_subscription_payment_unit.mjs).

export function nowSec() { return Math.floor(Date.now() / 1000); }

export function isPlainObject(o) { return !!o && typeof o === 'object' && !Array.isArray(o); }

export function toInt(v, fallback = 0) {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) ? n : fallback;
}

export function clampInt(v, min, max, fallback) {
  const n = toInt(v, fallback);
  return Math.min(max, Math.max(min, n));
}

export function str(v, max = 255) {
  if (v === undefined || v === null) return '';
  return String(v).slice(0, max);
}

export function constantTimeEqual(a, b) {
  const x = String(a), y = String(b);
  if (x.length !== y.length) return false;
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0;
}

// Upstream common.GetPageQuery semantics: `p`/`page_size`, legacy `ps`/`size`
// aliases, default common.ItemsPerPage (10) and a hard cap of 100. An absent
// value must not collapse to 1 (the old toInt(null) bug returned one row/page).
export function parsePagination(url, { def = 10, max = 100 } = {}) {
  const qp = url?.searchParams;
  // URLSearchParams.get returns null (not undefined) for a missing key, so `??`
  // alone would pass null into toInt and clamp an absent page_size to 1.
  const pick = (...names) => {
    for (const name of names) {
      const raw = qp?.get(name);
      if (raw !== null && raw !== undefined && raw !== '') return raw;
    }
    return null;
  };
  const pageRaw = pick('p', 'page');
  const sizeRaw = pick('page_size', 'ps', 'size');
  const page = pageRaw === null ? 1 : clampInt(pageRaw, 1, 1e6, 1);
  const size = sizeRaw === null ? def : clampInt(sizeRaw, 1, max, def);
  return { page, page_size: size, offset: (page - 1) * size };
}

export function pageEnvelope(pageInfo, total, items) {
  return { page: pageInfo.page, page_size: pageInfo.page_size, total, items };
}

// LIKE pattern for keyword search with explicit ESCAPE '!'.
export function likeContains(keyword) {
  const escaped = String(keyword || '').replace(/!/g, '!!').replace(/%/g, '!%').replace(/_/g, '!_').replace(/'/g, "''");
  return `%${escaped}%`;
}

export function randomHex(bytes = 8) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Localised errors raised by billing models; the HTTP layer maps them to the
// upstream envelope ({success:false, message}) and payment endpoints to the
// legacy {message:'error', data}.
export class BillingError extends Error {
  constructor(message, { status = 200, code = 'invalid' } = {}) {
    super(message);
    this.name = 'BillingError';
    this.status = status;
    this.code = code;
  }
}
