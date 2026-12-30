// GAP-056 · D1 -> R2 backup + verifiable restore material.
//
// Upstream has no R2 equivalent: new-api backs up MySQL through operator-side
// dumps. Cloudflare Workers can read every D1 table and write an object to R2,
// so this module produces a logical, checksummed JSON dump (SQLite-compatible
// rows) that the isolated restore drill can replay into a fresh D1 database.
// The manifest keeps the latest verified key; every object key carries both a
// UTC timestamp and a checksum prefix so copies are immutable and auditable.

import { sha256Hex } from './lib.js';

export const BACKUP_FORMAT = 'newapi-d1-backup-v1';
export const DEFAULT_MAX_ROWS_PER_TABLE = 200000;
export const KEY_TABLES = Object.freeze([
  'users', 'tokens', 'logs', 'quota_data', 'channels', 'options', 'perf_metrics',
]);

export function backupTimestamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

export function canonicalBackupBody(payload) {
  const ordered = {
    format: payload.format,
    created_at: payload.created_at,
    timestamp: payload.timestamp,
    database: payload.database,
    max_rows_per_table: payload.max_rows_per_table,
    tables: payload.tables,
  };
  return JSON.stringify(ordered);
}

// The stored object adds checksum + counts to the canonical body so a reader
// can verify it without a separate side-channel file.
export function serializeBackup(payload) {
  return JSON.stringify({ ...JSON.parse(canonicalBackupBody(payload)), checksum: payload.checksum, counts: payload.counts });
}

export async function createD1Backup(DB, {
  now = new Date(), maxRows = DEFAULT_MAX_ROWS_PER_TABLE,
} = {}) {
  const tables = await DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  ).all();
  const dump = {};
  const counts = {};
  const limit = Math.max(1, Math.trunc(Number(maxRows)) || DEFAULT_MAX_ROWS_PER_TABLE);
  for (const { name } of (tables.results || [])) {
    const rows = await DB.prepare(`SELECT * FROM "${String(name).replace(/"/g, '""')}" LIMIT ${limit}`).all();
    dump[name] = rows.results || [];
    counts[name] = dump[name].length;
  }
  const payload = {
    format: BACKUP_FORMAT,
    created_at: Math.trunc(now.getTime() / 1000),
    timestamp: backupTimestamp(now),
    database: 'newapi-db',
    max_rows_per_table: limit,
    tables: dump,
  };
  const checksum = await sha256Hex(canonicalBackupBody(payload));
  return { ...payload, checksum, counts };
}

export async function verifyBackup(payload) {
  if (!payload || payload.format !== BACKUP_FORMAT || !payload.tables || typeof payload.tables !== 'object') {
    throw new Error('invalid backup format');
  }
  const expected = await sha256Hex(canonicalBackupBody(payload));
  if (!payload.checksum || expected !== payload.checksum) {
    throw new Error(`backup checksum mismatch (expected ${expected}, got ${payload.checksum})`);
  }
  return true;
}

export function backupObjectKey(payload) {
  const stamp = String(payload.timestamp || backupTimestamp());
  const short = String(payload.checksum || '').slice(0, 12);
  return `d1/${stamp.slice(0, 4)}/${stamp.slice(4, 6)}/newapi-${stamp}-${short}.json`;
}

export function backupManifest(payload, key) {
  return {
    format: BACKUP_FORMAT,
    key,
    timestamp: payload.timestamp,
    created_at: payload.created_at,
    checksum: payload.checksum,
    counts: payload.counts || Object.fromEntries(
      Object.entries(payload.tables || {}).map(([name, rows]) => [name, rows.length]),
    ),
  };
}

export async function putD1Backup(env, payload) {
  const bucket = env?.BACKUPS;
  if (!bucket || typeof bucket.put !== 'function') throw new Error('R2 backup binding BACKUPS is missing');
  // Verify before storing: a corrupt dump must never become the newest manifest.
  await verifyBackup(payload);
  const key = backupObjectKey(payload);
  const body = serializeBackup(payload);
  await bucket.put(key, body, {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: {
      checksum: payload.checksum,
      timestamp: String(payload.timestamp),
      format: BACKUP_FORMAT,
    },
  });
  await bucket.put('d1/latest.json', JSON.stringify(backupManifest(payload, key)), {
    httpMetadata: { contentType: 'application/json' },
  });
  return { key, checksum: payload.checksum, timestamp: payload.timestamp, counts: payload.counts };
}

export async function readD1Backup(bucket, key) {
  if (!bucket || typeof bucket.get !== 'function') throw new Error('R2 backup binding BACKUPS is missing');
  const object = await bucket.get(key);
  if (!object) throw new Error(`backup object not found: ${key}`);
  const payload = JSON.parse(await object.text());
  await verifyBackup(payload);
  return payload;
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}
function literal(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (typeof value === 'boolean') return value ? '1' : '0';
  return `'${String(value).replace(/'/g, "''")}'`;
}

export function restoreSql(payload) {
  const statements = ['BEGIN'];
  for (const [table, rows] of Object.entries(payload.tables || {})) {
    if (!Array.isArray(rows) || !rows.length) continue;
    const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
    if (!columns.length) continue;
    const cols = columns.map(quoteIdent).join(', ');
    const values = rows.map((row) => `(${columns.map((c) => literal(row[c])).join(', ')})`).join(',\n');
    statements.push(`INSERT OR REPLACE INTO ${quoteIdent(table)} (${cols}) VALUES\n${values};`);
  }
  statements.push('COMMIT');
  return statements.join('\n');
}

// DB.batch already provides the transaction; do not emit BEGIN/COMMIT here.
export function restoreStatements(DB, payload) {
  const stmts = [];
  for (const [table, rows] of Object.entries(payload.tables || {})) {
    if (!Array.isArray(rows) || !rows.length) continue;
    const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
    if (!columns.length) continue;
    const sql = `INSERT OR REPLACE INTO ${quoteIdent(table)} (${columns.map(quoteIdent).join(', ')})
      VALUES (${columns.map(() => '?').join(', ')})`;
    for (const row of rows) {
      stmts.push(DB.prepare(sql).bind(...columns.map((c) => row[c] ?? null)));
    }
  }
  return stmts;
}

export async function restoreD1Backup(DB, payload) {
  await verifyBackup(payload);
  await DB.batch(restoreStatements(DB, payload));
  return payload.counts || Object.fromEntries(
    Object.entries(payload.tables || {}).map(([name, rows]) => [name, rows.length]),
  );
}

export async function verifyRestoredTables(DB, payload, tables = KEY_TABLES) {
  const result = {};
  let ok = true;
  for (const name of tables) {
    const expected = Array.isArray(payload.tables?.[name]) ? payload.tables[name].length : null;
    if (expected === null) continue;
    const row = await DB.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(name)}`).first();
    const actual = Number(row?.n || 0);
    result[name] = { expected, actual, ok: actual === expected };
    if (actual !== expected) ok = false;
  }
  return { ok, tables: result };
}
