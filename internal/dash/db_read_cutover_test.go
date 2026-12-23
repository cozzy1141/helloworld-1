package dash

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func greenShadowReportForTest() *DBReadShadowReport {
	return &DBReadShadowReport{
		Status:    DBReadShadowStatusMatch,
		Freshness: DBReadShadowFreshness{Status: "ok"},
		Pools: []DBReadShadowPool{
			{Pool: OverviewPoolColab, Status: DBReadShadowStatusMatch},
			{Pool: OverviewPoolKaggle, Status: DBReadShadowStatusMatch},
			{Pool: OverviewPoolLocal, Status: DBReadShadowStatusMatch},
		},
	}
}

func TestDBReadCutoverMarkerRequiresExplicitEnabledReviewDate(t *testing.T) {
	dir := t.TempDir()
	markerPath := filepath.Join(dir, "dash-db-read-applied.json")
	t.Setenv(DashDBReadEnableEnv, "")
	t.Setenv(DashDBReadDisabledEnv, "")
	t.Setenv(DashDBReadMarkerEnv, markerPath)

	col := &Collector{cfg: Config{DashDBReadEnable: true}}
	rep := greenShadowReportForTest()

	// Before the review date the switch stays closed and no marker is written.
	t.Setenv(DashDBReadNowDateEnv, "2026-12-27")
	col.applyDBReadCutoverState(rep)
	if rep.Applied {
		t.Fatal("applied before review date")
	}
	if _, err := os.Stat(markerPath); !os.IsNotExist(err) {
		t.Fatalf("marker unexpectedly exists before review date: %v", err)
	}

	// Explicit enable at the review date persists applied=true with mode 0600.
	t.Setenv(DashDBReadNowDateEnv, "2026-12-28")
	col.applyDBReadCutoverState(rep)
	if !rep.Applied {
		t.Fatal("applied=false at review date with explicit enable")
	}
	st, err := os.Stat(markerPath)
	if err != nil {
		t.Fatal(err)
	}
	if st.Mode().Perm() != 0o600 {
		t.Fatalf("marker mode=%04o want 0600", st.Mode().Perm())
	}
	marker, err := readDBReadAppliedMarker(markerPath)
	if err != nil {
		t.Fatal(err)
	}
	if !marker.Applied || marker.Reason != "enabled" || marker.ComputedAt == 0 {
		t.Fatalf("marker=%+v", marker)
	}

	// Rollback wins and clears the persisted applied flag.
	t.Setenv(DashDBReadDisabledEnv, "1")
	col.applyDBReadCutoverState(rep)
	if rep.Applied {
		t.Fatal("applied=true during rollback")
	}
	marker, err = readDBReadAppliedMarker(markerPath)
	if err != nil {
		t.Fatal(err)
	}
	if marker.Applied || marker.Reason != "rollback_disabled" {
		t.Fatalf("rollback marker=%+v", marker)
	}
}

func TestDBReadCutoverMarkerFailsClosedOnMalformedExisting(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		mode os.FileMode
	}{
		{"malformed", "{not-json", 0o600},
		{"zero_computed_at", `{"version":1,"applied":true,"reason":"enabled","computed_at":0}`, 0o600},
		{"world_readable", `{"version":1,"applied":true,"reason":"enabled","computed_at":1}`, 0o644},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			markerPath := filepath.Join(dir, "dash-db-read-applied.json")
			if err := os.WriteFile(markerPath, []byte(tc.raw), tc.mode); err != nil {
				t.Fatal(err)
			}
			t.Setenv(DashDBReadEnableEnv, "")
			t.Setenv(DashDBReadDisabledEnv, "")
			t.Setenv(DashDBReadNowDateEnv, "2026-12-28")
			col := &Collector{cfg: Config{DashDBReadEnable: true, DBReadMarkerPath: markerPath}}
			rep := &DBReadShadowReport{Status: DBReadShadowStatusMatch}
			col.applyDBReadCutoverState(rep)
			if rep.Applied {
				t.Fatal("malformed/insecure existing marker must fail closed")
			}
			raw, err := os.ReadFile(markerPath)
			if err != nil {
				t.Fatal(err)
			}
			if string(raw) != tc.raw {
				t.Fatalf("malformed marker was overwritten: %q", raw)
			}
		})
	}
}

func TestDBReadShadowLedgerAppendMonotonicAndObserveOnly(t *testing.T) {
	ledgerPath := filepath.Join(t.TempDir(), "dash-db-read-shadow.jsonl")
	for _, tc := range []struct {
		ts     int64
		status string
	}{
		{100, DBReadShadowStatusMatch},
		{200, DBReadShadowStatusDiff},
		{150, DBReadShadowStatusMatch}, // clock went backwards; ledger must not
	} {
		rep := &DBReadShadowReport{
			GeneratedAtMS: tc.ts,
			Status:        tc.status,
			Freshness:     DBReadShadowFreshness{Status: "ok"},
			Pools: []DBReadShadowPool{
				{Pool: OverviewPoolColab, Status: tc.status},
				{Pool: OverviewPoolKaggle, Status: DBReadShadowStatusMatch},
				{Pool: OverviewPoolLocal, Status: DBReadShadowStatusMatch},
			},
		}
		if err := appendDBReadShadowLedger(ledgerPath, rep); err != nil {
			t.Fatal(err)
		}
	}
	raw, err := os.ReadFile(ledgerPath)
	if err != nil {
		t.Fatal(err)
	}
	st, err := os.Stat(ledgerPath)
	if err != nil {
		t.Fatal(err)
	}
	if mode := st.Mode().Perm(); mode&0o077 != 0 {
		t.Fatalf("ledger mode=%04o is group/world accessible", mode)
	}
	var rows []DBReadShadowLedgerRow
	sc := bufio.NewScanner(bytes.NewReader(raw))
	for sc.Scan() {
		var row DBReadShadowLedgerRow
		if err := json.Unmarshal(sc.Bytes(), &row); err != nil {
			t.Fatalf("row JSON: %v", err)
		}
		if row.Applied {
			t.Fatal("ledger row must always have applied=false")
		}
		if !row.ReadOnly {
			t.Fatal("ledger row must be read_only=true")
		}
		rows = append(rows, row)
	}
	if err := sc.Err(); err != nil {
		t.Fatalf("scan ledger: %v", err)
	}
	if len(rows) != 3 {
		t.Fatalf("rows=%d want 3", len(rows))
	}
	wantTS := []int64{100, 200, 200}
	for i, want := range wantTS {
		if rows[i].TS != want {
			t.Fatalf("row %d ts=%d want %d", i, rows[i].TS, want)
		}
	}
	if rows[2].Pools[OverviewPoolColab] != DBReadShadowStatusMatch {
		t.Fatalf("pool status not recorded: %+v", rows[2])
	}
}

func TestDBReadCutoverAppliedRequiresDiffAndTimerEvidence(t *testing.T) {
	t.Setenv(DashDBReadEnableEnv, "")
	t.Setenv(DashDBReadDisabledEnv, "")
	t.Setenv(DashDBReadNowDateEnv, "2026-12-28")
	t.Setenv(DashDBReadResidualAllowEnv, "")
	cases := []struct {
		name       string
		mutate     func(*DBReadShadowReport)
		wantReason string
	}{
		{"diff", func(r *DBReadShadowReport) {
			r.Pools[0].Status = DBReadShadowStatusDiff
			r.Pools[0].Metrics = map[string]DBReadShadowMetric{
				"components_online": {Status: DBReadShadowStatusDiff, Detail: "provider health not ingested"},
			}
			r.Status = DBReadShadowStatusDiff
		}, "residual_colab/components_online"},
		{"unknown_metric", func(r *DBReadShadowReport) {
			r.Pools[2].Status = DBReadShadowStatusUnknown
			r.Pools[2].Metrics = map[string]DBReadShadowMetric{
				"sessions": {Status: DBReadShadowStatusUnknown, Detail: "db sessions unobserved"},
			}
			r.Status = DBReadShadowStatusUnknown
		}, "residual_local/sessions"},
		{"timer_stale", func(r *DBReadShadowReport) { r.Freshness.Status = "stale" }, "timer_stale"},
		{"timer_unknown", func(r *DBReadShadowReport) { r.Freshness.Status = "" }, "timer_UNKNOWN"},
		{"pool_missing", func(r *DBReadShadowReport) { r.Pools = r.Pools[:2] }, "pool_missing_local"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			markerPath := filepath.Join(t.TempDir(), "dash-db-read-applied.json")
			col := &Collector{cfg: Config{DashDBReadEnable: true, DBReadMarkerPath: markerPath}}
			rep := greenShadowReportForTest()
			tc.mutate(rep)
			col.applyDBReadCutoverState(rep)
			if rep.Applied {
				t.Fatalf("applied=true with non-green evidence: %+v", rep)
			}
			marker, err := readDBReadAppliedMarker(markerPath)
			if err == nil {
				if marker.Applied || marker.Reason != tc.wantReason {
					t.Fatalf("marker=%+v want applied=false reason=%q", marker, tc.wantReason)
				}
			} else if !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("marker: %v", err)
			}
		})
	}
}

func TestDBReadCutoverNamedResidualIsExplicit(t *testing.T) {
	dir := t.TempDir()
	markerPath := filepath.Join(dir, "dash-db-read-applied.json")
	t.Setenv(DashDBReadEnableEnv, "")
	t.Setenv(DashDBReadDisabledEnv, "")
	t.Setenv(DashDBReadNowDateEnv, "2026-12-28")
	col := &Collector{cfg: Config{DashDBReadEnable: true, DBReadMarkerPath: markerPath}}
	mutate := func(r *DBReadShadowReport) {
		r.Pools[0].Status = DBReadShadowStatusDiff
		r.Pools[0].Metrics = map[string]DBReadShadowMetric{
			"components_online": {Status: DBReadShadowStatusDiff, Detail: "provider health not ingested"},
		}
		r.Status = DBReadShadowStatusDiff
	}

	// Unnamed diff blocks the cutover and never writes applied=true.
	t.Setenv(DashDBReadResidualAllowEnv, "")
	rep := greenShadowReportForTest()
	mutate(rep)
	col.applyDBReadCutoverState(rep)
	if rep.Applied {
		t.Fatal("unnamed residual applied")
	}

	// An explicitly named residual with an attribution detail is tolerated,
	// and the marker records the residual-bearing decision.
	t.Setenv(DashDBReadResidualAllowEnv, "colab/components_online")
	rep = greenShadowReportForTest()
	mutate(rep)
	col.applyDBReadCutoverState(rep)
	if !rep.Applied {
		t.Fatal("named residual did not apply")
	}
	marker, err := readDBReadAppliedMarker(markerPath)
	if err != nil || !marker.Applied || marker.Reason != "enabled" {
		t.Fatalf("marker=%+v err=%v", marker, err)
	}

	// A residual without a detail is not named: it must stay blocked.
	t.Setenv(DashDBReadResidualAllowEnv, "colab/components_online")
	rep = greenShadowReportForTest()
	rep.Pools[0].Status = DBReadShadowStatusDiff
	rep.Pools[0].Metrics = map[string]DBReadShadowMetric{
		"components_online": {Status: DBReadShadowStatusDiff},
	}
	rep.Status = DBReadShadowStatusDiff
	col.applyDBReadCutoverState(rep)
	if rep.Applied {
		t.Fatal("residual without attribution detail applied")
	}
}

func TestCollectorSnapshotExposesEvidenceMarkerAndLedger(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "bridge.db")
	writeDBReadShadowFixture(t, dbPath, time.Now().UnixMilli(), true)
	markerPath := filepath.Join(dir, "dash-db-read-applied.json")
	ledgerPath := filepath.Join(dir, "dash-db-read-shadow.jsonl")
	t.Setenv(DashDBReadEnableEnv, "")
	t.Setenv(DashDBReadDisabledEnv, "")
	t.Setenv(DashDBReadNowDateEnv, "2026-12-28")
	cfg := Config{
		History: 5, BridgeDBPath: dbPath, DashDBReadEnable: true,
		DBReadMarkerPath: markerPath, DBReadShadowLedgerPath: ledgerPath,
		SessionEventsPath: filepath.Join(dir, "missing-events.jsonl"),
		TasksPath:         filepath.Join(dir, "missing-tasks.json"),
		QueuePath:         filepath.Join(dir, "missing-queue.json"),
	}
	isolateColabStatePaths(t, &cfg)
	col := New(loadRouter(t, ""), cfg)
	snap := col.Refresh(context.Background())
	if snap.DBReadShadow == nil || snap.DBReadShadow.Applied {
		t.Fatalf("db_read_shadow=%+v want evidence-blocked applied=false", snap.DBReadShadow)
	}
	marker, err := readDBReadAppliedMarker(markerPath)
	if err == nil {
		if marker.Applied || !strings.HasPrefix(marker.Reason, "residual_") {
			t.Fatalf("marker=%+v", marker)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("marker: %v", err)
	}
	if len(snap.DBReadShadow.Residuals) == 0 {
		t.Fatal("evidence-blocked snapshot must keep named residuals, not hide them")
	}
	raw, err := os.ReadFile(ledgerPath)
	if err != nil || len(raw) == 0 {
		t.Fatalf("ledger missing/empty: %v", err)
	}
	var row DBReadShadowLedgerRow
	if err := json.Unmarshal(raw[:len(raw)-1], &row); err != nil {
		t.Fatalf("ledger row: %v raw=%q", err, raw)
	}
	if row.Applied || !row.ReadOnly || row.Status == "" {
		t.Fatalf("ledger row=%+v", row)
	}
}

func TestDashDBReadNowInvalidDateFailsClosed(t *testing.T) {
	t.Setenv(DashDBReadEnableEnv, "")
	t.Setenv(DashDBReadDisabledEnv, "")
	t.Setenv(DashDBReadNowDateEnv, "not-a-date")
	if enabled, reason := DashDBReadCutoverStatus(true, DashDBReadNow()); enabled {
		t.Fatalf("invalid date enabled cutover: reason=%s", reason)
	}
}
