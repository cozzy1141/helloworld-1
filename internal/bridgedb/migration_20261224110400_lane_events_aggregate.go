package bridgedb

// lane_events aggregate kinds (illegal_transition, activity_after_terminal)
// were appended once per reconcile pass with no dedup: 1.486M rows for 207
// lanes in production (2026-12-24). This migration collapses existing
// duplicates into one row per (lane_id,kind,from_state,to_state) carrying
// repeat_count/first_seen/last_seen, then enforces it with a partial unique
// index so AppendLaneEvent can upsert. Other kinds stay append-only.
func init() {
	registerTimestampMigration(
		"20261224110400_lane_events_aggregate",
		"lane_events_aggregate",
		`ALTER TABLE lane_events ADD COLUMN repeat_count INTEGER NOT NULL DEFAULT 1;
ALTER TABLE lane_events ADD COLUMN first_seen INTEGER NOT NULL DEFAULT 0;
ALTER TABLE lane_events ADD COLUMN last_seen INTEGER NOT NULL DEFAULT 0;
UPDATE lane_events SET first_seen=created_at, last_seen=created_at WHERE first_seen=0;
WITH agg AS (
	SELECT lane_id,kind,from_state,to_state,COUNT(*) AS c,
		MIN(created_at) AS f, MAX(created_at) AS l, MIN(event_id) AS keep
	FROM lane_events
	WHERE kind IN ('illegal_transition','activity_after_terminal')
	GROUP BY lane_id,kind,from_state,to_state
)
UPDATE lane_events SET repeat_count=agg.c, first_seen=agg.f, last_seen=agg.l
FROM agg WHERE agg.keep=lane_events.event_id;
DELETE FROM lane_events
WHERE kind IN ('illegal_transition','activity_after_terminal')
AND event_id NOT IN (SELECT MIN(event_id) FROM lane_events
	WHERE kind IN ('illegal_transition','activity_after_terminal')
	GROUP BY lane_id,kind,from_state,to_state);
CREATE UNIQUE INDEX IF NOT EXISTS idx_lane_events_agg
	ON lane_events(lane_id,kind,from_state,to_state)
	WHERE kind IN ('illegal_transition','activity_after_terminal');
`,
	)
}
