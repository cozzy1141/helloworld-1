// Request-policy settings — port of QuantumNous/new-api @185e1e5
// model/request_policy.go (option list, defaults, BuildRequestPolicy and
// UpdateRequestPolicyOptions), setting/operation_setting/status_code_ranges.go
// and setting/system_setting/monitor_setting.go.
//
// The CF build has no Go in-memory config structs, so the compiled policy is
// rebuilt from the shared `options` table on every read/write. Keys not listed
// by the upstream switch are rejected with the same error message.
import { OPTION_DEFAULTS, optionValueToString } from './option_registry.js';

export const REQUEST_POLICY_OPTION_KEYS = Object.freeze([
  'RetryTimes',
  'AutomaticRetryStatusCodes',
  'AutomaticDisableStatusCodes',
  'AutomaticDisableKeywords',
  'AutomaticDisableChannelEnabled',
  'AutomaticEnableChannelEnabled',
  'ChannelDisableThreshold',
  'MonitorAutoTestChannelEnabled',
  'MonitorAutoTestChannelMinutes',
  'MonitorChannelTestMode',
  'MonitorChannelTestConcurrency',
  'ChannelAffinityEnabled',
  'ChannelAffinitySessionMode',
  'ChannelAffinitySwitchOnSuccess',
  'ChannelAffinityKeepOnChannelDisabled',
  'ChannelAffinityMaxEntries',
  'ChannelAffinityDefaultTTLs',
  'ChannelAffinityRules',
]);

const AFFINITY_RULE_MODES = new Set(['response_header', 'upstream_model', 'request_path']);
// Upstream @185e1e5 setting/operation_setting/monitor_setting.go:
// scheduled_all / auto_ban_only / passive_recovery. `scheduled_round_robin`
// is a legacy CF spelling: reads still accept it, writes reject it.
const CHANNEL_TEST_MODES = new Set(['scheduled_all', 'auto_ban_only', 'passive_recovery']);
const LEGACY_CHANNEL_TEST_MODES = new Set([...CHANNEL_TEST_MODES, 'scheduled_round_robin']);
// Upstream global session modes are off/prefer/strict (empty = legacy default);
// rules additionally accept `inherit`. Old CF sticky/rotate rows stay readable.
const AFFINITY_SESSION_MODES = new Set(['', 'off', 'prefer', 'strict']);
const RULE_SESSION_MODES = new Set([...AFFINITY_SESSION_MODES, 'inherit']);
const LEGACY_SESSION_MODES = new Set([...RULE_SESSION_MODES, 'sticky', 'rotate']);
const AFFINITY_KEY_SOURCE_TYPES = new Set(['context_int', 'context_string', 'request_header', 'gjson']);

const DEFAULT_AFFINITY_RULES = [
  {
    rule_name: 'codex-cli-session',
    source: 'response_header',
    header_name: 'session_id',
    session_key: '',
    model_regex: '',
    path_regex: '',
    value_regex: '^sess_[A-Za-z0-9_-]{16,128}$',
    ttl_seconds: 3600,
    ttls: [{ ttl_seconds: 3600 }],
    include_header_in_request_key: false,
    include_model_in_request_key: false,
    include_group_in_request_key: false,
    param_override_template: [
      { key: 'session_id', value_from: 'affinity_value' },
      { path: 'header..session_id', value_from: 'affinity_value' },
    ],
  },
  {
    rule_name: 'claude-cli-session',
    source: 'response_header',
    header_name: 'x-claude-session-id',
    session_key: '',
    model_regex: '',
    path_regex: '',
    value_regex: '^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$',
    ttl_seconds: 3600,
    ttls: [{ ttl_seconds: 3600 }],
    include_header_in_request_key: false,
    include_model_in_request_key: false,
    include_group_in_request_key: false,
    param_override_template: [
      { path: 'header.metadata.user_id', value_from: 'affinity_value' },
    ],
  },
];

const CF_TO_UPSTREAM = Object.freeze({
  RetryTimes: 'RetryTimes',
  AutomaticRetryStatusCodes: 'AutomaticRetryStatusCodes',
  AutomaticDisableStatusCodes: 'AutomaticDisableStatusCodes',
  AutomaticDisableKeywords: 'AutomaticDisableKeywords',
  AutomaticDisableChannelEnabled: 'AutomaticDisableChannelEnabled',
  AutomaticEnableChannelEnabled: 'AutomaticEnableChannelEnabled',
  ChannelDisableThreshold: 'ChannelDisableThreshold',
  MonitorAutoTestChannelEnabled: 'monitor_setting.auto_test_channel_enabled',
  MonitorAutoTestChannelMinutes: 'monitor_setting.auto_test_channel_minutes',
  MonitorChannelTestMode: 'monitor_setting.channel_test_mode',
  MonitorChannelTestConcurrency: 'monitor_setting.channel_test_concurrency',
  ChannelAffinityEnabled: 'channel_affinity_setting.enabled',
  ChannelAffinitySessionMode: 'channel_affinity_setting.session_mode',
  ChannelAffinitySwitchOnSuccess: 'channel_affinity_setting.switch_on_success',
  ChannelAffinityKeepOnChannelDisabled: 'channel_affinity_setting.keep_on_channel_disabled',
  ChannelAffinityMaxEntries: 'channel_affinity_setting.max_entries',
  ChannelAffinityDefaultTTLs: 'channel_affinity_setting.default_ttl_seconds',
  ChannelAffinityRules: 'channel_affinity_setting.rules',
});
const UPSTREAM_TO_CF = Object.fromEntries(Object.entries(CF_TO_UPSTREAM).map(([a, b]) => [b, a]));

export function isRequestPolicyOption(key) {
  const k = String(key || '');
  if (REQUEST_POLICY_OPTION_KEYS.includes(k)) return true;
  // Upstream model.IsRequestPolicyOption also accepts the namespaced keys.
  return Object.prototype.hasOwnProperty.call(UPSTREAM_TO_CF, k);
}

export function requestPolicyDefaults() {
  const out = {};
  for (const cfKey of REQUEST_POLICY_OPTION_KEYS) {
    const upstreamKey = CF_TO_UPSTREAM[cfKey];
    out[cfKey] = OPTION_DEFAULTS[upstreamKey] ?? '';
  }
  // Go ConfigToMap renders these via json.Marshal; spell them out so the API
  // is stable even if the generated defaults table changes.
  out.MonitorAutoTestChannelEnabled = 'false';
  out.MonitorAutoTestChannelMinutes = '10';
  out.MonitorChannelTestMode = 'scheduled_all';
  out.MonitorChannelTestConcurrency = '1';
  out.ChannelAffinityEnabled = 'true';
  out.ChannelAffinitySessionMode = '""'; // Go json.Marshal("") === `""`
  out.ChannelAffinitySwitchOnSuccess = 'true';
  out.ChannelAffinityKeepOnChannelDisabled = 'false';
  out.ChannelAffinityMaxEntries = '100000';
  out.ChannelAffinityDefaultTTLs = '3600';
  out.ChannelAffinityRules = JSON.stringify(DEFAULT_AFFINITY_RULES);
  return out;
}

function parseBool(raw, label) {
  if (typeof raw === 'boolean') return raw;
  const s = optionValueToString(raw).trim().toLowerCase();
  if (s === 'true' || s === '1') return true;
  if (s === 'false' || s === '0') return false;
  throw new Error(`${label} must be a boolean`);
}

function parseNonNegInt(raw, label, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!/^-?\d+$/.test(optionValueToString(raw).trim())) throw new Error(`${label} must be an integer`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${label} must be between ${min} and ${max}`);
  return n;
}

export function parseStatusCodeRanges(input) {
  const text = optionValueToString(input).trim().replace(/，/g, ',');
  if (!text) return [];
  const out = [];
  for (const seg of text.split(',')) {
    const token = seg.replace(/\s/g, '');
    if (!token) continue;
    const m = /^(\d{3})(?:-(\d{3}))?$/.exec(token);
    if (!m) throw new Error(`invalid http status code rules: ${token}`);
    const start = Number(m[1]);
    const end = m[2] === undefined ? start : Number(m[2]);
    if (start < 100 || start > 599 || end < 100 || end > 599 || end < start) {
      throw new Error(`invalid http status code rules: ${token}`);
    }
    out.push({ start, end });
  }
  out.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const r of out) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end + 1) last.end = Math.max(last.end, r.end);
    else merged.push({ ...r });
  }
  return merged;
}

function parseJSON(raw, label) {
  try { return typeof raw === 'string' ? JSON.parse(raw) : raw; }
  catch { throw new Error(`${label} must be valid JSON`); }
}

function validateAffinityRules(raw, { strictSessionMode = false } = {}) {
  const rules = parseJSON(raw, 'ChannelAffinityRules');
  if (!Array.isArray(rules)) throw new Error('ChannelAffinityRules must be a JSON array');
  const seen = new Set();
  const normalized = [];
  for (const original of rules) {
    const rule = original && typeof original === 'object' && !Array.isArray(original) ? { ...original } : null;
    if (!rule) throw new Error('each affinity rule must be an object');
    // Upstream spells the rule key `name`; GAP-038 used `rule_name`. Accept
    // both but persist one canonical spelling.
    if (!rule.rule_name && rule.name) rule.rule_name = rule.name;
    const name = String(rule.rule_name || '').trim();
    if (!name || seen.has(name)) throw new Error('affinity rule_name must be non-empty and unique');
    seen.add(name);
    rule.rule_name = name;
    if (!AFFINITY_RULE_MODES.has(rule.source || '') && rule.source !== undefined && rule.source !== '') {
      throw new Error(`unsupported affinity rule source: ${rule.source}`);
    }
    if (rule.source === undefined || rule.source === '') rule.source = 'gjson';
    if (rule.channel_id !== undefined && rule.channel_id !== null && rule.channel_id !== '') {
      parseNonNegInt(rule.channel_id, `${name}.channel_id`, { min: 1 });
    }
    if (rule.group !== undefined && typeof rule.group !== 'string') throw new Error(`${name}.group must be a string`);
    if (rule.user_id !== undefined && rule.user_id !== null && rule.user_id !== '') {
      parseNonNegInt(rule.user_id, `${name}.user_id`, { min: 1 });
    }
    if (rule.user_ids !== undefined) {
      if (!Array.isArray(rule.user_ids)) throw new Error(`${name}.user_ids must be an array`);
      for (const id of rule.user_ids) parseNonNegInt(id, `${name}.user_ids`, { min: 1 });
    }
    if (rule.session_mode !== undefined) {
      const allowed = strictSessionMode ? RULE_SESSION_MODES : LEGACY_SESSION_MODES;
      if (!allowed.has(String(rule.session_mode))) {
        throw new Error(`invalid affinity session mode: ${rule.session_mode}`);
      }
    }
    if (rule.key_sources !== undefined) {
      if (!Array.isArray(rule.key_sources)) throw new Error(`${name}.key_sources must be an array`);
      for (const source of rule.key_sources) {
        if (!source || typeof source !== 'object') throw new Error(`${name}.key_sources entries must be objects`);
        if (!AFFINITY_KEY_SOURCE_TYPES.has(source.type)) throw new Error(`unsupported affinity key source: ${source.type}`);
      }
    }
    if (rule.ttl_seconds !== undefined) parseNonNegInt(rule.ttl_seconds, `${name}.ttl_seconds`);
    if (rule.ttls !== undefined) {
      if (!Array.isArray(rule.ttls)) throw new Error(`${name}.ttls must be an array`);
      for (const entry of rule.ttls) {
        if (!entry || typeof entry !== 'object') throw new Error(`${name}.ttls entries must be objects`);
        parseNonNegInt(entry.ttl_seconds ?? 0, `${name}.ttls.ttl_seconds`);
      }
    }
    for (const field of ['model_regex', 'path_regex', 'value_regex']) {
      const patterns = Array.isArray(rule[field]) ? rule[field] : [rule[field]];
      for (const pattern of patterns) {
        if (pattern) { try { new RegExp(pattern); } catch { throw new Error(`invalid ${field} for ${name}`); } }
      }
    }
    for (const field of [
      'include_header_in_request_key', 'include_model_in_request_key', 'include_group_in_request_key',
      'include_rule_name', 'include_model_name', 'include_using_group',
    ]) {
      if (rule[field] !== undefined && typeof rule[field] !== 'boolean') throw new Error(`${name}.${field} must be a boolean`);
    }
    if (rule.param_override_template !== undefined) {
      if (!Array.isArray(rule.param_override_template)) throw new Error(`${name}.param_override_template must be an array`);
    }
    normalized.push(rule);
  }
  return normalized;
}

// Compiled policy snapshot. Equivalent to model.GetRequestPolicy() and the
// package-level getters used by relay/channel code upstream.
export function buildRequestPolicy(effectiveOptions) {
  const raw = { ...requestPolicyDefaults() };
  for (const cfKey of REQUEST_POLICY_OPTION_KEYS) {
    const upstreamKey = CF_TO_UPSTREAM[cfKey];
    if (Object.prototype.hasOwnProperty.call(effectiveOptions || {}, upstreamKey)) {
      raw[cfKey] = optionValueToString(effectiveOptions[upstreamKey]);
    }
    if (Object.prototype.hasOwnProperty.call(effectiveOptions || {}, cfKey)) {
      raw[cfKey] = optionValueToString(effectiveOptions[cfKey]);
    }
  }
  let rules = [];
  try { rules = validateAffinityRules(raw.ChannelAffinityRules); }
  catch (e) { return { ok: false, error: e.message }; }
  try {
    parseStatusCodeRanges(raw.AutomaticRetryStatusCodes);
    parseStatusCodeRanges(raw.AutomaticDisableStatusCodes);
    const globalSessionMode = raw.ChannelAffinitySessionMode === '""' ? '' : raw.ChannelAffinitySessionMode;
    if (!LEGACY_SESSION_MODES.has(globalSessionMode)) throw new Error('invalid global session mode');
    if (!LEGACY_CHANNEL_TEST_MODES.has(raw.MonitorChannelTestMode)) throw new Error('invalid channel test mode');
    return {
      ok: true,
      // GET /api/option/request_policy and /api/option/ expose the upstream
      // key names; `cfOptions` keeps the short names for internal callers.
      options: toUpstreamOptionValues(raw),
      cfOptions: raw,
      retryTimes: parseNonNegInt(raw.RetryTimes, 'RetryTimes'),
      automaticRetryStatusCodes: parseStatusCodeRanges(raw.AutomaticRetryStatusCodes),
      disableByKeyword: optionValueToString(raw.AutomaticDisableKeywords).split('\n'),
      disableByStatusCode: parseStatusCodeRanges(raw.AutomaticDisableStatusCodes),
      automaticDisableChannel: parseBool(raw.AutomaticDisableChannelEnabled, 'AutomaticDisableChannelEnabled'),
      automaticEnableChannel: parseBool(raw.AutomaticEnableChannelEnabled, 'AutomaticEnableChannelEnabled'),
      channelDisableThreshold: Number(raw.ChannelDisableThreshold),
      affinity: {
        enabled: parseBool(raw.ChannelAffinityEnabled, 'ChannelAffinityEnabled'),
        sessionMode: globalSessionMode,
        switchOnSuccess: parseBool(raw.ChannelAffinitySwitchOnSuccess, 'ChannelAffinitySwitchOnSuccess'),
        keepOnChannelDisabled: parseBool(raw.ChannelAffinityKeepOnChannelDisabled, 'ChannelAffinityKeepOnChannelDisabled'),
        maxEntries: parseNonNegInt(raw.ChannelAffinityMaxEntries, 'ChannelAffinityMaxEntries', { min: 1 }),
        defaultTTLs: parseNonNegInt(raw.ChannelAffinityDefaultTTLs, 'ChannelAffinityDefaultTTLs', { min: 1 }),
        rules,
      },
      monitor: {
        autoTestChannelEnabled: parseBool(raw.MonitorAutoTestChannelEnabled, 'MonitorAutoTestChannelEnabled'),
        autoTestChannelMinutes: parseNonNegInt(raw.MonitorAutoTestChannelMinutes, 'MonitorAutoTestChannelMinutes', { min: 1 }),
        channelTestMode: raw.MonitorChannelTestMode,
        channelTestConcurrency: parseNonNegInt(raw.MonitorChannelTestConcurrency, 'MonitorChannelTestConcurrency', { min: 1, max: 32 }),
      },
      };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// Validate a PATCH body before persisting. Request-policy keys use their CF
// names; upstream namespaced aliases are accepted as well.
export function validateRequestPolicyPatch(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'invalid request policy body' };
  const options = input.options;
  if (!options || typeof options !== 'object' || Array.isArray(options)) return { ok: false, error: 'options must be an object' };
  const values = {};
  for (const [key, raw] of Object.entries(options)) {
    if (!isRequestPolicyOption(key)) return { ok: false, error: `unsupported request policy option: ${key}` };
    values[UPSTREAM_TO_CF[key] || key] = optionValueToString(raw);
  }
  const candidate = { ...requestPolicyDefaults(), ...values };
  // Validate through the same compiler as GET. The compiler reads upstream
  // names, so translate the candidate for it.
  const compiled = buildRequestPolicy(Object.fromEntries(Object.entries(candidate).map(([k, v]) => [CF_TO_UPSTREAM[k], v])));
  if (!compiled.ok) return { ok: false, error: compiled.error };
  if (values.ChannelAffinityRules !== undefined) {
    // Writes follow upstream: a rule may only use '', inherit, off, prefer or
    // strict; the legacy sticky/rotate aliases are read-only.
    try {
      values.ChannelAffinityRules = validateAffinityRules(values.ChannelAffinityRules, { strictSessionMode: true });
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }
  if (values.MonitorChannelTestMode !== undefined && !CHANNEL_TEST_MODES.has(values.MonitorChannelTestMode)) {
    return { ok: false, error: 'invalid monitor channel test mode' };
  }
  if (values.ChannelAffinitySessionMode !== undefined) {
    const m = values.ChannelAffinitySessionMode === '""' ? '' : values.ChannelAffinitySessionMode;
    if (!AFFINITY_SESSION_MODES.has(m)) return { ok: false, error: 'invalid channel affinity session mode' };
  }
  return { ok: true, values };
}

export function requestPolicyResponse(policy) {
  return { success: true, data: { options: policy.options } };
}

// The compiled snapshot uses short CF names; the option table and GET /api/option/
// use the upstream names. Translate in both directions.
export function toUpstreamOptionValues(values) {
  const out = {};
  for (const [key, value] of Object.entries(values || {})) {
    out[CF_TO_UPSTREAM[key] || key] = optionValueToString(value);
  }
  return out;
}

export function requestPolicyOptionRows(options) {
  const rows = [];
  for (const upstreamKey of Object.values(CF_TO_UPSTREAM)) {
    if (Object.prototype.hasOwnProperty.call(options || {}, upstreamKey)) {
      rows.push({ key: upstreamKey, value: optionValueToString(options[upstreamKey]) });
    }
  }
  return rows;
}
