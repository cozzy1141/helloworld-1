// GAP-036 · model metadata / vendors / prefill_group schema.
//
// Kept out of schema.sql (which is applied once at deploy) so an existing D1
// database created before this gap gains the tables lazily on first admin
// request, mirroring the billing/auth "ensure on first use" pattern.
// Partial unique indexes on soft-deleted rows follow upstream
// `uniqueIndex:...,where:deleted_at IS NULL`.

const DDL = [
  `CREATE TABLE IF NOT EXISTS vendors (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     name TEXT NOT NULL,
     description TEXT NOT NULL DEFAULT '',
     icon TEXT NOT NULL DEFAULT '',
     status INTEGER NOT NULL DEFAULT 1,
     created_time INTEGER NOT NULL DEFAULT 0,
     updated_time INTEGER NOT NULL DEFAULT 0,
     deleted_at INTEGER DEFAULT NULL
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uk_vendor_name_active
     ON vendors(name) WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_vendor_deleted_at ON vendors(deleted_at)`,

  `CREATE TABLE IF NOT EXISTS model_metadata (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     model_name TEXT NOT NULL,
     description TEXT NOT NULL DEFAULT '',
     icon TEXT NOT NULL DEFAULT '',
     tags TEXT NOT NULL DEFAULT '',
     vendor_id INTEGER NOT NULL DEFAULT 0,
     endpoints TEXT NOT NULL DEFAULT '',
     status INTEGER NOT NULL DEFAULT 1,
     sync_official INTEGER NOT NULL DEFAULT 1,
     name_rule INTEGER NOT NULL DEFAULT 0,
     created_time INTEGER NOT NULL DEFAULT 0,
     updated_time INTEGER NOT NULL DEFAULT 0,
     deleted_at INTEGER DEFAULT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_model_metadata_vendor ON model_metadata(vendor_id)`,
  `CREATE INDEX IF NOT EXISTS idx_model_metadata_deleted_at ON model_metadata(deleted_at)`,

  `CREATE TABLE IF NOT EXISTS prefill_group (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     name TEXT NOT NULL,
     type TEXT NOT NULL DEFAULT '',
     items TEXT NOT NULL DEFAULT '',
     description TEXT NOT NULL DEFAULT '',
     created_time INTEGER NOT NULL DEFAULT 0,
     updated_time INTEGER NOT NULL DEFAULT 0,
     deleted_at INTEGER DEFAULT NULL
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uk_prefill_name_active
     ON prefill_group(name) WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_prefill_group_type ON prefill_group(type)`,
];

const ensured = new WeakMap();

export async function ensureModelMetaSchema(DB) {
  if (!DB) return;
  if (ensured.has(DB)) return ensured.get(DB);
  const job = (async () => {
    for (const stmt of DDL) {
      try { await DB.prepare(stmt).run(); } catch (e) {
        // A concurrent isolate may have created the object between the
        // IF NOT EXISTS check and the DDL; retry-once semantics are not needed.
        if (!/already exists/i.test(String(e && e.message || e))) throw e;
      }
    }
  })();
  ensured.set(DB, job);
  try { await job; } catch (e) { ensured.delete(DB); throw e; }
}