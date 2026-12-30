// Ratio config + ratio sync (GAP-037).
//
// Pure parsing/diff logic for:
//   GET  /api/ratio_config          (public when ExposeRatioEnabled)
//   GET  /api/ratio_sync/channels   (RootAuth)
//   POST /api/ratio_sync/fetch      (RootAuth)
//
// Ports upstream controller/ratio_config.go and controller/ratio_sync.go.  The
// Worker handler performs network I/O and persistence; every rule here is a
// deterministic function so it can be unit tested offline.

export const DEFAULT_SYNC_ENDPOINT = '/api/pricing';
export const OFFICIAL_RATIO_PRESET_ID = -100;
export const OFFICIAL_RATIO_PRESET_NAME = '官方倍率预设';
export const OFFICIAL_RATIO_PRESET_BASE_URL = 'https://basellm.github.io';
export const OFFICIAL_RATIO_PRESET_ENDPOINT = '/llm-metadata/api/newapi/ratio_config-v1-base.json';
export const MODELS_DEV_PRESET_ID = -101;
export const MODELS_DEV_PRESET_NAME = 'models.dev 价格预设';
export const MODELS_DEV_PRESET_BASE_URL = 'https://models.dev';
export const MODELS_DEV_PRESET_ENDPOINT = 'https://models.dev/api.json';
export const MODELS_DEV_ENDPOINT = 'models.dev';
export const OPENROUTER_ENDPOINT = 'openrouter';

export const MAX_UPSTREAMS = 8;
export const MAX_RESPONSE_BYTES = 10 << 20;
export const MAX_MODELS = 5000;
export const DEFAULT_TIMEOUT_SECONDS = 10;
const EPSILON = 1e-9;

export const SYNC_FIELDS = Object.freeze([
  'model_ratio', 'completion_ratio', 'cache_ratio', 'create_cache_ratio',
  'image_ratio', 'audio_ratio', 'audio_completion_ratio', 'model_price',
  'billing_mode', 'billing_expr',
]);
export const NUMERIC_SYNC_FIELDS = Object.freeze([
  'model_ratio', 'completion_ratio', 'cache_ratio', 'create_cache_ratio',
  'image_ratio', 'audio_ratio', 'audio_completion_ratio', 'model_price',
]);

// Local option key -> wire field.
export const OPTION_TO_FIELD = Object.freeze({
  ModelRatio: 'model_ratio',
  CompletionRatio: 'completion_ratio',
  CacheRatio: 'cache_ratio',
  CreateCacheRatio: 'create_cache_ratio',
  ImageRatio: 'image_ratio',
  AudioRatio: 'audio_ratio',
  AudioCompletionRatio: 'audio_completion_ratio',
  ModelPrice: 'model_price',
  'billing_setting.billing_mode': 'billing_mode',
  'billing_setting.billing_expr': 'billing_expr',
});

const isObject = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
const cleanName = (v) => String(v ?? '').trim().slice(0, 200);

export function nearlyEqual(a, b) {
  const x = Number(a), y = Number(b);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  return Math.abs(x - y) < EPSILON;
}

export function roundRatio(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : undefined;
}

function numericValue(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return roundRatio(n);
}

export function emptySyncData() {
  const out = {};
  for (const field of SYNC_FIELDS) out[field] = {};
  return out;
}

// Accept a type-1 (map of maps) payload.  Unknown fields and invalid values are
// dropped rather than failing the whole source.
export function normalizeSyncData(input) {
  const out = emptySyncData();
  if (!isObject(input)) return out;
  let total = 0;
  for (const field of SYNC_FIELDS) {
    const map = input[field];
    if (!isObject(map)) continue;
    for (const [rawName, rawValue] of Object.entries(map)) {
      if (total >= MAX_MODELS) break;
      const name = cleanName(rawName);
      if (!name) continue;
      if (NUMERIC_SYNC_FIELDS.includes(field)) {
        const n = numericValue(rawValue);
        if (n === undefined) continue;
        out[field][name] = n;
      } else if (typeof rawValue === 'string') {
        out[field][name] = field === 'billing_expr' ? rawValue.trim() : rawValue;
      }
      total++;
    }
  }
  return out;
}

// Upstream effectivePricingSyncData: mode precedence, fixed price replacing
// token ratios, and expressions replacing every numeric field.
export function effectivePricingData(input) {
  const data = normalizeSyncData(input);
  const modes = data.billing_mode;
  const expressions = data.billing_expr;
  const names = new Set();
  for (const field of SYNC_FIELDS) for (const name of Object.keys(data[field])) names.add(name);
  for (const name of names) {
    const expression = expressions[name];
    if (modes[name] === 'tiered_expr') {
      if (!expression) {
        for (const field of SYNC_FIELDS) delete data[field][name];
        continue;
      }
      for (const field of NUMERIC_SYNC_FIELDS) delete data[field][name];
      continue;
    }
    delete expressions[name];
    modes[name] = 'ratio';
    const fixed = data.model_price[name] !== undefined;
    const token = data.model_ratio[name] !== undefined;
    if (!fixed && !token) {
      for (const field of SYNC_FIELDS) delete data[field][name];
      continue;
    }
    if (fixed) {
      for (const field of NUMERIC_SYNC_FIELDS) {
        if (field !== 'model_price') delete data[field][name];
      }
    }
  }
  return data;
}

export function pricingSyncValues(data, name) {
  const out = {};
  for (const field of SYNC_FIELDS) {
    if (data?.[field]?.[name] !== undefined) out[field] = data[field][name];
  }
  return out;
}

// Convert the local admin maps (upper-case option keys) to the wire format.
export function localSyncDataFromMaps(maps) {
  const input = {};
  for (const [optionKey, field] of Object.entries(OPTION_TO_FIELD)) {
    input[field] = maps?.[optionKey] || {};
  }
  return effectivePricingData(input);
}

// /api/ratio_config exposes the five legacy ratio maps plus expression billing
// settings; image/audio maps are only part of the sync surface.
export function exposedRatioConfigData(maps) {
  const input = {
    model_ratio: maps?.ModelRatio || {},
    completion_ratio: maps?.CompletionRatio || {},
    cache_ratio: maps?.CacheRatio || {},
    create_cache_ratio: maps?.CreateCacheRatio || {},
    model_price: maps?.ModelPrice || {},
    billing_mode: maps?.['billing_setting.billing_mode'] || {},
    billing_expr: maps?.['billing_setting.billing_expr'] || {},
  };
  const data = effectivePricingData(input);
  const out = {
    model_ratio: data.model_ratio,
    completion_ratio: data.completion_ratio,
    cache_ratio: data.cache_ratio,
    create_cache_ratio: data.create_cache_ratio,
    model_price: data.model_price,
  };
  if (Object.keys(data.billing_mode).length) out.billing_mode = data.billing_mode;
  if (Object.keys(data.billing_expr).length) out.billing_expr = data.billing_expr;
  return out;
}

// ---------- upstream payloads ----------

export function resolveSyncUrl(baseUrl, endpoint = '') {
  const base = String(baseUrl || '').trim();
  if (!base) return { ok: false, error: 'base_url is required' };
  let origin;
  try { origin = new URL(base); } catch { return { ok: false, error: 'base_url is not a valid URL' }; }
  if (origin.protocol !== 'http:' && origin.protocol !== 'https:') {
    return { ok: false, error: 'only http/https URLs are supported' };
  }
  if (origin.username || origin.password) return { ok: false, error: 'credentials in base_url are not allowed' };
  const ep = String(endpoint || '').trim();
  if (ep === OPENROUTER_ENDPOINT) {
    return { ok: true, url: origin.origin + '/v1/models', kind: 'openrouter' };
  }
  if (ep === MODELS_DEV_ENDPOINT) {
    return { ok: true, url: MODELS_DEV_PRESET_ENDPOINT, kind: 'modelsdev' };
  }
  if (/^https?:\/\//i.test(ep)) {
    let u;
    try { u = new URL(ep); } catch { return { ok: false, error: 'endpoint is not a valid URL' }; }
    if (u.username || u.password) return { ok: false, error: 'credentials in endpoint are not allowed' };
    const kind = (u.hostname.toLowerCase() === 'models.dev' && u.pathname.replace(/\/$/, '') === '/api.json')
      ? 'modelsdev' : 'newapi';
    return { ok: true, url: u.toString(), kind };
  }
  let path = ep || DEFAULT_SYNC_ENDPOINT;
  if (!path.startsWith('/')) path = '/' + path;
  const url = origin.origin + path;
  return { ok: true, url, kind: 'newapi' };
}

function capData(data) {
  const out = emptySyncData();
  for (const field of SYNC_FIELDS) {
    const entries = Object.entries(data[field] || {}).slice(0, MAX_MODELS);
    out[field] = Object.fromEntries(entries);
  }
  return out;
}

function convertOpenRouter(payload) {
  const out = emptySyncData();
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  for (const row of rows) {
    if (!isObject(row)) continue;
    const name = cleanName(row.id);
    if (!name) continue;
    const p = isObject(row.pricing) ? row.pricing : {};
    const prompt = Number(p.prompt);
    if (!Number.isFinite(prompt) || prompt <= 0) continue;
    out.model_ratio[name] = roundRatio(prompt * 500000);
    const completion = Number(p.completion);
    if (Number.isFinite(completion) && completion >= 0) {
      out.completion_ratio[name] = roundRatio(completion / prompt);
    }
    const cache = Number(p.input_cache_read);
    if (Number.isFinite(cache) && cache >= 0) out.cache_ratio[name] = roundRatio(cache / prompt);
  }
  return capData(out);
}

function convertModelsDev(payload) {
  const out = emptySyncData();
  const models = isObject(payload?.models) ? payload.models : {};
  for (const [id, meta] of Object.entries(models)) {
    const name = cleanName(id);
    if (!name || !isObject(meta)) continue;
    const cost = isObject(meta.cost) ? meta.cost : {};
    const input = Number(cost.input);
    if (!Number.isFinite(input) || input <= 0) continue;
    out.model_ratio[name] = roundRatio(input * 500000);
    const output = Number(cost.output);
    if (Number.isFinite(output) && output >= 0) out.completion_ratio[name] = roundRatio(output / input);
    const cache = Number(cost.cache_read);
    if (Number.isFinite(cache) && cache >= 0) out.cache_ratio[name] = roundRatio(cache / input);
  }
  return capData(out);
}

function convertNewApiPayload(data) {
  if (isObject(data)) {
    const hasField = SYNC_FIELDS.some((f) => isObject(data[f]));
    if (hasField) return normalizeSyncData(data);
    return null;
  }
  if (!Array.isArray(data)) return null;
  const out = emptySyncData();
  for (const row of data) {
    if (!isObject(row)) continue;
    const name = cleanName(row.model_name ?? row.model ?? row.name);
    if (!name) continue;
    if (row.billing_mode === 'tiered_expr') {
      out.billing_mode[name] = 'tiered_expr';
      if (typeof row.billing_expr === 'string') out.billing_expr[name] = row.billing_expr;
      continue;
    }
    if (Number(row.quota_type) === 1) {
      const price = numericValue(row.model_price);
      if (price !== undefined) out.model_price[name] = price;
    } else {
      const ratio = numericValue(row.model_ratio);
      if (ratio !== undefined) out.model_ratio[name] = ratio;
      const completion = numericValue(row.completion_ratio);
      if (completion !== undefined) out.completion_ratio[name] = completion;
    }
    for (const [field, key] of [
      ['cache_ratio', 'cache_ratio'], ['create_cache_ratio', 'create_cache_ratio'],
      ['image_ratio', 'image_ratio'], ['audio_ratio', 'audio_ratio'],
      ['audio_completion_ratio', 'audio_completion_ratio'],
    ]) {
      const n = numericValue(row[key]);
      if (n !== undefined) out[field][name] = n;
    }
  }
  return capData(out);
}

export function parseUpstreamRatioPayload(kind, payload) {
  if (!isObject(payload)) return { ok: false, error: 'response is not a JSON object' };
  if (kind === 'openrouter') return { ok: true, data: convertOpenRouter(payload) };
  if (kind === 'modelsdev') return { ok: true, data: convertModelsDev(payload) };
  if (payload.success === false) {
    return { ok: false, error: String(payload.message || 'upstream reported failure') };
  }
  const data = convertNewApiPayload(payload.data !== undefined ? payload.data : payload);
  if (!data) return { ok: false, error: 'unrecognized upstream pricing payload' };
  return { ok: true, data };
}

// ---------- diff ----------

function valueMaps(data) {
  const out = {};
  for (const field of SYNC_FIELDS) out[field] = (data?.[field] && typeof data[field] === 'object') ? data[field] : {};
  return out;
}

function valuesEqual(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return nearlyEqual(a, b);
  return a === b;
}

export function buildRatioDifferences(localData, sources) {
  const local = effectivePricingData(localData || {});
  const normalized = (sources || []).map((s) => ({
    name: s.name,
    data: effectivePricingData(s.data || {}),
  }));
  const localMaps = valueMaps(local);
  const sourceMaps = normalized.map((s) => ({ name: s.name, maps: valueMaps(s.data) }));

  const allModels = new Set();
  for (const field of SYNC_FIELDS) for (const name of Object.keys(localMaps[field])) allModels.add(name);
  for (const src of sourceMaps) {
    for (const field of SYNC_FIELDS) for (const name of Object.keys(src.maps[field])) allModels.add(name);
  }

  const confidence = {};
  for (const src of sourceMaps) {
    confidence[src.name] = {};
    const ratios = src.maps.model_ratio;
    const completions = src.maps.completion_ratio;
    for (const name of allModels) {
      confidence[src.name][name] = true;
      const r = ratios[name];
      const c = completions[name];
      if (r !== undefined && c !== undefined && nearlyEqual(r, 37.5) && nearlyEqual(c, 1)) {
        confidence[src.name][name] = false;
      }
    }
  }

  const differences = {};
  for (const modelName of allModels) {
    let expressionPriority = localMaps.billing_mode[modelName] === 'tiered_expr';
    for (const src of sourceMaps) {
      if (src.maps.billing_mode[modelName] === 'tiered_expr') expressionPriority = true;
    }
    for (const field of SYNC_FIELDS) {
      if (expressionPriority && NUMERIC_SYNC_FIELDS.includes(field)) continue;
      const localValue = localMaps[field][modelName] ?? null;
      const upstreams = {};
      const conf = {};
      let hasUpstream = false;
      let hasDifference = false;
      for (const src of sourceMaps) {
        if (expressionPriority && src.maps.billing_mode[modelName] !== 'tiered_expr') continue;
        const candidate = src.maps[field][modelName];
        let value = null;
        if (candidate !== undefined) {
          value = candidate;
          hasUpstream = true;
          if (localValue !== null && !valuesEqual(localValue, value)) hasDifference = true;
          else if (valuesEqual(localValue, value)) value = 'same';
        }
        if (value === null && localValue === null) value = 'same';
        if (localValue === null && value !== null && value !== 'same') hasDifference = true;
        upstreams[src.name] = value;
        conf[src.name] = confidence[src.name][modelName];
      }
      const include = localValue !== null ? hasDifference : hasUpstream;
      if (!include) continue;
      (differences[modelName] ||= {})[field] = {
        current: localValue,
        upstreams,
        confidence: conf,
      };
    }
  }

  // Drop channels that never disagreed and entries that are all "same" -
  // upstream's final cleanup pass.
  const channelHasDiff = {};
  for (const row of Object.values(differences)) {
    for (const item of Object.values(row)) {
      for (const [name, value] of Object.entries(item.upstreams)) {
        if (value !== null && value !== 'same') channelHasDiff[name] = true;
      }
    }
  }
  for (const [model, row] of Object.entries(differences)) {
    for (const [field, item] of Object.entries(row)) {
      for (const name of Object.keys(item.upstreams)) {
        if (!channelHasDiff[name]) {
          delete item.upstreams[name];
          delete item.confidence[name];
        }
      }
      const allSame = Object.values(item.upstreams).every((v) => v === 'same');
      if (!Object.keys(item.upstreams).length || allSame) delete row[field];
    }
    if (!Object.keys(row).length) delete differences[model];
  }
  return differences;
}

export function buildRatioPrices(localData, sources, includeUnchanged = false) {
  const local = effectivePricingData(localData || {});
  const normalized = (sources || []).map((s) => ({ name: s.name, data: effectivePricingData(s.data || {}) }));
  const localMaps = valueMaps(local);
  const models = new Set();
  if (includeUnchanged) {
    for (const field of SYNC_FIELDS) for (const name of Object.keys(localMaps[field])) models.add(name);
    for (const src of normalized) {
      const maps = valueMaps(src.data);
      for (const field of SYNC_FIELDS) for (const name of Object.keys(maps[field])) models.add(name);
    }
  } else {
    const differences = buildRatioDifferences(local, normalized);
    for (const name of Object.keys(differences)) models.add(name);
  }
  const prices = {};
  for (const name of [...models].sort()) {
    const current = pricingSyncValues(local, name);
    let expressionPriority = localMaps.billing_mode[name] === 'tiered_expr';
    for (const src of normalized) {
      if (valueMaps(src.data).billing_mode[name] === 'tiered_expr') expressionPriority = true;
    }
    const upstreams = {};
    for (const src of normalized) {
      const maps = valueMaps(src.data);
      if (expressionPriority && maps.billing_mode[name] !== 'tiered_expr') continue;
      const candidate = pricingSyncValues(src.data, name);
      if (candidate.model_ratio !== undefined || candidate.model_price !== undefined
        || candidate.billing_expr !== undefined || candidate.billing_mode === 'tiered_expr') {
        upstreams[src.name] = candidate;
      }
    }
    if (Object.keys(upstreams).length) prices[name] = { current, upstreams };
  }
  return prices;
}

export function buildTestResults(results) {
  return (results || []).map((r) => (r.error
    ? { name: r.name, status: 'error', error: r.error }
    : { name: r.name, status: 'success' }));
}

// ---------- syncable channels ----------

export function syncableChannels(channels) {
  const out = [];
  for (const ch of (channels || [])) {
    const base = String(ch?.base_url || '').trim();
    if (!base) continue;
    out.push({
      id: Number(ch.id),
      name: String(ch.name || `channel#${ch.id}`),
      base_url: base,
      status: Number(ch.status) || 0,
      type: Number(ch.type) || 0,
      endpoint: '',
    });
  }
  out.push({
    id: OFFICIAL_RATIO_PRESET_ID,
    name: OFFICIAL_RATIO_PRESET_NAME,
    base_url: OFFICIAL_RATIO_PRESET_BASE_URL,
    status: 1,
    type: 0,
    endpoint: OFFICIAL_RATIO_PRESET_ENDPOINT,
  });
  out.push({
    id: MODELS_DEV_PRESET_ID,
    name: MODELS_DEV_PRESET_NAME,
    base_url: MODELS_DEV_PRESET_BASE_URL,
    status: 1,
    type: 0,
    endpoint: MODELS_DEV_PRESET_ENDPOINT,
  });
  return out;
}

export function normalizeUpstreamSpecs(upstreams, channelIds, channels) {
  const specs = [];
  for (const u of (Array.isArray(upstreams) ? upstreams : [])) {
    const base = String(u?.base_url || '').trim();
    if (!base) continue;
    specs.push({
      id: Number(u.id) || 0,
      name: String(u.name || base),
      base_url: base,
      endpoint: String(u.endpoint || ''),
    });
  }
  if (!specs.length && Array.isArray(channelIds) && channelIds.length) {
    const wanted = new Set(channelIds.slice(0, MAX_UPSTREAMS).map(Number).filter(Number.isFinite));
    const pool = syncableChannels(channels).filter((c) => wanted.has(c.id));
    specs.push(...pool);
  }
  return specs.slice(0, MAX_UPSTREAMS);
}

export async function readExposeRatioEnabled(DB) {
  const row = await DB.prepare("SELECT value FROM options WHERE key = 'ExposeRatioEnabled'").first();
  if (!row) return false;
  const value = String(row.value ?? '').trim().toLowerCase();
  return value === 'true' || value === '1';
}