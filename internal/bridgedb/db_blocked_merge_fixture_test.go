package bridgedb

import (
	"context"
	"path/filepath"
	"testing"
	"time"
)

// Stock fixture at production shape scaled down: 200k duplicate
// illegal_transition rows across 207 sessions must collapse to 207 rows
// (sum repeat_count=200k) when the aggregate migration applies on open.
// Fail-first: on the pre-merge baseline no migration exists and the
// 200k rows survive reopen, so this is red behaviourally.
func TestDBBlockedMergeMigrationFixture200k(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "bridge.db")
	store, err := Open(ctx, Options{Path: path, NoRegister: true})
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	db := store.SQL()
	// Rewind to pre-aggregate-migration shape (no-op on baseline).
	for _, q := range []string{
		`DROP INDEX IF EXISTS idx_lane_events_agg`,
		`DELETE FROM schema_migrations WHERE name='20261224110400_lane_events_aggregate'`,
	} {
		if _, err := db.ExecContext(ctx, q); err != nil {
			t.Fatalf("rewind %q: %v", q, err)
		}
	}
	// Drop aggregate columns if present so the migration re-adds them.
	rows, err := db.QueryContext(ctx, `SELECT name FROM pragma_table_info('lane_events')`)
	if err != nil {
		t.Fatal(err)
	}
	cols := map[string]bool{}
	for rows.Next() {
		var n string
		if err := rows.Scan(&n); err != nil {
			t.Fatal(err)
		}
		cols[n] = true
	}
	rows.Close()
	for _, c := range []string{"repeat_count", "first_seen", "last_seen"} {
		if cols[c] {
			if _, err := db.ExecContext(ctx, `ALTER TABLE lane_events DROP COLUMN `+c); err != nil {
				t.Fatalf("drop column %s: %v", c, err)
			}
		}
	}
	start := time.Now()
	if _, err := db.ExecContext(ctx, `
		WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM c WHERE n<200000)
		INSERT INTO lane_events(lane_id,kind,from_state,to_state,source,created_at)
		SELECT 'lane-'||(n%207),'illegal_transition','blocked','stalled','reconciler',1000+n FROM c`); err != nil {
		t.Fatalf("seed 200k: %v", err)
	}
	t.Logf("seed 200k rows in %s", time.Since(start))
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}

	start = time.Now()
	store, err = Open(ctx, Options{Path: path, NoRegister: true})
	if err != nil {
		t.Fatalf("reopen (migration): %v", err)
	}
	defer store.Close()
	t.Logf("reopen+migration in %s", time.Since(start))
	var n, sum int64
	if err := store.SQL().QueryRowContext(ctx,
		`SELECT COUNT(*), COALESCE(SUM(repeat_count),0) FROM lane_events WHERE kind='illegal_transition'`).
		Scan(&n, &sum); err != nil {
		t.Fatalf("count after migration (repeat_count missing?): %v", err)
	}
	if n != 207 || sum != 200000 {
		t.Fatalf("rows=%d sum(repeat_count)=%d, want 207/200000", n, sum)
	}
}
