-- C7 State Guard schema, Go port (funnel128 14/c7-state-guard/schema.sql).
-- Namespace: every table/view/trigger carries the c7_ prefix so it can
-- land in bridge.db beside C1 evidence_rows without collision
-- (trunk32-25 conflict note). Column names/semantics unchanged.
-- C7 State Guard: fake-done made unrepresentable (SQLite, bridge WAL store).
-- Generic over: session tasks, funnel rows, any work item.
--   profile='delivery' : ready->running->awaiting_merge->merged->built->deployed->enabled->done
--   profile='generic'  : ready->running->done (verdict c7_evidence still mandatory)
--   layer: task | construction | environment (generic funnel layers)
-- Trust boundary: DB constraints stop every application writer, including
-- hand-written SQL through the app connection. A writer with raw file access
-- can rewrite anything; that is why verdict c7_evidence carries a signature
-- (key held outside the DB, verified by the verifier service) and both
-- c7_evidence and audit rows are hash-chained so rewrites are detectable.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS c7_evidence (
  id           TEXT PRIMARY KEY,
  item_id      TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN
                 ('registration','test','smoke','merge','build','deploy',
                  'enable','verdict','reopen','blocker','note')),
  verdict      TEXT CHECK (verdict IN ('PASS','FAIL','UNKNOWN','WARN')),
  level        TEXT CHECK (level IN ('L1','L2','L3','L4')),
  sha          TEXT,
  digest       TEXT,
  source       TEXT NOT NULL,             -- where the fact was read from
  actor        TEXT NOT NULL,
  actor_role   TEXT NOT NULL CHECK (actor_role IN
                 ('executor','verifier','system','owner')),
  observed_at  TEXT NOT NULL,             -- ISO-8601 UTC, when fact was true
  payload_json TEXT NOT NULL DEFAULT '{}',
  prev_hash    TEXT NOT NULL,
  row_hash     TEXT NOT NULL UNIQUE,
  signature    TEXT,                      -- verifier signature over row_hash
  key_id       TEXT,
  created_at   TEXT NOT NULL,
  CHECK (kind <> 'verdict' OR verdict IS NOT NULL),
  CHECK (verdict IS NULL OR verdict <> 'PASS' OR level IS NOT NULL),
  CHECK (kind NOT IN ('merge','build','deploy','enable') OR verdict IS NOT NULL),
  CHECK (digest IS NULL OR (length(digest) = 71
         AND substr(digest,1,7) = 'sha256:'
         AND substr(digest,8) NOT GLOB '*[^0-9a-f]*'))
);

CREATE TABLE IF NOT EXISTS c7_work_item (
  id                  TEXT PRIMARY KEY,
  kind                TEXT NOT NULL CHECK (kind IN
                        ('session_task','funnel_row','generic')),
  profile             TEXT NOT NULL CHECK (profile IN ('delivery','generic')),
  layer               TEXT NOT NULL CHECK (layer IN
                        ('task','construction','environment')),
  title               TEXT NOT NULL,
  state               TEXT NOT NULL CHECK (state IN
                        ('ready','running','blocked','awaiting_merge','merged',
                         'built','deployed','enabled','done','failed','cancelled')),
  owner               TEXT,
  executor            TEXT,
  priority            TEXT NOT NULL DEFAULT 'P1' CHECK (priority IN ('P0','P1','P2')),
  deadline            TEXT,
  blocker_reason      TEXT,
  head_sha            TEXT,
  digest              TEXT,
  flag_name           TEXT,
  verdict_evidence_id TEXT REFERENCES c7_evidence(id),
  done_at             TEXT,
  reopen_count        INTEGER NOT NULL DEFAULT 0 CHECK (reopen_count >= 0),
  version             INTEGER NOT NULL DEFAULT 1,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  -- blocked is unrepresentable without a named owner, deadline, reason.
  -- Placeholder owners ('待beta锁' style) are rejected structurally.
  CHECK (state <> 'blocked' OR (
           owner IS NOT NULL AND length(trim(owner)) >= 2
           AND owner NOT LIKE '待%' AND owner NOT IN ('TBD','unknown','none','-')
           AND deadline IS NOT NULL
           AND blocker_reason IS NOT NULL AND length(trim(blocker_reason)) >= 4)),
  -- done is unrepresentable without a verdict c7_evidence FK + timestamp.
  CHECK (state <> 'done' OR (verdict_evidence_id IS NOT NULL AND done_at IS NOT NULL)),
  CHECK (state = 'done' OR done_at IS NULL),
  -- delivery chain: merged onward needs head_sha; built onward needs digest
  -- ('succeeded without digest' is unrepresentable).
  CHECK (profile <> 'delivery' OR state NOT IN
           ('merged','built','deployed','enabled','done') OR head_sha IS NOT NULL),
  CHECK (profile <> 'delivery' OR state NOT IN
           ('built','deployed','enabled','done')
         OR digest IS NOT NULL),
  -- v2 B3: digest is sha256:<64hex> only; tags never pose as digest.
  CHECK (digest IS NULL OR (length(digest) = 71
         AND substr(digest,1,7) = 'sha256:'
         AND substr(digest,8) NOT GLOB '*[^0-9a-f]*')),
  CHECK (state NOT IN ('failed','cancelled')
         OR (blocker_reason IS NOT NULL AND length(trim(blocker_reason)) >= 4))
);

CREATE TABLE IF NOT EXISTS c7_allowed_transition (
  profile    TEXT NOT NULL,
  from_state TEXT NOT NULL,
  to_state   TEXT NOT NULL,
  PRIMARY KEY (profile, from_state, to_state)
);
INSERT OR IGNORE INTO c7_allowed_transition VALUES
  ('delivery','ready','running'),('delivery','ready','blocked'),
  ('delivery','ready','cancelled'),
  ('delivery','running','blocked'),('delivery','running','ready'),
  ('delivery','running','awaiting_merge'),
  ('delivery','running','failed'),('delivery','running','cancelled'),
  ('delivery','blocked','running'),('delivery','blocked','ready'),
  ('delivery','blocked','cancelled'),
  ('delivery','awaiting_merge','merged'),('delivery','awaiting_merge','running'),
  ('delivery','awaiting_merge','blocked'),
  ('delivery','merged','built'),('delivery','merged','blocked'),
  ('delivery','built','deployed'),('delivery','built','blocked'),
  ('delivery','deployed','enabled'),('delivery','deployed','blocked'),
  ('delivery','enabled','done'),('delivery','enabled','blocked'),
  ('delivery','done','ready'),              -- reopen only
  ('delivery','failed','ready'),('delivery','cancelled','ready'),
  ('generic','ready','running'),('generic','ready','blocked'),
  ('generic','ready','cancelled'),
  ('generic','running','blocked'),('generic','running','ready'),
  ('generic','running','done'),
  ('generic','running','failed'),('generic','running','cancelled'),
  ('generic','blocked','running'),('generic','blocked','ready'),
  ('generic','blocked','cancelled'),
  ('generic','done','ready'),               -- reopen only
  ('generic','failed','ready'),('generic','cancelled','ready');

CREATE TABLE IF NOT EXISTS c7_audit_log (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id     TEXT NOT NULL,
  event       TEXT NOT NULL,   -- created|state|c7_evidence
  from_state  TEXT,
  to_state    TEXT,
  actor       TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}',
  prev_hash   TEXT,
  row_hash    TEXT,            -- filled once by guard API; NULL = bypass/tamper
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Rejected transition attempts, logged by the guard API in a separate
-- transaction after the guarded transaction aborts (a trigger cannot both
-- abort and persist a row). Direct-SQL rejects are not counted here; they
-- are visible as missing audit rows, never as silent success.
CREATE TABLE IF NOT EXISTS c7_transition_reject (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    TEXT,
  from_state TEXT,
  to_state   TEXT,
  actor      TEXT,
  reason     TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Legacy staging: unconstrained import of pre-guard rows (task-table etc.)
-- for the cleanup inventory. Nothing here is truth; it is a worklist.
CREATE TABLE IF NOT EXISTS c7_legacy_item (
  id TEXT, state TEXT, owner TEXT, deadline TEXT,
  head_sha TEXT, digest TEXT, verdict_evidence_id TEXT, raw_json TEXT
);

-- ---------- triggers: birth, transitions, immutability ----------
CREATE TRIGGER IF NOT EXISTS c7_trg_item_birth
BEFORE INSERT ON c7_work_item
WHEN NEW.state <> 'ready' OR NEW.done_at IS NOT NULL
     OR NEW.verdict_evidence_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'item must be born ready, never done');
END;

CREATE TRIGGER IF NOT EXISTS c7_trg_item_transition
BEFORE UPDATE OF state ON c7_work_item
WHEN NEW.state <> OLD.state
BEGIN
  SELECT RAISE(ABORT, 'transition not allowed for profile')
  WHERE NOT EXISTS (SELECT 1 FROM c7_allowed_transition
                    WHERE profile = NEW.profile
                      AND from_state = OLD.state AND to_state = NEW.state);
  -- merged: merge c7_evidence PASS bound to the exact head_sha
  SELECT RAISE(ABORT, 'merged requires merge PASS c7_evidence for head_sha')
  WHERE NEW.state = 'merged' AND NOT EXISTS (
    SELECT 1 FROM c7_evidence WHERE item_id = NEW.id AND kind = 'merge'
      AND verdict = 'PASS' AND sha = NEW.head_sha);
  -- built: build c7_evidence PASS bound to the exact digest
  SELECT RAISE(ABORT, 'built requires build PASS c7_evidence for digest')
  WHERE NEW.state = 'built' AND NOT EXISTS (
    SELECT 1 FROM c7_evidence WHERE item_id = NEW.id AND kind = 'build'
      AND verdict = 'PASS' AND digest = NEW.digest);
  -- deployed: deploy c7_evidence PASS whose pin readback equals the digest
  SELECT RAISE(ABORT, 'deployed requires deploy PASS with pin_digest = digest')
  WHERE NEW.state = 'deployed' AND NOT EXISTS (
    SELECT 1 FROM c7_evidence WHERE item_id = NEW.id AND kind = 'deploy'
      AND verdict = 'PASS' AND digest = NEW.digest
      AND json_extract(payload_json, '$.pin_digest') = NEW.digest);
  -- enabled: enable c7_evidence PASS with flag readback (when a flag is named)
  SELECT RAISE(ABORT, 'enabled requires enable PASS c7_evidence with flag readback')
  WHERE NEW.state = 'enabled' AND NOT EXISTS (
    SELECT 1 FROM c7_evidence WHERE item_id = NEW.id AND kind = 'enable'
      AND verdict = 'PASS'
      AND (NEW.flag_name IS NULL
           OR json_extract(payload_json, '$.flag_name') = NEW.flag_name));
  -- done: only a signed, independent verifier PASS can close an item.
  -- Evidence layers: L2 mandatory; P0 also L3; otherwise L1 or L3.
  -- Any WARN in the verdict payload voids PASS (WARN => UNKNOWN rule).
  SELECT RAISE(ABORT, 'done requires signed independent verifier PASS (L2, P0:+L3, else L1|L3, warn=0)')
  WHERE NEW.state = 'done' AND NOT EXISTS (
    SELECT 1 FROM c7_evidence e
    WHERE e.id = NEW.verdict_evidence_id AND e.item_id = NEW.id
      AND e.kind = 'verdict' AND e.verdict = 'PASS'
      AND e.actor_role = 'verifier'
      AND e.actor IS NOT NEW.executor
      AND e.signature IS NOT NULL AND length(e.signature) >= 16
      AND e.key_id IS NOT NULL
      AND COALESCE(json_extract(e.payload_json, '$.warn_count'), 0) = 0
      AND EXISTS (SELECT 1 FROM json_each(e.payload_json, '$.levels')
                  WHERE value = 'L2')
      AND (NEW.priority <> 'P0' OR EXISTS
             (SELECT 1 FROM json_each(e.payload_json, '$.levels')
              WHERE value = 'L3'))
      AND (NEW.priority = 'P0' OR EXISTS
             (SELECT 1 FROM json_each(e.payload_json, '$.levels')
              WHERE value IN ('L1','L3'))));
  -- reopen: leaving done requires a reopen c7_evidence row newer than done_at
  SELECT RAISE(ABORT, 'reopen requires reopen c7_evidence after done_at')
  WHERE OLD.state = 'done' AND NOT EXISTS (
    SELECT 1 FROM c7_evidence WHERE item_id = NEW.id AND kind = 'reopen'
      AND created_at > OLD.done_at);
END;

-- Identity fields cannot be rewritten to launder a verdict after the fact.
CREATE TRIGGER IF NOT EXISTS c7_trg_item_immutable
BEFORE UPDATE ON c7_work_item
WHEN (OLD.state IN ('merged','built','deployed','enabled','done')
        AND NEW.head_sha IS NOT OLD.head_sha)
     OR (OLD.state IN ('built','deployed','enabled','done')
        AND NEW.digest IS NOT OLD.digest)
     OR (OLD.state = 'done' AND NEW.executor IS NOT OLD.executor)
     OR (OLD.state = 'done' AND NEW.state = 'done'
         AND (NEW.done_at IS NOT OLD.done_at
              OR NEW.verdict_evidence_id IS NOT OLD.verdict_evidence_id))
BEGIN
  SELECT RAISE(ABORT, 'head_sha/digest/executor immutable once past their gate');
END;

-- Verdict PASS c7_evidence can only be written by a verifier, signed.
CREATE TRIGGER IF NOT EXISTS c7_trg_evidence_verdict
BEFORE INSERT ON c7_evidence
WHEN NEW.kind = 'verdict' AND NEW.verdict = 'PASS'
     AND (NEW.actor_role <> 'verifier' OR NEW.signature IS NULL
          OR length(NEW.signature) < 16 OR NEW.key_id IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'verdict PASS requires signed verifier c7_evidence');
END;

-- Append-only: c7_evidence and audit history cannot be edited or deleted.
-- Sole exception: audit row_hash may be filled exactly once (NULL -> value)
-- by the guard API in the same transaction that caused the audit row.
CREATE TRIGGER IF NOT EXISTS c7_trg_evidence_no_update
BEFORE UPDATE ON c7_evidence
BEGIN SELECT RAISE(ABORT, 'c7_evidence is append-only'); END;
CREATE TRIGGER IF NOT EXISTS c7_trg_evidence_no_delete
BEFORE DELETE ON c7_evidence
BEGIN SELECT RAISE(ABORT, 'c7_evidence is append-only'); END;
CREATE TRIGGER IF NOT EXISTS c7_trg_audit_no_delete
BEFORE DELETE ON c7_audit_log
BEGIN SELECT RAISE(ABORT, 'c7_audit_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS c7_trg_audit_no_update
BEFORE UPDATE ON c7_audit_log
WHEN OLD.row_hash IS NOT NULL
     OR NEW.item_id IS NOT OLD.item_id OR NEW.event IS NOT OLD.event
     OR NEW.from_state IS NOT OLD.from_state OR NEW.to_state IS NOT OLD.to_state
     OR NEW.detail_json IS NOT OLD.detail_json
BEGIN SELECT RAISE(ABORT, 'c7_audit_log is append-only (hash fill-once only)'); END;

-- ---------- triggers: audit capture (every writer, incl. direct SQL) ----------
CREATE TRIGGER IF NOT EXISTS c7_trg_audit_created
AFTER INSERT ON c7_work_item
BEGIN
  INSERT INTO c7_audit_log(item_id, event, from_state, to_state, actor)
  VALUES (NEW.id, 'created', NULL, NEW.state, NEW.owner);
END;
CREATE TRIGGER IF NOT EXISTS c7_trg_audit_state
AFTER UPDATE OF state ON c7_work_item
WHEN NEW.state <> OLD.state
BEGIN
  INSERT INTO c7_audit_log(item_id, event, from_state, to_state, actor)
  VALUES (NEW.id, 'state', OLD.state, NEW.state, NEW.owner);
END;
CREATE TRIGGER IF NOT EXISTS c7_trg_audit_evidence
AFTER INSERT ON c7_evidence
BEGIN
  INSERT INTO c7_audit_log(item_id, event, from_state, to_state, actor, detail_json)
  VALUES (NEW.item_id, 'c7_evidence', NULL, NEW.kind, NEW.actor,
          json_object('evidence_id', NEW.id, 'verdict', NEW.verdict));
END;

-- ---------- views: funnel projection + metrics + legacy violations ----------
CREATE VIEW IF NOT EXISTS c7_v_stage_counts AS
  SELECT profile, layer, state, COUNT(*) AS n FROM c7_work_item
  GROUP BY profile, layer, state;

CREATE VIEW IF NOT EXISTS c7_v_metrics AS
  SELECT
    (SELECT COUNT(*) FROM c7_work_item)                                   AS items,
    (SELECT COUNT(*) FROM c7_work_item WHERE state = 'done')              AS done,
    (SELECT COUNT(*) FROM c7_work_item WHERE state = 'done'
       AND verdict_evidence_id IS NULL)                                AS fake_done,
    (SELECT COUNT(*) FROM c7_work_item WHERE state = 'blocked')           AS blocked,
    (SELECT COUNT(*) FROM c7_work_item WHERE state = 'blocked'
       AND (owner IS NULL OR deadline IS NULL))                        AS blocked_unnamed,
    (SELECT COALESCE(SUM(reopen_count), 0) FROM c7_work_item)             AS reopens,
    (SELECT COUNT(*) FROM c7_transition_reject)                           AS rejects,
    (SELECT COUNT(*) FROM c7_audit_log WHERE row_hash IS NULL)            AS audit_unhashed,
    (SELECT COUNT(*) FROM c7_evidence WHERE kind = 'verdict'
       AND verdict = 'PASS')                                           AS verdict_pass;

CREATE VIEW IF NOT EXISTS c7_v_legacy_violations AS
  SELECT id, state,
    CASE
      WHEN state IN ('done','true_row') AND verdict_evidence_id IS NULL
        THEN 'fake_done_no_verdict'
      WHEN state IN ('built','deployed','enabled','done','succeeded')
           AND (digest IS NULL OR length(digest) < 12)
        THEN 'succeeded_no_digest'
      WHEN state = 'blocked' AND (owner IS NULL OR owner LIKE '待%'
           OR deadline IS NULL)
        THEN 'blocked_unnamed_or_no_deadline'
      WHEN state IN ('merged','built','deployed','enabled','done')
           AND head_sha IS NULL
        THEN 'merged_no_head_sha'
      ELSE 'ok'
    END AS violation
  FROM c7_legacy_item;
