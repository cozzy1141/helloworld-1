// GAP-058 · `GET /api/models/square_usage` — model square usage for the
// order-preview dialog.
//
// Upstream reference: QuantumNous/new-api@c27abf3626 (2026-11-25)
//   router/api-router.go              modelsRoute.GET("/square_usage", controller.GetModelSquareUsage)
//   controller/pricing.go             GetModelSquareUsage  (days validation + pricing×usage join)
//   service/model_square_order.go     GetModelUsageTotals  (5 min cache around the aggregate)
//   model/usedata_rankings.go         GetModelUsageTotals  (quota_data aggregate)
//   setting/operation_setting/model_square_setting.go       ValidateModelSquareOption("…sort_days")
//   middleware/access_token_routes.go "GET /api/models/square_usage": log:read
//
// Local quantities, upstream shapes:
//   * `days` allowed set is {"1","7","30"} and the default is "7". Upstream
//     compares the *string* it got from the query, so "07" and " 7" are both
//     rejected; an absent parameter defaults, an empty one (`?days=`) does not.
//   * usage comes from upstream's `quota_data` table, which this edition
//     materialises at log-write time (src/quota_data.js), so the same
//     SUM(count)/SUM(token_used) aggregate is available locally.
//   * rows are "every pricing model", usage-less models included with 0/0.

import { ensureQuotaDataSchema, LOG_TYPE_CONSUME } from './quota_data.js';

export const SQUARE_USAGE_DEFAULT_DAYS = 7;
export const SQUARE_USAGE_ALLOWED_DAYS = Object.freeze(['1', '7', '30']);
// Upstream reuses the option validator's message verbatim.
export const SQUARE_USAGE_DAYS_ERROR = 'Invalid model square order setting';

const DAY_SECONDS = 86400;

function toCount(value) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function toId(value) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) ? n : 0;
}

// Upstream: days := DefaultQuery("days", "7"); ValidateModelSquareOption(…, days).
// A missing parameter falls back to "7"; anything outside {"1","7","30"}
// (including an empty value) is a 400.
export function parseSquareUsageDays(raw) {
  if (raw === null || raw === undefined) {
    return { ok: true, days: SQUARE_USAGE_DEFAULT_DAYS };
  }
  const value = String(raw);
  if (!SQUARE_USAGE_ALLOWED_DAYS.includes(value)) return { ok: false };
  return { ok: true, days: Number(value) };
}

// Upstream GetModelUsageTotals(start, end): sum(count) AS requests,
// sum(token_used) AS tokens, per model_name, model_name <> ''.
//
// Deviation (documented in reports/square-usage-impl-20261201.md): when the
// quota_data replica holds no rows for the window — either because the table
// is not there yet or because the window predates the replica — the same
// aggregate is computed once from `logs` (type = 2) instead of returning
// zeros. The read is still local; no external provider is called.
export async function loadModelUsageTotals(DB, { days, now }) {
  const end = Math.trunc(Number(now));
  const start = end - Math.max(1, toInt(days)) * DAY_SECONDS;
  let results = [];
  try {
    await ensureQuotaDataSchema(DB);
    const rows = await DB.prepare(
      `SELECT q.model_name AS model_name,
              SUM(q.count) AS requests,
              SUM(q.token_used) AS tokens
         FROM quota_data q
        WHERE q.model_name <> '' AND q.created_at >= ? AND q.created_at <= ?
        GROUP BY q.model_name`
    ).bind(start, end).all();
    results = rows?.results || [];
  } catch {
    results = [];
  }
  if (results.length === 0) {
    const rows = await DB.prepare(
      `SELECT model_name AS model_name,
              COUNT(*) AS requests,
              SUM(COALESCE(prompt_tokens, 0) + COALESCE(completion_tokens, 0)) AS tokens
         FROM logs
        WHERE type = ? AND model_name <> '' AND created_at >= ? AND created_at <= ?
        GROUP BY model_name`
    ).bind(LOG_TYPE_CONSUME, start, end).all();
    results = rows?.results || [];
  }
  const totals = new Map();
  for (const row of Array.isArray(results) ? results : []) {
    const name = String(row?.model_name ?? '');
    if (!name) continue;
    totals.set(name, { requests: toCount(row.requests), tokens: toCount(row.tokens) });
  }
  return totals;
}

function toInt(value) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) ? n : 0;
}

// Upstream: for every pricing row emit
// {model_name, icon?, vendor_name?, vendor_icon?, requests, tokens}
// in pricing order, with the vendor resolved through item.VendorID.
export function buildSquareUsageRows(pricingRows, vendors, totals) {
  const vendorById = new Map();
  for (const vendor of Array.isArray(vendors) ? vendors : []) {
    vendorById.set(toId(vendor?.id), vendor);
  }
  const rows = [];
  for (const item of Array.isArray(pricingRows) ? pricingRows : []) {
    const modelName = String(item?.model_name ?? '');
    if (!modelName) continue;
    const vendor = vendorById.get(toId(item?.vendor_id)) || {};
    const total = (totals && typeof totals.get === 'function' ? totals.get(modelName) : null) || {};
    const row = { model_name: modelName };
    const icon = String(item?.icon ?? '');
    if (icon) row.icon = icon;
    const vendorName = String(vendor?.name ?? '');
    if (vendorName) row.vendor_name = vendorName;
    const vendorIcon = String(vendor?.icon ?? '');
    if (vendorIcon) row.vendor_icon = vendorIcon;
    row.requests = toCount(total.requests);
    row.tokens = toCount(total.tokens);
    rows.push(row);
  }
  return rows;
}
