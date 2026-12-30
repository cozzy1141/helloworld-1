// newapi · remote pricing sync (iteration 40)
//
// Mirrors upstream new-api's `controller/ratio_sync.go`:
//   FetchUpstreamRatios  -> upstreams can be new-api /api/pricing, OpenRouter
//                           /v1/models or models.dev /api.json; normalise each
//                           into the five ratio maps + model_price and diff
//                           against local settings for the admin to review.
//   apply (frontend)     -> admin picks a source per model/field and writes the
//                           chosen values into ModelRatio / CompletionRatio /
//                           ModelPrice / CacheRatio / CreateCacheRatio.
//
// The Cloudflare build already has a complete pricing engine
// (src/model_pricing.js) and admin option surface, but had NO way to pull
// upstream prices — an admin had to edit every ratio map by hand. This module
// is intentionally pure: URL/response parsing, normalisation, diff and the
// apply-plan builder are all deterministic functions with no fetches or D1.
// The Worker handler (index.js) is the only place that performs network I/O
// and persistence, so every rule here is unit-testable offline.
//
// Security notes (Cloudflare-specific, stricter than upstream):
//   - only http/https URLs are accepted (no file:, data:, javascript:, ...);
//   - a per-fetch byte cap bounds memory/CPU inside the isolate;
//   - number/model-name validation is reused from model_pricing.js so a
//     malicious upstream cannot smuggle Infinity or oversized maps into D1.

import {
  OPTION_MODEL_RATIO, OPTION_COMPLETION_RATIO,
  OPTION_MODEL_PRICE, OPTION_CACHE_RATIO, OPTION_CREATE_CACHE_RATIO,
  PRICING_OPTION_KEYS, validatePricingMap,
} from './model_pricing.js';

export const DEFAULT_PRICING_ENDPOINT = '/api/pricing';
export const OPENROUTER_ENDPOINT = 'openrouter';
export const MODELSDEV_ENDPOINT = 'models.dev';

// Hard limits that keep one sync request inside Worker CPU/memory budgets.
export const MAX_UPSTREAMS = 8;          // mirrors upstream maxConcurrentFetches
export const MAX_RESPONSE_BYTES = 10 << 20; // 10 MB, matches upstream cap
export const MAX_MODELS_PER_SOURCE = 2000; // same as model_pricing map guard
export const MAX_MODEL_NAME = 200;
export const DIFF_EPSILON = 1e-9;        // upstream floatEpsilon

const PRICE_FIELDS = Object.freeze([
  OPTION_MODEL_RATIO, OPTION_COMPLETION_RATIO, OPTION_CACHE_RATIO,
  OPTION_CREATE_CACHE_RATIO, OPTION_MODEL_PRICE,
]);

const isObject = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
const cleanName = (v) => String(v ?? '').trim().slice(0, MAX_MODEL_NAME);

export function nearlyEqual(a, b) {
  const x = Number(a), y = Number(b);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  return Math.abs(x - y) < DIFF_EPSILON;
}

// Round to 6 decimals to match upstream roundRatioValue (avoids 0.30000000000000004
// style noise turning equal prices into "differences").
export function roundRatio(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  return Math.round(n * 1e6) / 1e6;
}

// ---------- URL normalisation / SSRF guard ----------

// Accept an absolute http(s) base URL + an endpoint kind. Returns
// {ok:true, url, kind} or {ok:false,error}. `kind` is one of
// 'newapi' | 'openrouter' | 'modelsdev'. Never allows userinfo or non-http
// schemes; strips a trailing slash from base_url like upstream does.
export function resolveFetchUrl(baseUrl, endpoint = DEFAULT_PRICING_ENDPOINT) {
  const base = String(baseUrl || '').trim();
  if (!base) return { ok: false, error: 'base_url 不能为空' };
  let u;
  try { u = new URL(base); } catch { return { ok: false, error: `base_url 不是合法 URL: ${base.slice(0, 80)}` }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: `仅支持 http/https: ${u.protocol}` };
  }
  if (u.username || u.password) return { ok: false, error: 'base_url 不允许包含用户名/密码' };

  const ep = String(endpoint || '').trim();
  if (ep === OPENROUTER_ENDPOINT) {
    return { ok: true, url: u.origin + '/v1/models', kind: 'openrouter' };
  }
  if (ep === MODELSDEV_ENDPOINT) {
    return { ok: true, url: u.origin + '/api.json', kind: 'modelsdev' };
  }
  // Absolute endpoint overrides base origin (upstream supports this).
  if (/^https?:\/\//i.test(ep)) {
    let e;
    try { e = new URL(ep); } catch { return { ok: false, error: `endpoint 不是合法 URL: ${ep.slice(0, 80)}` }; }
    if (e.protocol !== 'http:' && e.protocol !== 'https:') return { ok: false, error: 'endpoint 仅支持 http/https' };
    if (e.username || e.password) return { ok: false, error: 'endpoint 不允许包含用户名/密码' };
    return { ok: true, url: e.toString(), kind: isModelsDevUrl(e) ? 'modelsdev' : 'newapi' };
  }
  let path = ep || DEFAULT_PRICING_ENDPOINT;
  if (!path.startsWith('/')) path = '/' + path;
  const origin = base.replace(/\/+$/, '');
  return { ok: true, url: origin + path, kind: 'newapi' };
}

function isModelsDevUrl(u) {
  return u.hostname === 'models.dev' && u.pathname === '/api.json';
}

// ---------- response -> normalised map ----------

function numeric(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return roundRatio(n);
}

// Convert one upstream payload into { [OPTION_KEY]: {model: number} }.
// Returns { ok:true, data } or { ok:false, error }.
export function parseUpstreamPayload(kind, payload) {
  if (!isObject(payload)) return { ok: false, error: '响应不是 JSON 对象' };
  if (kind === 'openrouter') return parseOpenRouter(payload);
  if (kind === 'modelsdev') return parseModelsDev(payload);
  return parseNewApi(payload);
}

// new-api /api/pricing: `data` is a top-level array of rows with model_name,
// model_ratio, completion_ratio, cache_ratio, create_cache_ratio, model_price.
// Also accepts one-api's older `{data:{model_ratio:{...},...}}` map shape.
function parseNewApi(payload) {
  const out = {};
  for (const k of PRICE_FIELDS) out[k] = {};
  const rows = Array.isArray(payload.data) ? payload.data : [];
  if (rows.length) {
    for (const row of rows) {
      if (!isObject(row)) continue;
      const name = cleanName(row.model_name ?? row.model ?? row.name);
      if (!name) continue;
      const mapping = {
        [OPTION_MODEL_RATIO]: row.model_ratio,
        [OPTION_COMPLETION_RATIO]: row.completion_ratio,
        [OPTION_CACHE_RATIO]: row.cache_ratio,
        [OPTION_CREATE_CACHE_RATIO]: row.create_cache_ratio,
        [OPTION_MODEL_PRICE]: row.model_price,
      };
      for (const [key, raw] of Object.entries(mapping)) {
        const n = numeric(raw);
        if (n !== undefined) out[key][name] = n;
      }
    }
  } else if (isObject(payload.data)) {
    // map-shaped data: {model_ratio:{model:n}, completion_ratio:{...}, ...}
    const data = payload.data;
    const aliases = {
      model_ratio: OPTION_MODEL_RATIO, completion_ratio: OPTION_COMPLETION_RATIO,
      cache_ratio: OPTION_CACHE_RATIO, create_cache_ratio: OPTION_CREATE_CACHE_RATIO,
      model_price: OPTION_MODEL_PRICE,
    };
    for (const [field, key] of Object.entries(aliases)) {
      const map = data[field] ?? (key === OPTION_MODEL_PRICE ? data.model_price : undefined);
      if (!isObject(map)) continue;
      for (const [rawName, raw] of Object.entries(map)) {
        const name = cleanName(rawName), n = numeric(raw);
        if (name && n !== undefined) out[key][name] = n;
      }
    }
  }
  return capAndValidate(out);
}

// OpenRouter /v1/models: pricing.{prompt,completion,input_cache_read} are
// USD-per-token strings. Mirrors upstream convertOpenRouterToRatioData:
//   ratio = price * 1000 * USD(=2 at QUOTA_PER_DOLLAR=500000?) — upstream uses
//   ratio_setting.USD. We express ratios in the same unit CF billing uses:
//   1 ratio unit = $2 / 1M tokens => ratio = price_per_1M / 2 = price*1e6/2
//   = price * 500000. completion_ratio = completion/prompt; cache = cache/prompt.
function parseOpenRouter(payload) {
  const out = {};
  for (const k of PRICE_FIELDS) out[k] = {};
  const rows = Array.isArray(payload.data) ? payload.data : [];
  const USD_RATIO = 500000; // QUOTA_PER_DOLLAR: 1 USD = 500000 quota; ratio quota = price*1e6
  for (const row of rows) {
    if (!isObject(row)) continue;
    const name = cleanName(row.id);
    if (!name) continue;
    const p = isObject(row.pricing) ? row.pricing : {};
    const prompt = numStrict(p.prompt), completion = numStrict(p.completion), cache = numStrict(p.input_cache_read);
    if (prompt === undefined && completion === undefined) continue;
    if (prompt === undefined || prompt <= 0) continue; // no safe baseline
    if (completion !== undefined && completion < 0) continue;
    out[OPTION_MODEL_RATIO][name] = roundRatio(prompt * USD_RATIO);
    if (completion !== undefined) out[OPTION_COMPLETION_RATIO][name] = roundRatio(completion / prompt);
    if (cache !== undefined && cache >= 0) out[OPTION_CACHE_RATIO][name] = roundRatio(cache / prompt);
  }
  return capAndValidate(out);
}

// models.dev /api.json: {models:{ id:{cost:{input,output,cache_read}}}}.
// cost is USD per token; same ratio unit as OpenRouter (price * 500000).
function parseModelsDev(payload) {
  const out = {};
  for (const k of PRICE_FIELDS) out[k] = {};
  const models = isObject(payload.models) ? payload.models : {};
  for (const [id, meta] of Object.entries(models)) {
    const name = cleanName(id);
    if (!name || !isObject(meta)) continue;
    const cost = isObject(meta.cost) ? meta.cost : {};
    const input = numStrict(cost.input), output = numStrict(cost.output), cache = numStrict(cost.cache_read);
    if (input === undefined || input <= 0) continue;
    if (output !== undefined && output < 0) continue;
    out[OPTION_MODEL_RATIO][name] = roundRatio(input * 500000);
    if (output !== undefined) out[OPTION_COMPLETION_RATIO][name] = roundRatio(output / input);
    if (cache !== undefined && cache >= 0) out[OPTION_CACHE_RATIO][name] = roundRatio(cache / input);
  }
  return capAndValidate(out);
}

function numStrict(v) {
  if (v === null || v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

// Reuse model_pricing validation so bad values never reach D1. Also cap the
// number of models per source to bound CPU/memory.
function capAndValidate(data) {
  for (const key of PRICE_FIELDS) {
    const map = data[key] || {};
    const entries = Object.entries(map).slice(0, MAX_MODELS_PER_SOURCE);
    const checked = validatePricingMap(key, Object.fromEntries(entries));
    data[key] = checked.ok ? checked.value : {};
  }
  return { ok: true, data };
}

// ---------- diff (mirrors upstream buildDifferences) ----------

// `localMaps` and `sources` are arrays of {name, data:{[OPTION_KEY]:{model:n}}}.
// Returns { [model]: { [field]: { local, upstreams: {name: value} } } } only for
// models/fields where at least one upstream differs from local. Values equal
// to local are emitted as the string 'same' (upstream contract).
export function buildPricingDifferences(localMaps, sources) {
  const fields = PRICE_FIELDS;
  const allModels = new Set();
  for (const f of fields) for (const m of Object.keys(localMaps?.[f] || {})) allModels.add(m);
  for (const src of sources) for (const f of fields) for (const m of Object.keys(src.data?.[f] || {})) allModels.add(m);

  const diff = {};
  for (const model of allModels) {
    for (const field of fields) {
      const local = localMaps?.[field]?.[model];
      const upstreams = {};
      let hasDiff = false;
      for (const src of sources) {
        const v = src.data?.[field]?.[model];
        if (v === undefined) continue;
        if (local !== undefined && nearlyEqual(local, v)) upstreams[src.name] = 'same';
        else { upstreams[src.name] = v; if (local !== undefined) hasDiff = true; }
      }
      if (!hasDiff || !Object.keys(upstreams).length) continue;
      (diff[model] ||= {})[field] = { local: local ?? null, upstreams };
    }
  }
  return diff;
}

// Full price table (upstream `prices`): every model present in any source with
// its current + per-source candidate values (including 'same' suppression is
// done in diff; here we always show real values for the apply UI).
export function buildPricesTable(localMaps, sources, includeUnchanged = false) {
  const fields = PRICE_FIELDS;
  const allModels = new Set();
  for (const f of fields) for (const m of Object.keys(localMaps?.[f] || {})) allModels.add(m);
  for (const src of sources) for (const f of fields) for (const m of Object.keys(src.data?.[f] || {})) allModels.add(m);
  const prices = {};
  for (const model of allModels) {
    const current = {};
    for (const f of fields) if (localMaps?.[f]?.[model] !== undefined) current[f] = localMaps[f][model];
    const perSource = {};
    for (const src of sources) {
      const cand = {};
      for (const f of fields) if (src.data?.[f]?.[model] !== undefined) cand[f] = src.data[f][model];
      if (Object.keys(cand).length) perSource[src.name] = cand;
    }
    if (!includeUnchanged && !Object.keys(perSource).length) continue;
    prices[model] = { current, upstreams: perSource };
  }
  return prices;
}

// ---------- apply plan ----------

// Validate an admin's apply request. `selections` = { model: { field: value } }
// (value may be 'same' meaning "keep local"). Returns
// {ok:true, updates:[{key, map}]} or {ok:false,error}. Only whitelisted fields
// and validated numbers are accepted; writes are done by the caller.
export function buildApplyPlan(selections) {
  if (!isObject(selections)) return { ok: false, error: 'selections 必须是对象' };
  const merged = {};
  for (const k of PRICE_FIELDS) merged[k] = {};
  for (const [rawName, fields] of Object.entries(selections)) {
    const model = cleanName(rawName);
    if (!model) return { ok: false, error: '模型名不能为空' };
    if (!isObject(fields)) return { ok: false, error: `模型 ${model} 的选择必须是对象` };
    for (const [key, raw] of Object.entries(fields)) {
      if (!PRICE_FIELDS.includes(key)) return { ok: false, error: `不支持的字段: ${key}` };
      if (raw === 'same' || raw === null || raw === undefined) continue;
      const n = numeric(raw);
      if (n === undefined) return { ok: false, error: `模型 ${model} 的 ${key} 数值无效` };
      merged[key][model] = n;
    }
  }
  const updates = [];
  for (const key of PRICE_FIELDS) {
    if (!Object.keys(merged[key]).length) continue;
    // Final guard: reuse the same bounds model_pricing uses on D1 writes so a
    // crafted apply request can never persist Infinity / overflow values.
    const checked = validatePricingMap(key, merged[key]);
    if (!checked.ok) return { ok: false, error: checked.error };
    updates.push({ key, map: checked.value });
  }
  if (!updates.length) return { ok: false, error: '没有可应用的变更' };
  return { ok: true, updates };
}

export const SYNC_OPTION_KEYS = Object.freeze([...PRICING_OPTION_KEYS]);
