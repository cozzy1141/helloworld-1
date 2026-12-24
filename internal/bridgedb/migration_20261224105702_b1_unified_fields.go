// B1 unified fields expand (taskbook-B1-unified-fields, PLAN §1.3).
// Expand-only: every new column is nullable, old rows backfill NULL
// (missing != 0 / UNKNOWN, never a fabricated value). No contract step,
// no flag flip, shadow recording only. Reuse: tasks.epoch is claim_epoch,
// tasks.claim_owner is owner, tasks.sla_deadline_at is deadline,
// tasks.state is state — not duplicated here.
package bridgedb

func init() {
	registerTimestampMigration(
		"20261224105702_b1_unified_fields",
		"b1_unified_fields",
		`ALTER TABLE tasks ADD COLUMN parent_task_id TEXT;
ALTER TABLE tasks ADD COLUMN kind TEXT CHECK (kind IS NULL OR kind IN ('task','incident'));
ALTER TABLE tasks ADD COLUMN phase TEXT;
ALTER TABLE tasks ADD COLUMN state_since INTEGER;
ALTER TABLE tasks ADD COLUMN version INTEGER;
ALTER TABLE tasks ADD COLUMN dedup_key TEXT;
ALTER TABLE tasks ADD COLUMN successor_of TEXT;
ALTER TABLE tasks ADD COLUMN superseded_by TEXT;
ALTER TABLE tasks ADD COLUMN blocked_reason TEXT;
ALTER TABLE tasks ADD COLUMN unblock_condition TEXT;
ALTER TABLE tasks ADD COLUMN waiting_since INTEGER;
ALTER TABLE tasks ADD COLUMN decision_ref TEXT;
ALTER TABLE tasks ADD COLUMN parked_checkpoint_ref TEXT;
ALTER TABLE tasks ADD COLUMN dead_letter_reason TEXT;
ALTER TABLE tasks ADD COLUMN redrive_count INTEGER;
ALTER TABLE tasks ADD COLUMN trust_grade TEXT CHECK (trust_grade IS NULL OR trust_grade IN ('verified','evidenced','claimed'));
ALTER TABLE tasks ADD COLUMN topology TEXT CHECK (topology IS NULL OR topology IN ('pipeline','coordinator','fanout','verifier','race','debate'));
ALTER TABLE tasks ADD COLUMN fact_class TEXT;
ALTER TABLE tasks ADD COLUMN stopping_kind TEXT;
ALTER TABLE tasks ADD COLUMN guardrail_class_json TEXT;
ALTER TABLE tasks ADD COLUMN guardrail_refs_json TEXT;
ALTER TABLE tasks ADD COLUMN last_handle_at INTEGER;
ALTER TABLE tasks ADD COLUMN last_handle_event_id INTEGER;
ALTER TABLE tasks ADD COLUMN stall_count INTEGER;
ALTER TABLE tasks ADD COLUMN stall_policy TEXT;
ALTER TABLE tasks ADD COLUMN budget_json TEXT;
ALTER TABLE tasks ADD COLUMN acceptance_ref TEXT;
ALTER TABLE tasks ADD COLUMN rubric_ref TEXT;
ALTER TABLE tasks ADD COLUMN rubric_hash TEXT;
ALTER TABLE tasks ADD COLUMN eval_gate_kind TEXT;
ALTER TABLE tasks ADD COLUMN eval_return_state TEXT;
ALTER TABLE tasks ADD COLUMN verifier_required INTEGER;
ALTER TABLE tasks ADD COLUMN fingerprint TEXT;
ALTER TABLE tasks ADD COLUMN prev_incident_id TEXT;
ALTER TABLE tasks ADD COLUMN recurrence_count INTEGER;
ALTER TABLE tasks ADD COLUMN observation_until INTEGER;
ALTER TABLE tasks ADD COLUMN weight REAL;
ALTER TABLE tasks ADD COLUMN weight_table_ver TEXT;
ALTER TABLE tasks ADD COLUMN intent_at INTEGER;
ALTER TABLE tasks ADD COLUMN task_class TEXT;
ALTER TABLE tasks ADD COLUMN reuse_refs_json TEXT;

CREATE UNIQUE INDEX idx_tasks_dedup_active ON tasks(dedup_key)
	WHERE dedup_key IS NOT NULL AND state NOT IN ('done','cancelled','failed');
CREATE INDEX idx_tasks_parent ON tasks(parent_task_id) WHERE parent_task_id IS NOT NULL;
CREATE INDEX idx_tasks_fingerprint ON tasks(fingerprint) WHERE fingerprint IS NOT NULL;

CREATE TRIGGER tasks_intent_at_immutable BEFORE UPDATE OF intent_at ON tasks
WHEN OLD.intent_at IS NOT NULL AND NEW.intent_at IS NOT OLD.intent_at
BEGIN
	SELECT RAISE(ABORT, 'intent_at is immutable');
END;

CREATE TABLE attempts (
	attempt_id TEXT PRIMARY KEY,
	task_id TEXT NOT NULL,
	attempt_no INTEGER,
	role TEXT CHECK (role IS NULL OR role IN ('maker','verifier','investigator')),
	group_id TEXT,
	session_ref TEXT,
	executor_ref TEXT,
	claim_epoch INTEGER,
	lease_expires_at INTEGER,
	prev_attempt_id TEXT,
	delta_declared TEXT,
	failure_packet_ref TEXT,
	outcome TEXT,
	evidence_refs_json TEXT,
	heartbeat_at INTEGER,
	transcript_bytes INTEGER,
	input_packet_ref TEXT,
	input_packet_hash TEXT,
	token_usage_json TEXT,
	provider TEXT,
	model TEXT,
	model_role TEXT CHECK (model_role IS NULL OR model_role IN ('stable','temp','fallback','banned')),
	route_reason TEXT CHECK (route_reason IS NULL OR route_reason IN ('stable','fallback_degraded','temp','pinned','break_glass')),
	first_turn_model TEXT,
	probe_ref TEXT,
	created_at INTEGER,
	updated_at INTEGER
);
CREATE INDEX idx_attempts_task ON attempts(task_id, attempt_no);
CREATE INDEX idx_attempts_group ON attempts(group_id) WHERE group_id IS NOT NULL;

ALTER TABLE task_events ADD COLUMN attempt_id TEXT;
ALTER TABLE task_events ADD COLUMN handle TEXT;
ALTER TABLE task_events ADD COLUMN evidence_refs_json TEXT;
ALTER TABLE task_events ADD COLUMN reason_code TEXT;
ALTER TABLE task_events ADD COLUMN actor TEXT;
ALTER TABLE task_events ADD COLUMN idempotency_key TEXT;
CREATE UNIQUE INDEX idx_task_events_idempotency ON task_events(idempotency_key)
	WHERE idempotency_key IS NOT NULL;

CREATE TABLE model_registry (
	provider TEXT NOT NULL,
	model TEXT NOT NULL,
	role TEXT NOT NULL CHECK (role IN ('stable','temp','fallback','banned')),
	state TEXT NOT NULL CHECK (state IN ('active','degraded','half_open','down','banned')),
	pinned_by TEXT CHECK (pinned_by IS NULL OR pinned_by IN ('user','auto')),
	probe_gated INTEGER,
	cred_ref TEXT,
	quota_note TEXT,
	updated_at INTEGER,
	updated_by TEXT,
	reason TEXT,
	PRIMARY KEY (provider, model)
);

INSERT OR IGNORE INTO model_registry(provider, model, role, state, pinned_by, reason) VALUES
	('gptload','deepseek-v4.1-flash','banned','banned','user','deleted upstream; never restore (MEMORY 2026-12-24)'),
	('gptload','deepseek-v4.1-flash-1214','banned','banned','user','-1214 variant banned (MEMORY 2026-12-24)'),
	('opencode','deepseek','banned','banned','user','opencode DeepSeek stopped (MEMORY 2026-12-24)'),
	('gpt','codex','banned','banned','user','gpt/codex removed (MEMORY 2026-12-24)'),
	('unknown','muse-ember','banned','banned','user','410 ModelDeprecated (MEMORY 2026-12-24)'),
	('unknown','gemini-4-neon','banned','banned','user','WAF blocked (MEMORY 2026-12-24)'),
	('subq','subq-savant-1.5','temp','down','user','pinned awaiting user order; auto logic must not enable');
`,
	)
}
