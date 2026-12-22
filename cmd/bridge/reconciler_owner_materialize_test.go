package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

func setupOwnerMaterializeFixture(t *testing.T) (bin, dir, dbPath string, args []string) {
	t.Helper()
	bin = buildBridgeBinary(t)
	dir = t.TempDir()
	dbPath = filepath.Join(dir, "state", "bridge.db")
	if _, err := os.Stat(dbPath); !os.IsNotExist(err) {
		t.Fatalf("fixture precondition: db must start absent, stat err=%v", err)
	}
	transcripts := filepath.Join(dir, "transcripts")
	inbox := filepath.Join(dir, "inbox")
	for _, d := range []string{transcripts, inbox} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	dispatchLedger := filepath.Join(dir, "dispatches.jsonl")
	line := `{"dispatch_id":"disp-materialize-1","execution_ref":"exec-mat-1","seq":1,"ts_ms":1700000000000,` +
		`"kind":"started","agent":"pi","lane_id":"lane-materialize-1","external_id":"ext-materialize-1"}` + "\n"
	if err := os.WriteFile(dispatchLedger, []byte(line), 0o600); err != nil {
		t.Fatal(err)
	}
	args = []string{
		"reconciler-owner", "serve", "-once",
		"-db", dbPath,
		"-transcript-root", transcripts,
		"-inbox-root", inbox,
		"-dispatch-ledger", dispatchLedger,
		"-tasks", filepath.Join(dir, "missing-tasks.jsonl"),
		"-codeg-db", filepath.Join(dir, "missing-codeg.db"),
		"-legacy-db", "",
		"-plan", "",
	}
	return
}

func TestReconcilerOwnerMaterializesQueueBindingsDefaultOnAndIdempotent(t *testing.T) {
	bin, _, dbPath, args := setupOwnerMaterializeFixture(t)
	for round := 1; round <= 2; round++ {
		out, err := runBridge(t, bin, args...)
		if err != nil {
			t.Fatalf("owner round %d failed: %v\n%s", round, err, out)
		}
		if !strings.Contains(string(out), "reconciler-owner shadow tick") {
			t.Fatalf("round %d missing tick line:\n%s", round, out)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		db, err := bridgedb.Open(ctx, bridgedb.Options{Path: dbPath, ReadOnly: true, NoRegister: true})
		if err != nil {
			cancel()
			t.Fatalf("open db round %d: %v", round, err)
		}
		var lanes, reconcileEvents, dispositionEvents, queueN, bindingsN int
		for table, dst := range map[string]*int{
			"lanes": &lanes, "lane_queue": &queueN, "lane_bindings": &bindingsN,
		} {
			if err := db.SQL().QueryRowContext(ctx, "SELECT COUNT(*) FROM "+table).Scan(dst); err != nil {
				db.Close()
				cancel()
				t.Fatalf("count %s round %d: %v", table, round, err)
			}
		}
		if err := db.SQL().QueryRowContext(ctx,
			"SELECT COUNT(*) FROM lane_events WHERE kind='reconcile'").Scan(&reconcileEvents); err != nil {
			db.Close()
			cancel()
			t.Fatalf("count reconcile events round %d: %v", round, err)
		}
		if err := db.SQL().QueryRowContext(ctx,
			"SELECT COUNT(*) FROM lane_events WHERE kind='disposition'").Scan(&dispositionEvents); err != nil {
			db.Close()
			cancel()
			t.Fatalf("count disposition events round %d: %v", round, err)
		}
		if lanes != 1 || reconcileEvents != 1 || dispositionEvents > 1 || queueN != 1 || bindingsN != 1 {
			db.Close()
			cancel()
			t.Fatalf("round %d unexpected counts lanes=%d reconcile_events=%d disposition_events=%d queue=%d bindings=%d",
				round, lanes, reconcileEvents, dispositionEvents, queueN, bindingsN)
		}
		var ticketID, authority, state string
		if err := db.SQL().QueryRowContext(ctx,
			`SELECT ticket_id,authority,state FROM lane_queue WHERE dispatch_id=?`,
			"disp-materialize-1").Scan(&ticketID, &authority, &state); err != nil {
			db.Close()
			cancel()
			t.Fatalf("queue row round %d: %v", round, err)
		}
		if ticketID == "" || authority != bridgedb.LaneAuthorityLegacyMirror || state != "dispatched" {
			db.Close()
			cancel()
			t.Fatalf("round %d bad queue row ticket=%q authority=%q state=%q", round, ticketID, authority, state)
		}
		var leaseID string
		var epoch int64
		if err := db.SQL().QueryRowContext(ctx,
			`SELECT lease_id,lease_epoch FROM lane_bindings WHERE lane_id=?`,
			"lane-materialize-1").Scan(&leaseID, &epoch); err != nil {
			db.Close()
			cancel()
			t.Fatalf("binding row round %d: %v", round, err)
		}
		if leaseID == "" || epoch != 1 {
			db.Close()
			cancel()
			t.Fatalf("round %d bad binding lease=%q epoch=%d", round, leaseID, epoch)
		}
		db.Close()
		cancel()
	}
}

func TestReconcilerOwnerMaterializeEscapeSwitch(t *testing.T) {
	bin, _, dbPath, args := setupOwnerMaterializeFixture(t)
	t.Setenv("BRIDGE_OWNER_MATERIALIZE", "0")
	out, err := runBridge(t, bin, args...)
	if err != nil {
		t.Fatalf("owner with escape switch failed: %v\n%s", err, out)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	db, err := bridgedb.Open(ctx, bridgedb.Options{Path: dbPath, ReadOnly: true, NoRegister: true})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()
	var queueN, bindingsN int
	if err := db.SQL().QueryRowContext(ctx, `SELECT COUNT(*) FROM lane_queue`).Scan(&queueN); err != nil {
		t.Fatal(err)
	}
	if err := db.SQL().QueryRowContext(ctx, `SELECT COUNT(*) FROM lane_bindings`).Scan(&bindingsN); err != nil {
		t.Fatal(err)
	}
	if queueN != 0 || bindingsN != 0 {
		t.Fatalf("escape switch BRIDGE_OWNER_MATERIALIZE=0 still materialized queue=%d bindings=%d", queueN, bindingsN)
	}
}

func TestReconcilerOwnerMaterializesLaneQueueWithoutDispatchIDAndGrows(t *testing.T) {
	bin := buildBridgeBinary(t)
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "state", "bridge.db")
	if _, err := os.Stat(dbPath); !os.IsNotExist(err) {
		t.Fatalf("fixture precondition: db must start absent, stat err=%v", err)
	}
	transcripts := filepath.Join(dir, "transcripts")
	inbox := filepath.Join(dir, "inbox")
	for _, d := range []string{transcripts, inbox} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	writeInboxStart := func(laneID string) {
		t.Helper()
		laneDir := filepath.Join(inbox, laneID)
		if err := os.MkdirAll(laneDir, 0o700); err != nil {
			t.Fatal(err)
		}
		body := `{"event_id":"evt-` + laneID + `","external_id":"ext-` + laneID + `","summary":"start ` + laneID + `","branch":"fix/` + laneID + `","model":"pi"}` + "\n"
		if err := os.WriteFile(filepath.Join(laneDir, "0001-start-20261222T000000Z.json"), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writeInboxStart("lane-inbox-a")
	args := []string{
		"reconciler-owner", "serve", "-once",
		"-db", dbPath,
		"-transcript-root", transcripts,
		"-inbox-root", inbox,
		"-dispatch-ledger", filepath.Join(dir, "missing-dispatches.jsonl"),
		"-tasks", filepath.Join(dir, "missing-tasks.jsonl"),
		"-codeg-db", filepath.Join(dir, "missing-codeg.db"),
		"-legacy-db", filepath.Join(dir, "missing-lane-queue.db"),
		"-plan", "",
	}
	countRows := func() (lanes, queueN, bindingsN int, rows []string) {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		db, err := bridgedb.Open(ctx, bridgedb.Options{Path: dbPath, ReadOnly: true, NoRegister: true})
		if err != nil {
			t.Fatalf("open db: %v", err)
		}
		defer db.Close()
		for table, dst := range map[string]*int{"lanes": &lanes, "lane_queue": &queueN, "lane_bindings": &bindingsN} {
			if err := db.SQL().QueryRowContext(ctx, "SELECT COUNT(*) FROM "+table).Scan(dst); err != nil {
				t.Fatalf("count %s: %v", table, err)
			}
		}
		qrows, err := db.SQL().QueryContext(ctx,
			`SELECT lane_id || ':' || dispatch_id || ':' || authority FROM lane_queue ORDER BY lane_id`)
		if err != nil {
			t.Fatalf("query lane_queue: %v", err)
		}
		defer qrows.Close()
		for qrows.Next() {
			var row string
			if err := qrows.Scan(&row); err != nil {
				t.Fatal(err)
			}
			rows = append(rows, row)
		}
		return
	}

	out, err := runBridge(t, bin, args...)
	if err != nil {
		t.Fatalf("owner round 1 failed: %v\n%s", err, out)
	}
	lanes, queueN, bindingsN, rows := countRows()
	if lanes != 1 || queueN != 1 || bindingsN != 1 {
		t.Fatalf("round 1 counts lanes=%d queue=%d bindings=%d rows=%v\n%s", lanes, queueN, bindingsN, rows, out)
	}
	if len(rows) != 1 || rows[0] != "lane-inbox-a:lane-snapshot:lane-inbox-a:legacy_mirror" {
		t.Fatalf("round 1 unexpected queue rows=%v\n%s", rows, out)
	}

	writeInboxStart("lane-inbox-b")
	out, err = runBridge(t, bin, args...)
	if err != nil {
		t.Fatalf("owner round 2 failed: %v\n%s", err, out)
	}
	lanes, queueN, bindingsN, rows = countRows()
	if lanes != 2 || queueN != 2 || bindingsN != 2 {
		t.Fatalf("round 2 counts lanes=%d queue=%d bindings=%d rows=%v\n%s", lanes, queueN, bindingsN, rows, out)
	}
	if len(rows) != 2 || rows[0] != "lane-inbox-a:lane-snapshot:lane-inbox-a:legacy_mirror" ||
		rows[1] != "lane-inbox-b:lane-snapshot:lane-inbox-b:legacy_mirror" {
		t.Fatalf("round 2 unexpected queue rows=%v\n%s", rows, out)
	}
}
