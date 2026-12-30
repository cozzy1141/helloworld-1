// newapi · GAP-051 · channel affinity as a preference layer over abilities.
//
// Upstream reference: QuantumNous/new-api @185e1e5
//   setting/operation_setting/channel_affinity_setting.go
//   service/channel_affinity.go, service/channel_select.go
//   controller/channel_affinity_cache.go
//
// This is a Worker-native port, not a transliteration: the in-process hybrid
// LRU becomes KV entries under `affinity:cache:`, and the request gin context
// becomes an explicit `context` object passed through selectChannel. Rules are
// stored in the shared `options` table (channel_affinity_setting.* keys) so the
// existing admin request-policy writer owns persistence and validation.
//
// Invariants:
//   * an affinity pin is only a *preference*; db.selectChannel still applies
//     the GAP-050 ability index (enabled, group, model, type, priority, weight,
//     key-pool) before returning it;
//   * a stale/unusable pin is deleted immediately and normal selection runs;
//   * every configuration or channel write explicitly drops derived keys.
import * as hotpath from './hotpath_cache.js';
import * as optionRegistry from './option_registry.js';
import {
  buildRequestPolicy, validateRequestPolicyPatch, toUpstreamOptionValues,
} from './option_request_policy.js';
import {
  affinityUsageCacheKey, emptyAffinityUsageStats, getAffinityUsageStats,
} from './gap032.js';
import { sha256Bytes } from './sha256.js';

export const AFFINITY_CACHE_PREFIX = hotpath.AFFINITY_CACHE_PREFIX;

function str(value) { return String(value ?? ''); }
function int(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}
function bool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  return ['true', '1', 1, true].includes(value);
}

// Requests carry a Headers object; normalise once into a lowercase plain map.
export function requestAffinityContext({ request, user, body, path } = {}) {
  const headers = {};
  if (request?.headers?.forEach) request.headers.forEach((v, k) => { headers[String(k).toLowerCase()] = String(v); });
  else if (request?.headers && typeof request.headers === 'object') {
    for (const [k, v] of Object.entries(request.headers)) headers[String(k).toLowerCase()] = String(v);
  }
  return {
    userId: int(user?.id),
    headers,
    body: body || null,
    path: String(path || new URL(request?.url || 'http://local/').pathname || ''),
  };
}

// ---- configuration -----------------------------------------------------
export async function loadAffinityPolicy(DB, KV) {
  const kv = hotpath.kvFor(DB, KV);
  const cached = await hotpath.cacheGetOrLoad(kv, hotpath.CACHE_KEYS.affinityPolicy, async () => {
    let effective = {};
    try { effective = await optionRegistry.loadEffectiveOptions(DB); }
    catch { /* unit fixtures without an options table use the compiled defaults */ }
    const compiled = buildRequestPolicy(effective);
    if (!compiled.ok) return { ok: false, error: compiled.error, affinity: { enabled: false, rules: [], maxEntries: 100000, defaultTTLs: 3600 } };
    return { ok: true, affinity: compiled.affinity };
  });
  return cached || { ok: false, error: 'affinity policy unavailable', affinity: { enabled: false, rules: [] } };
}

export function affinityConfigSnapshot(policy) {
  const a = policy?.affinity || {};
  return {
    enabled: !!a.enabled,
    session_mode: str(a.sessionMode),
    switch_on_success: a.switchOnSuccess !== false,
    keep_on_channel_disabled: !!a.keepOnChannelDisabled,
    max_entries: int(a.maxEntries) || 100000,
    default_ttl_seconds: int(a.defaultTTLs) || 3600,
    rules: Array.isArray(a.rules) ? a.rules : [],
  };
}

// Persist an admin config patch through the request-policy validator so both
// endpoints enforce exactly the same rule schema.
export async function applyAffinityConfig(DB, KV, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'invalid affinity config' };
  const aliases = {
    enabled: 'ChannelAffinityEnabled',
    session_mode: 'ChannelAffinitySessionMode',
    switch_on_success: 'ChannelAffinitySwitchOnSuccess',
    keep_on_channel_disabled: 'ChannelAffinityKeepOnChannelDisabled',
    max_entries: 'ChannelAffinityMaxEntries',
    default_ttl_seconds: 'ChannelAffinityDefaultTTLs',
    rules: 'ChannelAffinityRules',
  };
  const options = {};
  for (const [key, optionKey] of Object.entries(aliases)) {
    if (Object.prototype.hasOwnProperty.call(input, key)) options[optionKey] = input[key];
    else if (Object.prototype.hasOwnProperty.call(input, optionKey)) options[optionKey] = input[optionKey];
  }
  if (!Object.keys(options).length) return { ok: false, error: 'no affinity config fields' };
  const validated = validateRequestPolicyPatch({ options });
  if (!validated.ok) return validated;
  // validateRequestPolicyPatch returns *CF* names; the options table and the
  // compiled policy use the upstream namespaced spellings.
  const upstream = toUpstreamOptionValues(validated.values);
  const rows = Object.entries(upstream)
    .map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)]);
  for (const [key, value] of rows) await optionRegistry.setOption(DB, key, value);
  await hotpath.invalidateAffinityForOptions(DB, rows.map(([key]) => key));
  const policy = await loadAffinityPolicy(DB, KV);
  return { ok: true, config: affinityConfigSnapshot(policy) };
}

// ---- rule matching -----------------------------------------------------
function patternList(value) {
  if (value === undefined || value === null || value === '') return [];
  return Array.isArray(value) ? value.map(str).filter(Boolean) : [str(value)];
}

function anyPattern(patterns, value) {
  const target = str(value);
  if (!target) return false;
  for (const pattern of patterns) {
    try { if (new RegExp(pattern).test(target)) return true; } catch { /* validated on write */ }
  }
  return false;
}

function getBodyPath(body, path) {
  let value = body;
  for (const part of str(path).split('.')) {
    if (!part || value === null || value === undefined || typeof value !== 'object') return '';
    value = value[part];
  }
  if (value === null || value === undefined) return '';
  return typeof value === 'object' ? JSON.stringify(value) : str(value).trim();
}

function extractValue(rule, ctx) {
  if (Array.isArray(rule.key_sources) && rule.key_sources.length) {
    for (const source of rule.key_sources) {
      let value = '';
      if (source.type === 'request_header') value = str(ctx.headers[str(source.key).toLowerCase()]).trim();
      else if (source.type === 'gjson') value = getBodyPath(ctx.body, source.path);
      else if (source.type === 'context_int') {
        const key = str(source.key);
        value = key === 'user_id' ? str(ctx.userId) : str(ctx[key]);
        if (int(value) <= 0) value = '';
      } else if (source.type === 'context_string') value = str(ctx[str(source.key)]).trim();
      if (value) return value;
    }
    return '';
  }
  if (rule.source === 'response_header') return str(ctx.headers[str(rule.header_name || rule.key || '').toLowerCase()]).trim();
  if (rule.source === 'upstream_model') return str(ctx.model).trim();
  if (rule.source === 'request_path') return str(ctx.path).trim();
  return '';
}

export function normalizeSessionMode(ruleMode, globalMode) {
  const mode = str(ruleMode || globalMode || '').toLowerCase();
  if (mode === 'inherit') return str(globalMode || 'prefer').toLowerCase() || 'prefer';
  if (['off', 'strict'].includes(mode)) return mode;
  // Upstream's legacy SkipRetryOnFailure flag and the CF sticky/rotate aliases
  // are preferences, never a hard binding (GAP-051 must always fall back).
  return 'prefer';
}

export function affinityCacheKey(rule, ctx, fingerprint) {
  const parts = [encodeURIComponent(str(rule.rule_name).trim())];
  const includeModel = rule.include_model_name ?? rule.include_model_in_request_key;
  const includeGroup = rule.include_using_group ?? rule.include_group_in_request_key;
  if (includeModel) parts.push(encodeURIComponent(str(ctx.model)));
  if (includeGroup) parts.push(encodeURIComponent(str(ctx.group)));
  if (rule.user_id || (Array.isArray(rule.user_ids) && rule.user_ids.length)) {
    parts.push('u' + encodeURIComponent(str(ctx.userId || 0)));
  }
  parts.push(encodeURIComponent(fingerprint));
  return `${AFFINITY_CACHE_PREFIX}${parts.join(':')}`;
}

async function readPin(KV, key) {
  if (!KV || typeof KV.get !== 'function') return null;
  let value = null;
  try {
    value = await KV.get(key, 'json');
    if (typeof value === 'string') value = JSON.parse(value);
  } catch { return null; }
  if (!value || typeof value !== 'object' || value.__g051 !== 1) return null;
  const id = int(value.channel_id);
  if (!id || (Number(value.expires_at) > 0 && Number(value.expires_at) <= Date.now())) return null;
  return { channel_id: id, expires_at: Number(value.expires_at) || 0 };
}

export async function writePin(KV, key, channelId, ttlSeconds) {
  if (!KV || typeof KV.put !== 'function' || !int(channelId)) return false;
  const ttl = Math.max(1, Math.trunc(Number(ttlSeconds) || 3600));
  const envelope = { __g051: 1, channel_id: int(channelId), expires_at: Date.now() + ttl * 1000 };
  try {
    await KV.put(key, JSON.stringify(envelope), { expirationTtl: ttl });
    return true;
  } catch { return false; }
}

// A matched rule produces one request-local state object. `db.selectChannel`
// uses `state.channelId` as a soft preference and reports the outcome there.
export async function resolveAffinity({ DB, KV, model, group, context } = {}) {
  const kv = hotpath.kvFor(DB, KV);
  const policy = await loadAffinityPolicy(DB, kv);
  if (!policy.ok || !policy.affinity.enabled) return null;
  const ctx = {
    model: str(model), group: str(group),
    userId: int(context?.userId),
    headers: context?.headers || {},
    body: context?.body || null,
    path: str(context?.path),
  };
  for (const rule of (policy.affinity.rules || [])) {
    const scopeGroup = str(rule.group || '*');
    if (scopeGroup !== '*' && scopeGroup !== ctx.group) continue;
    if (rule.user_id && int(rule.user_id) !== ctx.userId) continue;
    if (Array.isArray(rule.user_ids) && rule.user_ids.length
      && !rule.user_ids.some((id) => int(id) === ctx.userId)) continue;
    const models = patternList(rule.model_regex);
    if (models.length && !anyPattern(models, ctx.model)) continue;
    const paths = patternList(rule.path_regex);
    if (paths.length && !anyPattern(paths, ctx.path)) continue;

    let value = extractValue(rule, ctx);
    // A static rule configured with channel_id but no request key source binds
    // to the configured group/model/user scope itself.
    if (!value && int(rule.channel_id)) value = `rule:${rule.rule_name}|g:${ctx.group}|u:${ctx.userId}`;
    if (!value) continue;
    if (rule.value_regex && !anyPattern([rule.value_regex], value)) continue;

    const sessionMode = normalizeSessionMode(rule.session_mode, policy.affinity.sessionMode);
    if (sessionMode === 'off') continue;
    const fingerprint = sha256Bytes(value).slice(0, 12);
    const key = affinityCacheKey(rule, ctx, fingerprint);
    const ttlSeconds = int(rule.ttl_seconds)
      || (Array.isArray(rule.ttls) && int(rule.ttls[0]?.ttl_seconds))
      || int(policy.affinity.defaultTTLs) || 3600;
    const pin = await readPin(kv, key);
    if (!pin) {
      // Corrupt/expired entries are removed on read: a request can never be
      // pinned by a value that is no longer valid.
      if (kv && typeof kv.delete === 'function') await kv.delete(key).catch(() => {});
    }
    const state = {
      rule, key, fingerprint, sessionMode, ttlSeconds,
      hit: !!pin,
      channelId: pin ? pin.channel_id : int(rule.channel_id),
      usingGroup: ctx.group,
      outcome: null,
    };
    if (context && typeof context === 'object') context.__g051Affinity = state;
    return state;
  }
  return null;
}

// Called once, after the real selectChannel ran. Nothing here changes the
// selection: it only publishes the learned pin and the hit/fallback counters.
export async function observeAffinity({ DB, KV, state, channel, usage, now } = {}) {
  if (!state) return null;
  const kv = hotpath.kvFor(DB, KV);
  const chosen = int(channel?.id);
  const matched = chosen > 0 && chosen === state.channelId;
  if (matched && state.hit) {
    // Refresh the TTL on a confirmed hit; this is the upstream RecordAffinity
    // behaviour (switch_on_success controls *learning*, not hit renewal).
    await writePin(kv, state.key, chosen, state.ttlSeconds);
  }
  if (!matched && state.hit) {
    // The pinned channel is disabled, out of the group/model, exhausted or
    // simply gone. Drop it now instead of sticking the request to it.
    if (kv && typeof kv.delete === 'function') await kv.delete(state.key).catch(() => {});
  }
  if (matched && !state.hit && bool(state.rule.switch_on_success, true)) {
    await writePin(kv, state.key, chosen, state.ttlSeconds);
  }
  const outcome = { hit: state.hit, used: matched, fallback: !matched, channel_id: chosen };
  state.outcome = outcome;
  await recordAffinityUsage(kv, state, outcome, usage, now);
  return outcome;
}

export async function recordAffinityUsage(KV, state, outcome, usage = {}, now = Date.now()) {
  const ruleName = str(state.rule?.rule_name);
  if (!KV || typeof KV.put !== 'function' || !ruleName) return null;
  const key = affinityUsageCacheKey(ruleName, state.usingGroup || '', state.fingerprint);
  if (!key) return null;
  const prev = await getAffinityUsageStats(KV, {
    ruleName, usingGroup: state.usingGroup || '', keyFp: state.fingerprint,
  });
  const u = usage || {};
  const next = {
    ...prev,
    hit: prev.hit + (outcome.used ? 1 : 0),
    total: prev.total + 1,
    fallback: prev.fallback + (outcome.fallback ? 1 : 0),
    cache_hits: prev.cache_hits + ((outcome.used && outcome.hit) ? 1 : 0),
    window_seconds: state.ttlSeconds,
    prompt_tokens: prev.prompt_tokens + int(u.prompt_tokens ?? u.input_tokens ?? 0),
    completion_tokens: prev.completion_tokens + int(u.completion_tokens ?? u.output_tokens ?? 0),
    total_tokens: prev.total_tokens + int(u.total_tokens ?? 0),
    cached_tokens: prev.cached_tokens + int(u.cached_tokens ?? 0),
    prompt_cache_hit_tokens: prev.prompt_cache_hit_tokens + int(u.prompt_cache_hit_tokens ?? 0),
    last_seen_at: Math.trunc(Number(now) || Date.now()),
  };
  try {
    await KV.put(key, JSON.stringify(next), { expirationTtl: Math.max(1, state.ttlSeconds) });
  } catch { /* stats are best-effort */ }
  return next;
}

// Upstream GetChannelAffinityCacheStats / ClearChannelAffinityCache.
export async function affinityCacheStats(DB, KV) {
  const policy = await loadAffinityPolicy(DB, KV);
  if (!policy.ok) return { ok: false, error: policy.error };
  const kv = hotpath.kvFor(DB, KV);
  const byRuleName = {};
  for (const rule of policy.affinity.rules || []) byRuleName[str(rule.rule_name)] = 0;
  let unknown = 0;
  for (const key of await hotpath.listAffinityCacheKeys(kv)) {
    const name = key.slice(AFFINITY_CACHE_PREFIX.length).split(':')[0];
    let decoded = name;
    try { decoded = decodeURIComponent(name); } catch { /* keep raw */ }
    if (Object.prototype.hasOwnProperty.call(byRuleName, decoded)) byRuleName[decoded] += 1;
    else unknown += 1;
  }
  const total = Object.values(byRuleName).reduce((a, b) => a + b, 0) + unknown;
  return {
    ok: true,
    stats: {
      enabled: !!policy.affinity.enabled,
      total,
      unknown,
      by_rule_name: byRuleName,
      cache_capacity: int(policy.affinity.maxEntries) || 100000,
      cache_algo: 'lru',
    },
  };
}

export async function clearAffinityCache(DB, KV, query = {}) {
  const all = String(query.all ?? '').toLowerCase() === 'true';
  const ruleName = str(query.rule_name).trim();
  if (!all && !ruleName) return { ok: false, status: 400, error: 'all=true or rule_name is required' };
  const deleted = await hotpath.invalidateAffinity(hotpath.kvFor(DB, KV), {
    all, ruleName: all ? undefined : ruleName,
  });
  return {
    ok: true, deleted,
    message: all ? 'cleared all affinity cache' : `cleared affinity cache for rule ${ruleName}`,
  };
}

// True for role >= admin. Option paths already run requirePermission; this
// extra check keeps affinity configuration admin-only even when a non-admin
// was granted a broad option:read/write policy.
export function isAffinityAdmin(user) {
  return !!user && Number(user.role) >= 10;
}

export { emptyAffinityUsageStats };
