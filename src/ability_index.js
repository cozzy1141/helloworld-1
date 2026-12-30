// newapi · GAP-050 · materialised (group, model, channel) ability index.
//
// Upstream reference: QuantumNous/new-api @185e1e5, model/ability.go.
// `Ability{Group, Model, ChannelId, Enabled, Priority, Weight}` has a composite
// primary key over (group, model, channel_id). `Channel.AddAbilities` expands
// the comma-separated channel.Models x Group pairs; `GetChannel` reads only
// `WHERE group = ? AND model = ? AND enabled = true ORDER BY priority DESC,
// weight DESC`. This module implements the same index shape on D1/SQLite and
// keeps it in sync from the JS channel write layer (no Go code is copied).
//
// One deliberate extension: this build treats an empty channel.models list as
// "all models" (db.selectChannel historically did), while upstream's ability
// table has no such row. We materialise that edge with the reserved model '*'
// and include it in the indexed lookup, preserving the existing routing
// semantics exactly.

export const WILDCARD_MODEL = '*';
const ABILITY_COLUMNS = '"group", model, channel_id, enabled, priority, weight';
const tableSupport = new WeakMap();
const seeded = new WeakMap();

export function abilityModelNames(channel) {
  const names = String(channel?.models || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  return names.length ? [...new Set(names)] : [WILDCARD_MODEL];
}

export function groupOf(channel) {
  return String(channel?.group_name || '') || 'default';
}

export function abilityRowsForChannel(channel) {
  const enabled = Number(channel?.status) === 1 ? 1 : 0;
  const priority = Number(channel?.priority) || 0;
  const weight = Math.max(0, Number(channel?.weight) || 0);
  const group = groupOf(channel);
  return abilityModelNames(channel).map((model) => ({
    group, model, channel_id: Number(channel?.id), enabled, priority, weight,
  }));
}

// Unit fixtures built before GAP-050 have no abilities table. Reading its
// presence once per DB handle keeps those legacy tests working while every
// real (migrated) D1 database keeps the index up to date.
export async function supportsAbilities(DB) {
  if (!DB || typeof DB.prepare !== 'function') return false;
  if (tableSupport.has(DB)) return tableSupport.get(DB);
  let ok = false;
  try {
    await DB.prepare(`SELECT ${ABILITY_COLUMNS} FROM abilities LIMIT 1`).first();
    ok = true;
  } catch { ok = false; }
  tableSupport.set(DB, ok);
  return ok;
}

async function execBatch(DB, statements) {
  if (!statements.length) return;
  if (typeof DB.batch === 'function') await DB.batch(statements);
  else for (const stmt of statements) await stmt.run();
}

function insertStatement(DB, row) {
  return DB.prepare(
    `INSERT OR REPLACE INTO abilities (${ABILITY_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(row.group, row.model, Number(row.channel_id), row.enabled, row.priority, row.weight);
}

// Replace ALL ability edges owned by one channel. Called after every channel
// write that can affect routing (models, group, status, priority, weight).
export async function syncChannelAbilities(DB, channel) {
  if (!await supportsAbilities(DB) || !channel || !channel.id) return 0;
  const rows = abilityRowsForChannel(channel);
  await execBatch(DB, [
    DB.prepare('DELETE FROM abilities WHERE channel_id = ?').bind(Number(channel.id)),
    ...rows.map((row) => insertStatement(DB, row)),
  ]);
  return rows.length;
}

export async function deleteChannelAbilities(DB, id) {
  if (!await supportsAbilities(DB) || !id) return 0;
  const res = await DB.prepare('DELETE FROM abilities WHERE channel_id = ?').bind(Number(id)).run();
  return Number(res?.meta?.changes || 0);
}

// Full rebuild used by the migration and by the one-time lazy backfill for a
// database whose channels predate the abilities table.
export async function rebuildAllAbilities(DB) {
  if (!await supportsAbilities(DB)) return 0;
  const rows = await DB.prepare(
    'SELECT id, models, group_name, status, priority, weight FROM channels'
  ).all();
  const statements = [DB.prepare('DELETE FROM abilities')];
  for (const ch of (rows.results || [])) {
    for (const row of abilityRowsForChannel(ch)) statements.push(insertStatement(DB, row));
  }
  // D1 caps batch size; chunk while keeping the delete first.
  for (let i = 0; i < statements.length; i += 50) {
    await execBatch(DB, statements.slice(i, i + 50));
  }
  seeded.set(DB, true);
  return statements.length - 1;
}

// A database upgraded in place may have channels but an empty ability table
// (e.g. the table was created by schema.sql after the channels were inserted).
// Rebuild once per DB handle in that case; normal writes maintain the table.
export async function ensureAbilitiesSeeded(DB) {
  if (!await supportsAbilities(DB) || seeded.get(DB)) return false;
  const count = await DB.prepare('SELECT COUNT(*) AS n FROM abilities').first();
  if (Number(count?.n || 0) > 0) { seeded.set(DB, true); return false; }
  const channels = await DB.prepare('SELECT COUNT(*) AS n FROM channels').first();
  if (Number(channels?.n || 0) === 0) { seeded.set(DB, true); return false; }
  await rebuildAllAbilities(DB);
  return true;
}

// The hot-path query. Both IN lists are sargable against
// idx_abilities_lookup(group, model, enabled, priority DESC, weight DESC):
// group = requested group OR the 'default' catch-all, and the requested model
// OR the wildcard edge for channels with no explicit model list.
export async function queryAbilityCandidates(DB, group, model) {
  await ensureAbilitiesSeeded(DB);
  if (!await supportsAbilities(DB)) return null;
  const r = await DB.prepare(
    `SELECT "group", model, channel_id, enabled, priority, weight
       FROM abilities
      WHERE enabled = 1
        AND "group" IN (?, 'default')
        AND model IN (?, ?)
      ORDER BY priority DESC, weight DESC, channel_id ASC`
  ).bind(String(group || 'default'), String(model || ''), WILDCARD_MODEL).all();
  return r.results || [];
}

// D1 query plan inspection helper used by the tests: prove the lookup uses
// the index rather than a full abilities scan.
export async function abilityQueryPlan(DB, group, model) {
  const r = await DB.prepare(
    `EXPLAIN QUERY PLAN SELECT "group", model, channel_id FROM abilities
      WHERE enabled = 1 AND "group" IN (?, 'default') AND model IN (?, ?)
      ORDER BY priority DESC, weight DESC, channel_id ASC`
  ).bind(String(group || 'default'), String(model || ''), WILDCARD_MODEL).all();
  return (r.results || []).map((row) => row.detail || '').join(' | ');
}
