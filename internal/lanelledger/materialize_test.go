package lanelledger

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
	"github.com/stickland1101/bridge/internal/lanequeue"
)

func TestMaterializeLegacyQueueMirrorsTicketAndBindingIdempotently(t *testing.T) {
	l, dir := testLedger(t)
	ctx := context.Background()
	now := time.Now()
	legacyPath := filepath.Join(dir, "lane-queue.db")
	qs, err := lanequeue.Open(lanequeue.Options{Path: legacyPath, Now: func() time.Time { return now }})
	if err != nil {
		t.Fatalf("open legacy queue: %v", err)
	}
	enq, err := qs.Enqueue(ctx, lanequeue.EnqueueRequest{
		DispatchID: "disp-legacy-1", LaneID: "lane-legacy-1",
		AgentType: "pi", WorkingDir: "/repo/legacy", Model: "m1",
	})
	if err != nil {
		t.Fatalf("legacy enqueue: %v", err)
	}
	if err := qs.Close(); err != nil {
		t.Fatalf("close legacy queue: %v", err)
	}
	transcripts := filepath.Join(dir, "transcripts")
	inbox := filepath.Join(dir, "inbox")
	opts := ReconcileOptions{
		Now: now, TranscriptRoot: transcripts, InboxRoot: inbox,
		LegacyQueueDB:  legacyPath,
		DispatchLedger: filepath.Join(dir, "missing-dispatches.jsonl"),
		TasksPath:      filepath.Join(dir, "missing-tasks.jsonl"),
		CodegDB:        filepath.Join(dir, "missing-codeg.db"),
		SkipCodegSync:  true, SkipTaskSync: true,
		DisableEvaluate: true, DisableSettle: true,
		MaterializeQueueBindings: true,
	}
	for round := 1; round <= 2; round++ {
		if _, err := l.ReconcileLanes(ctx, opts); err != nil {
			t.Fatalf("reconcile round %d: %v", round, err)
		}
		tickets, err := l.store.QueryLaneQueue(ctx, bridgedb.LaneQueueQuery{Limit: 10})
		if err != nil {
			t.Fatalf("query queue round %d: %v", round, err)
		}
		if len(tickets) != 1 {
			t.Fatalf("round %d queue rows=%d want 1: %+v", round, len(tickets), tickets)
		}
		if tickets[0].TicketID != enq.Ticket.TicketID || tickets[0].DispatchID != "disp-legacy-1" ||
			tickets[0].Authority != bridgedb.LaneAuthorityLegacyMirror {
			t.Fatalf("round %d unexpected ticket: %+v want ticket_id=%s", round, tickets[0], enq.Ticket.TicketID)
		}
		var leaseID string
		var epoch int64
		if err := l.store.SQL().QueryRowContext(ctx,
			`SELECT lease_id,lease_epoch FROM lane_bindings WHERE lane_id=?`, "lane-legacy-1").Scan(&leaseID, &epoch); err != nil {
			t.Fatalf("round %d binding: %v", round, err)
		}
		if epoch != 1 || leaseID == "" {
			t.Fatalf("round %d bad binding lease=%q epoch=%d", round, leaseID, epoch)
		}
	}
}

func TestUpsertMirrorTicketDoesNotClobberNativeQueueRow(t *testing.T) {
	l, _ := testLedger(t)
	ctx := context.Background()
	native, _, err := l.store.EnqueueLane(ctx, bridgedb.LaneEnqueueInput{
		DispatchID: "disp-native-1", LaneID: "lane-native-1", AgentType: "pi",
	})
	if err != nil {
		t.Fatalf("enqueue native: %v", err)
	}
	mirror := bridgedb.LaneTicket{
		TicketID: "foreign-ticket-id", DispatchID: "disp-native-1", LaneID: "lane-native-1",
		State: "queued", UpdatedAt: native.UpdatedAt + 1000,
	}
	if err := l.upsertMirrorTicket(ctx, mirror); err != nil {
		t.Fatalf("upsert mirror: %v", err)
	}
	got, err := l.store.GetLaneTicket(ctx, native.TicketID)
	if err != nil {
		t.Fatalf("get native: %v", err)
	}
	if got.Authority != bridgedb.LaneAuthorityNative || got.TicketID != native.TicketID {
		t.Fatalf("native row overwritten: got=%+v want authority=native ticket=%s", got, native.TicketID)
	}
}

func TestMaterializeLaneWithoutDispatchIDCreatesStableQueueRowsAndGrows(t *testing.T) {
	l, dir := testLedger(t)
	ctx := context.Background()
	now := time.Now()
	opts := ReconcileOptions{
		Now:            now,
		TranscriptRoot: filepath.Join(dir, "transcripts"),
		InboxRoot:      filepath.Join(dir, "inbox"),
		LegacyQueueDB:  filepath.Join(dir, "missing-lane-queue.db"),
		DispatchLedger: filepath.Join(dir, "missing-dispatches.jsonl"),
		TasksPath:      filepath.Join(dir, "missing-tasks.jsonl"),
		CodegDB:        filepath.Join(dir, "missing-codeg.db"),
		SkipCodegSync:  true, SkipTaskSync: true,
		DisableEvaluate: true, DisableSettle: true,
		MaterializeQueueBindings: true,
	}
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-inbox-1", State: StateRunning, ExternalID: "ext-inbox-1",
	}); err != nil {
		t.Fatalf("register lane 1: %v", err)
	}
	if _, err := l.ReconcileLanes(ctx, opts); err != nil {
		t.Fatalf("reconcile lane 1: %v", err)
	}
	tickets, err := l.store.QueryLaneQueue(ctx, bridgedb.LaneQueueQuery{Limit: 10})
	if err != nil {
		t.Fatalf("query lane 1: %v", err)
	}
	if len(tickets) != 1 {
		t.Fatalf("lane 1 queue rows=%d want 1: %+v", len(tickets), tickets)
	}
	got := tickets[0]
	if got.LaneID != "lane-inbox-1" || got.DispatchID != "lane-snapshot:lane-inbox-1" ||
		got.TicketID != "lane-snapshot:lane-inbox-1" ||
		got.Authority != bridgedb.LaneAuthorityLegacyMirror || got.State != "dispatched" {
		t.Fatalf("unexpected lane 1 queue row: %+v", got)
	}

	// Replaying the same lane must stay idempotent.
	if _, err := l.ReconcileLanes(ctx, opts); err != nil {
		t.Fatalf("reconcile lane 1 replay: %v", err)
	}
	tickets, err = l.store.QueryLaneQueue(ctx, bridgedb.LaneQueueQuery{Limit: 10})
	if err != nil {
		t.Fatalf("query replay: %v", err)
	}
	if len(tickets) != 1 {
		t.Fatalf("replay queue rows=%d want 1: %+v", len(tickets), tickets)
	}
	lane1, err := l.Get(ctx, "lane-inbox-1")
	if err != nil {
		t.Fatalf("get lane 1: %v", err)
	}
	if lane1.DispatchID != "" || lane1.TicketID != "" {
		t.Fatalf("synthetic lane snapshot fed back into lane fields: dispatch=%q ticket=%q", lane1.DispatchID, lane1.TicketID)
	}

	// A second lane must grow lane_queue on the next reconcile tick.
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-inbox-2", State: StateRunning, ExternalID: "ext-inbox-2",
	}); err != nil {
		t.Fatalf("register lane 2: %v", err)
	}
	if _, err := l.ReconcileLanes(ctx, opts); err != nil {
		t.Fatalf("reconcile lane 2: %v", err)
	}
	tickets, err = l.store.QueryLaneQueue(ctx, bridgedb.LaneQueueQuery{Limit: 10})
	if err != nil {
		t.Fatalf("query lane 2: %v", err)
	}
	if len(tickets) != 2 {
		t.Fatalf("after second lane queue rows=%d want 2: %+v", len(tickets), tickets)
	}
	seen := map[string]string{}
	for _, ticket := range tickets {
		seen[ticket.LaneID] = ticket.DispatchID
	}
	if seen["lane-inbox-1"] != "lane-snapshot:lane-inbox-1" ||
		seen["lane-inbox-2"] != "lane-snapshot:lane-inbox-2" {
		t.Fatalf("unexpected queue identities: %v", seen)
	}
}
