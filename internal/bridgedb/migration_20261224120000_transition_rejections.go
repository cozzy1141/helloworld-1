package bridgedb

// K-A: bounded aggregate counter for rejected/illegal transitions.
// Key space is finite (states x reason x actor x hour window); detail
// is sampled into task_events at most once per key per window.
func init() {
	registerTimestampMigration(
		"20261224120000_transition_rejections",
		"transition_rejections",
		`CREATE TABLE transition_rejections (
	task_id TEXT NOT NULL,
	from_state TEXT NOT NULL,
	to_state TEXT NOT NULL,
	reason_code TEXT NOT NULL DEFAULT '',
	actor_class TEXT NOT NULL DEFAULT '',
	window_bucket INTEGER NOT NULL,
	count INTEGER NOT NULL DEFAULT 0,
	first_at INTEGER,
	last_at INTEGER,
	PRIMARY KEY (task_id, from_state, to_state, reason_code, actor_class, window_bucket)
);`,
	)
}
