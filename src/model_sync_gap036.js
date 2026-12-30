// GAP-036 · 上游元数据同步（上游 controller/model_sync.go、model/model_metadata_sync.go）
//
// GET  /api/models/sync_upstream/preview → 拉取 basellm llm-metadata 的 models/vendors，
//      与本地元数据 + 渠道模型做三方对比，返回候选列表与源版本号。
// POST /api/models/sync_upstream         → 客户端回传源版本号 + 逐条选择，服务端再次
//      拉取并校验版本，然后按选择创建/更新模型元数据（缺失厂商按需创建）。
//
// fetch 可注入（测试用），生产走全局 fetch；基址可用 SYNC_UPSTREAM_BASE 覆盖。
// 简化：不实现 RefreshPricing / BumpSyncTopic（本移植无运行期缓存与多节点广播）。

import { recordVersion, validateMetadataValues, METADATA_SYNC_FIELDS, toInt } from './model_meta.js';

export const DEFAULT_SYNC_BASE = 'https://basellm.github.io/llm-metadata';
export const DEFAULT_TIMEOUT_MS = 15000;
export const DEFAULT_RETRIES = 3;
export const DEFAULT_MAX_MB = 10;

export function normalizeLocale(locale) {
  const l = String(locale == null ? '' : locale).trim().toLowerCase();
  if (l === '' || l === 'zh' || l === 'zh-cn') return 'zh';
  if (l === 'en') return 'en';
  if (l === 'ja') return 'ja';
  return null;
}

export function upstreamUrls(base, locale) {
  const l = normalizeLocale(locale);
  if (!l) return null;
  const root = String(base || DEFAULT_SYNC_BASE).replace(/\/+$/, '');
  return {
    models_url: `${root}/api/i18n/${l}/newapi/models.json`,
    vendors_url: `${root}/api/i18n/${l}/newapi/vendors.json`,
  };
}

async function fetchJson(fetchImpl, url, { timeoutMs, retries, maxBytes }) {
  let lastErr = null;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetchImpl(url, { signal: controller.signal, headers: { accept: 'application/json' } });
      if (!resp.ok) { lastErr = new Error(`HTTP ${resp.status}`); throw lastErr; }
      const text = await resp.text();
      if (text.length > maxBytes) { lastErr = new Error('upstream metadata exceeds size limit'); throw lastErr; }
      return JSON.parse(text);
    } catch (e) {
      lastErr = e;
    } finally {
      clearTimeout(timer);
    }
    await new Promise((r) => setTimeout(r, 150 * Math.pow(2, attempt)));
  }
  throw lastErr || new Error('fetch failed');
}

function unwrapEnvelope(payload) {
  if (Array.isArray(payload)) return { success: true, data: payload };
  if (payload && typeof payload === 'object' && Array.isArray(payload.data)) {
    const success = payload.success === undefined ? true : !!payload.success;
    return { success, data: payload.data, message: payload.message || '' };
  }
  return { success: false, data: [], message: 'unexpected metadata payload' };
}

function endpointsText(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw === 'string') return raw;
  try { return JSON.stringify(raw); } catch (e) { return ''; }
}

// 规范化上游两类记录；任何一条非法都使整次同步失败（与上游一致）。
export function normalizeCatalog(modelsPayload, vendorsPayload) {
  const mEnv = unwrapEnvelope(modelsPayload);
  const vEnv = unwrapEnvelope(vendorsPayload);
  if (!mEnv.success || !vEnv.success) return { ok: false, error: 'upstream metadata source reported failure' };
  const vendors = new Map();
  for (const raw of vEnv.data) {
    const name = String(raw && raw.name || '').trim();
    if (!name) continue;
    vendors.set(name, { name, description: raw.description || '', icon: raw.icon || '', status: raw.status === undefined ? 1 : toInt(raw.status) });
  }
  const models = new Map();
  for (const raw of mEnv.data) {
    const name = String(raw && raw.model_name || '').trim();
    if (!name) continue;
    const values = {
      description: raw.description || '', icon: raw.icon || '', tags: raw.tags || '',
      vendor: String(raw.vendor_name || '').trim(), endpoints: endpointsText(raw.endpoints),
      name_rule: raw.name_rule === undefined ? 0 : toInt(raw.name_rule),
      status: raw.status === undefined ? 0 : toInt(raw.status),
    };
    const v = validateMetadataValues(values);
    if (!v.ok) return { ok: false, error: `model ${name}: ${v.error}` };
    if (models.has(name)) return { ok: false, error: `duplicate upstream model: ${name}` };
    models.set(name, values);
  }
  return { ok: true, models, vendors };
}

function plain(objMap) {
  const out = {};
  for (const [k, v] of objMap) out[k] = v;
  return out;
}

// 拉取 + 规范化 + 计算源版本号。source.version 用于 apply 时的并发校对。
export async function fetchCatalog({
  locale = '', base = DEFAULT_SYNC_BASE, fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS, retries = DEFAULT_RETRIES, maxBytes = DEFAULT_MAX_MB << 20,
}) {
  const urls = upstreamUrls(base, locale);
  if (!urls) return { ok: false, error: 'unsupported metadata language' };
  const resolved = normalizeLocale(locale);
  let modelsPayload; let vendorsPayload;
  try {
    [modelsPayload, vendorsPayload] = await Promise.all([
      fetchJson(fetchImpl, urls.models_url, { timeoutMs, retries, maxBytes }),
      fetchJson(fetchImpl, urls.vendors_url, { timeoutMs, retries, maxBytes }),
    ]);
  } catch (e) {
    return { ok: false, error: `fetch metadata: ${e && e.message ? e.message : e}` };
  }
  const norm = normalizeCatalog(modelsPayload, vendorsPayload);
  if (!norm.ok) return norm;
  const version = recordVersion([resolved, plain(norm.models), plain(norm.vendors)]);
  return { ok: true, locale: resolved, urls, models: norm.models, vendors: norm.vendors, version };
}

export function findVendorByName(vendors, name) {
  const target = String(name == null ? '' : name).trim().toLowerCase();
  if (!target) return null;
  for (const v of vendors || []) {
    if (String(v.name || '').trim().toLowerCase() === target) return v;
  }
  return null;
}

export function modelRecordVersion(local, localVendor, upstreamVendor) {
  return recordVersion([
    local ? {
      id: toInt(local.id), model_name: local.model_name || '', description: local.description || '',
      icon: local.icon || '', tags: local.tags || '', vendor_id: toInt(local.vendor_id),
      endpoints: local.endpoints || '', status: toInt(local.status), sync_official: toInt(local.sync_official),
      name_rule: toInt(local.name_rule), updated_time: toInt(local.updated_time),
    } : null,
    localVendor ? [toInt(localVendor.id), localVendor.name || ''] : null,
    upstreamVendor ? [toInt(upstreamVendor.id), upstreamVendor.name || ''] : null,
  ]);
}

// 预览：locals 为 Map(name -> modelView)；localVendors 为 vendorView 数组；
// missing 为“渠道有、元数据无”的名字列表（本站点关注的候选）。
export function buildSyncPreview({ source, upstreamModels, upstreamVendors, locals, localVendors, missing = [] }) {
  const vendorByName = localVendors || [];
  const siteNames = new Set(locals.keys());
  for (const n of missing) siteNames.add(n);
  const allNames = new Set([...siteNames, ...upstreamModels.keys()]);
  const names = [...allNames].sort();
  const candidates = [];
  for (const name of names) {
    const candidate = { model_name: name, kind: 'create', scope: siteNames.has(name) ? 'site' : 'catalog', fields: [] };
    const local = locals.get(name) || null;
    const up = upstreamModels.get(name);
    if (!up) { candidate.kind = 'missing_upstream'; candidates.push(candidate); continue; }
    candidate.upstream = up;
    const localVendor = local ? findVendorByName(vendorByName, (vendorByName.find((v) => v.id === toInt(local.vendor_id)) || {}).name) : null;
    const recordVendor = findVendorByName(vendorByName, up.vendor);
    candidate.record_version = modelRecordVersion(local, localVendor, recordVendor);
    if (local && toInt(local.sync_official) === 0) { candidate.kind = 'blocked'; candidates.push(candidate); continue; }
    if (up.vendor && !findVendorByName(vendorByName, up.vendor)) {
      if (!upstreamVendors.has(up.vendor)) { candidate.kind = 'missing_vendor'; candidates.push(candidate); continue; }
      candidate.vendor_to_create = up.vendor;
    }
    const localValues = local ? {
      description: local.description || '', icon: local.icon || '', tags: local.tags || '',
      vendor: localVendor ? localVendor.name : '', endpoints: local.endpoints || '',
      name_rule: toInt(local.name_rule), status: toInt(local.status),
    } : {};
    for (const field of METADATA_SYNC_FIELDS) {
      if (!local || localValues[field] !== up[field]) {
        candidate.fields.push({ field, local: local ? localValues[field] : null, upstream: up[field] });
      }
    }
    if (local && candidate.fields.length === 0) candidate.kind = 'unchanged';
    else if (local) candidate.kind = 'update';
    candidates.push(candidate);
  }
  return { source, candidates };
}

async function ensureVendorRow(DB, name, upstreamVendors, now) {
  const existing = await DB.prepare('SELECT * FROM vendors WHERE name = ? AND deleted_at IS NULL').bind(name).first();
  if (existing) return { ok: true, id: toInt(existing.id), created: false };
  const up = upstreamVendors.get(name);
  if (!up) return { ok: false, error: `upstream vendor not found: ${name}` };
  const ts = toInt(now);
  const res = await DB.prepare('INSERT INTO vendors (name, description, icon, status, created_time, updated_time) VALUES (?, ?, ?, 1, ?, ?)')
    .bind(up.name, up.description || '', up.icon || '', ts, ts).run();
  let id = toInt(res && res.meta && res.meta.last_row_id);
  if (!id) {
    const back = await DB.prepare('SELECT id FROM vendors WHERE name = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1').bind(name).first();
    id = toInt(back && back.id);
  }
  return { ok: true, id, created: true };
}

// 应用：selection 由客户端回传（model_name/record_version/create/fields）。
export async function applyMetadataSync(DB, {
  locale = '', base = DEFAULT_SYNC_BASE, fetchImpl = globalThis.fetch,
  serverVersion, sourceVersion, selections, now,
  timeoutMs = DEFAULT_TIMEOUT_MS, retries = DEFAULT_RETRIES, maxBytes = DEFAULT_MAX_MB << 20,
}) {
  if (!Array.isArray(selections) || selections.length === 0 || !sourceVersion) {
    return { ok: false, status: 400, error: 'Preview and select metadata changes before applying' };
  }
  const catalog = await fetchCatalog({ locale, base, fetchImpl, timeoutMs, retries, maxBytes });
  if (!catalog.ok) return { ok: false, status: 400, error: catalog.error };
  if (catalog.version !== sourceVersion) return { ok: false, status: 409, error: 'Upstream metadata changed; preview again' };

  // 读取当前本地状态用于版本校对。
  const modelRows = (await DB.prepare('SELECT * FROM model_metadata WHERE deleted_at IS NULL ORDER BY id').all()).results || [];
  const locals = new Map(modelRows.map((r) => [r.model_name, r]));
  const vendorRows = (await DB.prepare('SELECT * FROM vendors WHERE deleted_at IS NULL ORDER BY id').all()).results || [];
  const localVendors = vendorRows.map((r) => ({ id: toInt(r.id), name: r.name || '', description: r.description || '', icon: r.icon || '' }));
  const vendorById = new Map(localVendors.map((v) => [v.id, v]));

  const seen = new Set();
  for (const sel of selections) {
    const name = String(sel && sel.model_name || '').trim();
    if (!name || seen.has(name)) return { ok: false, status: 400, error: 'invalid or duplicate model selection' };
    seen.add(name);
    const up = catalog.models.get(name);
    if (!up) return { ok: false, status: 409, error: 'Selected upstream model is no longer available' };
    if (!sel.record_version) return { ok: false, status: 409, error: 'metadata changed; preview again before applying' };
    if (!sel.create && (!Array.isArray(sel.fields) || sel.fields.length === 0)) return { ok: false, status: 400, error: 'select fields to update' };
    for (const field of sel.fields || []) {
      if (!METADATA_SYNC_FIELDS.includes(field)) return { ok: false, status: 400, error: `unsupported metadata field: ${field}` };
    }
    const local = locals.get(name) || null;
    const localVendor = local ? vendorById.get(toInt(local.vendor_id)) : null;
    const recordVendor = findVendorByName(localVendors, up.vendor);
    if (modelRecordVersion(local, localVendor, recordVendor) !== sel.record_version) {
      return { ok: false, status: 409, error: 'metadata changed; preview again before applying' };
    }
    if ((sel.create && local) || (!sel.create && !local)) {
      return { ok: false, status: 409, error: 'metadata changed; preview again before applying' };
    }
    if (local && toInt(local.sync_official) === 0) return { ok: false, status: 400, error: `metadata sync is disabled for ${name}` };
  }

  const result = { created_models: [], updated_models: [], created_vendors: [] };
  const ts = toInt(now);
  const vendorCache = new Map(localVendors.map((v) => [v.name.toLowerCase(), v.id]));
  for (const sel of selections) {
    const name = String(sel.model_name).trim();
    const up = catalog.models.get(name);
    const selected = sel.create ? METADATA_SYNC_FIELDS.slice() : sel.fields.slice();
    const fields = {};
    for (const field of selected) {
      if (field === 'vendor') {
        let vendorId = 0;
        if (up.vendor) {
          const cached = vendorCache.get(up.vendor.toLowerCase());
          if (cached) vendorId = cached;
          else {
            const made = await ensureVendorRow(DB, up.vendor, catalog.vendors, ts);
            if (!made.ok) return { ok: false, status: 400, error: made.error };
            vendorId = made.id;
            vendorCache.set(up.vendor.toLowerCase(), vendorId);
            if (made.created) result.created_vendors.push(up.vendor);
          }
        }
        fields.vendor_id = vendorId;
      } else {
        fields[field] = up[field];
      }
    }
    if (sel.create) {
      await DB.prepare(
        `INSERT INTO model_metadata (model_name, description, icon, tags, vendor_id, endpoints, status, sync_official, name_rule, created_time, updated_time)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
      ).bind(name, fields.description || '', fields.icon || '', fields.tags || '', fields.vendor_id || 0,
        fields.endpoints || '', fields.status === undefined ? 1 : fields.status, fields.name_rule || 0, ts, ts).run();
      result.created_models.push(name);
    } else {
      const local = locals.get(name);
      const sets = ['updated_time = ?'];
      const args = [ts];
      for (const col of ['description', 'icon', 'tags', 'endpoints']) {
        if (fields[col] !== undefined) { sets.push(`${col} = ?`); args.push(fields[col]); }
      }
      if (fields.vendor_id !== undefined) { sets.push('vendor_id = ?'); args.push(fields.vendor_id); }
      if (fields.name_rule !== undefined) { sets.push('name_rule = ?'); args.push(fields.name_rule); }
      if (fields.status !== undefined) { sets.push('status = ?'); args.push(fields.status); }
      args.push(toInt(local.id));
      await DB.prepare(`UPDATE model_metadata SET ${sets.join(', ')} WHERE id = ?`).bind(...args).run();
      result.updated_models.push({ model_name: name, record_version: sel.record_version, create: false, fields: sel.fields });
    }
  }
  return { ok: true, result };
}