package bridgedb

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// These tests are the fail-first fixture for the S2 claim-core slice. They
// reference AdmitTaskClaims before it exists so the base tree is RED with
// "undefined: AdmitTaskClaims"; the implementation makes the same fixture
// GREEN without weakening an assertion.

func TestAdmitTaskClaimsConcurrentSameDedupKeySingleWinner(t *testing.T) {
	dir := t.TempDir()
	const n = 8
	stores := make([]*Store, n)
	for i := range stores {
		stores[i] = openTest(t, dir, "claim-core", SourceBridge)
	}
	ctx := context.Background()
	if _, err := stores[0].CreateTask(ctx, TaskCreate{TaskID: "admit-race-1", Title: "race"}); err != nil {
		t.Fatalf("create task: %v", err)
	}
	start := make(chan struct{})
	rounds := make(chan TaskClaimRound, n)
	errs := make(chan error, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			r, err := stores[i].AdmitTaskClaims(ctx, TaskClaimOptions{
				Mode: TaskClaimModeClaim, Limit: 1, Owner: fmt.Sprintf("worker-%d", i),
				TTL: time.Minute, DedupKey: "same-round-key",
			})
			rounds <- r
			errs <- err
		}(i)
	}
	close(start)
	wg.Wait()
	close(rounds)
	close(errs)

	for err := range errs {
		if err != nil {
			t.Fatalf("concurrent admit error: %v", err)
		}
	}
	winners, claimedIDs, tokens := 0, map[string]bool{}, 0
	for r := range rounds {
		winners += r.Claimed
		for _, d := range r.Decisions {
			if r.Replayed && (d.Claimed || d.ClaimToken != "") {
				t.Fatalf("replayed round grants a claim: %+v", d)
			}
			if d.Claimed {
				claimedIDs[d.TaskID] = true
				if d.ClaimToken != "" {
					tokens++
				}
				if d.Epoch <= 0 || d.ClaimTokenHash == "" || d.Owner == "" || d.ExpiresAt <= 0 {
					t.Fatalf("claimed decision missing fence fields: %+v", d)
				}
			}
		}
	}
	if winners != 1 || len(claimedIDs) != 1 || tokens != 1 {
		t.Fatalf("winners=%d claimed_ids=%v plaintext_tokens=%d, want exactly one winner", winners, claimedIDs, tokens)
	}
	doubleDispatch := winners - len(claimedIDs)
	if doubleDispatch != 0 {
		t.Fatalf("double dispatch = %d, want 0", doubleDispatch)
	}
	var claimedEvents int
	if err := stores[0].SQL().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM task_events WHERE task_id=? AND kind=?`,
		"admit-race-1", TaskEventClaimed).Scan(&claimedEvents); err != nil {
		t.Fatalf("count claim events: %v", err)
	}
	if claimedEvents != 1 {
		t.Fatalf("claimed events = %d, want 1", claimedEvents)
	}
}

func TestAdmitTaskClaimsStaleFenceCannotWriteBack(t *testing.T) {
	now := time.UnixMilli(1700000000000).UTC()
	s := openTaskTestStoreAt(t, &now)
	ctx := context.Background()
	if _, err := s.CreateTask(ctx, TaskCreate{TaskID: "admit-fence-1"}); err != nil {
		t.Fatalf("create: %v", err)
	}
	first, err := s.AdmitTaskClaims(ctx, TaskClaimOptions{
		Mode: TaskClaimModeClaim, Limit: 1, Owner: "old-holder", TTL: time.Millisecond, DedupKey: "fence-old",
	})
	if err != nil || first.Claimed != 1 {
		t.Fatalf("first admit = %+v err=%v", first, err)
	}
	old := first.Decisions[0]
	now = now.Add(10 * time.Millisecond)
	if _, err := s.ReapExpiredTaskClaims(ctx); err != nil {
		t.Fatalf("reap: %v", err)
	}
	second, err := s.AdmitTaskClaims(ctx, TaskClaimOptions{
		Mode: TaskClaimModeClaim, Limit: 1, Owner: "new-holder", TTL: time.Minute, DedupKey: "fence-new",
	})
	if err != nil || second.Claimed != 1 {
		t.Fatalf("second admit = %+v err=%v", second, err)
	}
	if second.Decisions[0].Epoch <= old.Epoch {
		t.Fatalf("epoch did not advance: old=%d new=%d", old.Epoch, second.Decisions[0].Epoch)
	}
	if _, err := s.RenewTaskClaim(ctx, "admit-fence-1", "old-holder", old.ClaimToken, old.Epoch, time.Minute); !errors.Is(err, ErrStaleEpoch) {
		t.Fatalf("stale renew err=%v, want ErrStaleEpoch", err)
	}
	if _, err := s.TransitionTask(ctx, "admit-fence-1", TaskStateRunning, "old-holder", old.ClaimToken, old.Epoch, "stale"); !errors.Is(err, ErrStaleEpoch) && !errors.Is(err, ErrConflict) {
		t.Fatalf("stale transition err=%v, want ErrStaleEpoch/ErrConflict", err)
	}
}

func TestAdmitTaskClaimsExpiredLeaseReclaimable(t *testing.T) {
	now := time.UnixMilli(1700000000000).UTC()
	s := openTaskTestStoreAt(t, &now)
	ctx := context.Background()
	if _, err := s.CreateTask(ctx, TaskCreate{TaskID: "admit-reclaim-1"}); err != nil {
		t.Fatalf("create: %v", err)
	}
	first, err := s.AdmitTaskClaims(ctx, TaskClaimOptions{
		Mode: TaskClaimModeClaim, Limit: 1, Owner: "lease-old", TTL: time.Millisecond, DedupKey: "lease-1",
	})
	if err != nil || first.Claimed != 1 {
		t.Fatalf("first admit = %+v err=%v", first, err)
	}
	now = now.Add(10 * time.Millisecond)
	reaped, err := s.ReapExpiredTaskClaims(ctx)
	if err != nil || len(reaped) != 1 {
		t.Fatalf("reaped=%v err=%v, want one", reaped, err)
	}
	again, err := s.AdmitTaskClaims(ctx, TaskClaimOptions{
		Mode: TaskClaimModeClaim, Limit: 1, Owner: "lease-new", TTL: time.Minute, DedupKey: "lease-2",
	})
	if err != nil || again.Claimed != 1 {
		t.Fatalf("re-claim = %+v err=%v", again, err)
	}
	if again.Decisions[0].Epoch <= first.Decisions[0].Epoch {
		t.Fatalf("epoch not advanced: %d -> %d", first.Decisions[0].Epoch, again.Decisions[0].Epoch)
	}
	if again.Decisions[0].Owner != "lease-new" {
		t.Fatalf("owner = %q, want lease-new", again.Decisions[0].Owner)
	}
}

func TestAdmitTaskClaimsShadowRecordsWithoutMutating(t *testing.T) {
	s := openTaskTestStore(t)
	ctx := context.Background()
	if _, err := s.CreateTask(ctx, TaskCreate{TaskID: "admit-shadow-1"}); err != nil {
		t.Fatalf("create: %v", err)
	}
	ledger := filepath.Join(t.TempDir(), "claim-shadow.jsonl")
	r, err := s.AdmitTaskClaims(ctx, TaskClaimOptions{
		Mode: TaskClaimModeShadow, Limit: 1, Owner: "shadow", DedupKey: "shadow-1", ShadowLedger: ledger,
	})
	if err != nil {
		t.Fatalf("shadow admit: %v", err)
	}
	if r.Claimed != 0 || len(r.Decisions) != 1 || r.Decisions[0].Claimed {
		t.Fatalf("shadow round = %+v, want one would-claim decision", r)
	}
	task, err := s.GetTask(ctx, "admit-shadow-1")
	if err != nil {
		t.Fatalf("get task: %v", err)
	}
	if task.State != TaskStateQueued || task.Epoch != 0 || task.ClaimTokenHash != "" || task.ClaimOwner != "" {
		t.Fatalf("shadow mutated task: %+v", task)
	}
	b, err := os.ReadFile(ledger)
	if err != nil || len(b) == 0 {
		t.Fatalf("shadow ledger missing: %v", err)
	}
}

func TestAdmitTaskClaimsOffIsNoop(t *testing.T) {
	s := openTaskTestStore(t)
	ctx := context.Background()
	if _, err := s.CreateTask(ctx, TaskCreate{TaskID: "admit-off-1"}); err != nil {
		t.Fatalf("create: %v", err)
	}
	r, err := s.AdmitTaskClaims(ctx, TaskClaimOptions{Mode: TaskClaimModeOff, Limit: 1, Owner: "off"})
	if err != nil {
		t.Fatalf("off admit: %v", err)
	}
	if r.Claimed != 0 || len(r.Decisions) != 0 {
		t.Fatalf("off round = %+v, want no decisions", r)
	}
	task, _ := s.GetTask(ctx, "admit-off-1")
	if task.State != TaskStateQueued || task.Epoch != 0 {
		t.Fatalf("off mutated task: %+v", task)
	}
}
