// channel_setting.js — per-channel options (GAP-025, the part GAP-005 needs).
//
// Upstream keeps channel-level extras in two nullable TEXT columns
// (model/channel.go):
//
//   setting         dto.ChannelSettings       — proxy, http_protocol,
//                                               ollama_openai_chat, ...
//   settings        dto.ChannelOtherSettings  — azure_responses_version,
//                                               vertex_*, aws_key_type, ...
//
// and a handful of fields upstream still reads from `other` directly
// (middleware/distributor.go: Azure api-version, Vertex region, Gemini version,
// Xunfei api-version are the raw `channel.other` string).
//
// The D1 `channels` table here has `remark`/... but none of these columns yet,
// and `key` must never carry them. This module is the single place that
//   * declares the columns and defaults (schema + db whitelist wiring is left
//     to the integration step, which must not change adapter code afterwards),
//   * parses / validates / serialises the JSON objects admin writes,
//   * projects a channel row into the `options` object the native adapters in
//     src/channels/*.js already read (see channels/common.js optionsFromChannel),
//   * gives the channel list/detail API a masked view.
//
// Nothing here imports db.js or index.js; callers pass plain objects, so unit
// tests need no D1.

import {
  isObj,
  CHANNEL_TYPE_AZURE, CHANNEL_TYPE_OLLAMA, CHANNEL_TYPE_AWS, CHANNEL_TYPE_COHERE,
  CHANNEL_TYPE_VERTEX,
} from './channels/common.js';

// ---- columns ---------------------------------------------------------------

export const CHANNEL_SETTING_COLUMNS = Object.freeze({
  // `other`: upstream legacy free-form string. This build keeps it JSON
  // ({"v": ...}) or a bare string; both are read below.
  other: { sql: 'TEXT', ddl: "ALTER TABLE channels ADD COLUMN other TEXT NOT NULL DEFAULT ''" },
  // JSON object, upstream dto.ChannelSettings.
  setting: { sql: 'TEXT', ddl: "ALTER TABLE channels ADD COLUMN setting TEXT NOT NULL DEFAULT '{}'" },
  // JSON object, upstream dto.ChannelOtherSettings.
  settings: { sql: 'TEXT', ddl: "ALTER TABLE channels ADD COLUMN settings TEXT NOT NULL DEFAULT '{}'" },
});

// Columns an admin may write through PUT /api/channel. The integration step
// appends these names to db.js CHANNEL_UPDATABLE (and normaliseChannel to
// checkChannelSettingColumns()).
export const CHANNEL_SETTING_UPDATABLE = Object.freeze(['other', 'setting', 'settings']);

// The `value` key optionsFromChannel() puts a bare `other` string under.
const BARE_OTHER = 'value';

// ---- option name aliases ---------------------------------------------------
//
// The adapters read snake_case first; the UI and older configs also use a few
// camelCase / upstream names. Map them so there is one canonical spelling.

const OPTION_ALIASES = Object.freeze({
  apiVersion: 'api_version',
  azureResponsesVersion: 'azure_responses_version',
  removeDots: 'remove_dots',
  authMode: 'auth_mode',
  aws_region: 'region',
  sessionToken: 'session_token',
  crossRegion: 'cross_region',
  modelFamily: 'model_family',
  anthropicBeta: 'anthropic_beta',
  vertexKeyType: 'vertex_key_type',
  vertexProjectID: 'project_id',
  projectId: 'project_id',
  // Upstream dto.ChannelOtherSettings names (relaykit/dto/channel_settings.go).
  vertex_key_type: 'vertex_key_type',
  vertex_project_id: 'project_id',
  aws_key_type: 'aws_key_type',
  aws_api_type: 'aws_api_type',
  ollama_openai_chat: 'ollama_openai_chat',
});

// Upstream ChannelSettings keys (snake and camel spellings) → ignored here.
// They are stored and returned as-is; only their validation matters.
const UPSTREAM_SETTING_KEYS = new Set([
  'task_plugin_key', 'force_format', 'thinking_to_content', 'proxy',
  'pass_through_body_enabled', 'responses_websocket_enabled', 'system_prompt',
  'system_prompt_override', 'task_extend_plugin_keys', 'http_protocol',
  'http2_connection_shards', 'tls_insecure_skip_verify', 'request_plugins',
  'taskPluginKey', 'forceFormat', 'thinkingToContent', 'proxy',
  'passThroughBodyEnabled', 'responsesWebSocketEnabled', 'systemPrompt',
  'systemPromptOverride', 'taskExtendPluginKeys', 'httpProtocol',
  'http2ConnectionShards', 'tlsInsecureSkipVerify', 'requestPlugins',
  'ollama_openai_chat',
]);

// Upstream ChannelOtherSettings keys this build knows about (stored, some used).
const UPSTREAM_OTHER_SETTING_KEYS = new Set([
  'azure_responses_version', 'vertex_key_type', 'vertex_project_id',
  'vertex_api_version', 'openrouter_enterprise', 'claude_beta_query',
  'allow_service_tier', 'allow_inference_geo', 'allow_speed',
  'allow_safety_identifier', 'disable_store', 'allow_include_obfuscation',
  'disable_task_polling_sleep', 'aws_key_type', 'aws_api_type',
  'upstream_model_update_check_enabled', 'upstream_model_update_auto_sync_enabled',
  'upstream_model_update_last_check_time', 'upstream_model_update_last_detected_models',
  'upstream_model_update_last_removed_models', 'upstream_model_update_ignored_models',
  'advanced_custom', 'ollama_openai_chat',
]);

// ---- parsing ---------------------------------------------------------------

// The bare-string `other` goes to the one option that channel type reads, as
// upstream middleware/distributor.go does (`c.Set("api_version", channel.Other)`).
function bareOtherTarget(type) {
  switch (Number(type)) {
    case CHANNEL_TYPE_AZURE: return 'api_version';
    case CHANNEL_TYPE_VERTEX: return 'region';
    case CHANNEL_TYPE_AWS: return 'region';
    default: return BARE_OTHER;
  }
}

// Parse one stored column. Returns { value, valid, error }:
//   value  a plain object (JSON), or { value: <string> } for a bare string
//   valid  false when a non-empty value could not be parsed
// Only `other` accepts the upstream bare-string form.
export function parseChannelSettingColumn(raw, column = 'setting') {
  if (raw === null || raw === undefined || raw === '') return { value: {}, valid: true, error: null };
  if (isObj(raw)) return { value: { ...raw }, valid: true, error: null };
  if (typeof raw !== 'string') {
    return { value: {}, valid: false, error: `${column} must be a JSON object or string` };
  }
  const text = raw.trim();
  if (!text) return { value: {}, valid: true, error: null };
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      if (isObj(parsed)) return { value: parsed, valid: true, error: null };
    } catch { /* reported below */ }
    return { value: {}, valid: false, error: `${column} is not a valid JSON object` };
  }
  if (column === 'other') return { value: { [BARE_OTHER]: text }, valid: true, error: null };
  // A bare string in setting/settings is something this build never writes.
  return { value: {}, valid: false, error: `${column} must be a JSON object` };
}

function canonicalise(src, out) {
  for (const [k, v] of Object.entries(src)) {
    if (v === undefined || v === null || v === '') continue;
    const name = OPTION_ALIASES[k] || k;
    if (out[name] === undefined) out[name] = v;
  }
  return out;
}

// Channel row → adapter options (same keys the native adapters read).
// Precedence: settings < setting < other's JSON keys; a bare `other` string
// becomes the type's primary option (Azure api_version / Bedrock·Vertex region).
export function channelOptions(channel) {
  if (!isObj(channel)) return {};
  // Layer order: settings (widest) < setting < other; later layers win.
  const out = {};
  for (const column of ['settings', 'setting', 'other']) {
    const { value } = parseChannelSettingColumn(channel[column], column);
    if (column === 'other' && typeof value[BARE_OTHER] === 'string') {
      // A bare `other` string is the type's primary option (upstream:
      // distributor.go c.Set("api_version"|"region", channel.Other)).
      out[bareOtherTarget(channel.type)] = value[BARE_OTHER];
      delete value[BARE_OTHER];
    }
    // Later layers overwrite earlier ones.
    for (const [k, v] of Object.entries(canonicalise(value, {}))) out[k] = v;
  }
  return out;
}

// Options keyed to the module that actually reads them (installGap005 uses it
// to pass `other`'s api_version to Azure but keep it away from Bedrock). Unknown
// keys go to every module: they are harmless and keeping them makes
// diagnostics complete.
const OWNED_OPTIONS = Object.freeze({
  azure: new Set(['api_version', 'azure_responses_version', 'remove_dots', 'auth_mode']),
  bedrock: new Set(['region', 'session_token', 'cross_region', 'model_family', 'anthropic_beta',
    'aws_key_type', 'aws_api_type']),
  cohere: new Set(),
  ollama: new Set(['ollama_openai_chat']),
  vertex: new Set(['region', 'project_id', 'vertex_key_type', 'anthropic_beta']),
});

export function optionsForAdapter(options, adapterId) {
  const owned = OWNED_OPTIONS[adapterId];
  if (!owned) return { ...(isObj(options) ? options : {}) };
  const out = {};
  for (const [k, v] of Object.entries(isObj(options) ? options : {})) {
    if (owned.has(k) || !isAnyKnownOption(k)) out[k] = v;
  }
  return out;
}

const ALL_OWNED = new Set(Object.values(OWNED_OPTIONS).flatMap((s) => [...s]));
function isAnyKnownOption(k) { return ALL_OWNED.has(k) || UPSTREAM_SETTING_KEYS.has(k) || UPSTREAM_OTHER_SETTING_KEYS.has(k); }

// ---- validation --------------------------------------------------------------

const HTTP_PROTOCOLS = new Set(['auto', 'http1', 'http2']);
const VERTEX_KEY_TYPES = new Set(['json', 'api_key']);
const AWS_KEY_TYPES = new Set(['ak_sk', 'api_key']);
const AWS_API_TYPES = new Set(['invoke_model', 'mantle']);
const REGION_RE = /^[a-z]{2}(?:-gov)?-[a-z]+-\d$/;
const AZURE_VERSION_RE = /^(v1|[A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;
const MAX_TEXT = 8192;

function str(v) { return typeof v === 'string' ? v : null; }

// Upstream common.ParseProxyURLStrict accepts empty, http(s), socks5(h).
export function parseProxyURL(raw) {
  if (raw === undefined || raw === null || raw === '') return { url: '', valid: true, error: null };
  const s = String(raw).trim();
  if (!s) return { url: '', valid: true, error: null };
  let u;
  try { u = new URL(s); } catch { return { url: '', valid: false, error: 'proxy is not a valid URL' }; }
  if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(u.protocol)) {
    return { url: '', valid: false, error: `proxy scheme "${u.protocol}" is not supported` };
  }
  if (!u.hostname) return { url: '', valid: false, error: 'proxy has no host' };
  if (u.username || u.password) return { url: s, valid: true, error: null };
  return { url: s, valid: true, error: null };
}

// Validate the three columns of one channel. Returns { valid, errors }.
// Unknown keys are allowed (upstream tolerates them); known keys are typed.
export function validateChannelSettings({ setting, settings, other, type } = {}) {
  const errors = [];
  const set = parseChannelSettingColumn(setting, 'setting');
  const oth = parseChannelSettingColumn(settings, 'settings');
  const othr = parseChannelSettingColumn(other, 'other');
  for (const p of [set, oth, othr]) if (!p.valid) errors.push(p.error);
  const s = set.value;
  const o = oth.value;

  for (const key of ['proxy', 'system_prompt', 'http_protocol', 'task_plugin_key']) {
    if (key in s && str(s[key]) === null) errors.push(`${key} must be a string`);
  }
  if (s.proxy !== undefined) {
    const r = parseProxyURL(s.proxy);
    if (!r.valid) errors.push(r.error);
  }
  if (s.http_protocol !== undefined && !HTTP_PROTOCOLS.has(String(s.http_protocol))) {
    errors.push('http_protocol must be one of auto, http1, http2');
  }
  if (s.http2_connection_shards !== undefined
    && !(Number.isInteger(s.http2_connection_shards) && s.http2_connection_shards >= 1 && s.http2_connection_shards <= 8)) {
    errors.push('http2_connection_shards must be an integer in 1..8');
  }
  for (const key of ['force_format', 'thinking_to_content', 'pass_through_body_enabled',
    'responses_websocket_enabled', 'system_prompt_override', 'tls_insecure_skip_verify']) {
    if (key in s && typeof s[key] !== 'boolean') errors.push(`${key} must be a boolean`);
  }

  if (o.vertex_key_type !== undefined && !VERTEX_KEY_TYPES.has(String(o.vertex_key_type))) {
    errors.push('vertex_key_type must be json or api_key');
  }
  if (o.aws_key_type !== undefined && !AWS_KEY_TYPES.has(String(o.aws_key_type))) {
    errors.push('aws_key_type must be ak_sk or api_key');
  }
  if (o.aws_api_type !== undefined && !AWS_API_TYPES.has(String(o.aws_api_type))) {
    errors.push('aws_api_type must be invoke_model or mantle');
  }
  if (o.azure_responses_version !== undefined
    && !(typeof o.azure_responses_version === 'string' && AZURE_VERSION_RE.test(o.azure_responses_version))) {
    errors.push('azure_responses_version is not a valid api-version');
  }

  // Type-specific extras, from any of the three columns via channelOptions.
  const opts = channelOptions({ type, setting: s, settings: o, other: othr.value });
  if (opts.api_version !== undefined && !(typeof opts.api_version === 'string' && AZURE_VERSION_RE.test(opts.api_version))) {
    errors.push('api_version is not a valid Azure api-version');
  }
  if (opts.region !== undefined && !(typeof opts.region === 'string' && REGION_RE.test(opts.region))) {
    errors.push('region is not a valid AWS region');
  }
  if (opts.project_id !== undefined && !(typeof opts.project_id === 'string' && /^[a-z0-9-]{6,30}$/.test(opts.project_id))) {
    errors.push('project_id is not a valid Google project id');
  }
  for (const key of Object.keys(opts)) {
    if (typeof opts[key] === 'string' && opts[key].length > MAX_TEXT) errors.push(`${key} is too long`);
  }
  return { valid: errors.length === 0, errors };
}

// ---- serialisation / API helpers --------------------------------------------

// Value to write into a column. Objects are JSON; `other` also accepts a
// bare string (stored as-is, like upstream). Throws on invalid input so the
// admin route returns 400 instead of persisting an unreadable row.
export function serialiseChannelSettingColumn(value, column = 'setting') {
  if (value === undefined) return undefined;
  if (value === null) return column === 'other' ? '' : '{}';
  if (typeof value === 'string') {
    // A bare string is valid only for `other`; setting/settings must parse.
    if (column === 'other') return value.trim();
    const parsed = parseChannelSettingColumn(value, column);
    if (!parsed.valid) throw new TypeError(parsed.error);
    return JSON.stringify(parsed.value);
  }
  if (!isObj(value)) throw new TypeError(`${column} must be a JSON object`);
  return JSON.stringify(value);
}

// Fill missing columns with their defaults; flag unreadable ones (mirrors
// db.normalizeChannel's job for the existing columns).
export function normalizeChannelSettingColumns(row) {
  if (!isObj(row)) return row;
  const out = { ...row };
  for (const column of CHANNEL_SETTING_UPDATABLE) {
    const parsed = parseChannelSettingColumn(row[column], column);
    if (row[column] === undefined || row[column] === null) {
      out[column] = parsed.value;
    } else {
      out[column] = parsed.value;
    }
    if (!parsed.valid) out.setting_error = `${column}: ${parsed.error}`;
  }
  return out;
}

const SECRET_SETTING_KEYS = new Set(['proxy']);

function maskProxy(s) {
  try {
    const u = new URL(s);
    if (u.username || u.password) {
      u.username = u.username ? '***' : '';
      u.password = u.password ? '***' : '';
      return u.toString();
    }
    return s;
  } catch { return '***'; }
}

// Channel detail for the admin API: parsed objects, proxy credentials masked.
export function channelSettingView(row) {
  const out = {};
  for (const column of CHANNEL_SETTING_UPDATABLE) {
    const parsed = normalizeChannelSettingColumns({ [column]: row?.[column] })[column];
    out[column] = parsed;
  }
  if (isObj(out.setting) && typeof out.setting.proxy === 'string' && out.setting.proxy) {
    out.setting = { ...out.setting, proxy: maskProxy(out.setting.proxy) };
  }
  return out;
}

// Merge an admin patch into the stored row: patch columns replace (or, with
// `merge: true`, shallow-merge into) the stored object. Returns the column
// strings to write, ready for CHANNEL_SETTING_UPDATABLE.
export function applyChannelSettingPatch(row, patch = {}, { merge = false } = {}) {
  const writes = {};
  for (const column of CHANNEL_SETTING_UPDATABLE) {
    if (patch[column] === undefined) continue;
    let value = patch[column];
    if (merge && typeof value === 'object' && value !== null && column !== 'other') {
      const current = parseChannelSettingColumn(row?.[column], column).value;
      value = { ...current, ...value };
    }
    writes[column] = serialiseChannelSettingColumn(value, column);
  }
  const check = validateChannelSettings({
    setting: writes.setting ?? row?.setting,
    settings: writes.settings ?? row?.settings,
    other: writes.other ?? row?.other,
    type: patch.type ?? row?.type,
  });
  return { writes, ...check };
}

export { SECRET_SETTING_KEYS, bareOtherTarget };
