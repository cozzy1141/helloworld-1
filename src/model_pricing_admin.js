// Model pricing administration (GAP-037).
//
// Ported from upstream controller/model_pricing_config.go and
// model/model_pricing_conversion.go.  The upstream surface is:
//   GET   /api/option/model_pricing           -> snapshot
//   PATCH /api/option/model_pricing           -> versioned changes
//   GET   /api/option/model_pricing/issues    -> unpriceable provider variants
//   POST  /api/option/model_pricing/convert   -> legacy price -> expression
//   POST  /api/option/model_pricing/preview   -> effective draft preview
//
// The local build has no JS task-plugin registry, so plugin variants and task
// usage schemas are intentionally absent.  Everything else (catalog defaults,
// versioned optimistic locking, expression validation and legacy conversion)
// is implemented here.  Persistence reuses model_pricing.js so the relay keeps
// a single source of truth for the five normal ratio maps.

import { sha256Hex } from './sha256.js';
import {
  OPTION_MODEL_RATIO, OPTION_COMPLETION_RATIO, OPTION_MODEL_PRICE,
  OPTION_CACHE_RATIO, OPTION_CREATE_CACHE_RATIO,
  PRICING_OPTION_KEYS, DEFAULT_PRICING_MAPS, DEFAULT_CACHE_RATIO,
  DEFAULT_CREATE_CACHE_RATIO, MAX_RATIO, MAX_MODEL_PRICE,
  validatePricingMap, parsePricingValue, lookupRatio, defaultPricingMaps,
  setPricingOption,
} from './model_pricing.js';
import { PRICING, findPricing } from './catalog.js';
import { QUOTA_PER_DOLLAR } from './lib.js';
import { UPSTREAM_PRICING_DEFAULTS } from './pricing_catalog_upstream.js';
import { compileBillingExpr, smokeTestExpr, MAX_EXPR_LENGTH } from './billing_expr.js';

export const OPTION_IMAGE_RATIO = 'ImageRatio';
export const OPTION_AUDIO_RATIO = 'AudioRatio';
export const OPTION_AUDIO_COMPLETION_RATIO = 'AudioCompletionRatio';
export const OPTION_BILLING_MODE = 'billing_setting.billing_mode';
export const OPTION_BILLING_EXPR = 'billing_setting.billing_expr';
export const OPTION_PLUGIN_BILLING_EXPR = 'billing_setting.plugin_billing_expr';

export const BILLING_MODE_RATIO = 'ratio';
export const BILLING_MODE_TIERED_EXPR = 'tiered_expr';

// Same order as upstream modelPricingOptionKeys.
export const ADMIN_PRICING_OPTION_KEYS = Object.freeze([
  OPTION_AUDIO_COMPLETION_RATIO, OPTION_AUDIO_RATIO,
  OPTION_CACHE_RATIO, OPTION_COMPLETION_RATIO,
  OPTION_CREATE_CACHE_RATIO, OPTION_IMAGE_RATIO,
  OPTION_MODEL_PRICE, OPTION_MODEL_RATIO,
  OPTION_BILLING_EXPR, OPTION_BILLING_MODE,
]);

const NUMERIC_KEYS = new Set(ADMIN_PRICING_OPTION_KEYS.filter((k) =>
  !k.startsWith('billing_setting.')));
const MAX_CHANGES = 500;
const MAX_MODEL_NAME = 200;

export const CACHE_WRITE_NONE = 'none';
export const CACHE_WRITE_STANDARD = 'standard';
export const CACHE_WRITE_CLAUDE_TTL = 'claude_ttl';
export const CACHE_WRITE_OPENAI_TTL = 'openai_ttl';

export class ModelPricingConflictError extends Error {
  constructor(message) {
    super(message || 'model pricing changed; reload before saving');
    this.name = 'ModelPricingConflictError';
    this.status = 409;
  }
}

const isPlainObject = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
const trimName = (v) => String(v ?? '').trim();
const isNumericOption = (key) => NUMERIC_KEYS.has(key);

// Deterministic JSON so a version is stable across Workers isolates.
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

export function modelPricingVersion(values) {
  return sha256Hex(stableStringify(values || {}));
}

export const EMPTY_PRICING_VERSION = modelPricingVersion({});

// Complete catalog defaults.  Upstream ratio_setting maps are the generated
// baseline; the curated local catalog wins on overlap because relay settlement
// has used those values since iteration 18 and they are exercised by the
// backtest oracle.
export function adminDefaultPricingMaps() {
  const out = {};
  for (const key of ADMIN_PRICING_OPTION_KEYS) out[key] = {};
  const generated = {
    [OPTION_MODEL_RATIO]: UPSTREAM_PRICING_DEFAULTS.modelRatio,
    [OPTION_MODEL_PRICE]: UPSTREAM_PRICING_DEFAULTS.modelPrice,
    [OPTION_COMPLETION_RATIO]: UPSTREAM_PRICING_DEFAULTS.completionRatio,
    [OPTION_CACHE_RATIO]: UPSTREAM_PRICING_DEFAULTS.cacheRatio,
    [OPTION_CREATE_CACHE_RATIO]: UPSTREAM_PRICING_DEFAULTS.createCacheRatio,
    [OPTION_IMAGE_RATIO]: UPSTREAM_PRICING_DEFAULTS.imageRatio,
    [OPTION_AUDIO_RATIO]: UPSTREAM_PRICING_DEFAULTS.audioRatio,
    [OPTION_AUDIO_COMPLETION_RATIO]: UPSTREAM_PRICING_DEFAULTS.audioCompletionRatio,
  };
  for (const [key, map] of Object.entries(generated)) out[key] = { ...map };
  // Only the two curated ratio maps override generated values. Cache, create
  // cache and completion defaults keep upstream's explicit-map semantics; the
  // engine fallbacks are added by effectiveFor(), exactly like relay.
  for (const key of [OPTION_MODEL_RATIO, OPTION_MODEL_PRICE]) {
    out[key] = { ...(out[key] || {}), ...DEFAULT_PRICING_MAPS[key] };
  }
  out[OPTION_BILLING_MODE] = {};
  out[OPTION_BILLING_EXPR] = {};
  return out;
}

function parseOptionMap(key, raw) {
  if (typeof raw !== 'string') return { ok: false };
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return { ok: false }; }
  if (!isPlainObject(parsed)) return { ok: false };
  if (isNumericOption(key)) return validatePricingMap(
    key === OPTION_IMAGE_RATIO ? OPTION_MODEL_RATIO : key === OPTION_AUDIO_RATIO || key === OPTION_AUDIO_COMPLETION_RATIO ? OPTION_MODEL_RATIO : key,
    parsed,
  );
  const out = {};
  for (const [name, value] of Object.entries(parsed)) {
    const n = trimName(name);
    if (!n) continue;
    if (key === OPTION_BILLING_MODE || key === OPTION_BILLING_EXPR) {
      if (typeof value !== 'string') continue;
      out[n] = value;
    }
  }
  return { ok: true, value: out };
}

// Read effective maps (generated defaults + curated defaults + persisted
// overrides).  Malformed rows are ignored, matching loadModelPricing's
// fail-safe behaviour.
export async function readModelPricingMaps(DB) {
  const placeholders = ADMIN_PRICING_OPTION_KEYS.map(() => '?').join(',');
  const rows = await DB.prepare(`SELECT key, value FROM options WHERE key IN (${placeholders})`)
    .bind(...ADMIN_PRICING_OPTION_KEYS).all();
  const overrides = {};
  for (const row of (rows.results || [])) {
    const key = String(row.key || '');
    if (!ADMIN_PRICING_OPTION_KEYS.includes(key)) continue;
    const parsed = parseOptionMap(key, row.value);
    if (parsed.ok) overrides[key] = parsed.value;
  }
  const maps = adminDefaultPricingMaps();
  for (const key of ADMIN_PRICING_OPTION_KEYS) {
    if (overrides[key]) maps[key] = { ...maps[key], ...overrides[key] };
  }
  return { maps, overrides };
}

export function modelPricingValues(maps, name) {
  const out = {};
  for (const key of ADMIN_PRICING_OPTION_KEYS) {
    const value = maps?.[key]?.[name];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function keysForLegacyLookup(key) {
  // Upstream resolves legacy wildcard aliases for these five keys only.
  return key === OPTION_MODEL_PRICE || key === OPTION_MODEL_RATIO
    || key === OPTION_COMPLETION_RATIO || key === OPTION_AUDIO_RATIO
    || key === OPTION_AUDIO_COMPLETION_RATIO;
}

export function resolveCompletionRatio(name, configured) {
  const model = String(name || '');
  const hasSlash = model.includes('/');
  if (hasSlash && configured !== undefined) return { ratio: Number(configured), locked: false };
  const hard = hardcodedCompletionRatio(model);
  if (hard.locked) return hard;
  if (configured !== undefined) return { ratio: Number(configured), locked: false };
  return hard;
}

// Port of upstream getHardcodedCompletionModelRatio.  Kept verbatim so the
// admin preview matches relay's effective completion ratio.
export function hardcodedCompletionRatio(name) {
  if (name.endsWith('-all') || name.endsWith('-gizmo-*')) return { ratio: 2, locked: false };
  if (name.startsWith('gpt-')) {
    if (name.startsWith('gpt-4o')) {
      if (name === 'gpt-4o-2024-05-13') return { ratio: 3, locked: true };
      if (name.startsWith('gpt-4o-mini-tts')) return { ratio: 20, locked: false };
      return { ratio: 4, locked: false };
    }
    if (name.startsWith('gpt-5')) {
      if (!name.includes('.')) return { ratio: 8, locked: true };
      if (name.startsWith('gpt-5.4')) {
        if (name.startsWith('gpt-5.4-nano')) return { ratio: 6.25, locked: true };
        return { ratio: 6, locked: true };
      }
      return { ratio: 6, locked: false };
    }
    if (name.startsWith('gpt-4.5-preview')) return { ratio: 2, locked: true };
    if (name.startsWith('gpt-4-turbo') || name.endsWith('gpt-4-1106') || name.endsWith('gpt-4-1105')) {
      return { ratio: 3, locked: true };
    }
    return { ratio: 2, locked: false };
  }
  if (name.startsWith('o1') || name.startsWith('o3')) return { ratio: 4, locked: true };
  if (name === 'chatgpt-4o-latest') return { ratio: 3, locked: true };
  if (name.includes('claude-3') || name.includes('claude-sonnet-4')
    || name.includes('claude-opus-4') || name.includes('claude-haiku-4')) {
    return { ratio: 5, locked: true };
  }
  if (name.startsWith('gpt-3.5')) {
    if (name === 'gpt-3.5-turbo' || name.endsWith('0125')) return { ratio: 3, locked: true };
    if (name.endsWith('1106')) return { ratio: 2, locked: true };
    return { ratio: 4 / 3, locked: true };
  }
  if (name.startsWith('mistral-')) return { ratio: 3, locked: true };
  if (name.startsWith('gemini-')) {
    if (name.startsWith('gemini-1.5') || name.startsWith('gemini-2.0')) return { ratio: 4, locked: true };
    if (name.startsWith('gemini-2.5-pro')) return { ratio: 8, locked: false };
    if (name.startsWith('gemini-2.5-flash')) {
      if (name.startsWith('gemini-2.5-flash-preview')) return { ratio: 3.5 / 0.15, locked: false };
      if (name.startsWith('gemini-2.5-flash-lite')) return { ratio: 4, locked: false };
      return { ratio: 2.5 / 0.3, locked: false };
    }
    if (name.startsWith('gemini-robotics-er-1.5')) return { ratio: 2.5 / 0.3, locked: false };
    if (name.startsWith('gemini-3-pro')) {
      if (name.startsWith('gemini-3-pro-image')) return { ratio: 60, locked: false };
      return { ratio: 6, locked: false };
    }
    return { ratio: 4, locked: false };
  }
  if (name.startsWith('command')) {
    switch (name) {
      case 'command-r': return { ratio: 3, locked: true };
      case 'command-r-plus': return { ratio: 5, locked: true };
      case 'command-r-08-2024': return { ratio: 4, locked: true };
      case 'command-r-plus-08-2024': return { ratio: 4, locked: true };
      default: return { ratio: 4, locked: false };
    }
  }
  if (name.startsWith('ERNIE-Speed-') || name.startsWith('ERNIE-Lite-')
    || name.startsWith('ERNIE-Character') || name.startsWith('ERNIE-Functions')) {
    return { ratio: 2, locked: true };
  }
  switch (name) {
    case 'llama2-70b-4096': return { ratio: 0.8 / 0.64, locked: true };
    case 'llama3-8b-8192': return { ratio: 2, locked: true };
    case 'llama3-70b-8192': return { ratio: 0.79 / 0.59, locked: true };
    default: return { ratio: 1, locked: false };
  }
}

function configuredFor(maps, name) {
  return modelPricingValues(maps, name);
}

function effectiveFor(maps, name) {
  const result = configuredFor(maps, name);
  for (const key of ADMIN_PRICING_OPTION_KEYS) {
    if (!keysForLegacyLookup(key)) continue;
    const hit = lookupRatio(maps[key], name);
    if (hit.found) result[key] = hit.value;
    else delete result[key];
  }
  let mode = result[OPTION_BILLING_MODE];
  if (mode === undefined) {
    mode = BILLING_MODE_RATIO;
  }
  result[OPTION_BILLING_MODE] = mode;
  if (mode === BILLING_MODE_TIERED_EXPR) {
    if (result[OPTION_BILLING_EXPR] === undefined) delete result[OPTION_BILLING_EXPR];
    return result;
  }
  if (result[OPTION_MODEL_PRICE] !== undefined) return result;
  const completion = resolveCompletionRatio(name, result[OPTION_COMPLETION_RATIO]);
  result[OPTION_COMPLETION_RATIO] = completion.ratio;
  if (result[OPTION_CACHE_RATIO] === undefined) result[OPTION_CACHE_RATIO] = DEFAULT_CACHE_RATIO;
  if (result[OPTION_CREATE_CACHE_RATIO] === undefined) result[OPTION_CREATE_CACHE_RATIO] = DEFAULT_CREATE_CACHE_RATIO;
  if (result[OPTION_IMAGE_RATIO] === undefined) result[OPTION_IMAGE_RATIO] = 1;
  return result;
}

export function resolveCacheWriteMode(name, configured) {
  const lower = String(name || '').toLowerCase();
  if (lower.includes('claude')) return CACHE_WRITE_CLAUDE_TTL;
  if (configured && configured[OPTION_CREATE_CACHE_RATIO] !== undefined) {
    if (lower.includes('gpt')) return CACHE_WRITE_OPENAI_TTL;
    return CACHE_WRITE_STANDARD;
  }
  return CACHE_WRITE_NONE;
}

function isImageGenerationModel(name) {
  const row = findPricing(name);
  if (row && row.quota_type === 1) return true;
  return /^(dall-e|imagen|flux|sora|mj_|gpt-image|black-forest-labs\/flux)/i.test(name);
}

function dallePricingRules(name) {
  if (!name.startsWith('dall-e')) return [];
  const rules = [];
  if (name !== 'dall-e-3') {
    for (const size of ['256x256', '512x512']) {
      rules.push({ condition: `param("size") == "${size}"`, multiplier: 0.5 });
    }
  }
  if (name !== 'dall-e-2' && name !== 'dall-e') {
    rules.push({ condition: 'param("size") == "1024x1792" || param("size") == "1792x1024"', multiplier: 1.5 });
  }
  if (name === 'dall-e-3') {
    rules.push({ condition: 'param("quality") == "hd" && param("size") != "1024x1792" && param("size") != "1792x1024"', multiplier: 1.5 });
    rules.push({ condition: 'param("quality") == "hd" && (param("size") == "1024x1792" || param("size") == "1792x1024")', multiplier: 1.5 });
  }
  return rules;
}

export function resolveLegacyBillingDetails(name, effective, configured) {
  const details = { cache_write_mode: resolveCacheWriteMode(name, configured || {}) };
  if (effective?.[OPTION_BILLING_MODE] === BILLING_MODE_TIERED_EXPR) return details;
  if (effective?.[OPTION_MODEL_PRICE] !== undefined) {
    details.image_count = isImageGenerationModel(name);
    const rules = dallePricingRules(name);
    if (rules.length) details.request_rules = rules;
    return details;
  }
  const ratio = Number(effective?.[OPTION_MODEL_RATIO]);
  if (!Number.isFinite(ratio)) return details;
  const base = ratio * 1_000_000 / QUOTA_PER_DOLLAR;
  const audioRatio = effective?.[OPTION_AUDIO_RATIO];
  const audioCompletion = effective?.[OPTION_AUDIO_COMPLETION_RATIO];
  if (audioRatio !== undefined || audioCompletion !== undefined) {
    const ar = audioRatio === undefined ? 1 : Number(audioRatio);
    const ac = audioCompletion === undefined ? 1 : Number(audioCompletion);
    const input = base * ar;
    const output = input * ac;
    if (Number.isFinite(input) && Number.isFinite(output)) {
      details.audio_input_price = input;
      details.audio_output_price = output;
      details.audio_text_branches = Number(effective?.[OPTION_CACHE_RATIO]) !== 1
        || Number(effective?.[OPTION_IMAGE_RATIO]) !== 1
        || details.cache_write_mode !== CACHE_WRITE_NONE;
    } else {
      details.invalid_audio_price = true;
    }
  }
  return details;
}

function description(name, effective, configured) {
  const details = resolveLegacyBillingDetails(name, effective, configured);
  const cacheWriteMode = details.cache_write_mode;
  delete details.cache_write_mode;
  return { effective, cache_write_mode: cacheWriteMode, billing_details: details };
}

function collectNames(maps, served = []) {
  const names = new Set();
  for (const key of ADMIN_PRICING_OPTION_KEYS) {
    for (const name of Object.keys(maps[key] || {})) {
      if (!name.includes('*')) names.add(name);
    }
  }
  for (const name of served) if (name) names.add(name);
  return names;
}

export async function getModelPricingSnapshot(DB, names = []) {
  const { maps } = await readModelPricingMaps(DB);
  let selected;
  if (Array.isArray(names) && names.length) {
    selected = [...new Set(names.map(trimName).filter(Boolean))].sort();
  } else {
    selected = [...collectNames(maps)].sort();
  }
  const entries = selected.map((name) => {
    const configured = configuredFor(maps, name);
    const effective = effectiveFor(maps, name);
    return {
      ...description(name, effective, configured),
      model_name: name,
      version: modelPricingVersion(configured),
      configured,
    };
  });
  const options = {};
  for (const key of ADMIN_PRICING_OPTION_KEYS) options[key] = JSON.stringify(maps[key] || {});
  return { entries, options, empty_version: EMPTY_PRICING_VERSION };
}

export function validateModelPricingDraft(name, draft) {
  const model = trimName(name);
  if (!model) throw new Error('model name is required');
  if (model.length > MAX_MODEL_NAME) throw new Error('model name is too long');
  if (!isPlainObject(draft)) throw new Error('pricing draft is required');
  for (const [key, value] of Object.entries(draft)) {
    if (key === OPTION_PLUGIN_BILLING_EXPR) {
      throw new Error('plugin billing expressions are not supported by this build');
    }
    if (!ADMIN_PRICING_OPTION_KEYS.includes(key)) {
      throw new Error(`unsupported pricing field: ${key}`);
    }
    if (key === OPTION_BILLING_MODE) {
      if (value !== BILLING_MODE_RATIO && value !== BILLING_MODE_TIERED_EXPR) {
        throw new Error('invalid billing mode');
      }
      continue;
    }
    if (key === OPTION_BILLING_EXPR) {
      if (typeof value !== 'string' || !value.trim()) throw new Error('billing expression is required');
      if (value.length > MAX_EXPR_LENGTH) throw new Error('billing expression is too long');
      compileBillingExpr(value);
      smokeTestExpr(value);
      continue;
    }
    const n = Number(value);
    if (typeof value === 'boolean' || value === null || !Number.isFinite(n) || n < 0) {
      throw new Error(`${key} must be a finite, non-negative number`);
    }
    const limit = key === OPTION_MODEL_PRICE ? MAX_MODEL_PRICE : MAX_RATIO;
    if (n > limit) throw new Error(`${key} exceeds the maximum ${limit}`);
  }
  if (draft[OPTION_BILLING_MODE] === BILLING_MODE_TIERED_EXPR
    && draft[OPTION_BILLING_EXPR] === undefined) {
    throw new Error('billing expression is required');
  }
}

export async function previewModelPricing(DB, name, draft) {
  validateModelPricingDraft(name, draft);
  const { maps } = await readModelPricingMaps(DB);
  const model = trimName(name);
  const next = {};
  for (const key of ADMIN_PRICING_OPTION_KEYS) next[key] = { ...(maps[key] || {}) };
  replaceModelPricing(next, model, draft);
  const configured = configuredFor(next, model);
  const effective = effectiveFor(next, model);
  return description(model, effective, configured);
}

function replaceModelPricing(maps, name, draft) {
  for (const key of ADMIN_PRICING_OPTION_KEYS) {
    delete maps[key][name];
    if (draft[key] !== undefined) maps[key][name] = draft[key];
  }
}

function legacyExpressionFor(name, effective, details) {
  if (effective[OPTION_MODEL_PRICE] !== undefined) {
    const price = Number(effective[OPTION_MODEL_PRICE]);
    const literal = formatNumber(price);
    let expression = details.image_count
      ? `tier("image", fixed(${literal})) * image_count`
      : `tier("request", fixed(${literal}))`;
    if (details.image_count) {
      for (const rule of (details.request_rules || [])) {
        expression += ` * (${rule.condition} ? ${formatNumber(rule.multiplier)} : 1)`;
      }
    }
    return expression;
  }
  const ratio = Number(effective[OPTION_MODEL_RATIO]);
  if (!Number.isFinite(ratio)) throw new Error('configure an input price before converting this model');
  const base = ratio * 1_000_000 / QUOTA_PER_DOLLAR;
  const terms = [`p * ${formatNumber(base)}`];
  const completion = Number(effective[OPTION_COMPLETION_RATIO]);
  terms.push(`c * ${formatNumber(base * completion)}`);
  const cache = Number(effective[OPTION_CACHE_RATIO]);
  const write = resolveCacheWriteMode(name, effective);
  const create = Number(effective[OPTION_CREATE_CACHE_RATIO]);
  if (cache !== 1) terms.push(`cr * ${formatNumber(base * cache)}`);
  if (write === CACHE_WRITE_STANDARD || write === CACHE_WRITE_OPENAI_TTL || write === CACHE_WRITE_CLAUDE_TTL) {
    terms.push(`cc * ${formatNumber(base * create)}`);
  }
  if (write === CACHE_WRITE_CLAUDE_TTL) terms.push(`cc1h * ${formatNumber(base * create * (6 / 3.75))}`);
  if (write === CACHE_WRITE_OPENAI_TTL) terms.push(`cc12h * ${formatNumber(base * create * 2)}`);
  const image = Number(effective[OPTION_IMAGE_RATIO]);
  if (Number.isFinite(image) && image !== 1) terms.push(`img * ${formatNumber(base * image)}`);
  const body = terms.join(' + ');
  const detailsForAudio = resolveLegacyBillingDetails(name, effective, effective);
  if (detailsForAudio.audio_input_price !== undefined && detailsForAudio.audio_text_branches) {
    const ai = Number(detailsForAudio.audio_input_price);
    const ao = Number(detailsForAudio.audio_output_price);
    return `(ai > 0 || ao > 0) ? tier("audio", max(len - ai, 0) * ${formatNumber(base)} + c * ${formatNumber(base * completion)} + ai * ${formatNumber(ai)} + ao * ${formatNumber(ao)}) : tier("base", ${body})`;
  }
  return `tier("base", ${body})`;
}

function formatNumber(n) {
  if (!Number.isFinite(n)) throw new Error('price must be finite');
  // Trim binary floating-point noise so 1.5 * 2 * 0.1 prints as 0.3.
  const text = String(Number(n.toPrecision(12)));
  return text.includes('e') || text.includes('E') ? n.toFixed(12).replace(/0+$/, '').replace(/\.$/, '') : text;
}

export async function previewModelPricingConversion(DB, name, draft) {
  validateModelPricingDraft(name, draft);
  if (draft[OPTION_BILLING_MODE] === BILLING_MODE_TIERED_EXPR) {
    return { unsupported_reason: 'This model already uses an expression.' };
  }
  const legacyDraft = { ...draft, [OPTION_BILLING_MODE]: BILLING_MODE_RATIO };
  const preview = await previewModelPricing(DB, name, legacyDraft);
  if (preview.billing_details.invalid_audio_price) throw new Error('audio prices must be finite');
  if (preview.billing_details.conflicting_audio_prices) {
    return { unsupported_reason: 'Gemini and OpenAI audio prices differ for this model. Use separate billing model names to convert them.' };
  }
  const model = trimName(name);
  if (/\brealtime\b/i.test(model)) {
    return { unsupported_reason: 'Realtime pricing must be converted manually.' };
  }
  const expression = legacyExpressionFor(model, preview.effective, {
    ...preview.billing_details,
    image_count: preview.billing_details.image_count || isImageGenerationModel(model),
  });
  validateModelPricingDraft(model, {
    [OPTION_BILLING_MODE]: BILLING_MODE_TIERED_EXPR,
    [OPTION_BILLING_EXPR]: expression,
  });
  return { ...preview, expression };
}

export async function getModelPricingIssues(DB, pluginKey = '') {
  // No JS task-plugin registry locally.  Report saved expressions that cannot
  // be compiled and tiered models without an expression, so an admin still
  // sees actionable issues.
  if (pluginKey) return [];
  const { maps } = await readModelPricingMaps(DB);
  const issues = [];
  for (const [name, expression] of Object.entries(maps[OPTION_BILLING_EXPR] || {})) {
    try {
      compileBillingExpr(expression);
    } catch (e) {
      issues.push({ model_name: name, plugin_key: '', plugin_name: '', reason: 'invalid_expression', message: e.message });
    }
  }
  for (const [name, mode] of Object.entries(maps[OPTION_BILLING_MODE] || {})) {
    if (mode !== BILLING_MODE_TIERED_EXPR) continue;
    if (maps[OPTION_BILLING_EXPR]?.[name]) continue;
    issues.push({ model_name: name, plugin_key: '', plugin_name: '', reason: 'missing_expression', message: 'billing expression is required' });
  }
  return issues;
}

export async function updateModelPricing(DB, changes) {
  if (!Array.isArray(changes) || !changes.length) {
    throw new Error('select model pricing changes before saving');
  }
  if (changes.length > MAX_CHANGES) throw new Error(`too many changes (max ${MAX_CHANGES})`);
  const seen = new Set();
  for (const change of changes) {
    const name = trimName(change?.model_name);
    if (!name) throw new Error('model name is required');
    if (seen.has(name)) throw new Error('duplicate model pricing change');
    seen.add(name);
    if (!change?.expected_version) throw new ModelPricingConflictError();
  }
  const { maps, overrides } = await readModelPricingMaps(DB);
  const nextOverrides = {};
  for (const key of ADMIN_PRICING_OPTION_KEYS) nextOverrides[key] = { ...(overrides[key] || {}) };

  for (const change of changes) {
    const name = trimName(change.model_name);
    const current = configuredFor(maps, name);
    if (modelPricingVersion(current) !== String(change.expected_version)) {
      throw new ModelPricingConflictError(`model pricing changed; reload before saving: ${name}`);
    }
    let draft;
    if (change.reset) {
      draft = modelPricingValues(adminDefaultPricingMaps(), name);
      // Reset means "remove overrides"; the effective defaults remain.
      for (const key of ADMIN_PRICING_OPTION_KEYS) delete nextOverrides[key][name];
      continue;
    }
    draft = change.pricing;
    validateModelPricingDraft(name, draft);
    for (const key of ADMIN_PRICING_OPTION_KEYS) {
      delete nextOverrides[key][name];
      if (draft[key] !== undefined) nextOverrides[key][name] = draft[key];
    }
  }

  const writes = [];
  for (const key of ADMIN_PRICING_OPTION_KEYS) {
    writes.push(setPricingOption(DB, key, nextOverrides[key]));
  }
  await Promise.all(writes);
  return changes.map((c) => trimName(c.model_name));
}

// Channel model lists are comma/newline separated in the local schema.
export function parseChannelModels(raw) {
  if (Array.isArray(raw)) return raw.map(trimName).filter(Boolean);
  return String(raw || '').split(/[\n,]/).map(trimName).filter(Boolean);
}

// Upstream GetMissingModels: enabled channel models without a model metadata
// row.  Local pricing maps play the role of model metadata.
export function findMissingModels(channelModelLists, knownNames) {
  const known = knownNames instanceof Set ? knownNames : new Set(knownNames || []);
  const seen = new Set();
  const missing = [];
  for (const list of (channelModelLists || [])) {
    for (const name of parseChannelModels(list)) {
      if (seen.has(name) || known.has(name)) continue;
      seen.add(name);
      missing.push(name);
    }
  }
  return missing.sort();
}

export function knownPricingNames(maps) {
  return collectNames(maps || adminDefaultPricingMaps());
}

export {
  PRICING_OPTION_KEYS, defaultPricingMaps, parsePricingValue,
  OPTION_MODEL_RATIO, OPTION_COMPLETION_RATIO, OPTION_MODEL_PRICE,
  OPTION_CACHE_RATIO, OPTION_CREATE_CACHE_RATIO,
};