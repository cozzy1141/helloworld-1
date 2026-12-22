-- Target-shape fixture for the S0 self-test only. It is NOT an implementation
-- and is never applied to a production DB. It proves every FAIL_TO_PASS check
-- has a passing path (the script must not fail vacuously).
DROP TABLE tasks;

CREATE TABLE tasks (
    task_id TEXT PRIMARY KEY,
    lane_id TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'queued'
        CHECK (state IN ('queued','claimed','running','settled','merged','deployed','canary','done')),
    claim_token_hash TEXT NOT NULL DEFAULT '',
    claim_owner TEXT NOT NULL DEFAULT '',
    claim_expires_at INTEGER NOT NULL DEFAULT 0,
    epoch INTEGER NOT NULL DEFAULT 0,
    sla_deadline_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_tasks_active_claim ON tasks(claim_token_hash)
    WHERE state IN ('claimed','running');
CREATE INDEX idx_tasks_sla_deadline ON tasks(sla_deadline_at)
    WHERE state NOT IN ('done');

CREATE TABLE task_events (
    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    from_state TEXT NOT NULL DEFAULT '',
    to_state TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
);
CREATE INDEX idx_task_events_task ON task_events(task_id, event_id);

CREATE TRIGGER task_events_no_update BEFORE UPDATE ON task_events
BEGIN
    SELECT RAISE(ABORT, 'task_events is append-only');
END;
CREATE TRIGGER task_events_no_delete BEFORE DELETE ON task_events
BEGIN
    SELECT RAISE(ABORT, 'task_events is append-only');
END;

CREATE TRIGGER tasks_running_requires_claim_ins BEFORE INSERT ON tasks
WHEN NEW.state = 'running' AND NEW.claim_token_hash = ''
BEGIN
    SELECT RAISE(ABORT, 'running requires claim');
END;
CREATE TRIGGER tasks_running_requires_claim_upd BEFORE UPDATE ON tasks
WHEN NEW.state = 'running' AND NEW.claim_token_hash = ''
BEGIN
    SELECT RAISE(ABORT, 'running requires claim');
END;

-- Registration probe only: a timestamp migration identity above the legacy
-- high-water. The real implementation must derive its version through the
-- bridgedb registry/ledger, never copy a literal. Allocate above the current
-- ledger high-water so the self-test stays valid as beta merges more layers.
INSERT INTO schema_migrations(version, name, checksum, applied_at, applied_by)
SELECT COALESCE(MAX(version), 0) + 1, '20261222000000_task_tracking',
       's0-fixture-not-a-migration', 0, 's0-fixture'
FROM schema_migrations;
