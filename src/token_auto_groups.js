// newapi · GAP-052 · token auto groups + cross-group retry.
//
// Upstream reference: QuantumNous/new-api @185e1e5
//   setting/auto_group.go, service/group.go (GetUserAutoGroup /
//   FilterUserTokenAutoGroups / GetRequestAutoGroups), middleware/auth.go
//   (ContextKeyTokenAutoGroups / ContextKeyTokenCrossGroupRetry),
//   service/channel_select.go (CacheGetRandomSatisfiedChannel) and
//   service/relay_error.go (DecideRelayRetry).
//
// This is a Worker-native port, not a Go transliteration. Persistent state is
// the D1 `options` table (global settings) plus the GAP-052
// `token_auto_groups` table (per-token override). The GAP-050 ability index is
// the single source of channel capability, and GAP-051 affinity is a soft
// ordering preference: neither can make a disabled/lower-priority channel
// eligible — db.selectChannel stays the authority for the actual pick.
//
// Baseline contract: with no global switch and no per-token opt-in, every
// function here resolves to "disabled" and the caller keeps its old group.

import * as abilityIndex from './ability_index.js';
import * as hotpath from './hotpath_cache.js';

export const AUTO_GROUP_TABLE = 'token_auto_groups';
export const CONFIG_CACHE_KEY = 'gap052:auto-config';
export const DEFAULT_CONFIG = Object.freeze({
  enabled: false,
  groups: ['default'],
  max_count: 5,
  rules: [],
  cross_group_retry: false,
  cross_retries: 2,
  backoff_ms: 25,
  backoff_cap_ms: 500,
  default_use_auto_group: false,
});
export const DEFAULT_TOKEN_CONFIG = Object.freeze({
  enabled: null, // null = inherit the global switch
  groups: [],
  rules: [],
  cross_group_retry: false,
});

const tableMissing = new WeakSet();

export const RULE_SOURCES = Object.freeze(['token', 'model', 'channel']);
export const RULE_FIELDS = Object.freeze([
  'name', 'group_name', 'user_group', 'model_limits', 'model', 'channel_group',
  'priority', 'remain_quota', 'unlimited_quota',
]);

function isObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function str(v) { return String(v ?? ''); }
function bool(v, fallback = false) {
  if (v === undefined || v === null || v === '') return fallback;
  if (typeof v === 'boolean') return v;
  return ['true', '1', 1, true].includes(v);
}
function intIn(v, fallback, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

// Group names are the same 64-byte-ish identifiers tokens.group uses.
export function normalizeGroupList(input) {
  const raw = Array.isArray(input) ? input : (input === undefined || input === null ? [] : [input]);
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const g = str(item).trim().slice(0, 64);
    if (!g || g === 'auto' || seen.has(g)) continue;
    seen.add(g);
    out.push(g);
  }
  return out;
}

export function validateRule(raw) {
  if (!isObject(raw)) return { ok: false, error: '自动分组规则必须是对象' };
  const source = str(raw.source || 'model').toLowerCase();
  if (!RULE_SOURCES.includes(source)) return { ok: false, error: `未知的规则来源: ${source}` };
  const defaultField = source === 'model' ? 'model' : (source === 'token' ? 'name' : 'channel_group');
  const field = str(raw.field || defaultField).toLowerCase();
  if (!RULE_FIELDS.includes(field)) return { ok: false, error: `未知的规则字段: ${field}` };
  const pattern = str(raw.pattern ?? '');
  if (pattern.length > 256) return { ok: false, error: '规则表达式过长' };
  if (pattern) {
    try { new RegExp(pattern); } catch { return { ok: false, error: `规则表达式无效: ${pattern}` }; }
  }
  const name = str(raw.name || `${source}:${field}`).trim().slice(0, 64) || `${source}:${field}`;
  return {
    ok: true,
    value: {
      name,
      source,
      field,
      pattern,
      groups: normalizeGroupList(raw.groups),
      priority: intIn(raw.priority ?? 0, 0, -100, 100),
      min_priority: intIn(raw.min_priority ?? 0, 0, -1000, 1000),
      enabled: raw.enabled === undefined ? true : bool(raw.enabled),
    },
  };
}

export function validateConfig(input) {
  if (!isObject(input)) return { ok: false, error: '自动分组配置必须是对象' };
  const rules = [];
  const rawRules = input.rules === undefined ? undefined : input.rules;
  if (rawRules !== undefined && !Array.isArray(rawRules)) return { ok: false, error: 'rules 必须是数组' };
  for (const raw of (rawRules || [])) {
    const checked = validateRule(raw);
    if (!checked.ok) return checked;
    rules.push(checked.value);
  }
  return {
    ok: true,
    value: {
      enabled: input.enabled === undefined ? DEFAULT_CONFIG.enabled : bool(input.enabled),
      groups: normalizeGroupList(input.groups === undefined ? DEFAULT_CONFIG.groups : input.groups),
      max_count: intIn(input.max_count ?? input.MaxTokenAutoGroups ?? DEFAULT_CONFIG.max_count,
        DEFAULT_CONFIG.max_count, 1, 50),
      rules,
      cross_group_retry: input.cross_group_retry === undefined
        ? DEFAULT_CONFIG.cross_group_retry : bool(input.cross_group_retry),
      cross_retries: intIn(input.cross_retries ?? DEFAULT_CONFIG.cross_retries,
        DEFAULT_CONFIG.cross_retries, 0, 5),
      backoff_ms: intIn(input.backoff_ms ?? DEFAULT_CONFIG.backoff_ms,
        DEFAULT_CONFIG.backoff_ms, 0, 500),
      backoff_cap_ms: input.backoff_cap_ms === undefined ? DEFAULT_CONFIG.backoff_cap_ms
        : intIn(input.backoff_cap_ms, DEFAULT_CONFIG.backoff_cap_ms, 0, 2000),
      default_use_auto_group: input.default_use_auto_group === undefined
        ? DEFAULT_CONFIG.default_use_auto_group : bool(input.default_use_auto_group),
    },
  };
}

export function validateTokenConfig(input) {
  if (!isObject(input)) return { ok: false, error: '令牌自动分组配置必须是对象' };
  const rules = [];
  if (input.rules !== undefined && !Array.isArray(input.rules)) return { ok: false, error: 'rules 必须是数组' };
  for (const raw of (input.rules || [])) {
    const checked = validateRule(raw);
    if (!checked.ok) return checked;
    rules.push(checked.value);
  }
  return {
    ok: true,
    value: {
      // `null` is meaningful: inherit the global switch. An explicit false is
      // the token-level kill switch required by the GAP-052 contract.
      enabled: input.enabled === undefined || input.enabled === null || input.enabled === ''
        ? null : bool(input.enabled),
      groups: normalizeGroupList(input.groups),
      rules,
      cross_group_retry: input.cross_group_retry === undefined
        ? false : bool(input.cross_group_retry),
    },
  };
}

// ---- global configuration (D1 options + short-lived KV mirror) -----------
const OPTION_KEYS = Object.freeze({
  enabled: 'TokenAutoGroupsEnabled',
  groups: 'AutoGroups',
  max_count: 'MaxTokenAutoGroups',
  rules: 'TokenAutoGroupsRules',
  cross_group_retry: 'TokenAutoGroupsCrossRetry',
  cross_retries: 'TokenAutoGroupsCrossRetries',
  backoff_ms: 'TokenAutoGroupsBackoffMs',
  backoff_cap_ms: 'TokenAutoGroupsBackoffCapMs',
  default_use_auto_group: 'DefaultUseAutoGroup',
});

export function optionKeys() { return { ...OPTION_KEYS }; }

async function loadGlobalUncached(DB) {
  const keys = Object.values(OPTION_KEYS);
  const out = { ...DEFAULT_CONFIG, groups: [...DEFAULT_CONFIG.groups], rules: [] };
  if (!DB || typeof DB.prepare !== 'function') return out;
  try {
    const r = await DB.prepare(
      `SELECT key, value FROM options WHERE key IN (${keys.map(() => '?').join(',')})`
    ).bind(...keys).all();
    const byKey = {};
    for (const row of (r.results || [])) byKey[row.key] = row.value;
    if (byKey[OPTION_KEYS.enabled] !== undefined) out.enabled = bool(byKey[OPTION_KEYS.enabled], false);
    if (byKey[OPTION_KEYS.groups]) {
      const parsed = JSON.parse(byKey[OPTION_KEYS.groups]);
      if (Array.isArray(parsed)) out.groups = normalizeGroupList(parsed);
    }
    if (byKey[OPTION_KEYS.max_count] !== undefined) {
      out.max_count = intIn(byKey[OPTION_KEYS.max_count], DEFAULT_CONFIG.max_count, 1, 50);
    }
    if (byKey[OPTION_KEYS.rules]) {
      const parsed = JSON.parse(byKey[OPTION_KEYS.rules]);
      if (Array.isArray(parsed)) {
        out.rules = parsed.map(validateRule).filter((r) => r.ok).map((r) => r.value);
      }
    }
    if (byKey[OPTION_KEYS.cross_group_retry] !== undefined) {
      out.cross_group_retry = bool(byKey[OPTION_KEYS.cross_group_retry], false);
    }
    if (byKey[OPTION_KEYS.cross_retries] !== undefined) {
      out.cross_retries = intIn(byKey[OPTION_KEYS.cross_retries], DEFAULT_CONFIG.cross_retries, 0, 5);
    }
    if (byKey[OPTION_KEYS.backoff_ms] !== undefined) {
      out.backoff_ms = intIn(byKey[OPTION_KEYS.backoff_ms], DEFAULT_CONFIG.backoff_ms, 0, 500);
    }
    if (byKey[OPTION_KEYS.backoff_cap_ms] !== undefined) {
      out.backoff_cap_ms = intIn(byKey[OPTION_KEYS.backoff_cap_ms], DEFAULT_CONFIG.backoff_cap_ms, 0, 2000);
    }
    if (byKey[OPTION_KEYS.default_use_auto_group] !== undefined) {
      out.default_use_auto_group = bool(byKey[OPTION_KEYS.default_use_auto_group], false);
    }
  } catch { /* fixtures without an options table use compiled defaults */ }
  return out;
}

export async function loadGlobalConfig(DB, KV) {
  const cached = await hotpath.cacheGetOrLoad(
    hotpath.kvFor(DB, KV), CONFIG_CACHE_KEY, () => loadGlobalUncached(DB)
  );
  return { ...DEFAULT_CONFIG, ...(cached || {}), groups: [...(cached?.groups || [])], rules: cached?.rules || [] };
}

export async function saveGlobalConfig(DB, KV, patch) {
  const checked = validateConfig(patch);
  if (!checked.ok) return checked;
  const v = checked.value;
  const rows = [
    [OPTION_KEYS.enabled, v.enabled ? 'true' : 'false'],
    [OPTION_KEYS.groups, JSON.stringify(v.groups)],
    [OPTION_KEYS.max_count, String(v.max_count)],
    [OPTION_KEYS.rules, JSON.stringify(v.rules)],
    [OPTION_KEYS.cross_group_retry, v.cross_group_retry ? 'true' : 'false'],
    [OPTION_KEYS.cross_retries, String(v.cross_retries)],
    [OPTION_KEYS.backoff_ms, String(v.backoff_ms)],
    [OPTION_KEYS.backoff_cap_ms, String(v.backoff_cap_ms)],
    [OPTION_KEYS.default_use_auto_group, v.default_use_auto_group ? 'true' : 'false'],
  ];
  for (const [key, value] of rows) {
    await DB.prepare(
      'INSERT INTO options (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).bind(key, value).run();
  }
  await hotpath.cacheDelete(hotpath.kvFor(DB, KV), CONFIG_CACHE_KEY);
  for (const [key] of rows) await hotpath.invalidateOptionForDB(DB, key).catch(() => {});
  return { ok: true, config: v };
}

// ---- per-token configuration --------------------------------------------
export async function ensureTokenConfigTable(DB) {
  if (!DB || typeof DB.prepare !== 'function' || tableMissing.has(DB)) return false;
  try {
    await DB.prepare(
      `CREATE TABLE IF NOT EXISTS ${AUTO_GROUP_TABLE} (
         token_id INTEGER PRIMARY KEY,
         enabled INTEGER NOT NULL DEFAULT 1,
         groups TEXT NOT NULL DEFAULT '[]',
         rules TEXT NOT NULL DEFAULT '[]',
         cross_group_retry INTEGER NOT NULL DEFAULT 0,
         updated_at INTEGER NOT NULL DEFAULT 0
       )`
    ).run();
    return true;
  } catch { tableMissing.add(DB); return false; }
}

function tokenConfigFromRow(row) {
  if (!row) return { ...DEFAULT_TOKEN_CONFIG, groups: [], rules: [] };
  let groups = [];
  let rules = [];
  try { groups = normalizeGroupList(JSON.parse(row.groups || '[]')); } catch { /* keep [] */ }
  try {
    const parsed = JSON.parse(row.rules || '[]');
    if (Array.isArray(parsed)) rules = parsed.map(validateRule).filter((r) => r.ok).map((r) => r.value);
  } catch { /* keep [] */ }
  const n = Number(row.enabled);
  return {
    enabled: n === -1 ? null : n === 1,
    groups, rules,
    cross_group_retry: !!Number(row.cross_group_retry),
  };
}

export async function getTokenConfig(DB, tokenId) {
  const id = Number(tokenId);
  if (!DB || !Number.isInteger(id) || id <= 0 || !await ensureTokenConfigTable(DB)) {
    return { ...DEFAULT_TOKEN_CONFIG, groups: [], rules: [] };
  }
  try {
    const row = await DB.prepare(
      `SELECT token_id, enabled, groups, rules, cross_group_retry FROM ${AUTO_GROUP_TABLE} WHERE token_id = ?`
    ).bind(id).first();
    return tokenConfigFromRow(row);
  } catch {
    return { ...DEFAULT_TOKEN_CONFIG, groups: [], rules: [] };
  }
}

export async function setTokenConfig(DB, tokenId, patch, now = Math.floor(Date.now() / 1000)) {
  const checked = validateTokenConfig(patch);
  if (!checked.ok) return checked;
  const id = Number(tokenId);
  if (!Number.isInteger(id) || id <= 0) return { ok: false, error: '无效的令牌编号' };
  if (!await ensureTokenConfigTable(DB)) return { ok: false, error: '自动分组存储不可用' };
  const v = checked.value;
  // -1 = inherit the global switch, 0 = explicit token-level kill switch.
  const enabled = v.enabled === null ? -1 : (v.enabled ? 1 : 0);
  await DB.prepare(
    `INSERT INTO ${AUTO_GROUP_TABLE} (token_id, enabled, groups, rules, cross_group_retry, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(token_id) DO UPDATE SET
       enabled = excluded.enabled, groups = excluded.groups, rules = excluded.rules,
       cross_group_retry = excluded.cross_group_retry, updated_at = excluded.updated_at`
  ).bind(id, enabled, JSON.stringify(v.groups), JSON.stringify(v.rules),
    v.cross_group_retry ? 1 : 0, Math.trunc(Number(now) || 0)).run();
  return { ok: true, config: { ...v, enabled: v.enabled } };
}

// The dashboard's `group: "auto"` plus cross_group_retry is the upstream
// intent flag (token_gap034.recordNewToken stores it). Turn it into a real
// per-token opt-in once GAP-052 is enabled; tokens without the flag inherit
// the global switch and keep the legacy baseline.
export async function enableForToken(DB, tokenId, { cross_group_retry = false } = {}) {
  const id = Number(tokenId);
  if (!DB || !Number.isInteger(id) || id <= 0) return false;
  if (!await ensureTokenConfigTable(DB)) return false;
  try {
    const current = await getTokenConfig(DB, id);
    await DB.prepare(
      `INSERT INTO ${AUTO_GROUP_TABLE} (token_id, enabled, groups, rules, cross_group_retry, updated_at)
       VALUES (?, 1, ?, ?, ?, ?)
       ON CONFLICT(token_id) DO UPDATE SET enabled = 1,
         cross_group_retry = excluded.cross_group_retry, updated_at = excluded.updated_at`
    ).bind(id, JSON.stringify(current.groups), JSON.stringify(current.rules),
      cross_group_retry ? 1 : 0, Math.floor(Date.now() / 1000)).run();
    return true;
  } catch { return false; }
}

export async function clearForToken(DB, tokenId) {
  const id = Number(tokenId);
  if (!DB || !Number.isInteger(id) || id <= 0) return false;
  if (!await ensureTokenConfigTable(DB)) return false;
  try {
    await DB.prepare(`DELETE FROM ${AUTO_GROUP_TABLE} WHERE token_id = ?`).bind(id).run();
    return true;
  } catch { return false; }
}

// ---- request-time resolution ---------------------------------------------
function tokenField(token, user, field, model) {
  const v = field === 'model' ? model
    : field === 'user_group' ? (user?.group_name || 'default')
      : field === 'channel_group' ? (token?.group_name || '')
        : field === 'priority' ? Number(token?.priority || 0)
          : field === 'remain_quota' ? Number(token?.remain_quota || 0)
            : field === 'unlimited_quota' ? !!Number(token?.unlimited_quota)
              : token?.[field];
  return v === undefined || v === null ? '' : String(v);
}

async function abilityScore(DB, group, model) {
  if (!DB || !model) return null; // unknown capability (no model / no DB): do not filter
  let rows;
  try { rows = await abilityIndex.queryAbilityCandidates(DB, group, model); }
  catch { return null; }
  if (!rows) return null; // legacy fixture without an abilities table
  const ids = [...new Set(rows.map((r) => Number(r.channel_id)).filter((id) => id > 0))];
  return {
    count: ids.length,
    priority: rows.reduce((m, r) => Math.max(m, Number(r.priority) || 0), -Infinity),
    ids,
  };
}

function regexMatches(pattern, value) {
  if (!pattern) return !!value;
  try { return new RegExp(pattern).test(value); } catch { return false; }
}

// Produce the ordered Auto group list for one request. The output is pure
// data so the admin resolve endpoint can show exactly why a group was chosen.
export async function resolveAutoPlan({
  DB, KV, user, token, model = '', maps = {}, usable = null,
  config, tokenConfig, fallbackGroup = 'default', affinityState = null,
} = {}) {
  const cfg = config || await loadGlobalConfig(DB, KV);
  const tc = tokenConfig || await getTokenConfig(DB, token?.id);
  const fallback = str(fallbackGroup).trim() || 'default';
  const base = {
    enabled: false, groups: [], selected: fallback, reasons: [], scores: {},
    cross_group_retry: false, cross_retries: 0, backoff_ms: 0, backoff_cap_ms: 0,
    max_count: cfg.max_count, config: cfg, token_config: tc, reason: '',
  };
  const pinned = str(token?.group_name || '').trim();
  if (pinned) return { ...base, reason: 'pinned_group' };
  // Legacy GAP-034 tokens that asked for `group:"auto"` with the retry intent
  // flag keep working even when the global switch is left at its default.
  const legacyIntent = !!Number(token?.cross_group_retry);
  const enabled = tc.enabled === null ? (cfg.enabled || legacyIntent) : tc.enabled;
  if (!enabled) return { ...base, reason: 'disabled' };

  const allowed = usable
    ? new Set(Object.keys(usable))
    : new Set([fallback, ...cfg.groups, ...tc.groups,
      ...cfg.rules.flatMap((r) => r.groups), ...tc.rules.flatMap((r) => r.groups)]);
  const whitelist = normalizeGroupList(tc.groups.length ? tc.groups : cfg.groups);
  const candidates = [...new Set([...whitelist, ...allowed])]
    .filter((g) => allowed.has(g))
    .slice(0, 100);
  const scores = {};
  for (const g of candidates) scores[g] = await abilityScore(DB, g, model);
  const eligible = candidates.filter((g) => scores[g] && scores[g].count > 0);
  // A model with no ability rows at all (or a legacy DB without the table)
  // keeps the configured list; a model with at least one eligible group must
  // never select a group that cannot serve it.
  const routable = eligible.length ? eligible : candidates;

  const reasons = [];
  const add = (g, source, detail = '') => {
    if (!g || !allowed.has(g) || !routable.includes(g)) return;
    if (reasons.some((r) => r.group === g)) return;
    reasons.push({
      group: g, source, detail,
      priority: scores[g]?.priority ?? 0,
      eligible_channels: scores[g]?.count ?? 0,
    });
  };

  // Channel-capability rules first: they rank groups by the GAP-050 ability
  // index (enabled edges only, priority DESC / weight DESC already applied by
  // queryAbilityCandidates). An empty groups list means "every eligible group".
  const rules = [...tc.rules, ...cfg.rules].sort((a, b) => b.priority - a.priority);
  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (rule.source === 'channel') {
      const matches = eligible
        .filter((g) => (scores[g]?.priority ?? -Infinity) >= rule.min_priority)
        .sort((a, b) => (scores[b]?.priority ?? 0) - (scores[a]?.priority ?? 0)
          || (scores[b]?.count || 0) - (scores[a]?.count || 0));
      if (matches.length) {
        for (const g of (rule.groups.length ? rule.groups : matches)) add(g, 'channel', rule.name);
      }
      continue;
    }
    const value = tokenField(token, user, rule.field, model);
    if (!regexMatches(rule.pattern, value)) continue;
    for (const g of rule.groups) add(g, rule.source, `${rule.name}:${rule.field}`);
  }
  // Explicit whitelist order is the upstream GetUserAutoGroup order; it is a
  // fallback, never a way to reintroduce a group that cannot serve the model.
  for (const g of whitelist) add(g, 'whitelist');
  for (const g of routable) add(g, 'capability');

  // GAP-051 affinity is only an ordering hint: db.selectChannel still rejects
  // a pin that is disabled, out of group or below the winning priority tier.
  const pin = Number(affinityState?.channelId) || 0;
  const pinnedGroup = reasons.find((r) => pin && (scores[r.group]?.ids || []).includes(pin));
  if (pinnedGroup) {
    reasons.splice(reasons.indexOf(pinnedGroup), 1);
    reasons.unshift({ ...pinnedGroup, source: 'affinity', detail: `channel#${pin}` });
  }

  const groups = reasons.slice(0, Math.max(1, cfg.max_count)).map((r) => r.group);
  return {
    ...base,
    enabled: true,
    groups,
    selected: groups[0] || fallback,
    reasons,
    scores,
    cross_group_retry: tc.cross_group_retry || cfg.cross_group_retry,
    cross_retries: cfg.cross_retries,
    backoff_ms: cfg.backoff_ms,
    backoff_cap_ms: cfg.backoff_cap_ms,
    reason: groups.length ? 'rules' : 'no_eligible_group',
  };
}

// ---- bounded retry classification ---------------------------------------
// GAP-052 is deliberately stricter than the legacy generic retry ranges:
// transport timeouts, 408, 429 and 5xx may fail over to another group; 4xx
// authentication/client errors stop immediately (no cross-account failover).
export function decideGroupRetry({
  status, errorText = '', attempt = 0, maxRetries = 0, isException = false,
} = {}) {
  if (attempt >= maxRetries) return { retry: false, reason: 'attempt_budget_exhausted' };
  if (isException) return { retry: true, reason: 'timeout_or_transport' };
  const code = Number(status);
  if (code === 408 || code === 429) return { retry: true, reason: 'retryable_status' };
  if (code >= 500 && code <= 599) return { retry: true, reason: 'retryable_status' };
  if (!Number.isFinite(code) && /timeout|timed out|etimedout/i.test(str(errorText))) {
    return { retry: true, reason: 'timeout_or_transport' };
  }
  if (code >= 400 && code < 500) return { retry: false, reason: 'non_retryable_client_error' };
  return { retry: false, reason: 'system_retry_exclusion' };
}

export function groupForAttempt(plan, attempt) {
  if (!plan?.enabled || !Array.isArray(plan.groups) || !plan.groups.length) return '';
  if (!plan.cross_group_retry) return plan.groups[0];
  const i = Math.min(Math.max(0, Math.trunc(Number(attempt) || 0)), plan.groups.length - 1);
  return plan.groups[i];
}

export function backoffForAttempt(plan, attempt) {
  const n = Math.trunc(Number(attempt) || 0);
  if (n <= 0 || !plan?.enabled) return 0;
  const base = intIn(plan.backoff_ms, 0, 0, 500);
  const cap = Math.max(base, intIn(plan.backoff_cap_ms, 500, 0, 2000));
  return Math.min(cap, base * (2 ** (n - 1)));
}
