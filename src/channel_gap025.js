// GAP-025 · Channel model parity (upstream model/channel.go @185e1e5).
//
// Upstream Channel carries a handful of routing/accounting fields this Worker's
// `channels` table did not have. This module is the single pure-JS place that
// declares their D1 columns, validates/normalises admin writes, projects a row
// into the admin view, and increments the per-channel spend counter. Callers
// pass a D1 binding in (no env imports), so all of it is unit-testable.
//
// Classification comes from upstream controller/channel_authz.go:
//   tag / auto_ban / status_code_mapping / other_info / channel_info are
//   non-sensitive but admin-writable; setting / settings / other /
//   param_override / header_override / openai_organization are sensitive
//   (admin-only, already gated by handleChannel's role>=10 check);
//   used_quota / test_time (like balance/response_time) are server-managed and
//   are therefore READ-ONLY in CHANNEL_UPDATABLE.
//
// `setting`, `settings` and `other` follow the upstream dto.ChannelSettings
// validation rules. The richer GAP-005 validator (src/channel_setting.js) is
// still uncommitted in this shared workspace, so this module stays
// self-contained: a checkpoint push must not depend on another session's
// untracked file. The rules here are a strict subset and are compatible with
// that module's serialisation.

// Column declarations shared by schema.sql and scripts/migrate.py. The order
// follows the GAP-025 queue: tag/setting first, auto_ban/status_code_mapping
// second, then the remaining fields. Every default is non-null so legacy rows
// stay readable without a data rewrite.
export const CHANNEL_EXTRA_COLUMNS = Object.freeze({
  tag: { ddl: "tag TEXT NOT NULL DEFAULT ''", default: '' },
  setting: { ddl: "setting TEXT NOT NULL DEFAULT '{}'", default: '{}' },
  settings: { ddl: "settings TEXT NOT NULL DEFAULT '{}'", default: '{}' },
  other: { ddl: "other TEXT NOT NULL DEFAULT ''", default: '' },
  auto_ban: { ddl: 'auto_ban INTEGER NOT NULL DEFAULT 1', default: 1 },
  status_code_mapping: { ddl: "status_code_mapping TEXT NOT NULL DEFAULT ''", default: '' },
  param_override: { ddl: "param_override TEXT NOT NULL DEFAULT ''", default: '' },
  header_override: { ddl: "header_override TEXT NOT NULL DEFAULT ''", default: '' },
  other_info: { ddl: "other_info TEXT NOT NULL DEFAULT ''", default: '' },
  channel_info: { ddl: "channel_info TEXT NOT NULL DEFAULT '{}'", default: '{}' },
  used_quota: { ddl: 'used_quota INTEGER NOT NULL DEFAULT 0', default: 0 },
  openai_organization: { ddl: "openai_organization TEXT NOT NULL DEFAULT ''", default: '' },
  test_time: { ddl: 'test_time INTEGER NOT NULL DEFAULT 0', default: 0 },
});

// Admin-writable subset. used_quota and test_time are intentionally absent:
// upstream clears them from PatchChannel even for a ChannelSensitiveWrite.
export const CHANNEL_EXTRA_UPDATABLE = Object.freeze([
  'tag', 'setting', 'settings', 'other',
  'auto_ban', 'status_code_mapping',
  'param_override', 'header_override', 'other_info', 'channel_info',
  'openai_organization',
]);

export const CHANNEL_EXTRA_READ_ONLY = Object.freeze(['used_quota', 'test_time']);

const MAX_TAG = 128;
const MAX_ORG = 255;
const MAX_STATUS_MAPPING = 1024; // upstream: varchar(1024)
const MAX_JSON = 8192;

function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

// Parse a stored JSON object column. Empty/NULL/NULL-like values are `{}`;
// malformed rows are reported through `{ valid: false }` instead of throwing so
// an old or hand-edited row cannot break the admin list.
export function parseJsonObjectColumn(raw, column = 'value') {
  if (raw === undefined || raw === null || raw === '') return { value: {}, valid: true, error: null };
  if (isObj(raw)) return { value: { ...raw }, valid: true, error: null };
  if (typeof raw !== 'string') return { value: {}, valid: false, error: `${column} must be a JSON object` };
  const text = raw.trim();
  if (!text) return { value: {}, valid: true, error: null };
  // Upstream `other` is a legacy free-form string (Azure api-version, Vertex
  // region, ...). Keep the bare form under `value` as channel_setting.js does.
  if (column === 'other' && !text.startsWith('{')) return { value: { value: text }, valid: true, error: null };
  try {
    const parsed = JSON.parse(text);
    if (isObj(parsed)) return { value: parsed, valid: true, error: null };
  } catch { /* reported below */ }
  return { value: {}, valid: false, error: `${column} is not a valid JSON object` };
}

function jsonColumn(value, column, { max = MAX_JSON, allowEmpty = true } = {}) {
  if (value === undefined || value === null || (allowEmpty && value === '')) {
    return { text: '', error: null };
  }
  const parsed = parseJsonObjectColumn(value, column);
  if (!parsed.valid) return { text: '', error: parsed.error };
  if (!Object.keys(parsed.value).length && !allowEmpty) {
    return { text: '', error: `${column} must be a JSON object` };
  }
  const text = JSON.stringify(parsed.value);
  if (text.length > max) return { text: '', error: `${column} exceeds ${max} characters` };
  return { text, error: null };
}

function statusCodeMapping(value) {
  if (value === undefined || value === null || value === '') return { text: '', error: null };
  const parsed = parseJsonObjectColumn(value, 'status_code_mapping');
  if (!parsed.valid) return { text: '', error: parsed.error };
  for (const [from, to] of Object.entries(parsed.value)) {
    if (!/^\d{3}$/.test(from)) return { text: '', error: 'status_code_mapping keys must be 3-digit HTTP codes' };
    // Upstream service.parseStatusCodeMappingValue accepts a numeric string or
    // a JSON number; anything else is ignored at relay time. Reject it here so
    // the admin gets a useful 400 instead of a silently dead mapping.
    const n = typeof to === 'string' && /^\d{3}$/.test(to) ? Number(to) : to;
    if (!Number.isInteger(n) || n < 100 || n > 599) {
      return { text: '', error: 'status_code_mapping values must be HTTP status codes' };
    }
  }
  const text = JSON.stringify(parsed.value);
  return text.length > MAX_STATUS_MAPPING
    ? { text: '', error: `status_code_mapping exceeds ${MAX_STATUS_MAPPING} characters` }
    : { text, error: null };
}

// The subset of upstream dto.ChannelSettings validation that can be checked
// without channel-type plugins. Unknown keys are accepted (upstream tolerates
// them) and are stored verbatim.
const SETTING_HTTP_PROTOCOLS = new Set(['auto', 'http1', 'http2']);
const SETTING_BOOLS = new Set(['force_format', 'thinking_to_content', 'pass_through_body_enabled',
  'responses_websocket_enabled', 'system_prompt_override', 'tls_insecure_skip_verify']);

function validateSettingColumns({ setting, settings, other }) {
  const errors = [];
  const columns = { setting, settings, other };
  const values = {};
  for (const [column, raw] of Object.entries(columns)) {
    const parsed = parseJsonObjectColumn(raw, column);
    if (!parsed.valid) errors.push(parsed.error);
    values[column] = parsed.value;
  }
  for (const key of ['proxy', 'system_prompt', 'http_protocol', 'task_plugin_key']) {
    if (values.setting[key] !== undefined && typeof values.setting[key] !== 'string') {
      errors.push(`${key} must be a string`);
    }
  }
  if (values.setting.proxy) {
    try {
      const u = new URL(String(values.setting.proxy));
      if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(u.protocol) || !u.hostname) {
        errors.push('proxy is not a valid http(s)/socks5 URL');
      }
    } catch { errors.push('proxy is not a valid http(s)/socks5 URL'); }
  }
  if (values.setting.http_protocol !== undefined
    && !SETTING_HTTP_PROTOCOLS.has(String(values.setting.http_protocol))) {
    errors.push('http_protocol must be one of auto, http1, http2');
  }
  for (const key of SETTING_BOOLS) {
    if (values.setting[key] !== undefined && typeof values.setting[key] !== 'boolean') {
      errors.push(`${key} must be a boolean`);
    }
  }
  if (values.settings.vertex_key_type !== undefined
    && !['json', 'api_key'].includes(String(values.settings.vertex_key_type))) {
    errors.push('vertex_key_type must be json or api_key');
  }
  if (values.settings.aws_key_type !== undefined
    && !['ak_sk', 'api_key'].includes(String(values.settings.aws_key_type))) {
    errors.push('aws_key_type must be ak_sk or api_key');
  }
  return { valid: errors.length === 0, errors, values };
}

function serialiseSettingColumn(value, column) {
  if (value === null || value === undefined) return column === 'other' ? '' : '{}';
  if (typeof value === 'string') {
    if (column === 'other' && !value.trim().startsWith('{')) return value.trim();
    return JSON.stringify(parseJsonObjectColumn(value, column).value);
  }
  return JSON.stringify(value);
}

function maskProxy(raw) {
  if (!raw) return raw;
  try {
    const u = new URL(String(raw));
    if (u.username || u.password) {
      u.username = u.username ? '***' : '';
      u.password = u.password ? '***' : '';
      return u.toString();
    }
  } catch { return '***'; }
  return raw;
}

function normaliseAutoBan(value) {
  if (value === undefined || value === null || value === '') return { value: 1, error: null };
  if (typeof value === 'boolean') return { value: value ? 1 : 0, error: null };
  if (value === 0 || value === 1 || value === '0' || value === '1') {
    return { value: Number(value), error: null };
  }
  return { value: 0, error: 'auto_ban must be a boolean or 0/1' };
}

// Validate + serialise the GAP-025 fields of one admin write. Returns the same
// shape as index.js's existing normalizeChannel: {value} or {error}.
// `partial` (PUT/PATCH) leaves unspecified columns out of the patch.
export function normalizeChannelExtras(body = {}, { partial = false } = {}) {
  if (!isObj(body)) return { error: '无效的渠道参数' };
  const out = {};

  // 1. tag / setting (the GAP-005 and GAP-006 dependencies).
  if (body.tag !== undefined || !partial) {
    const tag = body.tag === null || body.tag === undefined ? '' : String(body.tag).trim();
    if (tag.length > MAX_TAG) return { error: `tag exceeds ${MAX_TAG} characters` };
    out.tag = tag;
  }
  const settingColumns = ['setting', 'settings', 'other'];
  if (settingColumns.some((c) => body[c] !== undefined) || !partial) {
    const source = {
      setting: body.setting === undefined ? '{}' : body.setting,
      settings: body.settings === undefined ? '{}' : body.settings,
      other: body.other === undefined ? '' : body.other,
      type: body.type,
    };
    const check = validateSettingColumns(source);
    if (!check.valid) return { error: check.errors.join('; ') };
    for (const column of settingColumns) {
      if (partial && body[column] === undefined) continue;
      out[column] = serialiseSettingColumn(source[column], column);
    }
  }

  // 2. auto_ban / status_code_mapping.
  if (body.auto_ban !== undefined || !partial) {
    const ban = normaliseAutoBan(body.auto_ban);
    if (ban.error) return { error: ban.error };
    out.auto_ban = ban.value;
  }
  if (body.status_code_mapping !== undefined || !partial) {
    const r = statusCodeMapping(body.status_code_mapping);
    if (r.error) return { error: r.error };
    out.status_code_mapping = r.text;
  }

  // 3. the rest. used_quota / test_time are server-managed: an admin payload
  // carrying them is ignored, exactly like upstream clearChannelReadOnlyFields.
  if (body.param_override !== undefined || !partial) {
    const r = jsonColumn(body.param_override, 'param_override');
    if (r.error) return { error: r.error };
    out.param_override = r.text;
  }
  if (body.header_override !== undefined || !partial) {
    const r = jsonColumn(body.header_override, 'header_override');
    if (r.error) return { error: r.error };
    out.header_override = r.text;
  }
  if (body.other_info !== undefined || !partial) {
    const r = jsonColumn(body.other_info, 'other_info');
    if (r.error) return { error: r.error };
    out.other_info = r.text;
  }
  if (body.channel_info !== undefined || !partial) {
    const r = jsonColumn(body.channel_info, 'channel_info', { max: MAX_JSON * 2 });
    if (r.error) return { error: r.error };
    out.channel_info = r.text || '{}';
  }
  if (body.openai_organization !== undefined || !partial) {
    const org = body.openai_organization === null || body.openai_organization === undefined
      ? '' : String(body.openai_organization).trim();
    if (org.length > MAX_ORG) return { error: `openai_organization exceeds ${MAX_ORG} characters` };
    out.openai_organization = org;
  }
  return { value: out };
}

// Admin API view of the new columns. JSON columns are returned as objects and
// proxy credentials embedded in `setting` are masked by channel_setting.js.
export function channelExtraView(row = {}) {
  const view = {};
  view.tag = String(row.tag ?? '');
  for (const column of ['setting', 'settings', 'other']) {
    view[column] = row[column] === undefined ? CHANNEL_EXTRA_COLUMNS[column].default : row[column];
  }
  // Same masking contract as upstream's admin view: never return a proxy
  // password to the console (and never put one in an audit detail).
  const setting = parseJsonObjectColumn(view.setting, 'setting').value;
  if (typeof setting.proxy === 'string' && setting.proxy) {
    view.setting = { ...setting, proxy: maskProxy(setting.proxy) };
  }
  for (const column of ['status_code_mapping', 'param_override', 'header_override', 'other_info']) {
    view[column] = parseJsonObjectColumn(row[column], column).value;
  }
  view.auto_ban = row.auto_ban === undefined || row.auto_ban === null
    ? 1 : (Number(row.auto_ban) === 1 ? 1 : 0);
  view.used_quota = Math.max(0, Math.trunc(Number(row.used_quota) || 0));
  view.openai_organization = String(row.openai_organization ?? '');
  view.test_time = Math.max(0, Math.trunc(Number(row.test_time) || 0));
  return view;
}

// Upstream ChannelInfo shape. Old rows store the pool in the flat
// multi_key_* columns; new rows may carry the upstream JSON object. The stored
// object wins so an admin edit is never silently replaced by the projection.
export function channelInfoFromRow(row = {}, pool = null) {
  const stored = parseJsonObjectColumn(row.channel_info, 'channel_info');
  if (stored.valid && Object.keys(stored.value).length) return stored.value;
  const statusList = {};
  const disabledReason = {};
  const disabledTime = {};
  const map = pool?.statusMap || {};
  for (const [index, entry] of Object.entries(map)) {
    const status = Number(isObj(entry) ? entry.status : entry);
    if (!Number.isFinite(status) || status === 1) continue;
    statusList[index] = status;
    if (isObj(entry) && entry.reason) disabledReason[index] = String(entry.reason).slice(0, 200);
    if (isObj(entry) && entry.time) disabledTime[index] = Math.trunc(Number(entry.time) || 0);
  }
  return {
    is_multi_key: Boolean(pool?.isMulti),
    multi_key_size: Number(pool?.count) || 0,
    multi_key_status_list: statusList,
    multi_key_disabled_reason: disabledReason,
    multi_key_disabled_time: disabledTime,
    multi_key_polling_index: Number(pool?.pollingIndex ?? row.multi_key_polling_index) || 0,
    multi_key_mode: String(pool?.mode ?? row.multi_key_mode ?? 'random'),
  };
}

// Shared used_quota accumulator (upstream model.updateChannelUsedQuota uses
// `gorm.Expr("used_quota + ?")`). Returns true when the row was updated; a
// pre-migration database without the column is tolerated so the violation-fee
// charge is never lost because a secondary counter failed. Set quiet=false to
// surface SQL errors to callers that want to fail closed.
export async function addChannelUsedQuota(DB, id, delta, { quiet = true } = {}) {
  const amount = Math.trunc(Number(delta));
  const channelId = Math.trunc(Number(id));
  if (!DB || !Number.isFinite(amount) || amount <= 0 || !Number.isFinite(channelId) || channelId <= 0) {
    if (!quiet) throw new TypeError('invalid channel quota increment');
    return false;
  }
  try {
    // Keep the statement identical to upstream (no updated_at): pre-migration
    // tables may only have `id` and `used_quota`, and a quota tick is not an
    // admin config change that should reorder listings.
    const r = await DB.prepare(
      'UPDATE channels SET used_quota = used_quota + ? WHERE id = ?'
    ).bind(amount, channelId).run();
    return (r?.meta?.changes ?? 0) > 0;
  } catch (e) {
    if (!quiet) throw e;
    return false;
  }
}
