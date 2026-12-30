// GAP-036 · 预填分组（上游 model/prefill_group.go）
// 名称唯一（活动行）、type 过滤、items 以 JSON 文本存储并按 JSON 返回。

import { toInt } from './model_meta.js';

function parseItems(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  try { return JSON.parse(raw); } catch (e) { return raw; }
}

export function prefillView(row) {
  if (!row) return null;
  return {
    id: toInt(row.id),
    name: row.name || '',
    type: row.type || '',
    items: parseItems(row.items),
    description: row.description || '',
    created_time: toInt(row.created_time),
    updated_time: toInt(row.updated_time),
  };
}

export async function listPrefillGroups(DB, type = '') {
  const where = ['deleted_at IS NULL'];
  const args = [];
  if (type) { where.push('type = ?'); args.push(type); }
  const rows = await DB.prepare(`SELECT * FROM prefill_group WHERE ${where.join(' AND ')} ORDER BY updated_time DESC`).bind(...args).all();
  return (rows.results || []).map(prefillView);
}

export async function isPrefillNameDuplicated(DB, id, name) {
  if (!name) return false;
  const row = await DB.prepare('SELECT COUNT(*) AS n FROM prefill_group WHERE name = ? AND id <> ? AND deleted_at IS NULL')
    .bind(String(name), toInt(id)).first();
  return toInt(row && row.n) > 0;
}

function serializeItems(items) {
  if (items === undefined || items === null) return 'null';
  return JSON.stringify(items);
}

export async function createPrefillGroup(DB, input, now) {
  const name = String(input && input.name || '').trim();
  const type = String(input && input.type || '').trim();
  if (!name || !type) return { ok: false, error: 'Group name and type cannot be empty' };
  if (await isPrefillNameDuplicated(DB, 0, name)) return { ok: false, error: 'Group name already exists' };
  const ts = toInt(now);
  const res = await DB.prepare(
    'INSERT INTO prefill_group (name, type, items, description, created_time, updated_time) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(name, type, serializeItems(input.items), String(input.description || ''), ts, ts).run();
  let id = toInt(res && res.meta && res.meta.last_row_id);
  if (!id) {
    const back = await DB.prepare('SELECT id FROM prefill_group WHERE name = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1').bind(name).first();
    id = toInt(back && back.id);
  }
  const row = await DB.prepare('SELECT * FROM prefill_group WHERE id = ?').bind(id).first();
  return { ok: true, group: prefillView(row) };
}

export async function updatePrefillGroup(DB, input, now) {
  const id = toInt(input && input.id);
  if (!id) return { ok: false, error: 'Missing group ID' };
  const existing = await DB.prepare('SELECT * FROM prefill_group WHERE id = ? AND deleted_at IS NULL').bind(id).first();
  if (!existing) return { ok: false, error: 'record not found' };
  const name = input.name === undefined ? existing.name : String(input.name).trim();
  if (input.name !== undefined && !name) return { ok: false, error: 'Group name and type cannot be empty' };
  if (await isPrefillNameDuplicated(DB, id, name)) return { ok: false, error: 'Group name already exists' };
  const type = input.type === undefined ? existing.type : String(input.type).trim();
  if (!type) return { ok: false, error: 'Group name and type cannot be empty' };
  const items = input.items === undefined ? existing.items : serializeItems(input.items);
  const description = input.description === undefined ? existing.description : String(input.description || '');
  await DB.prepare('UPDATE prefill_group SET name = ?, type = ?, items = ?, description = ?, updated_time = ? WHERE id = ? AND deleted_at IS NULL')
    .bind(name, type, items, description, toInt(now), id).run();
  const row = await DB.prepare('SELECT * FROM prefill_group WHERE id = ?').bind(id).first();
  return { ok: true, group: prefillView(row) };
}

export async function deletePrefillGroup(DB, id, now) {
  const n = toInt(id);
  if (!n) return { ok: false, error: 'invalid id' };
  await DB.prepare('UPDATE prefill_group SET deleted_at = ?, updated_time = ? WHERE id = ? AND deleted_at IS NULL')
    .bind(toInt(now), toInt(now), n).run();
  return { ok: true };
}