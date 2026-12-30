// GAP-036 · 模型元数据（上游 model/model_meta.go、model/model_metadata_sync.go）
//
// 本模块是纯逻辑 + D1 CRUD，不含 HTTP/鉴权：路由在 model_admin_route.js 完成。
// 上游依赖 GORM 的 abilities 表与运行期缓存（RefreshPricing / BumpSyncTopic）；
// 本移植没有 abilities 表，路由候选直接从 channels.models 派生（与 db.js 的选择
// 口径一致），也没有跨节点缓存需要失效，因此不实现 RefreshPricing。
//
// 与上游一致的部分：
//   * 名称匹配规则 exact/prefix/contains/suffix 与优先级 exact→prefix→suffix→contains；
//   * status(0/1)、sync_official(0/1)、name_rule(0..3) 的取值校验；
//   * 软删除用 deleted_at，唯一索引只约束活动行；
//   * 删除可选“从渠道移除”（仅 exact 规则）与“移除定价”（仅 root，见路由）；
//   * square_state / configured_channel_count / bound_channels 等派生字段按
//     channels.models + 启用渠道计算，口径见 enrichRows 注释。
//
// 有意简化（写入报告）：
//   * supported_endpoints 取自身声明的 endpoints 数组；quota_types 为空
//     （上游由定价与适配器注册表派生，本移植无对应注册表）。
//   * 渠道 models 为空表示“所有模型”，无法枚举，故不参与 connections。

import { sha256Hex } from './sha256.js';
import * as abilityIndex from './ability_index.js';
import { invalidateChannels, kvFor } from './hotpath_cache.js';

export const NAME_RULE_EXACT = 0;
export const NAME_RULE_PREFIX = 1;
export const NAME_RULE_CONTAINS = 2;
export const NAME_RULE_SUFFIX = 3;

export const SQUARE_VISIBLE = 'visible';
export const SQUARE_UNAVAILABLE = 'unavailable';
export const SQUARE_HIDDEN = 'hidden';
export const SQUARE_PARTIAL = 'partial';

export const METADATA_SYNC_FIELDS = Object.freeze([
  'description', 'icon', 'tags', 'vendor', 'endpoints', 'name_rule', 'status',
]);

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

export function toInt(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

// 稳定的 JSON 序列化：对象键排序，保证同一记录得到同一哈希（等同于 Go 的
// 结构体字段顺序序列化；此处字段少且固定，排序即可复现版本号）。
export function stableStringify(value) {
  const norm = (v) => {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(norm);
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = norm(v[k]);
    return out;
  };
  return JSON.stringify(norm(value));
}

export function recordVersion(value) {
  return sha256Hex(stableStringify(value));
}

export function normalizeLookupValues(values) {
  const seen = new Set();
  const out = [];
  for (const raw of values || []) {
    const v = String(raw == null ? '' : raw).trim();
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

export function matchesName(meta, name) {
  const target = String(name == null ? '' : name);
  const base = String(meta && (meta.model_name ?? meta.modelName) || '');
  switch (toInt(meta && (meta.name_rule ?? meta.nameRule))) {
    case NAME_RULE_PREFIX: return target.startsWith(base);
    case NAME_RULE_SUFFIX: return target.endsWith(base);
    case NAME_RULE_CONTAINS: return target.includes(base);
    default: return target === base;
  }
}

export function parseStatusFilter(status) {
  const s = String(status == null ? '' : status).trim().toLowerCase();
  if (s === '' || s === 'all') return { ok: false, value: 0 };
  if (s === 'enabled' || s === '1') return { ok: true, value: 1 };
  if (s === 'disabled' || s === '0') return { ok: true, value: 0 };
  const n = Number(s);
  return Number.isFinite(n) ? { ok: true, value: Math.trunc(n) } : { ok: false, value: 0 };
}

export function parseSyncFilter(sync) {
  const s = String(sync == null ? '' : sync).trim().toLowerCase();
  if (s === '' || s === 'all') return { ok: false, value: 0 };
  if (s === 'yes' || s === '1') return { ok: true, value: 1 };
  if (s === 'no' || s === '0') return { ok: true, value: 0 };
  const n = Number(s);
  return Number.isFinite(n) ? { ok: true, value: Math.trunc(n) } : { ok: false, value: 0 };
}

// endpoints 允许“[]声明协议”或“{类型: 路径|{path,method}}”两种形态，拒绝任意标量。
export function validateEndpoints(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return { ok: true, value: '' };
  let parsed;
  try { parsed = JSON.parse(text); } catch (e) { return { ok: false, error: 'invalid endpoints: ' + e.message }; }
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (typeof item !== 'string' || !item.trim()) return { ok: false, error: 'endpoint types must be non-empty strings' };
    }
    return { ok: true, value: parsed };
  }
  if (parsed && typeof parsed === 'object') {
    for (const [key, val] of Object.entries(parsed)) {
      if (!String(key).trim()) return { ok: false, error: 'endpoint type is required' };
      if (typeof val === 'string') {
        if (!val.startsWith('/')) return { ok: false, error: 'endpoint paths must start with /' };
      } else if (val && typeof val === 'object') {
        const path = val.path;
        if (typeof path !== 'string' || !path.startsWith('/')) return { ok: false, error: 'endpoint paths must start with /' };
        if (val.method !== undefined && !HTTP_METHODS.has(String(val.method))) return { ok: false, error: 'invalid endpoint HTTP method' };
      } else {
        return { ok: false, error: 'endpoint configuration must be a path or object' };
      }
    }
    return { ok: true, value: parsed };
  }
  return { ok: false, error: 'endpoints must be a JSON object or array' };
}

export function validateMetadataValues(values) {
  const rule = toInt(values && values.name_rule);
  if (rule < NAME_RULE_EXACT || rule > NAME_RULE_SUFFIX) return { ok: false, error: 'invalid metadata matching rule' };
  const status = values && values.status === undefined ? 1 : toInt(values.status);
  if (status !== 0 && status !== 1) return { ok: false, error: 'invalid catalog visibility' };
  return validateEndpoints(values && values.endpoints);
}

export function modelView(row) {
  if (!row) return null;
  return {
    id: toInt(row.id),
    model_name: row.model_name || '',
    description: row.description || '',
    icon: row.icon || '',
    tags: row.tags || '',
    vendor_id: toInt(row.vendor_id),
    endpoints: row.endpoints || '',
    status: row.status === undefined ? 1 : toInt(row.status),
    sync_official: row.sync_official === undefined ? 1 : toInt(row.sync_official),
    name_rule: toInt(row.name_rule),
    created_time: toInt(row.created_time),
    updated_time: toInt(row.updated_time),
  };
}

// ---------- 渠道派生 ----------

function channelModelNames(channel) {
  return String((channel && channel.models) || '').split(',').map((s) => s.trim()).filter(Boolean);
}

// 全部渠道（含停用）声明的模型 → 渠道 id 列表；用于 configured_channel_count。
export function configuredFromChannels(channels) {
  const map = new Map();
  for (const channel of channels || []) {
    for (const name of channelModelNames(channel)) {
      if (!map.has(name)) map.set(name, []);
      map.get(name).push(toInt(channel.id));
    }
  }
  return map;
}

// 启用渠道（status=1）且在 models 中显式声明的路由，近似上游 abilities。
// models 为空的渠道表示“所有模型”，无法枚举，故不在 connections 中。
export function connectionsFromChannels(channels) {
  const out = [];
  for (const channel of channels || []) {
    if (toInt(channel.status) !== 1) continue;
    const group = String(channel.group_name || 'default');
    for (const name of channelModelNames(channel)) {
      out.push({
        model: name,
        channel_id: toInt(channel.id),
        channel_name: channel.name || '',
        channel_type: toInt(channel.type),
        group,
      });
    }
  }
  return out;
}

// 上游 resolveModelMetadata：exact 直接锁定；其余规则按 prefix→suffix→contains
// 依次填充未命中的名字。
export function resolveModelMetadata(records, names) {
  const resolved = new Map();
  for (const record of records || []) {
    if (toInt(record.name_rule) === NAME_RULE_EXACT) resolved.set(record.model_name, record);
  }
  for (const rule of [NAME_RULE_PREFIX, NAME_RULE_SUFFIX, NAME_RULE_CONTAINS]) {
    for (const record of records || []) {
      if (toInt(record.name_rule) !== rule) continue;
      for (const name of names) {
        if (!resolved.has(name) && matchesName(record, name)) resolved.set(name, record);
      }
    }
  }
  return resolved;
}

export function fillSquareStates(rows, allMetadata, configured, connections) {
  const nameSet = new Set(configured.keys());
  for (const row of rows || []) {
    if (row && toInt(row.name_rule) === NAME_RULE_EXACT) nameSet.add(row.model_name);
  }
  const names = [...nameSet];
  const resolved = resolveModelMetadata(allMetadata || [], names);
  const available = new Set((connections || []).map((c) => c.model));
  const states = new Map();
  for (const name of names) {
    const policy = resolved.get(name);
    if (policy && toInt(policy.status) !== 1) states.set(name, SQUARE_HIDDEN);
    else if (available.has(name)) states.set(name, SQUARE_VISIBLE);
    else states.set(name, SQUARE_UNAVAILABLE);
  }
  for (const row of rows || []) {
    if (!row) continue;
    if (toInt(row.name_rule) === NAME_RULE_EXACT) {
      row.square_state = states.get(row.model_name) || SQUARE_UNAVAILABLE;
      continue;
    }
    let total = 0; let visible = 0; let hidden = 0;
    for (const name of configured.keys()) {
      if (!matchesName(row, name)) continue;
      total += 1;
      const state = states.get(name);
      if (state === SQUARE_VISIBLE) visible += 1;
      else if (state === SQUARE_HIDDEN) hidden += 1;
    }
    let state = SQUARE_UNAVAILABLE;
    if (total === 0) { if (toInt(row.status) !== 1) state = SQUARE_HIDDEN; }
    else if (hidden === total) state = SQUARE_HIDDEN;
    else if (visible === total) state = SQUARE_VISIBLE;
    else if (visible > 0) state = SQUARE_PARTIAL;
    row.square_state = state;
  }
  return states;
}

// 补全派生字段。rows 为 modelView 形态（含 snake_case）。
export function enrichRows(rows, { channels = [], allMetadata = [] } = {}) {
  const configured = configuredFromChannels(channels);
  const connections = connectionsFromChannels(channels);
  for (const row of rows || []) {
    row.has_metadata = toInt(row.id) > 0;
    const ids = new Set();
    for (const [name, channelIds] of configured) {
      if (matchesName(row, name)) for (const id of channelIds) ids.add(id);
    }
    row.configured_channel_count = ids.size;
  }
  fillSquareStates(rows, allMetadata.length ? allMetadata : rows, configured, connections);
  for (const row of rows || []) {
    const channelsById = new Map();
    const groups = new Set();
    const names = new Set();
    for (const conn of connections) {
      if (!matchesName(row, conn.model)) continue;
      names.add(conn.model);
      groups.add(conn.group);
      channelsById.set(conn.channel_id, { name: conn.channel_name, type: conn.channel_type });
    }
    row.bound_channels = [...channelsById.entries()]
      .map(([id, v]) => ({ id, name: v.name, type: v.type }))
      .sort((a, b) => (a.name === b.name ? a.type - b.type : (a.name < b.name ? -1 : 1)));
    row.enable_groups = [...groups].sort();
    if (toInt(row.name_rule) !== NAME_RULE_EXACT) {
      row.matched_models = [...names].sort();
      row.matched_count = names.size;
    }
    let supported = [];
    try {
      const parsed = row.endpoints ? JSON.parse(row.endpoints) : null;
      if (Array.isArray(parsed)) supported = parsed.filter((x) => typeof x === 'string');
    } catch (e) { supported = []; }
    row.supported_endpoints = supported;
    row.quota_types = [];
  }
  return rows;
}

// 上游 GetMissingModels：启用渠道声明的模型里，没有元数据记录的名字。
export function missingNames(channelModelNamesList, metadataNames) {
  const wanted = normalizeLookupValues(channelModelNamesList);
  const have = new Set((metadataNames || []).map((n) => String(n)));
  return wanted.filter((name) => !have.has(name));
}

// ---------- D1 CRUD ----------

export async function listModels(DB, { keyword = '', vendor = '', status = '', syncOfficial = '', offset = 0, limit = 20 } = {}) {
  const where = ['deleted_at IS NULL'];
  const args = [];
  if (keyword) {
    const like = `%${keyword}%`;
    where.push('(model_name LIKE ? OR description LIKE ? OR tags LIKE ?)');
    args.push(like, like, like);
  }
  if (vendor) {
    const numeric = Number(vendor);
    if (Number.isFinite(numeric) && String(vendor).trim() !== '' && /^\d+$/.test(String(vendor).trim())) {
      where.push('vendor_id = ?'); args.push(Math.trunc(numeric));
    } else {
      where.push('vendor_id IN (SELECT id FROM vendors WHERE deleted_at IS NULL AND name LIKE ?)');
      args.push(`%${vendor}%`);
    }
  }
  const st = parseStatusFilter(status);
  if (st.ok) { where.push('status = ?'); args.push(st.value); }
  const sy = parseSyncFilter(syncOfficial);
  if (sy.ok) { where.push('sync_official = ?'); args.push(sy.value); }
  const clause = where.join(' AND ');
  const totalRow = await DB.prepare(`SELECT COUNT(*) AS n FROM model_metadata WHERE ${clause}`).bind(...args).first();
  const total = toInt(totalRow && totalRow.n);
  const lim = limit < 0 ? -1 : Math.max(0, toInt(limit));
  const off = Math.max(0, toInt(offset));
  const pageSql = `SELECT * FROM model_metadata WHERE ${clause} ORDER BY id DESC`
    + (lim >= 0 ? ` LIMIT ${lim} OFFSET ${off}` : '');
  const rows = await DB.prepare(pageSql).bind(...args).all();
  return { items: (rows.results || []).map(modelView), total };
}

export async function getModel(DB, id) {
  const row = await DB.prepare('SELECT * FROM model_metadata WHERE id = ? AND deleted_at IS NULL').bind(toInt(id)).first();
  return modelView(row);
}

export async function isModelNameDuplicated(DB, id, name) {
  const row = await DB.prepare('SELECT COUNT(*) AS n FROM model_metadata WHERE model_name = ? AND id <> ? AND deleted_at IS NULL')
    .bind(String(name), toInt(id)).first();
  return toInt(row && row.n) > 0;
}

async function ensureVendor(DB, vendorId) {
  const id = toInt(vendorId);
  if (id === 0) return { ok: true };
  if (id < 0) return { ok: false, error: 'select a saved vendor' };
  const row = await DB.prepare('SELECT COUNT(*) AS n FROM vendors WHERE id = ? AND deleted_at IS NULL').bind(id).first();
  if (toInt(row && row.n) === 0) return { ok: false, error: 'vendor does not exist' };
  return { ok: true };
}

export async function createModel(DB, input, now) {
  const name = String(input && input.model_name || '').trim();
  if (!name) return { ok: false, error: 'Model name cannot be empty' };
  const values = {
    description: input.description || '', icon: input.icon || '', tags: input.tags || '',
    vendor_id: toInt(input.vendor_id), endpoints: input.endpoints || '',
    status: input.status === undefined ? 1 : toInt(input.status),
    sync_official: input.sync_official === undefined ? 1 : toInt(input.sync_official),
    name_rule: toInt(input.name_rule),
  };
  const meta = validateMetadataValues(values);
  if (!meta.ok) return { ok: false, error: meta.error };
  if (await isModelNameDuplicated(DB, 0, name)) return { ok: false, error: 'Model name already exists' };
  const vendor = await ensureVendor(DB, values.vendor_id);
  if (!vendor.ok) return { ok: false, error: vendor.error };
  const ts = toInt(now);
  const res = await DB.prepare(
    `INSERT INTO model_metadata (model_name, description, icon, tags, vendor_id, endpoints, status, sync_official, name_rule, created_time, updated_time)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(name, values.description, values.icon, values.tags, values.vendor_id, values.endpoints,
    values.status, values.sync_official, values.name_rule, ts, ts).run();
  let id = toInt(res && res.meta && res.meta.last_row_id);
  if (!id) {
    const back = await DB.prepare('SELECT id FROM model_metadata WHERE model_name = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1')
      .bind(name).first();
    id = toInt(back && back.id);
  }
  const row = await getModel(DB, id);
  return { ok: true, model: row };
}

export async function updateModel(DB, input, { statusOnly = false } = {}, now) {
  const id = toInt(input && input.id);
  if (!id) return { ok: false, error: 'Missing model ID' };
  const existing = await getModel(DB, id);
  if (!existing) return { ok: false, error: 'record not found' };
  const ts = toInt(now);
  if (statusOnly) {
    const status = toInt(input.status);
    if (status !== 0 && status !== 1) return { ok: false, error: 'invalid catalog visibility' };
    await DB.prepare('UPDATE model_metadata SET status = ?, updated_time = ? WHERE id = ? AND deleted_at IS NULL')
      .bind(status, ts, id).run();
    return { ok: true, model: await getModel(DB, id) };
  }
  const name = String(input.model_name || '').trim();
  if (!name) return { ok: false, error: 'Model name cannot be empty' };
  const values = {
    description: input.description || '', icon: input.icon || '', tags: input.tags || '',
    vendor_id: toInt(input.vendor_id), endpoints: input.endpoints || '',
    status: input.status === undefined ? existing.status : toInt(input.status),
    name_rule: input.name_rule === undefined ? existing.name_rule : toInt(input.name_rule),
  };
  const meta = validateMetadataValues(values);
  if (!meta.ok) return { ok: false, error: meta.error };
  if (await isModelNameDuplicated(DB, id, name)) return { ok: false, error: 'Model name already exists' };
  const vendor = await ensureVendor(DB, values.vendor_id);
  if (!vendor.ok) return { ok: false, error: vendor.error };
  await DB.prepare(
    `UPDATE model_metadata SET model_name = ?, description = ?, icon = ?, tags = ?, vendor_id = ?, endpoints = ?, status = ?, name_rule = ?, updated_time = ?
     WHERE id = ? AND deleted_at IS NULL`
  ).bind(name, values.description, values.icon, values.tags, values.vendor_id, values.endpoints,
    values.status, values.name_rule, ts, id).run();
  return { ok: true, model: await getModel(DB, id) };
}

// 删除模型元数据（软删除）。removeFromChannels 仅允许 exact 规则，并同步从
// 每个渠道的 models 逗号串中移除该名字。removePricing 由路由在 root 校验后
// 另行调用 removePricingForNames（保持本函数不依赖定价模块）。
export async function deleteModels(DB, ids, { removeFromChannels = false } = {}, now) {
  const unique = [...new Set((ids || []).map(toInt).filter((n) => n > 0))];
  if (unique.length === 0 || unique.length > 1000) return { ok: false, error: 'select between 1 and 1000 models' };
  const placeholders = unique.map(() => '?').join(',');
  const live = await DB.prepare(`SELECT * FROM model_metadata WHERE id IN (${placeholders}) AND deleted_at IS NULL ORDER BY id`)
    .bind(...unique).all();
  const records = live.results || [];
  if (records.length !== unique.length) return { ok: false, error: 'selected models changed; reload before deleting' };
  if (removeFromChannels) {
    for (const record of records) {
      if (toInt(record.name_rule) !== NAME_RULE_EXACT) return { ok: false, error: 'only exact-match models can be removed from channels' };
    }
  }
  const names = new Set(records.map((r) => r.model_name));
  let updatedChannels = 0;
  if (removeFromChannels) {
    const chans = await DB.prepare('SELECT id, models FROM channels').all();
    for (const channel of chans.results || []) {
      const current = String(channel.models || '').split(',').map((s) => s.trim()).filter(Boolean);
      const remaining = current.filter((name) => !names.has(name));
      if (remaining.length === current.length) continue;
      await DB.prepare('UPDATE channels SET models = ? WHERE id = ?').bind(remaining.join(','), toInt(channel.id)).run();
      updatedChannels += 1;
    }
    if (updatedChannels) {
      await abilityIndex.rebuildAllAbilities(DB);
      await invalidateChannels(kvFor(DB));
    }
  }
  const ts = toInt(now);
  await DB.prepare(`UPDATE model_metadata SET deleted_at = ?, updated_time = ? WHERE id IN (${placeholders})`)
    .bind(ts, ts, ...unique).run();
  return { ok: true, result: { deleted_count: records.length, updated_channels: updatedChannels }, names: [...names] };
}

export async function vendorModelCounts(DB) {
  const rows = await DB.prepare(
    'SELECT vendor_id AS vendor_id, COUNT(*) AS n FROM model_metadata WHERE deleted_at IS NULL GROUP BY vendor_id'
  ).all();
  const map = new Map();
  for (const row of rows.results || []) map.set(toInt(row.vendor_id), toInt(row.n));
  return map;
}

export async function allMetadata(DB) {
  const rows = await DB.prepare('SELECT * FROM model_metadata WHERE deleted_at IS NULL ORDER BY id').all();
  return (rows.results || []).map(modelView);
}

export async function allMetadataNames(DB) {
  const rows = await DB.prepare('SELECT model_name FROM model_metadata WHERE deleted_at IS NULL').all();
  return (rows.results || []).map((r) => r.model_name);
}