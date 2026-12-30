// GAP-036 · 厂商（上游 model/vendor_meta.go、model/vendor_management.go）
//
// 与上游一致：名称大小写不敏感去重、软删除、被模型引用的厂商拒绝删除、
// operations(assign|merge|delete) 的两阶段 preview/apply 与版本冲突检测。
// 版本号用同一套哈希（preview 与 apply 内部一致即可用于并发冲突检测）。
// 简化：不实现 RefreshPricing（本移植无运行期定价缓存）。

import { toInt, recordVersion } from './model_meta.js';

export function vendorView(row) {
  if (!row) return null;
  return {
    id: toInt(row.id),
    name: row.name || '',
    description: row.description || '',
    icon: row.icon || '',
    status: row.status === undefined ? 1 : toInt(row.status),
    created_time: toInt(row.created_time),
    updated_time: toInt(row.updated_time),
  };
}

export function vendorRecordVersion(v) {
  return recordVersion([toInt(v.id), v.name || '', v.description || '', v.icon || '', toInt(v.status), toInt(v.created_time), toInt(v.updated_time)]);
}

function escapeLike(s) { return String(s).replace(/[%_]/g, (m) => '\\' + m); }

export async function searchVendors(DB, { keyword = '', association = '', offset = 0, limit = 20 } = {}) {
  const where = ['deleted_at IS NULL'];
  const args = [];
  if (keyword) {
    const like = `%${escapeLike(keyword)}%`;
    where.push("(name LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\')");
    args.push(like, like);
  }
  if (association === 'linked') where.push('EXISTS (SELECT 1 FROM model_metadata m WHERE m.vendor_id = vendors.id AND m.deleted_at IS NULL)');
  else if (association === 'unlinked') where.push('NOT EXISTS (SELECT 1 FROM model_metadata m WHERE m.vendor_id = vendors.id AND m.deleted_at IS NULL)');
  const clause = where.join(' AND ');
  const totalRow = await DB.prepare(`SELECT COUNT(*) AS n FROM vendors WHERE ${clause}`).bind(...args).first();
  const lim = limit < 0 ? -1 : Math.max(0, toInt(limit));
  const off = Math.max(0, toInt(offset));
  const sql = `SELECT * FROM vendors WHERE ${clause} ORDER BY id DESC` + (lim >= 0 ? ` LIMIT ${lim} OFFSET ${off}` : '');
  const rows = await DB.prepare(sql).bind(...args).all();
  const counts = await vendorCounts(DB);
  const items = (rows.results || []).map((row) => {
    const v = vendorView(row);
    v.model_count = counts.get(v.id) || 0;
    v.version = vendorRecordVersion(v);
    return v;
  });
  return { items, total: toInt(totalRow && totalRow.n) };
}

async function vendorCounts(DB) {
  const rows = await DB.prepare('SELECT vendor_id AS vid, COUNT(*) AS n FROM model_metadata WHERE deleted_at IS NULL GROUP BY vendor_id').all();
  const map = new Map();
  for (const row of rows.results || []) map.set(toInt(row.vid), toInt(row.n));
  return map;
}

export async function getVendor(DB, id) {
  const row = await DB.prepare('SELECT * FROM vendors WHERE id = ? AND deleted_at IS NULL').bind(toInt(id)).first();
  if (!row) return null;
  const v = vendorView(row);
  v.model_count = (await vendorCounts(DB)).get(v.id) || 0;
  v.version = vendorRecordVersion(v);
  return v;
}

async function isNameDuplicated(DB, id, name) {
  const rows = await DB.prepare('SELECT id, name FROM vendors WHERE id <> ? AND deleted_at IS NULL').bind(toInt(id)).all();
  const target = String(name).trim().toLowerCase();
  return (rows.results || []).some((r) => String(r.name).trim().toLowerCase() === target);
}

function validateVendorInput(input) {
  const name = String(input && input.name || '').trim();
  const icon = String(input && input.icon || '').trim();
  if (!name) return { ok: false, error: 'vendor name is required' };
  if ([...name].length > 128 || [...icon].length > 128) return { ok: false, error: 'vendor name and icon must not exceed 128 characters' };
  return { ok: true, name, icon, description: String(input && input.description || '') };
}

async function insertVendor(DB, fields, now) {
  const ts = toInt(now);
  const res = await DB.prepare(
    'INSERT INTO vendors (name, description, icon, status, created_time, updated_time) VALUES (?, ?, ?, 1, ?, ?)'
  ).bind(fields.name, fields.description, fields.icon, ts, ts).run();
  let id = toInt(res && res.meta && res.meta.last_row_id);
  if (!id) {
    const back = await DB.prepare('SELECT id FROM vendors WHERE name = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1').bind(fields.name).first();
    id = toInt(back && back.id);
  }
  return getVendor(DB, id);
}

export async function createVendor(DB, input, now) {
  const v = validateVendorInput(input);
  if (!v.ok) return v;
  if (await isNameDuplicated(DB, 0, v.name)) return { ok: false, error: 'vendor name already exists' };
  const vendor = await insertVendor(DB, v, now);
  return { ok: true, vendor };
}

export async function updateVendor(DB, input, now) {
  const id = toInt(input && input.id);
  if (!id) return { ok: false, error: 'Missing vendor ID' };
  const saved = await getVendor(DB, id);
  if (!saved) return { ok: false, error: 'record not found' };
  if (input.version && input.version !== saved.version) {
    return { ok: false, error: 'vendor data changed; preview again before applying', code: 'VENDOR_CONFLICT' };
  }
  const v = validateVendorInput(input);
  if (!v.ok) return v;
  if (await isNameDuplicated(DB, id, v.name)) return { ok: false, error: 'vendor name already exists' };
  await DB.prepare('UPDATE vendors SET name = ?, description = ?, icon = ?, updated_time = ? WHERE id = ? AND deleted_at IS NULL')
    .bind(v.name, v.description, v.icon, toInt(now), id).run();
  return { ok: true, vendor: await getVendor(DB, id) };
}

// ---------- operations ----------

function assignmentModel(row, vendorById) {
  const vendor = vendorById.get(toInt(row.vendor_id));
  return {
    id: toInt(row.id),
    model_name: row.model_name || '',
    name_rule: toInt(row.name_rule),
    vendor_id: toInt(row.vendor_id),
    vendor_name: vendor ? vendor.name : '',
    updated_time: toInt(row.updated_time),
  };
}

function modelRowVersion(row, vendorById) {
  const vendor = vendorById.get(toInt(row.vendor_id)) || null;
  return recordVersion([
    toInt(row.id), row.model_name || '', row.description || '', row.icon || '', row.tags || '',
    toInt(row.vendor_id), row.endpoints || '', toInt(row.status), toInt(row.sync_official),
    toInt(row.name_rule), toInt(row.updated_time), vendor ? vendor.name : '',
  ]);
}

export async function buildVendorOperationPreview(DB, operation) {
  const action = String(operation && operation.action || '');
  if (!['assign', 'merge', 'delete'].includes(action)) return { ok: false, error: 'unsupported vendor operation' };
  const rawIds = action === 'assign' ? (operation.model_ids || []) : (operation.vendor_ids || []);
  const ids = [...new Set(rawIds.map(toInt))].filter((n) => n > 0).sort((a, b) => a - b);
  if (ids.length === 0 || ids.length > 1000) return { ok: false, error: 'select between 1 and 1000 records' };
  if (ids.length !== rawIds.length) return { ok: false, error: 'invalid or duplicate selection' };

  const vendorRows = await DB.prepare('SELECT * FROM vendors WHERE deleted_at IS NULL ORDER BY id').all();
  const vendors = (vendorRows.results || []).map((r) => ({ row: r, view: vendorView(r) }));
  const vendorById = new Map(vendors.map((v) => [v.view.id, v.view]));
  const vendorRowById = new Map(vendors.map((v) => [v.view.id, v.row]));

  const preview = { action, sources: [], target: null, models: [] };
  const targetId = toInt(operation.target_vendor_id);
  if (action !== 'delete') {
    if (targetId < 0) return { ok: false, error: 'select a saved target vendor' };
    if (action === 'merge' && targetId === 0) return { ok: false, error: 'select a saved target vendor' };
    if (targetId !== 0) {
      if (!vendorById.has(targetId)) return { ok: false, error: 'vendor data changed; preview again before applying: target vendor does not exist', code: 'VENDOR_CONFLICT' };
      preview.target = vendorById.get(targetId);
    }
  }

  let modelRows;
  if (action === 'assign') {
    const ph = ids.map(() => '?').join(',');
    modelRows = (await DB.prepare(`SELECT * FROM model_metadata WHERE id IN (${ph}) AND deleted_at IS NULL ORDER BY id`).bind(...ids).all()).results || [];
    if (modelRows.length !== ids.length) return { ok: false, error: 'vendor data changed; preview again before applying: a selected model no longer exists', code: 'VENDOR_CONFLICT' };
  } else {
    for (const id of ids) {
      if (!vendorById.has(id)) return { ok: false, error: 'vendor data changed; preview again before applying: source vendor does not exist', code: 'VENDOR_CONFLICT' };
      if (action === 'merge' && id === targetId) return { ok: false, error: 'target vendor cannot also be a source' };
      preview.sources.push(vendorById.get(id));
    }
    const ph = ids.map(() => '?').join(',');
    modelRows = (await DB.prepare(`SELECT * FROM model_metadata WHERE vendor_id IN (${ph}) AND deleted_at IS NULL ORDER BY id`).bind(...ids).all()).results || [];
  }

  const counts = new Map();
  const versions = [];
  const seenSource = new Set(preview.sources.map((s) => s.id));
  for (const row of modelRows) {
    versions.push(modelRowVersion(row, vendorById));
    const vm = assignmentModel(row, vendorById);
    preview.models.push(vm);
    counts.set(vm.vendor_id, (counts.get(vm.vendor_id) || 0) + 1);
    if (action === 'assign' && vm.vendor_id && !seenSource.has(vm.vendor_id) && vendorById.has(vm.vendor_id)) {
      preview.sources.push(vendorById.get(vm.vendor_id));
      seenSource.add(vm.vendor_id);
    }
  }
  if (action === 'delete' && modelRows.length > 0) {
    return { ok: false, error: 'vendors are still referenced by models; transfer or clear their assignments first', code: 'VENDOR_REFERENCED', reference_counts: Object.fromEntries(counts) };
  }
  preview.sources.sort((a, b) => a.id - b.id);
  preview.version = recordVersion([preview, versions]);
  return { ok: true, preview, vendorRowById };
}

async function applyCore(DB, operation, expectedVersion, now) {
  const built = await buildVendorOperationPreview(DB, operation);
  if (!built.ok) return built;
  const preview = built.preview;
  if (expectedVersion && expectedVersion !== preview.version) {
    return { ok: false, error: 'vendor data changed; preview again before applying', code: 'VENDOR_CONFLICT' };
  }
  const targetId = toInt(operation.target_vendor_id);
  const updated = preview.models.filter((m) => m.vendor_id !== targetId).map((m) => m.id);
  if (updated.length) {
    const ph = updated.map(() => '?').join(',');
    await DB.prepare(`UPDATE model_metadata SET vendor_id = ?, updated_time = ? WHERE id IN (${ph})`)
      .bind(targetId, toInt(now), ...updated).run();
  }
  let deleted = [];
  if (operation.action === 'merge' || operation.action === 'delete') {
    deleted = preview.sources.map((s) => s.id);
    if (deleted.length) {
      const ph = deleted.map(() => '?').join(',');
      await DB.prepare(`UPDATE vendors SET deleted_at = ?, updated_time = ? WHERE id IN (${ph}) AND deleted_at IS NULL`)
        .bind(toInt(now), toInt(now), ...deleted).run();
    }
  }
  return { ok: true, result: { updated_models: updated, deleted_vendors: deleted } };
}

export async function applyVendorOperation(DB, operation, now) {
  const expected = String(operation && operation.expected_version || '');
  if (!expected) return { ok: false, error: 'vendor data changed; preview again before applying', code: 'VENDOR_CONFLICT' };
  return applyCore(DB, operation, expected, now);
}

export async function deleteVendors(DB, ids, now) {
  return applyCore(DB, { action: 'delete', vendor_ids: ids }, '', now);
}