// newapi · model pricing & settlement (iteration 18)
//
// Mirrors upstream new-api:
//   setting/ratio_setting/model_ratio.go   -> ModelRatio / CompletionRatio / ModelPrice
//   setting/ratio_setting/cache_ratio.go   -> CacheRatio / CreateCacheRatio
//   relay/helper/price.go                  -> effective per-model price lookup
//   service/text_quota.go                  -> quota settlement (cache aware)
//
// The original Cloudflare build hard-coded the catalog and billed with
// `(prompt*ratio + completion*ratio*completion_ratio) / 1000 * 2 * group`.
// Upstream bills `tokens * model_ratio * group_ratio` quota units (1 ratio unit
// = $2 / 1M tokens at QUOTA_PER_DOLLAR=500000), so the old formula undercharged
// by a factor of 500 and treated completion_ratio as USD/1M instead of the
// upstream output/input price multiple. This module is the single source of
// truth for both the public /api/pricing contract and relay settlement.

import { PRICING } from './catalog.js';
import { QUOTA_PER_DOLLAR } from './lib.js';
import { settleTieredUsage } from './billing_expr.js';
import * as hotpath from './hotpath_cache.js';

// Upstream option keys (capitalised exactly as new-api stores them).
export const OPTION_MODEL_RATIO = 'ModelRatio';
export const OPTION_COMPLETION_RATIO = 'CompletionRatio';
export const OPTION_MODEL_PRICE = 'ModelPrice';
export const OPTION_CACHE_RATIO = 'CacheRatio';
export const OPTION_CREATE_CACHE_RATIO = 'CreateCacheRatio';

export const PRICING_OPTION_KEYS = Object.freeze([
  OPTION_MODEL_RATIO,
  OPTION_COMPLETION_RATIO,
  OPTION_MODEL_PRICE,
  OPTION_CACHE_RATIO,
  OPTION_CREATE_CACHE_RATIO,
]);

// GAP-037 expression billing. These live beside the ratio maps in options but
// are intentionally not part of PRICING_OPTION_KEYS so the legacy option PUT
// validation stays numeric-map-only.
export const OPTION_BILLING_MODE = 'billing_setting.billing_mode';
export const OPTION_BILLING_EXPR = 'billing_setting.billing_expr';
export const BILLING_MODE_RATIO = 'ratio';
export const BILLING_MODE_TIERED_EXPR = 'tiered_expr';
export const BILLING_OPTION_KEYS = Object.freeze([OPTION_BILLING_MODE, OPTION_BILLING_EXPR]);

export const DEFAULT_CACHE_RATIO = 1;
export const DEFAULT_CREATE_CACHE_RATIO = 1.25;

// Guardrails for admin-supplied maps. They keep a single Worker request bounded
// in CPU/memory and prevent Infinity / int32 overflow in the quota math.
export const MAX_MODELS_PER_MAP = 2000;
export const MAX_RATIO = 1e9;
export const MAX_MODEL_PRICE = 1e6;
const MAX_MODEL_NAME = 200;
const MAX_TOKENS = 1e12;
// Keep settled quota inside JS safe-integer / D1 INTEGER range even if an admin
// configures pathological (but individually valid) ratios and group multipliers.
export const MAX_SETTLED_QUOTA = 1e15;

const isPlainObject = (o) => !!o && typeof o === 'object' && !Array.isArray(o);

function fieldDefaults(field, fallback) {
  const out = {};
  for (const p of PRICING) {
    const n = Number(p[field]);
    out[p.model_name] = Number.isFinite(n) && n >= 0 ? n : fallback;
  }
  return out;
}

// Iteration 29: upstream setting/ratio_setting/model_ratio.go defaultModelPrice.
// Image models are billed per image; the same fixed prices are exposed through
// /api/pricing (quota_type=1) and used by the /v1/images/generations plan.
export const DEFAULT_MODEL_PRICES = Object.freeze({
  'dall-e-3': 0.04,
  'imagen-3.0-generate-002': 0.03,
  'black-forest-labs/flux-1.1-pro': 0.04,
});

// Default maps are derived from the curated catalog so /api/pricing, /v1/models
// and billing can never disagree about a model's base price.
export const DEFAULT_PRICING_MAPS = Object.freeze({
  [OPTION_MODEL_RATIO]: Object.freeze(fieldDefaults('model_ratio', 1)),
  [OPTION_COMPLETION_RATIO]: Object.freeze(fieldDefaults('completion_ratio', 1)),
  [OPTION_MODEL_PRICE]: Object.freeze({ ...DEFAULT_MODEL_PRICES }),
  [OPTION_CACHE_RATIO]: Object.freeze(fieldDefaults('cache_ratio', DEFAULT_CACHE_RATIO)),
  [OPTION_CREATE_CACHE_RATIO]: Object.freeze(fieldDefaults('create_cache_ratio', DEFAULT_CREATE_CACHE_RATIO)),
});

export function defaultPricingMaps() {
  const out = {};
  for (const key of PRICING_OPTION_KEYS) out[key] = { ...DEFAULT_PRICING_MAPS[key] };
  return out;
}

// ---------- validation (mirrors upstream LoadFromJsonString + admin checks) ----------

// Validate one option map. Returns {ok:true,value} with numeric values or
// {ok:false,error}. Unlike upstream's "replace the map" loader we keep the
// parsed map as overrides layered on top of the catalog defaults, so removing
// an entry reverts to the upstream default instead of making the model vanish.
export function validatePricingMap(key, input) {
  if (!PRICING_OPTION_KEYS.includes(key)) {
    return { ok: false, error: `不支持的配置项: ${key}` };
  }
  if (!isPlainObject(input)) {
    return { ok: false, error: `${key} 必须是 {模型名: 数值} 对象` };
  }
  const limit = key === OPTION_MODEL_PRICE ? MAX_MODEL_PRICE : MAX_RATIO;
  const entries = Object.entries(input);
  if (entries.length > MAX_MODELS_PER_MAP) {
    return { ok: false, error: `${key} 条目过多（最多 ${MAX_MODELS_PER_MAP} 个）` };
  }
  const out = {};
  for (const [rawName, rawValue] of entries) {
    const name = String(rawName).trim();
    if (!name) return { ok: false, error: '模型名不能为空' };
    if (name.length > MAX_MODEL_NAME) return { ok: false, error: `模型名过长: ${name.slice(0, 32)}…` };
    if (/[\u0000-\u001f\u007f]/.test(name)) return { ok: false, error: '模型名不能包含控制字符' };
    // Only a trailing wildcard is meaningful (upstream uses gpt-4o-gizmo-*).
    if (name.includes('*') && !name.endsWith('*')) {
      return { ok: false, error: `模型名通配符只支持结尾 *: ${name}` };
    }
    if (typeof rawValue === 'boolean' || rawValue === null
      || (typeof rawValue === 'string' && rawValue.trim() === '')) {
      return { ok: false, error: `模型 ${name} 的数值无效` };
    }
    const n = Number(rawValue);
    if (!Number.isFinite(n) || n < 0) {
      return { ok: false, error: `模型 ${name} 的数值必须为非负数` };
    }
    if (n > limit) return { ok: false, error: `模型 ${name} 的数值超过上限 ${limit}` };
    out[name] = n;
  }
  return { ok: true, value: out };
}

// Parse either an upstream-style JSON string or an already-decoded object.
export function parsePricingValue(key, raw) {
  if (typeof raw === 'string') {
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return { ok: false, error: `${key} 不是合法 JSON` }; }
    return validatePricingMap(key, parsed);
  }
  return validatePricingMap(key, raw);
}

// ---------- lookup ----------

// Exact match first, then the longest trailing-`*` wildcard (upstream's
// gpt-4o-gizmo-* convention, generalised). Returns {found,value,key}.
export function lookupRatio(map, modelName) {
  if (!isPlainObject(map)) return { found: false, value: undefined, key: '' };
  const name = String(modelName || '');
  if (Object.prototype.hasOwnProperty.call(map, name)) {
    return { found: true, value: map[name], key: name };
  }
  let bestKey = '';
  for (const key of Object.keys(map)) {
    if (!key.endsWith('*')) continue;
    const prefix = key.slice(0, -1);
    if (name.startsWith(prefix) && key.length > bestKey.length) bestKey = key;
  }
  if (bestKey) return { found: true, value: map[bestKey], key: bestKey };
  return { found: false, value: undefined, key: '' };
}

export function resolveModelPricing(modelName, cfg) {
  const maps = cfg?.maps || defaultPricingMaps();
  const model = String(modelName || '');
  const priceHit = lookupRatio(maps[OPTION_MODEL_PRICE], model);
  const ratioHit = lookupRatio(maps[OPTION_MODEL_RATIO], model);
  const completionHit = lookupRatio(maps[OPTION_COMPLETION_RATIO], model);
  const cacheHit = lookupRatio(maps[OPTION_CACHE_RATIO], model);
  const createHit = lookupRatio(maps[OPTION_CREATE_CACHE_RATIO], model);
  const base = PRICING.find((p) => p.model_name === model);
  const usePrice = priceHit.found;
  const modelRatio = ratioHit.found ? Number(ratioHit.value) : 1;
  const completionRatio = completionHit.found ? Number(completionHit.value) : 1;
  const cacheRatio = cacheHit.found ? Number(cacheHit.value) : DEFAULT_CACHE_RATIO;
  const createCacheRatio = createHit.found ? Number(createHit.value) : DEFAULT_CREATE_CACHE_RATIO;
  return {
    model_name: model,
    known: priceHit.found || ratioHit.found,
    use_price: usePrice,
    quota_type: usePrice ? 1 : 0,
    model_price: usePrice ? Number(priceHit.value) : 0,
    model_ratio: modelRatio,
    completion_ratio: completionRatio,
    cache_ratio: cacheRatio,
    create_cache_ratio: createCacheRatio,
    matched_key: priceHit.key || ratioHit.key || '',
    catalog: base || null,
  };
}

export function isKnownModel(modelName, cfg) {
  return resolveModelPricing(modelName, cfg).known;
}

// Model names available through /v1/models and /api/user/models. Only
// concrete names (catalog + configured non-wildcard entries) are exposed;
// wildcard patterns stay an internal pricing rule.
export function effectiveModelNames(cfg) {
  const maps = cfg?.maps || defaultPricingMaps();
  const names = new Set(PRICING.map((p) => p.model_name));
  for (const key of [OPTION_MODEL_RATIO, OPTION_MODEL_PRICE]) {
    for (const name of Object.keys(maps[key] || {})) {
      if (!name.endsWith('*')) names.add(name);
    }
  }
  return [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// Public /api/pricing data. Catalog order is preserved, configured extras are
// appended alphabetically, and every row carries the effective upstream ratios.
export function pricingList(cfg) {
  const maps = cfg?.maps || defaultPricingMaps();
  const seen = new Set();
  const out = [];
  const push = (name, catalog) => {
    if (seen.has(name)) return;
    seen.add(name);
    const p = resolveModelPricing(name, cfg);
    out.push({
      model_name: name,
      vendor_id: catalog?.vendor_id ?? 0,
      quota_type: p.quota_type,
      model_ratio: p.model_ratio,
      completion_ratio: p.completion_ratio,
      cache_ratio: p.cache_ratio,
      create_cache_ratio: p.create_cache_ratio,
      model_price: p.model_price,
      description: catalog?.description ?? '',
      tags: catalog?.tags ?? [],
      icon: catalog?.icon ?? '',
    });
  };
  for (const p of PRICING) push(p.model_name, p);
  const extras = new Set();
  for (const key of [OPTION_MODEL_RATIO, OPTION_MODEL_PRICE]) {
    for (const name of Object.keys(maps[key] || {})) {
      if (!PRICING.some((p) => p.model_name === name)) extras.add(name);
    }
  }
  for (const name of [...extras].sort()) push(name, null);
  return out;
}

// ---------- usage + settlement ----------

function toTokens(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), MAX_TOKENS);
}

// Normalise OpenAI / Anthropic / Responses usage into one shape.
// `semantic` is 'anthropic' when input_tokens excludes cached reads/writes;
// OpenAI-compatible usage reports prompt_tokens including cached tokens.
export function extractUsage(usage, semantic = 'openai') {
  const u = usage || {};
  const details = isPlainObject(u.prompt_tokens_details) ? u.prompt_tokens_details
    : (isPlainObject(u.input_tokens_details) ? u.input_tokens_details : {});
  if (semantic === 'anthropic') {
    const prompt = toTokens(u.input_tokens ?? u.prompt_tokens);
    const completion = toTokens(u.output_tokens ?? u.completion_tokens);
    const cached = toTokens(u.cache_read_input_tokens ?? details.cached_tokens);
    const cacheCreation = toTokens(u.cache_creation_input_tokens ?? u.cache_creation_tokens);
    return {
      prompt, completion, cached, cache_creation: cacheCreation,
      reasoning: toTokens(u.completion_tokens_details?.reasoning_tokens),
      prompt_includes_cached: false, total: prompt + completion + cached + cacheCreation,
    };
  }
  const prompt = toTokens(u.prompt_tokens ?? u.input_tokens);
  const completion = toTokens(u.completion_tokens ?? u.output_tokens);
  const cached = toTokens(details.cached_tokens ?? u.cached_tokens);
  const cacheCreation = toTokens(details.cache_creation_input_tokens ?? u.cache_creation_input_tokens ?? u.cache_creation_tokens);
  return {
    prompt, completion, cached, cache_creation: cacheCreation,
    // Gemini thoughtsTokenCount is mapped into this field, so logs/dashboards
    // can tell hidden reasoning apart from visible output (upstream
    // billing_usage.go keeps the same separation).
    reasoning: toTokens(u.completion_tokens_details?.reasoning_tokens),
    prompt_includes_cached: true, total: prompt + completion,
  };
}

// Upstream service/text_quota.go settlement:
//   ratio billing: (base*modelRatio + cache*modelRatio*cacheRatio
//                   + cacheCreation*modelRatio*createCacheRatio
//                   + completion*modelRatio*completionRatio) * groupRatio
//   price billing: modelPrice * QUOTA_PER_DOLLAR * groupRatio
// `base` subtracts cached/cache-write tokens for OpenAI usage (they are part
// of prompt_tokens) and is clamped at zero; Anthropic input_tokens already
// excludes cache reads/writes.
export function computeQuota({ model, usage, semantic = 'openai', groupRatio = 1, cfg, request = null }) {
  const p = resolveModelPricing(model, cfg);
  const u = extractUsage(usage, semantic);
  const ratio = Number.isFinite(Number(groupRatio)) && Number(groupRatio) >= 0 ? Number(groupRatio) : 1;

  const modelName = String(model || '');
  const billing = cfg?.billing || {};
  const mode = billing.mode?.[modelName] ?? cfg?.maps?.[OPTION_BILLING_MODE]?.[modelName];
  const expression = billing.expr?.[modelName] ?? cfg?.maps?.[OPTION_BILLING_EXPR]?.[modelName];
  if (mode === BILLING_MODE_TIERED_EXPR && typeof expression === 'string' && expression.trim()) {
    try {
      const settled = settleTieredUsage({
        exprString: expression,
        usage,
        semantic,
        groupRatio: ratio,
        quotaPerUnit: QUOTA_PER_DOLLAR,
        request: request || {},
      });
      let quota = Number.isFinite(settled.quota) ? Math.max(0, Math.round(settled.quota)) : 0;
      if (quota > MAX_SETTLED_QUOTA) quota = MAX_SETTLED_QUOTA;
      return { quota, pricing: p, usage: u, tiered: settled.result };
    } catch {
      // A saved expression can only be invalid through direct D1 edits; falling
      // back to ratio pricing keeps the relay available.
    }
  }

  const base = u.prompt_includes_cached
    ? Math.max(0, u.prompt - u.cached - u.cache_creation)
    : u.prompt;

  let raw;
  if (p.use_price) {
    raw = p.model_price * QUOTA_PER_DOLLAR;
  } else if (p.model_ratio > 0) {
    raw = base * p.model_ratio
      + u.cached * p.model_ratio * p.cache_ratio
      + u.cache_creation * p.model_ratio * p.create_cache_ratio
      + u.completion * p.model_ratio * p.completion_ratio;
  } else {
    raw = 0;
  }

  const billable = p.use_price ? true : (u.total > 0);
  let quota = billable ? Math.round(raw * ratio) : 0;
  // Upstream charges at least 1 quota for a billable, non-free request so a
  // tiny completion can never be free. A zero-priced model/group stays free.
  const positive = p.use_price ? p.model_price > 0 : p.model_ratio > 0;
  if (billable && positive && ratio > 0 && quota < 1) quota = 1;
  if (quota > MAX_SETTLED_QUOTA) quota = MAX_SETTLED_QUOTA;
  return { quota, pricing: p, usage: u };
}

// ---------- persistence ----------

function rowsToOverrides(rows) {
  const overrides = {};
  for (const row of (rows || [])) {
    const key = String(row.key || '');
    if (!PRICING_OPTION_KEYS.includes(key)) continue;
    const parsed = parsePricingValue(key, row.value);
    // Malformed persisted values are ignored (defaults remain) rather than
    // letting one bad row break every relay request.
    if (parsed.ok) overrides[key] = parsed.value;
  }
  return overrides;
}

function parseStringMap(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch { return {}; }
  }
  if (!isPlainObject(parsed)) return {};
  const out = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (typeof value === 'string') out[String(name).trim()] = value;
  }
  delete out[''];
  return out;
}

// Load the five ratio maps with D1 overrides layered over catalog defaults,
// plus the opt-in expression-billing maps.
export async function loadModelPricing(DB, KV) {
  const kv = hotpath.bindKV(DB, KV);
  // One batch query on a KV miss; the compiled config (catalog defaults plus
  // the seven option maps) is reused for the rest of the request and until a
  // pricing writer invalidates it.
  return hotpath.cacheGetOrLoad(kv, hotpath.CACHE_KEYS.pricing, () => loadModelPricingUncached(DB));
}

// Direct D1 read for the admin GET /api/pricing and GET /api/option/
// paths (GAP-050 fix A). Same pattern as db.getUserByIdAnyStatusDirect
// (bd2f90e): the cached pricing snapshot can serve pre-write ModelRatio /
// ModelPrice maps for up to ~60s on another colo, so an admin
// read-after-write sees stale data. Same shape as the cached load.
export async function loadModelPricingDirect(DB) {
  return loadModelPricingUncached(DB);
}

async function loadModelPricingUncached(DB) {
  const keys = [...PRICING_OPTION_KEYS, ...BILLING_OPTION_KEYS];
  const placeholders = keys.map(() => '?').join(',');
  const rows = await DB.prepare(`SELECT key, value FROM options WHERE key IN (${placeholders})`)
    .bind(...keys).all();
  const results = rows.results || [];
  const overrides = rowsToOverrides(results);
  const maps = {};
  for (const key of PRICING_OPTION_KEYS) {
    maps[key] = { ...DEFAULT_PRICING_MAPS[key], ...(overrides[key] || {}) };
  }
  const billing = { mode: {}, expr: {} };
  for (const row of results) {
    if (row.key === OPTION_BILLING_MODE) billing.mode = parseStringMap(row.value);
    else if (row.key === OPTION_BILLING_EXPR) billing.expr = parseStringMap(row.value);
  }
  maps[OPTION_BILLING_MODE] = billing.mode;
  maps[OPTION_BILLING_EXPR] = billing.expr;
  return { maps, overrides, billing };
}

// Iteration 40: read one effective option map (catalog defaults + persisted
// overrides), used by pricing sync apply to merge reviewed values without
// dropping unrelated models. Mirrors loadModelPricing's layering for a single
// key.
export async function getPricingOptionMap(DB, key) {
  const raw = await hotpath.getCachedOption(DB, hotpath.kvFor(DB), key);
  const parsed = raw ? parsePricingValue(key, raw) : { ok: false };
  return { ...(DEFAULT_PRICING_MAPS[key] || {}), ...(parsed.ok ? parsed.value : {}) };
}

export async function setPricingOption(DB, key, value) {
  await hotpath.setCachedOption(DB, hotpath.kvFor(DB), key, JSON.stringify(value));
}

export async function deletePricingOption(DB, key) {
  await DB.prepare('DELETE FROM options WHERE key = ?').bind(key).run();
  await hotpath.invalidateOption(hotpath.kvFor(DB), key);
}
