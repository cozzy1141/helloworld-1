package bridgedb

import (
	"database/sql"
	"path/filepath"
	"testing"
	"time"
)

// Merged acceptance: stock aggregate migration collapses a production-scale
// fixture (200k duplicate illegal_transition rows over 207 sessions, the
// 2026-12-24 shape at ~1/7.4 scale) to 207 rows preserving the total count.
// Fail-first: on the pre-merge baseline the migration is not registered.
func TestDBBlockedMergeAggregateMigrationFixture200k(t *testing.T) {
	var mig *migration
	for i := range migrations {
		if migrations[i].ID == "20261224110400_lane_events_aggregate" {
			mig = &migrations[i]
			break
		}
	}
	if mig == nil {
		t.Fatal("migration 20261224110400_lane_events_aggregate not registered")
	}
	path := filepath.Join(t.TempDir(), "fixture.db")
	db, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	// Pre-migration lane_events shape (schemaV13).
	if _, err := db.Exec(`
CREATE TABLE lane_events (
	event_id INTEGER PRIMARY KEY AUTOINCREMENT,
	lane_id TEXT NOT NULL, kind TEXT NOT NULL,
	from_state TEXT NOT NULL DEFAULT '', to_state TEXT NOT NULL DEFAULT '',
	source TEXT NOT NULL DEFAULT '', external_id TEXT NOT NULL DEFAULT '',
	reason TEXT NOT NULL DEFAULT '', payload_json TEXT NOT NULL DEFAULT '{}',
	created_at INTEGER NOT NULL
);
CREATE INDEX idx_lane_events_lane ON lane_events(lane_id, event_id);`); err != nil {
		t.Fatalf("fixture schema: %v", err)
	}
	if _, err := db.Exec(`
WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM c WHERE n<200000)
INSERT INTO lane_events(lane_id,kind,from_state,to_state,source,reason,created_at)
SELECT 'lane-'||(n%207),'illegal_transition','blocked','stalled','reconcile','illegal',1000+n FROM c`); err != nil {
		t.Fatalf("fixture fill: %v", err)
	}
	start := time.Now()
	if _, err := db.Exec(mig.SQL); err != nil {
		t.Fatalf("migration exec: %v", err)
	}
	elapsed := time.Since(start)
	var rows, total int64
	if err := db.QueryRow(`SELECT COUNT(*), COALESCE(SUM(repeat_count),0) FROM lane_events`).Scan(&rows, &total); err != nil {
		t.Fatalf("post count: %v", err)
	}
	t.Logf("migration fixture 200000 -> %d rows sum(repeat_count)=%d in %s", rows, total, elapsed)
	if rows != 207 || total != 200000 {
		t.Fatalf("rows=%d sum=%d, want 207/200000", rows, total)
	}
	// Partial unique index enforces the aggregate key after migration.
	var idx string
	if err := db.QueryRow(`SELECT name FROM sqlite_master WHERE type='index' AND name='idx_lane_events_agg'`).Scan(&idx); err != nil {
		t.Fatalf("idx_lane_events_agg missing: %v", err)
	}
}
