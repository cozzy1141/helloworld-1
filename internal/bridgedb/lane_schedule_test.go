package bridgedb

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

func enqueueTestLane(t *testing.T, s *Store, dispatchID, workdir string) LaneTicket {
	t.Helper()
	tk, _, err := s.EnqueueLane(context.Background(), LaneEnqueueInput{
		DispatchID: dispatchID, LaneID: "lane-" + dispatchID,
		AgentType: "pi", WorkingDir: workdir, PromptRef: "task-" + dispatchID,
		Priority: 1, MaxAttempts: 3,
	})
	if err != nil {
		t.Fatalf("EnqueueLane(%s): %v", dispatchID, err)
	}
	return tk
}

func TestClaimLaneDoubleClaimRaceHasSingleWinner(t *testing.T) {
	s := openTest(t, t.TempDir(), "laneq", SourceBridge)
	enqueueTestLane(t, s, "race-1", "/work/bridge")
	ctx := context.Background()
	type outcome struct {
		tk  LaneTicket
		err error
	}
	start := make(chan struct{})
	results := make(chan outcome, 2)
	var wg sync.WaitGroup
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			tk, err := s.ClaimLane(ctx, "owner-race", time.Minute)
			results <- outcome{tk, err}
		}()
	}
	close(start)
	wg.Wait()
	close(results)
	winners, losers := 0, 0
	for r := range results {
		if r.err == nil {
			winners++
			if r.tk.ClaimToken == "" || r.tk.Epoch == 0 {
				t.Fatalf("winner missing token/epoch: %+v", r.tk)
			}
			continue
		}
		if !errors.Is(r.err, ErrNoTicket) && !errors.Is(r.err, ErrConflict) {
			t.Fatalf("loser error = %v, want ErrNoTicket/ErrConflict", r.err)
		}
		losers++
	}
	if winners != 1 || losers != 1 {
		t.Fatalf("winners=%d losers=%d, want exactly one each", winners, losers)
	}
}

func TestReclaimExpiredLeaseRequeuesWithBackoffAndFencesOldToken(t *testing.T) {
	s := openTest(t, t.TempDir(), "laneq", SourceBridge)
	tk := enqueueTestLane(t, s, "reclaim-1", "/work/bridge")
	ctx := context.Background()
	claimed, err := s.ClaimLane(ctx, "owner-1", time.Millisecond)
	if err != nil {
		t.Fatalf("ClaimLane: %v", err)
	}
	time.Sleep(5 * time.Millisecond)
	reclaims, err := s.ReclaimLaneLeases(ctx, 50*time.Millisecond, time.Second)
	if err != nil {
		t.Fatalf("ReclaimLaneLeases: %v", err)
	}
	if len(reclaims) != 1 || reclaims[0].Action != "requeued" {
		t.Fatalf("reclaims = %+v, want one requeue", reclaims)
	}
	got := reclaims[0].Ticket
	if got.State != "queued" || got.NotBeforeAt == 0 || got.Epoch <= claimed.Epoch {
		t.Fatalf("requeued ticket = %+v (claimed epoch %d), want queued with future not_before and higher epoch", got, claimed.Epoch)
	}
	// The old worker can no longer heartbeat or complete.
	if err := s.CompleteLaneFenced(ctx, tk.TicketID, claimed.ClaimToken, claimed.Epoch, "completed", ""); !errors.Is(err, ErrStaleEpoch) {
		t.Fatalf("old token complete err = %v, want ErrStaleEpoch", err)
	}
	// Backoff blocks an immediate re-claim.
	if _, err := s.ClaimLane(ctx, "owner-2", time.Minute); !errors.Is(err, ErrNoTicket) {
		t.Fatalf("claim during backoff err = %v, want ErrNoTicket", err)
	}
	if _, err := s.SQL().ExecContext(ctx, `UPDATE lane_queue SET not_before_at=0 WHERE ticket_id=?`, tk.TicketID); err != nil {
		t.Fatalf("clear backoff: %v", err)
	}
	again, err := s.ClaimLane(ctx, "owner-2", time.Minute)
	if err != nil {
		t.Fatalf("ClaimLane after backoff: %v", err)
	}
	if again.Attempts != 2 || again.Epoch <= got.Epoch {
		t.Fatalf("second claim = %+v, want attempts=2 and epoch > %d", again, got.Epoch)
	}
}

func TestReclaimExhaustedAttemptsFailsTicket(t *testing.T) {
	s := openTest(t, t.TempDir(), "laneq", SourceBridge)
	tk := enqueueTestLane(t, s, "reclaim-max", "/work/bridge")
	ctx := context.Background()
	if _, err := s.ClaimLane(ctx, "owner-max", time.Millisecond); err != nil {
		t.Fatalf("ClaimLane: %v", err)
	}
	if _, err := s.SQL().ExecContext(ctx, `UPDATE lane_queue SET attempts=max_attempts, lease_expires_at=? WHERE ticket_id=?`, time.Now().Add(-time.Second).UnixMilli(), tk.TicketID); err != nil {
		t.Fatalf("expire lease: %v", err)
	}
	reclaims, err := s.ReclaimLaneLeases(ctx, time.Second, time.Minute)
	if err != nil {
		t.Fatalf("ReclaimLaneLeases: %v", err)
	}
	if len(reclaims) != 1 || reclaims[0].Action != "failed" || reclaims[0].Ticket.State != "failed" {
		t.Fatalf("reclaims = %+v, want one failed", reclaims)
	}
}

func TestAdoptLaneMirrorPreservesRowIdentity(t *testing.T) {
	s := openTest(t, t.TempDir(), "laneq", SourceBridge)
	ctx := context.Background()
	mirror, err := s.UpsertLaneTicket(ctx, LaneTicket{
		TicketID: "mirror-1", DispatchID: "d-mirror-1", LaneID: "lane-1",
		AgentType: "pi", WorkingDir: "/work/bridge", State: "queued",
		Priority: 7, MaxAttempts: 4, Authority: LaneAuthorityLegacyMirror,
	})
	if err != nil {
		t.Fatalf("UpsertLaneTicket: %v", err)
	}
	var before int
	if err := s.SQL().QueryRowContext(ctx, `SELECT COUNT(*) FROM lane_queue`).Scan(&before); err != nil {
		t.Fatalf("count before: %v", err)
	}
	got, ok, err := s.AdoptLaneMirror(ctx, mirror.TicketID)
	if err != nil || !ok {
		t.Fatalf("AdoptLaneMirror = %+v, %v, %v", got, ok, err)
	}
	if got.Authority != LaneAuthorityNative || got.TicketID != mirror.TicketID || got.DispatchID != mirror.DispatchID || got.Priority != mirror.Priority {
		t.Fatalf("adopted = %+v, want native authority with unchanged identity/priority", got)
	}
	var after int
	if err := s.SQL().QueryRowContext(ctx, `SELECT COUNT(*) FROM lane_queue`).Scan(&after); err != nil {
		t.Fatalf("count after: %v", err)
	}
	if before != after {
		t.Fatalf("row count changed on adopt: before=%d after=%d", before, after)
	}
	if _, ok, err := s.AdoptLaneMirror(ctx, mirror.TicketID); err != nil || ok {
		t.Fatalf("second adopt = ok %v err %v, want no-op", ok, err)
	}
}

func TestOwnerTransitionsDispatchThenComplete(t *testing.T) {
	s := openTest(t, t.TempDir(), "laneq", SourceBridge)
	enqueueTestLane(t, s, "owner-chain", "/work/bridge")
	ctx := context.Background()
	tk, err := s.ClaimLane(ctx, "owner-chain-1", time.Minute)
	if err != nil {
		t.Fatalf("ClaimLane: %v", err)
	}
	if err := s.MarkLaneDispatchedOwned(ctx, tk.TicketID, "owner-chain-1", tk.Epoch, "local", "ext-1"); err != nil {
		t.Fatalf("MarkLaneDispatchedOwned: %v", err)
	}
	if err := s.CompleteLaneOwned(ctx, tk.TicketID, "owner-chain-1", tk.Epoch, "completed", ""); err != nil {
		t.Fatalf("CompleteLaneOwned: %v", err)
	}
	rows, err := s.NativeLaneTickets(ctx, []string{"completed"}, nil, 1)
	if err != nil || len(rows) != 1 {
		t.Fatalf("completed rows = %+v err %v", rows, err)
	}
	if rows[0].Backend != "local" || rows[0].FinishedAt == 0 {
		t.Fatalf("completed row = %+v, want backend and finished_at", rows[0])
	}
}
