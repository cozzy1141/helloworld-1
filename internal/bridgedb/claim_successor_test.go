package bridgedb

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

// K-B fail-first: claim CAS+fencing, outbox-as-events, successor+breaker.

func kbTask(t *testing.T, s *Store, ctx context.Context, id string) {
	t.Helper()
	if _, err := s.CreateTask(ctx, TaskCreate{TaskID: id, Source: "test", State: TaskStateQueued}); err != nil {
		t.Fatal(err)
	}
}

func TestKBDoubleClaimOnlyOneWins(t *testing.T) {
	s, ctx := b1Store(t)
	kbTask(t, s, ctx, "kb1")
	var wg sync.WaitGroup
	wins := make(chan ClaimAttemptResult, 2)
	for _, owner := range []string{"a", "b"} {
		wg.Add(1)
		go func(owner string) {
			defer wg.Done()
			r, err := s.ClaimTaskAttempt(ctx, ClaimAttemptInput{TaskID: "kb1", Owner: owner, TTL: time.Minute, InputPacketRef: "pkt:1", InputPacketHash: "h1"})
			if err == nil {
				wins <- r
			}
		}(owner)
	}
	wg.Wait()
	close(wins)
	n := 0
	for range wins {
		n++
	}
	if n != 1 {
		t.Fatalf("wins=%d want 1", n)
	}
	var attempts, req int
	s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM attempts WHERE task_id='kb1'`).Scan(&attempts)
	s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM task_events WHERE task_id='kb1' AND kind='side_effect_requested'`).Scan(&req)
	if attempts != 1 || req != 1 {
		t.Fatalf("attempts=%d side_effect_requested=%d want 1/1", attempts, req)
	}
}

func TestKBInputPacketFailureRollsBack(t *testing.T) {
	s, ctx := b1Store(t)
	kbTask(t, s, ctx, "kb2")
	_, err := s.ClaimTaskAttempt(ctx, ClaimAttemptInput{TaskID: "kb2", Owner: "a", Assemble: func() (string, string, error) {
		return "", "", errors.New("assemble boom")
	}})
	if err == nil {
		t.Fatal("want error")
	}
	task, _ := s.GetTask(ctx, "kb2")
	var attempts int
	s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM attempts WHERE task_id='kb2'`).Scan(&attempts)
	if task.State != TaskStateQueued || attempts != 0 {
		t.Fatalf("state=%s attempts=%d want queued/0", task.State, attempts)
	}
}

func TestKBZombieWriteRejectedAndAckIdempotent(t *testing.T) {
	s, ctx := b1Store(t)
	kbTask(t, s, ctx, "kb3")
	r, err := s.ClaimTaskAttempt(ctx, ClaimAttemptInput{TaskID: "kb3", Owner: "a", TTL: time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.WriteAttemptOutcome(ctx, "kb3", r.AttemptID, r.Epoch+9, "settled", "ev:1"); !errors.Is(err, ErrStaleEpoch) {
		t.Fatalf("zombie err=%v want ErrStaleEpoch", err)
	}
	pend, err := s.PendingSideEffects(ctx, "kb3")
	if err != nil || len(pend) != 1 {
		t.Fatalf("pending=%v err=%v", pend, err)
	}
	for i := 0; i < 2; i++ {
		if err := s.AckSideEffect(ctx, "kb3", pend[0].IdempotencyKey, "session:123"); err != nil {
			t.Fatal(err)
		}
	}
	pend, _ = s.PendingSideEffects(ctx, "kb3")
	if len(pend) != 0 {
		t.Fatalf("pending after ack=%d", len(pend))
	}
}

func TestKBSuccessorAndCircuitBreaker(t *testing.T) {
	s, ctx := b1Store(t)
	kbTask(t, s, ctx, "kb4")
	r, err := s.ClaimTaskAttempt(ctx, ClaimAttemptInput{TaskID: "kb4", Owner: "a", TTL: time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	// successor requires delta + failure packet
	if _, err := s.CreateSuccessor(ctx, SuccessorInput{TaskID: "kb4", PrevAttemptID: r.AttemptID, Epoch: r.Epoch}); err == nil {
		t.Fatal("successor without delta/failure packet must fail")
	}
	cur := r
	for i := 0; i < 3; i++ {
		succ, err := s.CreateSuccessor(ctx, SuccessorInput{TaskID: "kb4", PrevAttemptID: cur.AttemptID, Epoch: cur.Epoch, DeltaDeclared: "split smaller", FailurePacketRef: "fail:1", MaxSuccessors: 3})
		if err != nil {
			t.Fatalf("successor %d: %v", i, err)
		}
		if succ.AttemptNo != i+2 {
			t.Fatalf("attempt_no=%d want %d", succ.AttemptNo, i+2)
		}
		// claim the successor for next round
		cur, err = s.ClaimTaskAttempt(ctx, ClaimAttemptInput{TaskID: "kb4", Owner: "a", TTL: time.Minute})
		if err != nil {
			t.Fatalf("reclaim %d: %v", i, err)
		}
	}
	_, err = s.CreateSuccessor(ctx, SuccessorInput{TaskID: "kb4", PrevAttemptID: cur.AttemptID, Epoch: cur.Epoch, DeltaDeclared: "again", FailurePacketRef: "fail:1", MaxSuccessors: 3})
	if !errors.Is(err, ErrCircuitOpen) {
		t.Fatalf("breaker err=%v want ErrCircuitOpen", err)
	}
}
