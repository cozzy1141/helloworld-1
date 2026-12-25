package credevents

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"
)

// Frozen acceptance: after index slimming, existing cred queries keep
// results and gain no full table scan (EXPLAIN evidence).
func TestCredIndexSlimmingExplain(t *testing.T) {
	st, _ := openTemp(t, time.UnixMilli(1_700_000_000_000))
	ctx := context.Background()
	for i := 0; i < 200; i++ {
		_, err := st.AppendEvent(ctx, Event{
			EventID: fmt.Sprintf("ev-%d", i), TS: 1_700_000_000_000 + int64(i),
			Event: "use.git", Decision: "allow", Repo: "a/b", Ref: "refs/heads/main",
			Lane: "lane-1", Trace: "trace-1", Capability: "cap-1",
		})
		if err != nil {
			t.Fatalf("append %d: %v", i, err)
		}
	}
	// Dropped prefix-redundant indexes must be gone.
	for _, name := range []string{"idx_cred_events_repo", "idx_cred_events_lane"} {
		var n int
		if err := st.db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name=?`, name).Scan(&n); err != nil || n != 0 {
			t.Fatalf("index %s count=%d err=%v, want dropped", name, n, err)
		}
	}
	queries := map[string]string{
		"repo":  `SELECT id FROM cred_events WHERE repo='a/b' AND ts>=0 ORDER BY id DESC LIMIT 20`,
		"lane":  `SELECT id FROM cred_events WHERE lane_id='lane-1' AND decision='allow' AND ts>=0 ORDER BY id DESC LIMIT 20`,
		"trace": `SELECT id FROM cred_events WHERE trace='trace-1' AND trace<>'' ORDER BY id DESC LIMIT 20`,
		"ref":   `SELECT id FROM cred_events WHERE ref='refs/heads/main' AND ref<>'' ORDER BY id DESC LIMIT 20`,
		"cap":   `SELECT id FROM cred_events WHERE capability_id='cap-1' AND capability_id<>'' ORDER BY id DESC LIMIT 20`,
	}
	for name, q := range queries {
		rows, err := st.db.QueryContext(ctx, "EXPLAIN QUERY PLAN "+q)
		if err != nil {
			t.Fatalf("%s explain: %v", name, err)
		}
		var plan []string
		for rows.Next() {
			var id, parent, notused int
			var detail string
			if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
				t.Fatalf("%s scan: %v", name, err)
			}
			plan = append(plan, detail)
		}
		rows.Close()
		joined := strings.Join(plan, " | ")
		t.Logf("EXPLAIN %s: %s", name, joined)
		if strings.Contains(joined, "SCAN cred_events") && !strings.Contains(joined, "USING INDEX") {
			t.Fatalf("%s full scan: %s", name, joined)
		}
	}
	// Results unchanged through the public query surface.
	evs, err := st.QueryEvents(ctx, EventQuery{Repo: "a/b", Lane: "lane-1", Trace: "trace-1", Limit: 5})
	if err != nil || len(evs) != 5 {
		t.Fatalf("query events len=%d err=%v", len(evs), err)
	}
}
