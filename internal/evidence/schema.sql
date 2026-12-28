-- C1 Evidence Registry schema (bridge DB, SQLite WAL, single writer).
-- Downward compatible: legacy rows import with provenance='legacy_import'
-- and computed gaps; nothing is backfilled by invention.
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

-- Versioned required-field sets per kind. Unknown kind / unknown version
-- is rejected at V1; adding a kind is a data row + code review, not a
-- free-form client choice. layer: task|build|env (three-layer generality).
CREATE TABLE IF NOT EXISTS kind_schemas (
  kind            TEXT NOT NULL,
  schema_version  INTEGER NOT NULL,
  layer           TEXT NOT NULL CHECK (layer IN ('task','build','env')),
  required_fields TEXT NOT NULL,          -- JSON array of field names
  PRIMARY KEY (kind, schema_version)
);

CREATE TABLE IF NOT EXISTS submissions (
  id              TEXT PRIMARY KEY,       -- ulid/uuid, server minted
  idempotency_key TEXT NOT NULL UNIQUE,   -- client supplied, retry-safe
  payload_hash    TEXT NOT NULL,          -- same key + diff payload = 409
  content_id      TEXT,                   -- v2 B1 evidence identity, unique
  kind            TEXT NOT NULL,
  schema_version  INTEGER NOT NULL,
  layer           TEXT NOT NULL CHECK (layer IN ('task','build','env')),
  subject_ref     TEXT NOT NULL,          -- session id / funnel row id / flag name
  stage           TEXT NOT NULL,          -- register|push|build|deploy|enable|true_row|settlement
  fields_json     TEXT NOT NULL,          -- validated fields, verbatim
  base_ref        TEXT,                   -- SERVER measured (ls-remote), never client
  provenance      TEXT NOT NULL DEFAULT 'live'
                  CHECK (provenance IN ('live','legacy_import')),
  -- C7 boundary: registry never stores a self-declared done. state here is
  -- evidence completeness only; done/true_row transitions belong to C3/C7.
  evidence_state  TEXT NOT NULL DEFAULT 'complete'
                  CHECK (evidence_state IN ('complete','gapped','legacy_unverified')),
  gaps_json       TEXT NOT NULL DEFAULT '[]',  -- machine gap codes, [] iff complete
  created_at      TEXT NOT NULL,          -- RFC3339 UTC, server clock
  FOREIGN KEY (kind, schema_version) REFERENCES kind_schemas(kind, schema_version),
  CHECK (evidence_state <> 'complete' OR gaps_json = '[]'),
  CHECK (provenance <> 'legacy_import' OR evidence_state <> 'complete'
         OR gaps_json = '[]')
);
CREATE INDEX IF NOT EXISTS idx_sub_subject ON submissions(subject_ref, stage);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sub_content ON submissions(content_id);
-- v2 B1: alias keys from content dedup (异 key 同证据), for 409判定.
CREATE TABLE IF NOT EXISTS submission_key_aliases (
  idempotency_key TEXT PRIMARY KEY,
  submission_id   TEXT NOT NULL,
  payload_hash    TEXT NOT NULL,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sub_state   ON submissions(evidence_state, created_at);

-- Append-only evidence rows, hash-chained per submission.
CREATE TABLE IF NOT EXISTS evidence_rows (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  submission_id TEXT NOT NULL REFERENCES submissions(id),
  kind          TEXT NOT NULL,            -- tests|smoke|head_readback|digest|pin|artifact|...
  sha_or_digest TEXT,                     -- 40-hex sha or sha256:<64hex>
  observed_at   TEXT NOT NULL,            -- when the fact was observed (source clock)
  source        TEXT NOT NULL,            -- who/what observed: ls-remote|runner|session:<id>|probe
  verdict_inputs TEXT NOT NULL DEFAULT '{}', -- JSON, inputs only, never a self verdict
  prev_hash     TEXT NOT NULL,
  row_hash      TEXT NOT NULL,
  evidence_row_id TEXT,                   -- v2 B1 fact identity, unique per submission
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ev_sub ON evidence_rows(submission_id, seq);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ev_rowid ON evidence_rows(submission_id, evidence_row_id);
CREATE TRIGGER IF NOT EXISTS evidence_no_update BEFORE UPDATE ON evidence_rows
BEGIN SELECT RAISE(ABORT,'evidence_rows append-only'); END;
CREATE TRIGGER IF NOT EXISTS evidence_no_delete BEFORE DELETE ON evidence_rows
BEGIN SELECT RAISE(ABORT,'evidence_rows append-only'); END;

-- Rejections are data: without them the denominator (e.g. 37/66) is lost.
CREATE TABLE IF NOT EXISTS rejection_log (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key TEXT,
  kind          TEXT,
  stage_failed  TEXT NOT NULL,            -- V0..V6
  gap_codes     TEXT NOT NULL,            -- JSON array
  shadow        INTEGER NOT NULL DEFAULT 0, -- 1 = shadow mode, logged not blocked
  created_at    TEXT NOT NULL
);

-- Flag registry shares the same gate: env flag without a consumer is
-- rejected at registration (shadow-on-no-consumer class of stall).
CREATE TABLE IF NOT EXISTS flag_registry (
  name          TEXT PRIMARY KEY,
  default_value TEXT NOT NULL,
  consumer      TEXT NOT NULL CHECK (length(trim(consumer)) > 0),
  exit_condition TEXT NOT NULL,
  submission_id TEXT REFERENCES submissions(id),
  created_at    TEXT NOT NULL
);

-- Migration ledger: re-running a batch is a no-op; counts must reconcile
-- in = imported_complete + imported_gapped + rejected.
CREATE TABLE IF NOT EXISTS migration_ledger (
  batch_id    TEXT PRIMARY KEY,
  source_desc TEXT NOT NULL,
  rows_in     INTEGER NOT NULL,
  imported_complete INTEGER NOT NULL,
  imported_gapped   INTEGER NOT NULL,
  rejected    INTEGER NOT NULL,
  ran_at      TEXT NOT NULL,
  CHECK (rows_in = imported_complete + imported_gapped + rejected)
);
